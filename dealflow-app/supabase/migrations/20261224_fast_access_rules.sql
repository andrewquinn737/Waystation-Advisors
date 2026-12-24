-- Faster access rules. The old rules asked "am I a team lead of this row's owner?" once per row, over whole tables, which is what
-- slowed the Calls page and Inbox when many people were on at once. The same question is now answered once per request:
-- led_user_ids() returns exactly the people is_team_lead_of() says yes to. Who can see what does not change
-- (checked by comparing the visible rows of every account before and after). Re-runnable.
create or replace function public.led_user_ids() returns uuid[]
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select coalesce(array_agg(them.id), '{}')
  from profiles me
  join profiles them on them.team_id = any (public.my_team_ids(me.id)) and them.role in ('intern', 'independent_lead')
  where me.id = auth.uid() and me.role = 'team_lead';
$$;
revoke all on function public.led_user_ids() from public, anon;
grant execute on function public.led_user_ids() to authenticated, service_role;

create index if not exists calls_list_id_idx on public.calls (list_id) where list_id is not null;

alter policy call_emails_select on public.call_emails using (((caller_id = (select auth.uid())) OR (select public.is_admin()) OR (caller_id = any ((select public.led_user_ids())::uuid[])) OR (EXISTS ( SELECT 1 FROM dials d WHERE ((d.id = call_emails.dial_id) AND (d.created_by = (select auth.uid())))))));

alter policy tasks_select on public.callback_tasks using (((assigned_to = (select auth.uid())) OR (claimed_by = (select auth.uid())) OR (select public.is_admin()) OR (assigned_to = any ((select public.led_user_ids())::uuid[]))));

alter policy calls_select on public.calls using (((user_id = (select auth.uid())) OR (select public.is_admin()) OR (user_id = any ((select public.led_user_ids())::uuid[]))));

alter policy client_events_select_own on public.client_events using ((EXISTS ( SELECT 1 FROM clients c WHERE ((c.id = client_events.client_id) AND ((c.created_by = (select auth.uid())) OR (select public.is_admin()) OR (c.created_by = any ((select public.led_user_ids())::uuid[])))))));

alter policy clients_select_own on public.clients using (((created_by = (select auth.uid())) OR (select public.is_admin()) OR (created_by = any ((select public.led_user_ids())::uuid[]))));

alter policy dial_lists_select_own on public.dial_lists using ((((deleted_at IS NULL) AND ((created_by = (select auth.uid())) OR (select public.is_admin()) OR (created_by = any ((select public.led_user_ids())::uuid[])))) OR ((deleted_at IS NOT NULL) AND (select public.is_admin()))));

alter policy dials_select_own on public.dials using (((created_by = (select auth.uid())) OR (select public.is_admin()) OR (created_by = any ((select public.led_user_ids())::uuid[]))));

alter policy email_accounts_select on public.email_accounts using (((owner_id = (select auth.uid())) OR (select public.is_admin()) OR (owner_id = any ((select public.led_user_ids())::uuid[])) OR (EXISTS ( SELECT 1 FROM (profiles me JOIN profiles tl ON ((tl.id = email_accounts.owner_id))) WHERE ((me.id = (select auth.uid())) AND (me.role = 'intern'::text) AND (tl.role = 'team_lead'::text) AND (me.team_id = ANY (my_team_ids(tl.id))))))));

alter policy email_messages_select on public.email_messages using (((EXISTS ( SELECT 1 FROM email_accounts ea WHERE ((ea.id = email_messages.account_id) AND ((ea.owner_id = (select auth.uid())) OR (select public.is_admin()) OR (ea.owner_id = any ((select public.led_user_ids())::uuid[])))))) OR (EXISTS ( SELECT 1 FROM clients c WHERE ((c.id = email_messages.client_id) AND ((c.created_by = (select auth.uid())) OR (c.created_by = any ((select public.led_user_ids())::uuid[]))))))));

alter policy scheduled_emails_select on public.scheduled_emails using (((created_by = (select auth.uid())) OR (select public.is_admin()) OR (created_by = any ((select public.led_user_ids())::uuid[]))));

alter policy sequence_tasks_select on public.sequence_tasks using (((owner_id = (select auth.uid())) OR (select public.is_admin()) OR (owner_id = any ((select public.led_user_ids())::uuid[]))));
