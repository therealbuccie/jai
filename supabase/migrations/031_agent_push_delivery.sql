begin;
create table public.agent_push_deliveries (
 id uuid primary key default gen_random_uuid(),
 notification_id uuid not null references public.agent_notifications(id),
 subscription_id uuid not null references public.agent_web_push_subscriptions(id),
 status text not null default 'pending' check(status in ('pending','processing','accepted','cancelled','failed')),
 attempts integer not null default 0,
 next_attempt_at timestamptz not null default now(),
 lease_token uuid, lease_expires_at timestamptz,
 created_at timestamptz not null default now(), accepted_at timestamptz,
 last_error text,
 unique(notification_id,subscription_id)
);
create index agent_push_due on public.agent_push_deliveries(status,next_attempt_at);
alter table public.agent_push_deliveries enable row level security;
revoke all on public.agent_push_deliveries from public,anon,authenticated;
create function jai_private.enqueue_agent_push() returns trigger language plpgsql security definer set search_path='' as $$
begin
 insert into public.agent_push_deliveries(notification_id,subscription_id)
 select new.id,s.id from public.agent_web_push_subscriptions s where s.agent_id=new.recipient_agent_id and s.disabled_at is null
 on conflict do nothing;
 return new;
end; $$;
revoke all on function jai_private.enqueue_agent_push() from public,anon,authenticated;
create trigger agent_notification_push after insert on public.agent_notifications for each row execute function jai_private.enqueue_agent_push();

create function public.claim_agent_push() returns setof public.agent_push_deliveries
language plpgsql security definer set search_path='' as $$
begin
 update public.agent_push_deliveries set status='failed',last_error='exhausted',lease_token=null,lease_expires_at=null
 where (status='pending' or (status='processing' and lease_expires_at<now())) and (attempts>=5 or created_at<now()-interval '1 hour');
 return query with due as (
 select id from public.agent_push_deliveries where attempts<5 and created_at>now()-interval '1 hour'
 and ((status='pending' and next_attempt_at<=now()) or (status='processing' and lease_expires_at<now()))
 order by next_attempt_at for update skip locked limit 5)
 update public.agent_push_deliveries d set status='processing',attempts=d.attempts+1,lease_token=gen_random_uuid(),lease_expires_at=now()+interval '90 seconds'
 from due where d.id=due.id returning d.*;
end; $$;

create function public.prepare_agent_push(p_id uuid,p_lease uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d public.agent_push_deliveries%rowtype; result jsonb;
begin
 select * into d from public.agent_push_deliveries where id=p_id and status='processing' and lease_token=p_lease and lease_expires_at>now() for update;
 if not found then return null; end if;
 select jsonb_build_object('endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth,'key_version',s.vapid_key_version,
 'subscription_updated_at',s.updated_at,'notification_id',n.id,'conversation_id',c.id,'type',n.type,'app_name',left(a.name,80)) into result
 from public.agent_notifications n join public.agent_web_push_subscriptions s on s.id=d.subscription_id and s.agent_id=n.recipient_agent_id
 join public.human_agents h on h.id=n.recipient_agent_id
 join public.conversations c on c.id=n.conversation_id and c.app_id=n.app_id
 join public.apps a on a.id=c.app_id and a.organization_id=n.organization_id and a.organization_id=h.organization_id
 join public.customers customer on customer.id=c.customer_id and customer.organization_id=a.organization_id
 where n.id=d.notification_id and s.disabled_at is null and c.status='open'
 and (h.role='admin' or exists(select 1 from public.agent_app_access x where x.agent_id=h.id and x.app_id=a.id))
 and ((n.type='queue_entered' and c.handler='human_queue' and c.assigned_agent_id is null
   and not exists(select 1 from public.agent_notifications newer where newer.conversation_id=c.id and newer.type='queue_entered' and newer.created_at>n.created_at))
 or (n.type in ('customer_message','agent_assigned') and c.handler='human_agent' and c.assigned_agent_id=h.id));
 if result is null then update public.agent_push_deliveries set status='cancelled',last_error='no_longer_relevant',lease_token=null,lease_expires_at=null where id=d.id; end if;
 return result;
end; $$;

create function public.finish_agent_push(p_id uuid,p_lease uuid,p_result text,p_subscription_updated_at timestamptz) returns void
language plpgsql security definer set search_path='' as $$
declare d public.agent_push_deliveries%rowtype;
begin
 if p_result not in ('accepted','gone','malformed','unsafe_endpoint','retry','provider_rejected','key_mismatch') then raise exception 'Invalid outcome'; end if;
 select * into d from public.agent_push_deliveries where id=p_id and status='processing' and lease_token=p_lease and lease_expires_at>now() for update;
 if not found then return; end if;
 update public.agent_push_deliveries set status=case when p_result='accepted' then 'accepted'
 when p_result='retry' and attempts<5 and created_at>now()-interval '1 hour' then 'pending'
 when p_result in ('gone','malformed','unsafe_endpoint') then 'cancelled' else 'failed' end,
 accepted_at=case when p_result='accepted' then now() end,last_error=case when p_result='accepted' then null else p_result end,
 next_attempt_at=now()+make_interval(secs=>least(900,30*power(2,attempts-1)::integer)),lease_token=null,lease_expires_at=null where id=d.id;
 if p_result in ('gone','malformed','unsafe_endpoint') then
 update public.agent_web_push_subscriptions set disabled_at=now(),updated_at=now() where id=d.subscription_id and updated_at=p_subscription_updated_at;
 elsif p_result='accepted' then update public.agent_web_push_subscriptions set last_successful_delivery_at=now() where id=d.subscription_id and updated_at=p_subscription_updated_at;
 end if;
end; $$;
revoke all on function public.claim_agent_push(),public.prepare_agent_push(uuid,uuid),public.finish_agent_push(uuid,uuid,text,timestamptz) from public,anon,authenticated;
grant execute on function public.claim_agent_push(),public.prepare_agent_push(uuid,uuid),public.finish_agent_push(uuid,uuid,text,timestamptz) to service_role;
commit;
