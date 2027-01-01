-- Who may approve documents. Append only: each row is one change, so the rows
-- are the setting and its history. Additions to the position list are recorded
-- in the same history.
create table public.document_approver_revisions (
  seq integer primary key,
  entry jsonb not null
);
alter table public.document_approver_revisions enable row level security;
revoke all on public.document_approver_revisions from public, anon, authenticated, service_role;
grant select, insert on public.document_approver_revisions to service_role;

-- Stores a new position together with its history row. False means that someone
-- else changed the settings first and nothing was stored.
create function public.add_company_position(
  p_seq integer, p_entry jsonb, p_id uuid, p_code text, p_label text
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  insert into public.document_approver_revisions (seq, entry) values (p_seq, p_entry)
  on conflict (seq) do nothing;
  if not found then return false; end if;
  insert into public.company_positions (id, code, label, status, sort_order)
  values (p_id, p_code, p_label, 'active',
    (select coalesce(max(sort_order), 0) + 10 from public.company_positions));
  return true;
end
$$;
revoke all on function public.add_company_position(integer, jsonb, uuid, text, text) from public, anon, authenticated;
grant execute on function public.add_company_position(integer, jsonb, uuid, text, text) to service_role;
grant select, insert on public.company_positions to service_role;
