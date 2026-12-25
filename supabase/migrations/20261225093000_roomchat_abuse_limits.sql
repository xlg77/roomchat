-- Spam, anonymous-upload and leftover-file limits.

create table if not exists roomchat_private.post_rate_limits (
  key text primary key,
  window_started timestamptz not null default now(),
  hit_count integer not null default 1
);
alter table roomchat_private.post_rate_limits enable row level security;

create or replace function roomchat_private.hit_limit(p_key text, p_limit integer, p_window interval)
returns void language plpgsql security definer set search_path = '' as $function$
declare v_count integer;
begin
  insert into roomchat_private.post_rate_limits as r (key) values (p_key)
  on conflict (key) do update set
    window_started = case when r.window_started + p_window <= now() then now() else r.window_started end,
    hit_count = case when r.window_started + p_window <= now() then 1 else r.hit_count + 1 end
  returning r.hit_count into v_count;
  -- Raising rolls this hit back, so rejected attempts do not extend the window.
  if v_count > p_limit then
    raise exception '너무 빠르게 보내고 있어요. 잠시 후 다시 시도해 주세요.';
  end if;
end
$function$;
revoke all on function roomchat_private.hit_limit(text, integer, interval) from public, anon, authenticated;

-- Applies to browser requests only; service_role (AI replies) and SQL editor are exempt.
create or replace function public.roomchat_limit_posting()
returns trigger language plpgsql security definer set search_path = '' as $function$
declare
  v_ip text := nullif(current_setting('request.headers', true), '')::json ->> 'cf-connecting-ip';
  v_who text;
begin
  if coalesce(auth.role(), '') not in ('anon', 'authenticated') or roomchat_private.is_admin() then
    return new;
  end if;

  if tg_table_name = 'messages' then
    v_who := coalesce(new.user_id::text, new.guest_session_id::text);
    if v_who is not null then
      perform roomchat_private.hit_limit('msg:id:' || v_who, 5, interval '10 seconds');
    end if;
    -- A new guest session does not reset the per-address limit.
    if v_ip is not null then
      perform roomchat_private.hit_limit('msg:ip:' || md5(v_ip), 20, interval '1 minute');
    end if;
  else
    v_who := coalesce(md5(v_ip), auth.uid()::text);
    if v_who is not null then
      perform roomchat_private.hit_limit('room:' || v_who, 3, interval '10 minutes');
    end if;
  end if;
  return new;
end
$function$;
revoke all on function public.roomchat_limit_posting() from public, anon, authenticated;

drop trigger if exists roomchat_rate_limit_messages on public.messages;
create trigger roomchat_rate_limit_messages before insert on public.messages
  for each row execute function public.roomchat_limit_posting();
drop trigger if exists roomchat_rate_limit_rooms on public.rooms;
create trigger roomchat_rate_limit_rooms before insert on public.rooms
  for each row execute function public.roomchat_limit_posting();

-- At most 10 recent uploads per room that are not attached to any message.
create or replace function public.roomchat_chat_upload_allowed(p_room text)
returns boolean language sql volatile security definer set search_path = '' as $function$
  select count(*) < 10
  from storage.objects o
  where o.bucket_id = 'chat-images'
    and o.name like p_room || '/%'
    and o.created_at > now() - interval '1 hour'
    and not exists (select 1 from public.messages m where m.image_path = o.name)
$function$;
revoke all on function public.roomchat_chat_upload_allowed(text) from public;
grant execute on function public.roomchat_chat_upload_allowed(text) to anon, authenticated;

drop policy if exists "roomchat image upload" on storage.objects;
create policy "roomchat image upload" on storage.objects for insert to anon, authenticated
with check (
  bucket_id = 'chat-images'
  and name ~ '^[0-9a-fA-F-]{36}/[A-Za-z0-9_-]{1,128}[.](jpg|png|webp|gif|avif|mp4|webm|mov)$'
  and exists (select 1 from public.rooms r where r.id::text = split_part(objects.name, '/', 1))
  and public.roomchat_chat_upload_allowed(split_part(objects.name, '/', 1))
);

-- Uploads never attached to a message go to the existing cleanup queue after a day.
-- The first run also picks up older leftovers. Deletion is permanent.
create or replace function public.roomchat_queue_orphan_chat_images()
returns void language sql security definer set search_path = '' as $function$
  insert into public.chat_image_cleanup_queue (bucket, object_path)
  select o.bucket_id, o.name
  from storage.objects o
  where o.bucket_id = 'chat-images'
    and o.created_at < now() - interval '1 day'
    and not exists (select 1 from public.messages m where m.image_path = o.name)
  on conflict (bucket, object_path) do nothing
$function$;
revoke all on function public.roomchat_queue_orphan_chat_images() from public, anon, authenticated;

select cron.schedule('roomchat-queue-orphan-images', '17 * * * *',
  'select public.roomchat_queue_orphan_chat_images()');
