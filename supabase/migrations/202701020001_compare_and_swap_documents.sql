-- Approving, pulling back or closing a monthly set changes several documents. They are
-- stored together or not at all: one document that changed in between undoes the rest.
create or replace function public.compare_and_swap_documents(p_changes jsonb)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_change jsonb;
begin
  if jsonb_typeof(p_changes) is distinct from 'array' or jsonb_array_length(p_changes) = 0 then
    raise exception 'DOCUMENT_CHANGES_REQUIRED';
  end if;
  begin
    -- The same order for every caller, so two of them never wait for each other.
    for v_change in select value from jsonb_array_elements(p_changes) order by value->>'source_key' loop
      if coalesce(v_change->>'expected_source_hash', '') = ''
        or not public.compare_and_swap_document(v_change->>'source_key', v_change->>'expected_source_hash', v_change->'record')
        or not public.commit_document_file_manifest(v_change->>'source_key', v_change->'record'->>'source_hash', v_change->'files') then
        raise exception using errcode = 'SHCAS', message = 'DOCUMENT_WRITE_CONFLICT';
      end if;
    end loop;
  exception when sqlstate 'SHCAS' then
    return false;
  end;
  return true;
end;
$$;

revoke all on function public.compare_and_swap_documents(jsonb) from public, anon, authenticated;
grant execute on function public.compare_and_swap_documents(jsonb) to service_role;
