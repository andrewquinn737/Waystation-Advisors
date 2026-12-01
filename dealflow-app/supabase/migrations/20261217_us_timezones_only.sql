-- Only US time zones drive scheduling; anything else (or unknown) falls back to Mountain.
create or replace function public.is_us_tz(p text) returns boolean language sql immutable as $$
  select p is not null and (
    p in ('America/New_York','America/Chicago','America/Denver','America/Phoenix','America/Los_Angeles',
          'America/Anchorage','America/Juneau','America/Sitka','America/Yakutat','America/Nome','America/Metlakatla',
          'America/Adak','America/Boise','America/Detroit','America/Menominee','Pacific/Honolulu',
          'US/Eastern','US/Central','US/Mountain','US/Pacific','US/Arizona','US/Alaska','US/Hawaii')
    or p like 'America/Indiana/%' or p like 'America/Kentucky/%' or p like 'America/North_Dakota/%')
$$;

create or replace function public.person_tz(p_profile uuid)
 returns text language plpgsql stable security definer set search_path to 'public', 'pg_temp'
as $function$
declare v text;
begin
  if auth.uid() is not null and p_profile is distinct from auth.uid() and not (public.is_admin() or public.is_team_lead_of(p_profile)
       or exists (select 1 from profiles o where o.id = p_profile and o.team_id is not null and o.team_id = any (public.my_team_ids(auth.uid())))) then
    return 'America/Denver';
  end if;
  select timezone into v from profiles where id = p_profile;
  if not public.is_us_tz(btrim(coalesce(v,''))) then return 'America/Denver'; end if;
  return btrim(v);
exception when others then return 'America/Denver';
end $function$;

-- normalize stored values so the UI shows the same zone scheduling uses
create or replace function public.profiles_us_tz() returns trigger language plpgsql as $$
begin
  if not public.is_us_tz(btrim(coalesce(new.timezone,''))) then new.timezone := 'America/Denver'; end if;
  return new;
end $$;
drop trigger if exists profiles_us_tz on public.profiles;
create trigger profiles_us_tz before insert or update of timezone on public.profiles
  for each row execute function public.profiles_us_tz();
update public.profiles set timezone = 'America/Denver' where not public.is_us_tz(btrim(coalesce(timezone,'')));
