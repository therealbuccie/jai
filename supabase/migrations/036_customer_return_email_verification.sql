begin;

alter table public.customer_sessions drop constraint if exists customer_sessions_identity_level_check;
alter table public.customer_sessions add constraint customer_sessions_identity_level_check
  check (identity_level in ('anonymous','product_verified','whisppr_verified','email_verified'));

create table public.customer_return_email_challenges (
  id uuid primary key,
  app_id uuid not null references public.apps(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  email text not null,
  code_hash text not null check (code_hash ~ '^[a-f0-9]{64}$'),
  attempts integer not null default 0 check (attempts between 0 and 5),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default (clock_timestamp() + interval '10 minutes'),
  consumed_at timestamptz,
  cancelled_at timestamptz
);
create index customer_return_email_challenges_active on public.customer_return_email_challenges(app_id,conversation_id,email,expires_at);
alter table public.customer_return_email_challenges enable row level security;
revoke all on public.customer_return_email_challenges from public,anon,authenticated;

create table public.customer_return_session_grants (
  session_id uuid primary key references public.customer_sessions(id) on delete cascade,
  app_id uuid not null references public.apps(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp()
);
alter table public.customer_return_session_grants enable row level security;
revoke all on public.customer_return_session_grants from public,anon,authenticated;

create table public.customer_return_rate_limits (
  kind text not null check (kind in ('request_email','request_ip','request_ref','request_email_day','request_ip_day','request_ref_day','verify_email','verify_ip')),
  key_hash text not null check (key_hash ~ '^[a-f0-9]{64}$'),
  window_start timestamptz not null,
  attempts integer not null default 1 check (attempts > 0),
  primary key (kind,key_hash,window_start)
);
create index customer_return_rate_limits_expiry on public.customer_return_rate_limits(window_start);
alter table public.customer_return_rate_limits enable row level security;
revoke all on public.customer_return_rate_limits from public,anon,authenticated;

create function jai_private.consume_customer_return_limit(p_kind text,p_key text,p_max integer)
returns boolean language plpgsql security definer set search_path='' as $$
declare n integer; bucket timestamptz;
begin
  if p_kind not in ('request_email','request_ip','request_ref','request_email_day','request_ip_day','request_ref_day','verify_email','verify_ip')
    or p_key !~ '^[a-f0-9]{64}$' or p_max not between 1 and 100 then return false; end if;
  bucket := case when p_kind like '%_day' then date_trunc('day',clock_timestamp())
    else pg_catalog.to_timestamp(pg_catalog.floor(extract(epoch from clock_timestamp())/900)*900) end;
  insert into public.customer_return_rate_limits(kind,key_hash,window_start)
    values(p_kind,p_key,bucket)
    on conflict(kind,key_hash,window_start) do update set attempts=public.customer_return_rate_limits.attempts+1
    returning attempts into n;
  if pg_catalog.random()<0.01 then
    delete from public.customer_return_rate_limits where window_start<clock_timestamp()-interval '2 days';
    delete from public.customer_return_email_challenges where expires_at<clock_timestamp()-interval '2 days';
  end if;
  return n<=p_max;
end; $$;
revoke all on function jai_private.consume_customer_return_limit(text,text,integer) from public,anon,authenticated,service_role;

-- The caller is the Edge Function's service role. Eligibility is calculated
-- from the signed JAI Connect verified-email ledger, never from the input email.
create function public.request_customer_return_email(
  p_id uuid,p_app_id uuid,p_support_ref uuid,p_email text,p_ip_hash text,p_code_hash text
) returns boolean language plpgsql security definer set search_path='' as $$
declare address text; ref record; allowed boolean;
begin
  if auth.role()<>'service_role' or p_id is null or p_app_id is null or p_support_ref is null
    or p_email is null or length(p_email) not between 3 and 254 or p_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    or p_ip_hash !~ '^[a-f0-9]{64}$' or p_code_hash !~ '^[a-f0-9]{64}$' then return false; end if;
  address := lower(btrim(p_email));
  -- Every request, including an unknown reference or address, consumes limits.
  allowed := jai_private.consume_customer_return_limit('request_email',encode(pg_catalog.sha256(pg_catalog.convert_to(address,'UTF8')),'hex'),3);
  allowed := jai_private.consume_customer_return_limit('request_ip',p_ip_hash,12) and allowed;
  allowed := jai_private.consume_customer_return_limit('request_ref',encode(pg_catalog.sha256(pg_catalog.convert_to(p_support_ref::text,'UTF8')),'hex'),5) and allowed;
  allowed := jai_private.consume_customer_return_limit('request_email_day',encode(pg_catalog.sha256(pg_catalog.convert_to(address,'UTF8')),'hex'),6) and allowed;
  allowed := jai_private.consume_customer_return_limit('request_ip_day',p_ip_hash,80) and allowed;
  allowed := jai_private.consume_customer_return_limit('request_ref_day',encode(pg_catalog.sha256(pg_catalog.convert_to(p_support_ref::text,'UTF8')),'hex'),12) and allowed;
  if not allowed then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_app_id::text||':'||p_support_ref::text||':'||address,0));
  select r.app_id,r.customer_id,r.conversation_id into ref
    from public.conversation_support_references r
    join public.conversations c on c.id=r.conversation_id and c.app_id=r.app_id and c.customer_id=r.customer_id
    join public.apps a on a.id=r.app_id and a.status='active'
    join public.customers customer on customer.id=r.customer_id and customer.organization_id=a.organization_id
    join public.customer_verified_emails v on v.app_id=r.app_id and v.customer_id=r.customer_id
      and v.revoked_at is null and v.email=address
    where r.support_reference=p_support_ref and r.app_id=p_app_id
      and lower(btrim(coalesce(customer.email,'')))=address;
  if not found then return false; end if;
  -- A fresh request invalidates earlier unconsumed codes for this exact target.
  update public.customer_return_email_challenges set cancelled_at=clock_timestamp()
    where app_id=ref.app_id and conversation_id=ref.conversation_id and email=address
      and consumed_at is null and cancelled_at is null;
  insert into public.customer_return_email_challenges(id,app_id,customer_id,conversation_id,email,code_hash)
    values(p_id,ref.app_id,ref.customer_id,ref.conversation_id,address,p_code_hash);
  return true;
