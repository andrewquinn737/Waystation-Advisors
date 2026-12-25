-- The report totals job (every 15 minutes) and the reports page look calls up by date only, but every existing index starts with a person,
-- team or number, so they read the whole index each time. Additive; safe to run while people work.
create index if not exists call_status_changes_changed_at_idx on public.call_status_changes (changed_at);
create index if not exists calls_started_at_idx on public.calls (started_at);
