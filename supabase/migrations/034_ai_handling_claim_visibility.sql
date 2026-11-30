begin;

-- AI handling is an active, claimable state. Preserve queue and assignment
-- notifications as distinct semantic events.
alter table public.agent_notification_events
  drop constraint if exists agent_notification_events_type_check;
alter table public.agent_notification_events
  add constraint agent_notification_events_type_check
  check (type in ('ai_handling', 'queue_entered', 'customer_message', 'agent_assigned'));

create or replace function jai_private.emit_agent_notification()
returns trigger language plpgsql security definer set search_path='' as $$
declare c public.conversations%rowtype; kind text; source text; target uuid; v_event_id uuid;
 org uuid; product text; heading text; preview text := ''; episode bigint;
begin
 if TG_TABLE_NAME='conversations' then
   if new.status<>'open' or new.handler<>'human_queue' or new.assigned_agent_id is not null then return new; end if;
   if new.handler='human_queue' then
     if TG_OP='UPDATE' and old.status='open' and old.handler='human_queue' and old.assigned_agent_id is null then return new; end if;
     c := new; kind := 'queue_entered'; heading := 'New customer waiting';
     select count(*)+1 into episode from public.agent_notification_events e where e.conversation_id=c.id and e.type=kind;
     source := 'queue:' || c.id::text || ':' || episode::text;
   end if;
 elsif TG_TABLE_NAME='messages' then
   if new.sender_type<>'customer' or new.message_type<>'text' then return new; end if;
   select * into c from public.conversations where id=new.conversation_id for update;
   if c.status<>'open' then return new; end if;
   if c.handler='automation' and c.assigned_agent_id is null then
     -- The first persisted customer message creates one non-escalating AI
     -- handling event for this conversation; source-key uniqueness deduplicates later turns.
     kind := 'ai_handling'; source := 'ai:' || c.id::text; heading := 'JAI is handling a new conversation';
   elsif c.handler='human_agent' and c.assigned_agent_id is not null then
     kind := 'customer_message'; target := c.assigned_agent_id; source := 'message:' || new.id::text;
     heading := 'New message';
     preview := left(regexp_replace(coalesce(new.content,''),'[[:cntrl:][:space:]]+',' ','g'),120);
   else return new;
   end if;
 else
   select * into c from public.conversations where id=new.conversation_id for update;
   if c.status<>'open' or c.handler<>'human_agent' or c.assigned_agent_id is distinct from new.agent_id
     or new.agent_id=new.assigned_by_agent_id then return new; end if;
   kind := 'agent_assigned'; target := new.agent_id; source := 'assignment:' || new.id::text;
   heading := 'Conversation assigned to you';
 end if;
 select organization_id,name into org,product from public.apps where id=c.app_id;
 insert into public.agent_notification_events(organization_id,app_id,conversation_id,type,source_key)
 values(org,c.app_id,c.id,kind,source) on conflict(source_key) do nothing returning id into v_event_id;
 if v_event_id is null then return new; end if;
 insert into public.agent_notifications(event_id,recipient_agent_id,organization_id,app_id,conversation_id,type,app_name,title,body)
 select v_event_id,h.id,org,c.app_id,c.id,kind,product,heading,preview from public.human_agents h
 where h.organization_id=org and (target is null or h.id=target)
 and (h.role='admin' or exists(select 1 from public.agent_app_access x where x.agent_id=h.id and x.app_id=c.app_id))
 on conflict(event_id,recipient_agent_id) do nothing;
 return new;
end; $$;