end; $$;
revoke all on function public.request_customer_return_email(uuid,uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.request_customer_return_email(uuid,uuid,uuid,text,text,text) to service_role;

create function public.cancel_customer_return_email(p_id uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  if auth.role()<>'service_role' then raise exception 'Service role required' using errcode='42501'; end if;
  update public.customer_return_email_challenges set cancelled_at=clock_timestamp()
    where id=p_id and consumed_at is null and cancelled_at is null;
end; $$;
revoke all on function public.cancel_customer_return_email(uuid) from public,anon,authenticated;
grant execute on function public.cancel_customer_return_email(uuid) to service_role;

create function public.verify_customer_return_email(
  p_id uuid,p_app_id uuid,p_support_ref uuid,p_email text,p_ip_hash text,
  p_code_hash text,p_session_token_hash text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare challenge public.customer_return_email_challenges%rowtype; ref record; session_id uuid; address text; allowed boolean;
begin
  if auth.role()<>'service_role' or p_id is null or p_app_id is null or p_support_ref is null
    or p_email is null or length(p_email) not between 3 and 254
    or p_ip_hash !~ '^[a-f0-9]{64}$' or p_code_hash !~ '^[a-f0-9]{64}$'
    or p_session_token_hash !~ '^[a-f0-9]{64}$' then return null; end if;
  address := lower(btrim(p_email));
  allowed := jai_private.consume_customer_return_limit('verify_email',encode(pg_catalog.sha256(pg_catalog.convert_to(address,'UTF8')),'hex'),20);
  allowed := jai_private.consume_customer_return_limit('verify_ip',p_ip_hash,40) and allowed;
  if not allowed then return null; end if;
  select * into challenge from public.customer_return_email_challenges where id=p_id for update;
  if not found then return null; end if;
  if challenge.attempts>=5 then return null; end if;
  update public.customer_return_email_challenges set attempts=attempts+1 where id=p_id;
  if challenge.cancelled_at is not null or challenge.consumed_at is not null
    or challenge.expires_at<=clock_timestamp() or challenge.app_id<>p_app_id or challenge.email<>address
    or challenge.code_hash<>p_code_hash then return null; end if;
  select r.app_id,r.customer_id,r.conversation_id into ref
    from public.conversation_support_references r
    join public.conversations c on c.id=r.conversation_id and c.app_id=r.app_id and c.customer_id=r.customer_id
    join public.apps a on a.id=r.app_id and a.status='active'
    join public.customers customer on customer.id=r.customer_id and customer.organization_id=a.organization_id
    join public.customer_verified_emails v on v.app_id=r.app_id and v.customer_id=r.customer_id
      and v.revoked_at is null and v.email=address
    where r.support_reference=p_support_ref and r.app_id=challenge.app_id
      and r.customer_id=challenge.customer_id and r.conversation_id=challenge.conversation_id
      and lower(btrim(coalesce(customer.email,'')))=address;
  if not found then return null; end if;
  update public.customer_return_email_challenges set consumed_at=clock_timestamp() where id=p_id;
  insert into public.customer_sessions(customer_id,app_id,session_token_hash,identity_level,expires_at)
    values(ref.customer_id,ref.app_id,p_session_token_hash,'email_verified',clock_timestamp()+interval '30 minutes')
    returning id into session_id;
  insert into public.customer_return_session_grants(session_id,app_id,customer_id,conversation_id)
    values(session_id,ref.app_id,ref.customer_id,ref.conversation_id);
  return jsonb_build_object('conversation_id',ref.conversation_id);
end; $$;
revoke all on function public.verify_customer_return_email(uuid,uuid,uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.verify_customer_return_email(uuid,uuid,uuid,text,text,text,text) to service_role;

commit;
