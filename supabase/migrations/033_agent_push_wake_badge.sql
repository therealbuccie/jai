begin;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;
-- Vault must be provisioned manually. Never include the value in migration SQL.
create or replace function jai_private.wake_agent_push() returns void
language plpgsql security definer set search_path='' as $$
declare wake_secret text;
begin
 if not exists(select 1 from public.agent_push_deliveries
   where (status='pending' and next_attempt_at<=now())
      or (status='processing' and lease_expires_at<now())) then return; end if;
 -- Coalesce nested notification/subscription inserts in the same transaction.
 if current_setting('jai.push_wake_scheduled',true)='yes' then return; end if;
 select decrypted_secret into wake_secret from vault.decrypted_secrets
 where name='agent_push_wake_secret';
 if wake_secret is null or length(wake_secret)=0 then return; end if;
 perform net.http_post(
   url := 'https://ahsxnoqfbqpacbrygdxh.supabase.co/functions/v1/agent-notifications',
   headers := jsonb_build_object('Content-Type','application/json','x-jai-push-secret',wake_secret),
   body := '{}'::jsonb, timeout_milliseconds := 10000);
 perform set_config('jai.push_wake_scheduled','yes',true);
exception when others then
 -- Notification persistence must survive a wake failure; Cron retries. No raw logs.
 return;
end; $$;
revoke all on function jai_private.wake_agent_push() from public,anon,authenticated,service_role;

create or replace function jai_private.wake_agent_push_insert() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from inserted_deliveries) then perform jai_private.wake_agent_push(); end if;
 return null;
end; $$;
revoke all on function jai_private.wake_agent_push_insert() from public,anon,authenticated,service_role;
drop trigger if exists agent_push_wake on public.agent_push_deliveries;
create trigger agent_push_wake after insert on public.agent_push_deliveries
 referencing new table as inserted_deliveries for each statement execute function jai_private.wake_agent_push_insert();

-- Keep pg_net request headers inaccessible to browser roles.
revoke all on schema net from public,anon,authenticated;
revoke all on all tables in schema net from public,anon,authenticated;
-- Named schedule replaces its prior definition on repeat application.
select cron.schedule('jai-agent-push-retry','* * * * *','select jai_private.wake_agent_push();');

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

revoke all on function public.prepare_agent_push(uuid,uuid) from public,anon,authenticated;
grant execute on function public.prepare_agent_push(uuid,uuid) to service_role;
commit;
