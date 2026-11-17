-- SBAR upload reference numbers (OPS-MM-NNNN) and the stamped file's upload date.
alter table public.sbar
  add column if not exists reference_no text,
  add column if not exists file_uploaded_at timestamptz;

create unique index if not exists sbar_reference_no_unique
  on public.sbar (reference_no)
  where reference_no is not null;

-- Keep a separate counter for each month. Counters continue across years so
-- the month-only reference format remains unique over the life of the system.
create table if not exists public.sbar_reference_counters (
  month smallint primary key check (month between 1 and 12),
  last_count integer not null default 0 check (last_count >= 0)
);

alter table public.sbar_reference_counters enable row level security;

create or replace function public.next_sbar_reference(p_month smallint)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  next_count integer;
begin
  if p_month is null or p_month < 1 or p_month > 12 then
    raise exception 'Month must be between 1 and 12';
  end if;

  insert into public.sbar_reference_counters (month, last_count)
  values (p_month, 1)
  on conflict (month) do update
    set last_count = public.sbar_reference_counters.last_count + 1
  returning last_count into next_count;

  return 'OPS-' || lpad(p_month::text, 2, '0') || '-' || lpad(next_count::text, 4, '0');
end;
$$;

revoke all on function public.next_sbar_reference(smallint) from public;
grant execute on function public.next_sbar_reference(smallint) to authenticated;
