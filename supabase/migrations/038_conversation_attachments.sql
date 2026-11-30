begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('conversation-attachments', 'conversation-attachments', true, 52428800, null)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists conversation_attachments_public_select on storage.objects;
create policy conversation_attachments_public_select
on storage.objects
for select
to public
using (bucket_id = 'conversation-attachments');

drop policy if exists conversation_attachments_agent_insert on storage.objects;
create policy conversation_attachments_agent_insert
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'conversation-attachments'
  and exists (
    select 1
    from public.human_agents ha
    where ha.auth_user_id = auth.uid()
  )
);

commit;
