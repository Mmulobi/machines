begin;

create table if not exists public.accord_workbook_feeds (
  feed text primary key check (feed in ('sales', 'catalog')),
  source jsonb not null check (
    jsonb_typeof(source) = 'object'
    and source ?& array['rows', 'issues', 'files', 'kind']
    and jsonb_typeof(source->'rows') = 'array'
    and jsonb_typeof(source->'issues') = 'array'
    and jsonb_typeof(source->'files') = 'array'
  ),
  revision uuid not null default gen_random_uuid()
);

alter table public.accord_workbook_feeds enable row level security;
revoke all on public.accord_workbook_feeds from public, anon, authenticated;
grant select, insert, update on public.accord_workbook_feeds to service_role;

create or replace function public.accord_touch_workbook_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.revision := pg_catalog.gen_random_uuid();
  return new;
end;
$$;

create or replace trigger accord_touch_workbook_revision
before insert or update on public.accord_workbook_feeds
for each row execute function public.accord_touch_workbook_revision();

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'accord_workbook_feeds'
  ) then
    alter publication supabase_realtime add table public.accord_workbook_feeds;
  end if;
end;
$$;

commit;
