-- An intro booked from a list links the new seller to that list's buyer. Lists are often assigned to an intern with a buyer
-- owned by another team (e.g. Ty's Bronx lists -> Alex Shimoff, owned by Jonah), which the Round 6 guard rejected with
-- "That buyer is not on your team." Also allow a buyer that is on a live list the caller owns or team-leads.
create or replace function public.clients_ref_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if coalesce(auth.role(), '') not in ('authenticated', 'anon') or auth.uid() is null then return new; end if;
  if new.intended_buyer_id is not null and (tg_op = 'INSERT' or new.intended_buyer_id is distinct from old.intended_buyer_id)
     and not public.client_in_my_scope(new.intended_buyer_id)
     and not exists (select 1 from dial_lists l where l.buyer_id = new.intended_buyer_id and l.deleted_at is null
                       and (l.created_by = auth.uid() or is_team_lead_of(l.created_by))) then
    raise exception 'That buyer is not on your team.';
  end if;
  if new.source_list_id is not null and (tg_op = 'INSERT' or new.source_list_id is distinct from old.source_list_id)
     and not exists (select 1 from dial_lists l where l.id = new.source_list_id and (l.created_by = auth.uid() or is_admin() or is_team_lead_of(l.created_by))) then
    raise exception 'That list is not yours.';
  end if;
  if new.source_dial_id is not null and (tg_op = 'INSERT' or new.source_dial_id is distinct from old.source_dial_id)
     and not exists (select 1 from dials d where d.id = new.source_dial_id and (d.created_by = auth.uid() or is_admin() or is_team_lead_of(d.created_by))) then
    raise exception 'That company is not yours.';
  end if;
  return new;
end $$;
revoke all on function public.clients_ref_guard() from public, anon, authenticated;
