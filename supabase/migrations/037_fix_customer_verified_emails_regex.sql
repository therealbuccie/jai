begin;

-- Correct email check constraint on customer_verified_emails:
-- Replace double-escaped '\\.' with standard POSIX ERE escaped dot '\.'
-- so standard email addresses without a literal backslash are accepted,
-- while explicitly rejecting any literal backslashes.
alter table public.customer_verified_emails
  drop constraint if exists customer_verified_emails_email_check;

alter table public.customer_verified_emails
  add constraint customer_verified_emails_email_check
  check (
    email = lower(btrim(email))
    and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    and position('\' in email) = 0
    and length(email) between 3 and 254
  );

-- Correct from_email check constraint on app_email_senders:
-- Replace double-escaped '\\.' with standard POSIX ERE escaped dot '\.'
alter table public.app_email_senders
  drop constraint if exists app_email_senders_from_email_check;

alter table public.app_email_senders
  add constraint app_email_senders_from_email_check
  check (
    from_email = lower(btrim(from_email))
    and from_email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    and position('\' in from_email) = 0
    and length(from_email) between 3 and 254
  );

commit;
