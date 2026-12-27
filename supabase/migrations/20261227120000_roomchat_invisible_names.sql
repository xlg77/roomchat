-- Reject names made of (or disguised with) invisible characters.
create or replace function roomchat_private.strip_invisible(p_text text)
returns text language sql immutable set search_path = '' as $f$
  select case
    when regexp_replace(t, U&'[\200C\200D\FE0E\FE0F[:space:]]', '', 'g') = '' then ''
    else t
  end
  from (select regexp_replace(coalesce(p_text, ''),
    U&'[\00AD\034F\061C\115F\1160\17B4\17B5\180B-\180F\200B\200E\200F\202A-\202E\2060-\206F\2800\3164\FEFF\FFA0]',
    '', 'g') as t) s
$f$;

-- Patch the existing functions in place so the rest of their logic stays as deployed.
do $do$
declare
  r record;
  v_def text;
  v_new text;
begin
  for r in
    select p.oid, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'roomchat_private' and p.proname = 'allocate_nickname')
       or (n.nspname = 'public' and p.proname in ('roomchat_create_room', 'roomchat_set_my_display_nickname'))
  loop
    v_def := pg_get_functiondef(r.oid);
    if position('strip_invisible' in v_def) > 0 then continue; end if;
    v_new := replace(v_def, 'coalesce(p_requested, '''')', 'roomchat_private.strip_invisible(p_requested)');
    v_new := replace(v_new, 'coalesce(p_name, '''')', 'roomchat_private.strip_invisible(p_name)');
    v_new := replace(v_new, 'coalesce(p_nickname, '''')', 'roomchat_private.strip_invisible(p_nickname)');
    if v_new = v_def then raise exception 'could not patch %', r.proname; end if;
    execute v_new;
  end loop;
end
$do$;
