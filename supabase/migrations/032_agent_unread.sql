begin;
-- One receipt per customer message and eligible agent; independent of toast read_at.
create table public.agent_message_receipts (
 agent_id uuid not null references public.human_agents(id) on delete cascade,
 message_id uuid not null references public.messages(id) on delete cascade,
 conversation_id uuid not null references public.conversations(id) on delete cascade,
 read_at timestamptz,
 primary key(agent_id,message_id)
);
create index agent_message_receipts_unread on public.agent_message_receipts(agent_id,conversation_id) where read_at is null;
alter table public.agent_message_receipts enable row level security;
revoke all on public.agent_message_receipts from public,anon,authenticated;
grant select on public.agent_message_receipts to authenticated;
create policy own_receipts on public.agent_message_receipts for select to authenticated
 using(agent_id=jai_private.current_agent_id() and jai_private.can_access_conversation(conversation_id));

create function jai_private.record_customer_unread() returns trigger
language plpgsql security definer set search_path='' as $$
declare c public.conversations%rowtype;
begin
 if new.sender_type<>'customer' or new.message_type not in ('text','attachment') then return new; end if;
 select * into c from public.conversations where id=new.conversation_id for update;
 if c.status<>'open' or c.handler not in ('human_queue','human_agent') then return new; end if;
 insert into public.agent_message_receipts(agent_id,message_id,conversation_id)
 select h.id,new.id,c.id from public.human_agents h join public.apps a on a.id=c.app_id and a.organization_id=h.organization_id
 where (c.handler='human_queue' and c.assigned_agent_id is null or c.handler='human_agent' and h.id=c.assigned_agent_id)
 and (h.role='admin' or exists(select 1 from public.agent_app_access x where x.agent_id=h.id and x.app_id=c.app_id))
 on conflict do nothing;
 return new;
end; $$;
revoke all on function jai_private.record_customer_unread() from public,anon,authenticated;
create trigger customer_unread after insert on public.messages for each row execute function jai_private.record_customer_unread();

-- Only acknowledge IDs actually fetched/rendered, not a browser timestamp/high watermark.
create function public.read_agent_messages(p_conversation_id uuid,p_message_ids uuid[]) returns void
language plpgsql security definer set search_path='' as $$
begin
 if jai_private.current_agent_id() is null or not jai_private.can_access_conversation(p_conversation_id) then raise exception 'Not authorized'; end if;
 if coalesce(cardinality(p_message_ids),0)>1000 then raise exception 'Too many messages'; end if;
 update public.agent_message_receipts set read_at=clock_timestamp()
 where agent_id=jai_private.current_agent_id() and conversation_id=p_conversation_id
 and message_id=any(p_message_ids) and read_at is null;
end; $$;
revoke all on function public.read_agent_messages(uuid,uuid[]) from public,anon;
grant execute on function public.read_agent_messages(uuid,uuid[]) to authenticated;

-- Seed existing customer-message notices without replaying notifications or push.
insert into public.agent_message_receipts(agent_id,message_id,conversation_id,read_at)
select n.recipient_agent_id,m.id,m.conversation_id,n.read_at
from public.agent_notifications n join public.agent_notification_events e on e.id=n.event_id
join public.messages m on e.source_key='message:'||m.id::text
where n.type='customer_message' on conflict do nothing;

create function public.agent_unread_counts() returns table(conversation_id uuid, unread_count bigint)
language sql stable security definer set search_path='' as $$
 select r.conversation_id,count(*) from public.agent_message_receipts r
 join public.conversations c on c.id=r.conversation_id
 where r.agent_id=jai_private.current_agent_id() and r.read_at is null and c.status='open'
 and (c.handler='human_queue' and c.assigned_agent_id is null or c.handler='human_agent' and c.assigned_agent_id=r.agent_id)
 and jai_private.can_access_conversation(c.id)
 group by r.conversation_id;
$$;
revoke all on function public.agent_unread_counts() from public,anon;
grant execute on function public.agent_unread_counts() to authenticated;

-- Include the customer's question that preceded handoff; transfer gives the new owner
-- their own receipts without clearing or resurrecting another agent's read state.
create function jai_private.seed_conversation_unread() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.status<>'open' or new.handler not in ('human_queue','human_agent') then return new; end if;
 if TG_OP='UPDATE' then
  if old.handler=new.handler and old.assigned_agent_id is not distinct from new.assigned_agent_id then return new; end if;
 end if;
 insert into public.agent_message_receipts(agent_id,message_id,conversation_id)
 select h.id,m.id,new.id from public.human_agents h
 join public.apps a on a.id=new.app_id and a.organization_id=h.organization_id
 join public.messages m on m.conversation_id=new.id and m.sender_type='customer' and m.message_type in ('text','attachment')
 where (new.handler='human_queue' and new.assigned_agent_id is null or new.handler='human_agent' and h.id=new.assigned_agent_id)
 and (h.role='admin' or exists(select 1 from public.agent_app_access x where x.agent_id=h.id and x.app_id=new.app_id)) on conflict do nothing;
 return new;
end; $$;
revoke all on function jai_private.seed_conversation_unread() from public,anon,authenticated;
create trigger conversation_unread after insert or update on public.conversations for each row execute function jai_private.seed_conversation_unread();

-- Initialize current open human queues/ownership without generating push events.
insert into public.agent_message_receipts(agent_id,message_id,conversation_id)
select h.id,m.id,c.id from public.conversations c
join public.apps a on a.id=c.app_id
join public.human_agents h on h.organization_id=a.organization_id
join public.messages m on m.conversation_id=c.id and m.sender_type='customer' and m.message_type in ('text','attachment')
where c.status='open' and (c.handler='human_queue' and c.assigned_agent_id is null or c.handler='human_agent' and h.id=c.assigned_agent_id)
and (h.role='admin' or exists(select 1 from public.agent_app_access x where x.agent_id=h.id and x.app_id=c.app_id))
on conflict do nothing;
alter publication supabase_realtime add table public.agent_message_receipts;
commit;
