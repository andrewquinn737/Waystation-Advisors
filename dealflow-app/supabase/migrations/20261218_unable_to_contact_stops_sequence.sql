-- A dial marked "Unable to contact" (wrong / dead number, or the call could not connect) leaves the call sequence for good:
-- it must not be called a second time. Adds unable_to_contact to the statuses that stop an active sequence.
create or replace function public.dials_seq_on_status() returns trigger
language plpgsql security definer set search_path to 'public' as $function$
begin
  if new.seq_state = 'active' and new.contact_status is distinct from old.contact_status
     and new.contact_status in ('not_interested','callback_interested','intro_call_scheduled','unable_to_contact') then
    perform seq_stop(new.id, 'completed', 'Call outcome: ' || new.contact_status, true);
  end if;
  return new;
end $function$;

-- Dials already marked Unable to contact that are still in a sequence: take them out and cancel their open call tasks.
do $$
declare r record;
begin
  for r in select id from dials where contact_status = 'unable_to_contact' and seq_state in ('active','awaiting_copy') loop
    perform seq_stop(r.id, 'completed', 'Call outcome: unable_to_contact', true);
  end loop;
end $$;
