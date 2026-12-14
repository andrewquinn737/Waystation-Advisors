-- Client bio + FAQ (shown to reps as "About the client"), and the dial differentiator fields.
alter table public.clients add column if not exists bio text;
alter table public.clients add column if not exists faq text;

-- Written by another process; added here only if it is not there yet.
alter table public.dials add column if not exists differentiator text;
alter table public.dials add column if not exists differentiator_evidence jsonb;

-- Reps cannot read clients rows they did not create (clients_select_own), so the bio and FAQ of a list's buyer come through
-- this function. It only answers for a list the caller can already see (same rule as dial_lists_select_own).
create or replace function public.list_buyer_about(p_list_id uuid)
returns table (bio text, faq text)
language sql
stable
security definer
set search_path = public
as $$
  select c.bio, c.faq
  from public.dial_lists dl
  join public.clients c on c.id = dl.buyer_id and c.client_type = 'buyer'
  where dl.id = p_list_id
    and dl.deleted_at is null
    and (dl.created_by = auth.uid() or public.is_admin() or public.is_team_lead_of(dl.created_by));
$$;
revoke all on function public.list_buyer_about(uuid) from public, anon;
grant execute on function public.list_buyer_about(uuid) to authenticated;
