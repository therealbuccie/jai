begin;

create table public.customer_verified_emails (
  app_id uuid not null references public.apps(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  email text not null check (email = lower(btrim(email)) and email ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$' and length(email) between 3 and 254),
  verification_source text not null check (verification_source in ('jai_connect_signed', 'jai_connect_code')),
  verified_at timestamptz not null default clock_timestamp(),
  revoked_at timestamptz,
  primary key (app_id, customer_id)
);
alter table public.customer_verified_emails enable row level security;
revoke all on public.customer_verified_emails from public, anon, authenticated;

create table public.app_email_senders (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null unique references public.apps(id) on delete cascade,
  provider text not null default 'resend' check (provider = 'resend'),
  from_email text not null check (from_email = lower(btrim(from_email)) and from_email ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$' and length(from_email) between 3 and 254),
  from_name text not null check (length(btrim(from_name)) between 1 and 120 and from_name !~ '[[:cntrl:]]'),
  verified_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
alter table public.app_email_senders enable row level security;
revoke all on public.app_email_senders from public, anon, authenticated;

create table public.app_email_settings (
  app_id uuid primary key references public.apps(id) on delete cascade,
  enabled boolean not null default false,
  sender_id uuid references public.app_email_senders(id) on delete set null,
  customer_return_url text not null check (
    length(customer_return_url) <= 2000
    and customer_return_url ~ '^https://[A-Za-z0-9.-]+'
    and customer_return_url !~ '[[:cntrl:] ]'
  ),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
alter table public.app_email_settings enable row level security;
revoke all on public.app_email_settings from public, anon, authenticated;

create function jai_private.validate_app_email_sender() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.sender_id is not null and not exists (
    select 1 from public.app_email_senders s where s.id=new.sender_id and s.app_id=new.app_id
  ) then raise exception 'Sender must belong to app' using errcode='23514'; end if;
  new.updated_at := clock_timestamp();
  return new;
end; $$;
revoke all on function jai_private.validate_app_email_sender() from public,anon,authenticated;
create trigger app_email_settings_sender before insert or update on public.app_email_settings
  for each row execute function jai_private.validate_app_email_sender();

create table public.conversation_support_references (
  conversation_id uuid primary key references public.conversations(id) on delete cascade,
  app_id uuid not null references public.apps(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  support_reference uuid not null unique default gen_random_uuid(),
  created_at timestamptz not null default clock_timestamp()
);
alter table public.conversation_support_references enable row level security;
revoke all on public.conversation_support_references from public, anon, authenticated;

create table public.customer_email_deliveries (
  id uuid primary key default gen_random_uuid(),
  event_key text not null unique check (length(event_key) between 1 and 300),
  event_type text not null check (event_type in ('request_created','human_assigned','progress_update','offline_agent_reply','resolved','reopened')),
  app_id uuid not null references public.apps(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  recipient_email text not null check (recipient_email = lower(btrim(recipient_email))),
  support_reference uuid not null references public.conversation_support_references(support_reference) on delete restrict,
  provider text not null default 'resend' check (provider='resend'),
  status text not null default 'pending' check (status in ('pending','processing','sent','suppressed','failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_expires_at timestamptz,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
create index customer_email_deliveries_due on public.customer_email_deliveries(status,next_attempt_at);
alter table public.customer_email_deliveries enable row level security;
revoke all on public.customer_email_deliveries from public, anon, authenticated;

-- This function only persists delivery work. It never sends email and does not
-- accept recipient/sender/link input from a browser or event payload.
create function jai_private.enqueue_customer_email(p_conversation_id uuid,p_event_type text,p_event_key text)
returns boolean language plpgsql security definer set search_path='' as $$
declare c public.conversations%rowtype; address text; reference uuid;
begin
  if p_event_type not in ('request_created','human_assigned','progress_update','offline_agent_reply','resolved','reopened')
    or p_event_key is null or length(p_event_key) not between 1 and 300 then return false; end if;
  select * into c from public.conversations where id=p_conversation_id for share;
  if not found then return false; end if;
  if not exists(select 1 from public.app_email_settings s where s.app_id=c.app_id and s.enabled) then return false; end if;
  select v.email into address from public.customer_verified_emails v join public.customers customer on customer.id=v.customer_id
    where v.app_id=c.app_id and v.customer_id=c.customer_id and v.revoked_at is null
      and lower(btrim(coalesce(customer.email,'')))=v.email for share;
  if address is null then return false; end if;
  insert into public.conversation_support_references(conversation_id,app_id,customer_id)
    values(c.id,c.app_id,c.customer_id) on conflict(conversation_id) do update set app_id=excluded.app_id
    returning support_reference into reference;
  insert into public.customer_email_deliveries(event_key,event_type,app_id,customer_id,conversation_id,recipient_email,support_reference)
    values(p_event_key,p_event_type,c.app_id,c.customer_id,c.id,address,reference)
    on conflict(event_key) do nothing;
  return found;
end; $$;
revoke all on function jai_private.enqueue_customer_email(uuid,text,text) from public,anon,authenticated;

create function jai_private.customer_email_lifecycle() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  begin
    if TG_TABLE_NAME='messages' then
      if new.sender_type='customer' and new.message_type='text' and not exists(
        select 1 from public.messages m where m.conversation_id=new.conversation_id and m.sender_type='customer'
          and m.message_type='text' and m.id<>new.id
      ) then perform jai_private.enqueue_customer_email(new.conversation_id,'request_created','request:'||new.conversation_id::text); end if;
    elsif TG_TABLE_NAME='conversation_assignments' then
      perform jai_private.enqueue_customer_email(new.conversation_id,'human_assigned','assignment:'||new.id::text);
    elsif TG_TABLE_NAME='conversations' and TG_OP='UPDATE' then
      if old.status is distinct from 'resolved' and new.status='resolved' then
        perform jai_private.enqueue_customer_email(new.id,'resolved','resolved:'||new.id::text||':'||new.updated_at::text);
      elsif old.status='resolved' and new.status<>'resolved' then
        perform jai_private.enqueue_customer_email(new.id,'reopened','reopened:'||new.id::text||':'||new.updated_at::text);
      end if;
    end if;
  exception when others then
    -- Chat, routing and AI transactions must never depend on email availability.
    return new;
  end;
  return new;
end; $$;
revoke all on function jai_private.customer_email_lifecycle() from public,anon,authenticated;
create trigger customer_email_message after insert on public.messages
  for each row execute function jai_private.customer_email_lifecycle();
create trigger customer_email_assignment after insert on public.conversation_assignments
  for each row execute function jai_private.customer_email_lifecycle();
create trigger customer_email_conversation after update of status on public.conversations
  for each row execute function jai_private.customer_email_lifecycle();

-- Progress and offline-reply events require a trusted backend decision. No UI
-- role can invoke this function or choose an address/sender/link.
create function public.enqueue_customer_email_event(p_conversation_id uuid,p_event_type text,p_event_key text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if auth.role() <> 'service_role' or p_event_type not in ('progress_update','offline_agent_reply') then
    raise exception 'Service role required' using errcode='42501';
  end if;
  return jai_private.enqueue_customer_email(p_conversation_id,p_event_type,p_event_key);
end; $$;
revoke all on function public.enqueue_customer_email_event(uuid,text,text) from public,anon,authenticated;
grant execute on function public.enqueue_customer_email_event(uuid,text,text) to service_role;

create function public.claim_customer_email_deliveries()
returns setof public.customer_email_deliveries language plpgsql security definer set search_path='' as $$
begin
  update public.customer_email_deliveries set status='failed',last_error='exhausted',lease_token=null,lease_expires_at=null,updated_at=clock_timestamp()
    where (status='pending' or (status='processing' and lease_expires_at<clock_timestamp()))
      and (attempts>=5 or created_at<clock_timestamp()-interval '1 hour');
  return query with due as (
    select id from public.customer_email_deliveries where attempts<5 and created_at>clock_timestamp()-interval '1 hour'
      and ((status='pending' and next_attempt_at<=clock_timestamp()) or (status='processing' and lease_expires_at<clock_timestamp()))
      order by next_attempt_at for update skip locked limit 10
  ) update public.customer_email_deliveries d set status='processing',attempts=d.attempts+1,lease_token=gen_random_uuid(),
      lease_expires_at=clock_timestamp()+interval '90 seconds',updated_at=clock_timestamp()
    from due where d.id=due.id returning d.*;
end; $$;

create function public.prepare_customer_email_delivery(p_id uuid,p_lease uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare d public.customer_email_deliveries%rowtype; result jsonb;
begin
  select * into d from public.customer_email_deliveries where id=p_id and status='processing' and lease_token=p_lease
    and lease_expires_at>clock_timestamp() for update;
  if not found then return null; end if;
  select jsonb_build_object('id',d.id,'event_type',d.event_type,'provider',d.provider,'recipient_email',d.recipient_email,
    'app_name',a.name,'support_reference',r.support_reference,'return_url',
      s.customer_return_url || case when position('?' in s.customer_return_url)>0 then '&' else '?' end || 'support_ref=' || r.support_reference::text,
    'sender_email',case when sender.verified_at is not null and sender.disabled_at is null then sender.from_email end,
    'sender_name',case when sender.verified_at is not null and sender.disabled_at is null then sender.from_name end) into result
  from public.conversations c join public.apps a on a.id=c.app_id and a.id=d.app_id
    join public.customers customer on customer.id=c.customer_id and customer.id=d.customer_id and customer.organization_id=a.organization_id
    join public.customer_verified_emails v on v.app_id=a.id and v.customer_id=customer.id and v.revoked_at is null and v.email=d.recipient_email
    join public.app_email_settings s on s.app_id=a.id and s.enabled
    join public.conversation_support_references r on r.conversation_id=c.id and r.support_reference=d.support_reference
    left join public.app_email_senders sender on sender.id=s.sender_id and sender.app_id=a.id
  where d.conversation_id=c.id and lower(btrim(coalesce(customer.email,'')))=d.recipient_email
    and ((d.event_type='resolved' and c.status='resolved')
      or (d.event_type='reopened' and c.status<>'resolved')
      or (d.event_type not in ('resolved','reopened') and c.status='open'));
  if result is null then
    update public.customer_email_deliveries set status='suppressed',last_error='no_longer_eligible',lease_token=null,lease_expires_at=null,updated_at=clock_timestamp() where id=d.id;
  end if;
  return result;
end; $$;

create function public.finish_customer_email_delivery(p_id uuid,p_lease uuid,p_result text)
returns void language plpgsql security definer set search_path='' as $$
declare d public.customer_email_deliveries%rowtype;
begin
  if p_result not in ('sent','retry','failed') then raise exception 'Invalid result'; end if;
  select * into d from public.customer_email_deliveries where id=p_id and status='processing' and lease_token=p_lease
    and lease_expires_at>clock_timestamp() for update;
  if not found then return; end if;
  update public.customer_email_deliveries set
    status=case when p_result='sent' then 'sent' when p_result='retry' and attempts<5 and created_at>clock_timestamp()-interval '1 hour' then 'pending' else 'failed' end,
    sent_at=case when p_result='sent' then clock_timestamp() end,
    last_error=case when p_result='sent' then null else p_result end,
    next_attempt_at=clock_timestamp()+make_interval(secs=>least(900,30*power(2,attempts-1)::integer)),
    lease_token=null,lease_expires_at=null,updated_at=clock_timestamp() where id=d.id;
end; $$;
revoke all on function public.claim_customer_email_deliveries(),public.prepare_customer_email_delivery(uuid,uuid),public.finish_customer_email_delivery(uuid,uuid,text)
  from public,anon,authenticated;
grant execute on function public.claim_customer_email_deliveries(),public.prepare_customer_email_delivery(uuid,uuid),public.finish_customer_email_delivery(uuid,uuid,text) to service_role;

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;
create function jai_private.wake_customer_email() returns void language plpgsql security definer set search_path='' as $$
declare wake_secret text;
begin
  if not exists(select 1 from public.customer_email_deliveries where (status='pending' and next_attempt_at<=clock_timestamp()) or (status='processing' and lease_expires_at<clock_timestamp())) then return; end if;
  if current_setting('jai.customer_email_wake_scheduled',true)='yes' then return; end if;
  select decrypted_secret into wake_secret from vault.decrypted_secrets where name='customer_email_wake_secret';
  if wake_secret is null or length(wake_secret)=0 then return; end if;
  perform net.http_post(url:='https://ahsxnoqfbqpacbrygdxh.supabase.co/functions/v1/customer-email-dispatcher',
    headers:=jsonb_build_object('Content-Type','application/json','x-jai-email-wake-secret',wake_secret),body:='{}'::jsonb,timeout_milliseconds:=10000);
  perform set_config('jai.customer_email_wake_scheduled','yes',true);
exception when others then return;
end; $$;
revoke all on function jai_private.wake_customer_email() from public,anon,authenticated,service_role;
create function jai_private.customer_email_wake_insert() returns trigger language plpgsql security definer set search_path='' as $$
begin if exists(select 1 from inserted_deliveries) then perform jai_private.wake_customer_email(); end if; return null; end; $$;
revoke all on function jai_private.customer_email_wake_insert() from public,anon,authenticated,service_role;
create trigger customer_email_wake after insert on public.customer_email_deliveries referencing new table as inserted_deliveries
  for each statement execute function jai_private.customer_email_wake_insert();
select cron.schedule('jai-customer-email-retry','* * * * *','select jai_private.wake_customer_email();');

-- Signed JAI Connect identities are the only source that may populate this
-- ledger. Widget/customer-entered email is never copied into it.
create or replace function public.redeem_jai_connect_identity(
  p_app_id uuid, p_kid uuid, p_external_subject text, p_jti uuid,
  p_name text, p_email text, p_session_token_hash text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare app_org uuid; mapped_customer uuid;
begin
  if p_app_id is null or p_kid is null or p_jti is null or p_external_subject is null or length(p_external_subject) not between 1 and 200
    or p_external_subject ~ '[[:cntrl:]]' or (p_name is not null and (length(p_name)>200 or p_name~'[[:cntrl:]]'))
    or (p_email is not null and (length(p_email)>254 or p_email~'[[:cntrl:]]')) or p_session_token_hash is null or p_session_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid verified identity' using errcode='22023'; end if;
  select a.organization_id into app_org from public.apps a where a.id=p_app_id and a.status='active' for share;
  if app_org is null then raise exception 'Active app required' using errcode='42501'; end if;
  perform 1 from public.jai_connect_keys k where k.app_id=p_app_id and k.kid=p_kid and k.enabled for share;
  if not found then raise exception 'Signing key disabled' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_app_id::text||':'||p_external_subject,0));
  insert into public.jai_connect_redemptions(app_id,jti) values(p_app_id,p_jti);
  select c.customer_id into mapped_customer from public.jai_connect_customers c where c.app_id=p_app_id and c.external_subject=p_external_subject for update;
  if mapped_customer is null then
    insert into public.customers(organization_id,display_name,email) values(app_org,p_name,p_email) returning id into mapped_customer;
    insert into public.jai_connect_customers(app_id,external_subject,customer_id) values(p_app_id,p_external_subject,mapped_customer);
  else
    if not exists(select 1 from public.customers c where c.id=mapped_customer and c.organization_id=app_org) then raise exception 'Customer/app mismatch' using errcode='42501'; end if;
    update public.customers c set display_name=coalesce(p_name,c.display_name),email=coalesce(p_email,c.email) where c.id=mapped_customer;
  end if;
  if nullif(btrim(p_email),'') is not null then
    insert into public.customer_verified_emails(app_id,customer_id,email,verification_source) values(p_app_id,mapped_customer,lower(btrim(p_email)),'jai_connect_signed')
    on conflict(app_id,customer_id) do update set email=excluded.email,verification_source=excluded.verification_source,verified_at=clock_timestamp(),revoked_at=null;
  end if;
  insert into public.customer_sessions(customer_id,app_id,session_token_hash,identity_level,expires_at)
    values(mapped_customer,p_app_id,p_session_token_hash,'product_verified',clock_timestamp()+interval '1 day');
  return mapped_customer;
end; $$;

create or replace function public.redeem_jai_connect_code(p_app_id uuid,p_code_hash text,p_session_token_hash text)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_code public.jai_connect_identity_codes%rowtype; v_app_org uuid; v_customer uuid;
begin
  if p_app_id is null or p_code_hash is null or p_code_hash !~ '^[a-f0-9]{64}$' or p_session_token_hash is null or p_session_token_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid identity code' using errcode='22023'; end if;
  select c.* into v_code from public.jai_connect_identity_codes c where c.code_hash=p_code_hash and c.app_id=p_app_id for update;
  if not found or v_code.redeemed_at is not null or v_code.expires_at<=clock_timestamp() then raise exception 'Identity code unavailable' using errcode='42501'; end if;
  select a.organization_id into v_app_org from public.apps a where a.id=p_app_id and a.status='active' for share;
  if v_app_org is null then raise exception 'Active app required' using errcode='42501'; end if;
  perform 1 from public.jai_connect_credentials c where c.id=v_code.credential_id and c.app_id=p_app_id and c.revoked_at is null for share;
  if not found then raise exception 'Credential revoked' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_app_id::text||':'||v_code.external_subject,0));
  update public.jai_connect_identity_codes c set redeemed_at=clock_timestamp() where c.code_hash=p_code_hash;
  select c.customer_id into v_customer from public.jai_connect_customers c where c.app_id=p_app_id and c.external_subject=v_code.external_subject for update;
  if v_customer is null then
    insert into public.customers(organization_id,display_name,email) values(v_app_org,v_code.display_name,v_code.email) returning id into v_customer;
    insert into public.jai_connect_customers(app_id,external_subject,customer_id) values(p_app_id,v_code.external_subject,v_customer);
  else
    if not exists(select 1 from public.customers c where c.id=v_customer and c.organization_id=v_app_org) then raise exception 'Customer/app mismatch' using errcode='42501'; end if;
    update public.customers c set display_name=coalesce(v_code.display_name,c.display_name),email=coalesce(v_code.email,c.email) where c.id=v_customer;
  end if;
  if nullif(btrim(v_code.email),'') is not null then
    insert into public.customer_verified_emails(app_id,customer_id,email,verification_source) values(p_app_id,v_customer,lower(btrim(v_code.email)),'jai_connect_code')
    on conflict(app_id,customer_id) do update set email=excluded.email,verification_source=excluded.verification_source,verified_at=clock_timestamp(),revoked_at=null;
  end if;
  insert into public.customer_sessions(customer_id,app_id,session_token_hash,identity_level,expires_at)
    values(v_customer,p_app_id,p_session_token_hash,'product_verified',clock_timestamp()+interval '1 day');
  return v_customer;
end; $$;
revoke all on function public.redeem_jai_connect_identity(uuid,uuid,text,uuid,text,text,text),public.redeem_jai_connect_code(uuid,text,text)
  from public,anon,authenticated;
grant execute on function public.redeem_jai_connect_identity(uuid,uuid,text,uuid,text,text,text),public.redeem_jai_connect_code(uuid,text,text) to service_role;

commit;
