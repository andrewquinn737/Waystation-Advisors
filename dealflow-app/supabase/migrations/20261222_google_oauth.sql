-- Google Workspace sign-in for mailboxes (service account with domain-wide delegation; key in the GOOGLE_SA_JSON secret).
-- Widens auth_method and, for Google rows, pins the servers and username so a token can only be used for the row's own mailbox.
alter table public.email_accounts drop constraint if exists email_accounts_auth_method_chk;
alter table public.email_accounts add constraint email_accounts_auth_method_chk
  check (auth_method in ('password','ms_oauth','google_oauth'));

alter table public.email_accounts drop constraint if exists email_accounts_google_oauth_chk;
alter table public.email_accounts add constraint email_accounts_google_oauth_chk check (
  auth_method <> 'google_oauth'
  or (lower(imap_host) = 'imap.gmail.com' and lower(smtp_host) = 'smtp.gmail.com' and lower(username) = lower(email_address))
);