-- Lock jobs before the conversation, matching finalize_ai_job's lock order.
-- A finalizer that won the race may reply before claim; no reply can publish
-- after this guarded handler transition commits.
create or replace function public.claim_conversation(p_conversation_id uuid)
returns public.conversations
language plpgsql security definer set search_path='' as $$
declare claiming_agent_id uuid; claiming_agent_name text; claimed_conversation public.conversations%rowtype;
begin
 if auth.uid() is null then raise exception 'Authenticated human agent required' using errcode='42501'; end if;
 claiming_agent_id := jai_private.current_agent_id();
 if claiming_agent_id is null or not jai_private.can_access_conversation(p_conversation_id) then
   raise exception 'Conversation not found or access denied' using errcode='42501';
 end if;
 select a.name into claiming_agent_name from public.human_agents a where a.id=claiming_agent_id and a.auth_user_id=auth.uid();
 if not found or nullif(btrim(claiming_agent_name),'') is null then raise exception 'Authenticated human agent name required' using errcode='42501'; end if;
 perform 1 from public.ai_jobs j where j.conversation_id=p_conversation_id and j.state in ('pending','processing') for update;
 update public.conversations c set handler='human_agent',assigned_agent_id=claiming_agent_id,updated_at=clock_timestamp()
 where c.id=p_conversation_id and c.status='open' and c.handler in ('automation','human_queue') and c.assigned_agent_id is null
 and jai_private.can_access_conversation(c.id) and jai_private.can_assign_agent(c.app_id,claiming_agent_id)
 returning c.* into claimed_conversation;
 if not found then raise exception 'Conversation is no longer available to claim' using errcode='P0001'; end if;
 update public.ai_jobs j set state='failed',last_error='claimed_by_human',lease_token=null,lease_expires_at=null,updated_at=clock_timestamp(),finished_at=clock_timestamp()
 where j.conversation_id=claimed_conversation.id and j.state in ('pending','processing');
 insert into public.conversation_assignments(conversation_id,agent_id,assigned_by_agent_id,assignment_type)
 values(claimed_conversation.id,claiming_agent_id,claiming_agent_id,'assigned');
 insert into public.messages(conversation_id,sender_type,sender_id,message_type,status,content)
 values(claimed_conversation.id,'automation',null,'text','sent',claiming_agent_name || ' joined the conversation');
 return claimed_conversation;
end; $$;

create or replace function public.prepare_agent_push(p_id uuid,p_lease uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d public.agent_push_deliveries%rowtype; result jsonb;
begin
 select * into d from public.agent_push_deliveries where id=p_id and status='processing' and lease_token=p_lease and lease_expires_at>now() for update;
 if not found then return null; end if;
 select jsonb_build_object('endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth,'key_version',s.vapid_key_version,
 'subscription_updated_at',s.updated_at,'notification_id',n.id,'conversation_id',c.id,'type',n.type,'app_name',left(a.name,80),
 'unread_total',(select least(count(*),1000000) from public.agent_message_receipts r
 join public.conversations uc on uc.id=r.conversation_id
 join public.apps ua on ua.id=uc.app_id and ua.organization_id=h.organization_id
 join public.customers customer_unread on customer_unread.id=uc.customer_id and customer_unread.organization_id=h.organization_id
 where r.agent_id=h.id and r.read_at is null and uc.status='open'
 and (uc.handler='human_queue' and uc.assigned_agent_id is null or uc.handler='human_agent' and uc.assigned_agent_id=h.id)
 and (h.role='admin' or exists(select 1 from public.agent_app_access access where access.agent_id=h.id and access.app_id=uc.app_id)))) into result
 from public.agent_notifications n join public.agent_web_push_subscriptions s on s.id=d.subscription_id and s.agent_id=n.recipient_agent_id
 join public.human_agents h on h.id=n.recipient_agent_id join public.conversations c on c.id=n.conversation_id and c.app_id=n.app_id
 join public.apps a on a.id=c.app_id and a.organization_id=n.organization_id and a.organization_id=h.organization_id
 join public.customers customer on customer.id=c.customer_id and customer.organization_id=a.organization_id
 where n.id=d.notification_id and s.disabled_at is null and c.status='open'
 and (h.role='admin' or exists(select 1 from public.agent_app_access x where x.agent_id=h.id and x.app_id=a.id))
 and ((n.type='ai_handling' and c.handler='automation' and c.assigned_agent_id is null)
   or (n.type='queue_entered' and c.handler='human_queue' and c.assigned_agent_id is null
       and not exists(select 1 from public.agent_notifications newer where newer.conversation_id=c.id and newer.type='queue_entered' and newer.created_at>n.created_at))
   or (n.type in ('customer_message','agent_assigned') and c.handler='human_agent' and c.assigned_agent_id=h.id));
 if result is null then update public.agent_push_deliveries set status='cancelled',last_error='no_longer_relevant',lease_token=null,lease_expires_at=null where id=d.id; end if;
 return result;
end; $$;

revoke all on function public.claim_conversation(uuid),public.prepare_agent_push(uuid,uuid) from public,anon,authenticated;
grant execute on function public.claim_conversation(uuid) to authenticated;
grant execute on function public.prepare_agent_push(uuid,uuid) to service_role;
commit;
