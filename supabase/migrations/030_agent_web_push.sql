begin;
-- Storage only: registration never fetches endpoints or proves them safe to fetch.
create table public.agent_web_push_subscriptions (
 id uuid primary key default gen_random_uuid(),
 agent_id uuid not null references public.human_agents(id) on delete cascade,
 endpoint text not null unique,
 p256dh text not null,
 auth text not null,
 vapid_key_version text not null,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 last_successful_delivery_at timestamptz,
 disabled_at timestamptz
);
create index agent_web_push_owner on public.agent_web_push_subscriptions(agent_id);
-- Organization is derived through agent_id, avoiding a second mutable ownership field.
alter table public.agent_web_push_subscriptions enable row level security;
revoke all on public.agent_web_push_subscriptions from public,anon,authenticated;
-- No browser table reads/writes: RPCs return only this browser's subscription ID.
create function public.register_agent_web_push(p_endpoint text,p_p256dh text,p_auth text,p_vapid_key_version text)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid; result uuid; host text; label text; key_bytes bytea; auth_bytes bytea;
begin
 select id into actor from public.human_agents where auth_user_id=auth.uid();
 if actor is null then raise exception 'Agent required' using errcode='42501'; end if;
 if p_endpoint is null or length(p_endpoint)>2048 or p_endpoint ~ '[[:space:][:cntrl:]]'
 or p_endpoint !~ '^https://[a-z0-9.-]+/[^#]*$' then raise exception 'Invalid push endpoint' using errcode='22023'; end if;
 host := split_part(substring(p_endpoint from 9),'/',1);
 if length(host)>253 or position('.' in host)=0 or host ~ '^[0-9.]+$'
 or host ~ '(^|[.])(localhost|local|internal|lan|home|test|invalid|example|onion)$'
 or host !~ '[.][a-z]{2,}$' then raise exception 'Invalid push endpoint' using errcode='22023'; end if;
 foreach label in array string_to_array(host,'.') loop
 if length(label) not between 1 and 63 or label !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'
 then raise exception 'Invalid push endpoint' using errcode='22023'; end if;
 end loop;
 if p_p256dh is null or p_p256dh !~ '^[A-Za-z0-9_-]{87}=?$'
 or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{22}(==)?$'
 or p_vapid_key_version is null or p_vapid_key_version !~ '^[A-Za-z0-9_-]{1,64}$'
 then raise exception 'Invalid subscription keys' using errcode='22023'; end if;
 key_bytes := decode(translate(rtrim(p_p256dh,'='),'-_','+/') || '=','base64');
 auth_bytes := decode(translate(rtrim(p_auth,'='),'-_','+/') || '==','base64');
 if octet_length(key_bytes)<>65 or get_byte(key_bytes,0)<>4 or octet_length(auth_bytes)<>16
 then raise exception 'Invalid subscription keys' using errcode='22023'; end if;
 insert into public.agent_web_push_subscriptions(agent_id,endpoint,p256dh,auth,vapid_key_version)
 values(actor,p_endpoint,rtrim(p_p256dh,'='),rtrim(p_auth,'='),p_vapid_key_version)
 on conflict(endpoint) do update set p256dh=excluded.p256dh,auth=excluded.auth,
 vapid_key_version=excluded.vapid_key_version,updated_at=now(),disabled_at=null
 where agent_web_push_subscriptions.agent_id=actor
 returning id into result;
 if result is null then raise exception 'Subscription unavailable' using errcode='42501'; end if;
 return result;
end; $$;
create function public.deactivate_agent_web_push(p_subscription_id uuid)
returns void language plpgsql security definer set search_path='' as $$
declare actor uuid;
begin
 select id into actor from public.human_agents where auth_user_id=auth.uid();
 if actor is null then raise exception 'Agent required' using errcode='42501'; end if;
 update public.agent_web_push_subscriptions set disabled_at=coalesce(disabled_at,now()),updated_at=now()
 where id=p_subscription_id and agent_id=actor;
 -- Idempotent, without revealing whether another agent owns the identifier.
end; $$;
revoke all on function public.register_agent_web_push(text,text,text,text),public.deactivate_agent_web_push(uuid) from public,anon,authenticated;
grant execute on function public.register_agent_web_push(text,text,text,text),public.deactivate_agent_web_push(uuid) to authenticated;
-- Future delivery MUST revalidate destinations: DNS/public IP checks including
-- IPv4-mapped IPv6, block private/link-local/reserved networks, pin validated DNS
-- or use an egress-controlled transport, disable redirects, bound time/size.
-- DNS-shaped registration URLs alone cannot prevent DNS rebinding/SSRF.
-- Key version is a label, not permission to select arbitrary server credentials.
-- Future sender must resolve it against its own configured key registry.
commit;
