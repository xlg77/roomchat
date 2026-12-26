-- 2026-12-26 배포 DB에서 내려받은 참고용 사본. 마이그레이션이 아니므로 그대로 실행하지 마세요.
-- 루트 SQL에 없거나 내용이 달랐던 테이블·함수·트리거입니다. 권한(grant)과 정책은 일부만 담겨 있습니다.

create table if not exists chat_image_cleanup_queue (
  id bigint generated always as identity not null,
  bucket text not null default 'chat-images'::text,
  object_path text not null,
  queued_at timestamp with time zone not null default now(),
  constraint chat_image_cleanup_queue_pkey PRIMARY KEY (id),
  constraint chat_image_cleanup_queue_bucket_object_path_key UNIQUE (bucket, object_path)
);
alter table chat_image_cleanup_queue enable row level security;

create table if not exists roomchat_ai_conversations (
  id uuid not null default gen_random_uuid(),
  user_id uuid,
  guest_session_id uuid,
  guest_token_sha256 text,
  title text not null default '새 AI 대화'::text,
  messages jsonb not null default '[]'::jsonb,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint roomchat_ai_conversations_messages_check CHECK ((jsonb_typeof(messages) = 'array'::text)),
  constraint roomchat_ai_conversations_owner_check CHECK ((((user_id IS NOT NULL) AND (guest_session_id IS NULL) AND (guest_token_sha256 IS NULL)) OR ((user_id IS NULL) AND (guest_session_id IS NOT NULL) AND (guest_token_sha256 ~ '^[0-9a-f]{64}$'::text)))),
  constraint roomchat_ai_conversations_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 80))),
  constraint roomchat_ai_conversations_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE,
  constraint roomchat_ai_conversations_pkey PRIMARY KEY (id)
);
alter table roomchat_ai_conversations enable row level security;

create table if not exists roomchat_private.admin_recovery_codes (
  user_id uuid not null,
  code_sha256 text not null,
  expires_at timestamp with time zone not null,
  used_at timestamp with time zone,
  created_at timestamp with time zone not null default now(),
  constraint admin_recovery_codes_code_sha256_check CHECK ((code_sha256 ~ '^[0-9a-f]{64}$'::text)),
  constraint admin_recovery_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE,
  constraint admin_recovery_codes_pkey PRIMARY KEY (user_id)
);
alter table roomchat_private.admin_recovery_codes enable row level security;

create table if not exists roomchat_usage_sessions (
  session_id uuid not null,
  total_seconds bigint not null default 0,
  last_seen_at timestamp with time zone not null default now(),
  constraint roomchat_usage_sessions_total_seconds_check CHECK ((total_seconds >= 0)),
  constraint roomchat_usage_sessions_pkey PRIMARY KEY (session_id)
);
alter table roomchat_usage_sessions enable row level security;

CREATE OR REPLACE FUNCTION roomchat_private.ensure_managed_auth_profile(p_user_id uuid)
 RETURNS TABLE(nickname text, is_verified boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_app_meta jsonb;
  v_user_meta jsonb;
  v_name text;
  v_login_name text;
  v_claim_code text;
  v_expected_invite text;
  v_matched_invite text;
  v_effective text;
  v_profile_nickname text;
  v_profile_verified boolean;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION '계정 ID를 확인할 수 없습니다.'; END IF;
  SELECT u.raw_app_meta_data, u.raw_user_meta_data INTO v_app_meta, v_user_meta
    FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '계정을 찾을 수 없습니다.'; END IF;
  IF coalesce(v_app_meta ->> 'roomchat_managed', 'false') <> 'true' THEN
    RAISE EXCEPTION 'roomchat에서 만든 계정이 아닙니다.';
  END IF;
  SELECT p.nickname, p.is_verified INTO v_profile_nickname, v_profile_verified
    FROM public.roomchat_profiles p WHERE p.id = p_user_id;
  IF FOUND THEN RETURN QUERY SELECT v_profile_nickname, v_profile_verified; RETURN; END IF;

  v_name := normalize(regexp_replace(btrim(coalesce(v_user_meta ->> 'nickname', '')), '[[:space:]]+', ' ', 'g'), NFC);
  v_login_name := normalize(regexp_replace(btrim(coalesce(v_user_meta ->> 'login_nickname', v_name)), '[[:space:]]+', ' ', 'g'), NFC);
  IF char_length(v_name) < 1 OR char_length(v_name) > 24 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION '닉네임은 1~24자로 입력해 주세요.';
  END IF;
  IF char_length(v_login_name) < 1 OR char_length(v_login_name) > 20 OR v_login_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION '진짜 닉네임은 1~20자로 입력해 주세요.';
  END IF;

  IF v_name IN ('천사', '크리스탈', '[인증됨] 천사', '[인증됨] 크리스탈') THEN
    v_claim_code := coalesce(v_user_meta ->> 'admin_claim_code', '');
    v_expected_invite := CASE WHEN v_name IN ('천사', '[인증됨] 천사') THEN '[인증됨] 천사' ELSE '[인증됨] 크리스탈' END;
    v_effective := CASE WHEN v_name IN ('천사', '[인증됨] 천사') THEN '천사' ELSE '크리스탈' END;
    SELECT i.nickname INTO v_matched_invite FROM roomchat_private.admin_invites i
      WHERE i.nickname = v_expected_invite AND i.claimed_by IS NULL
        AND i.code_sha256 = encode(extensions.digest(v_claim_code, 'sha256'), 'hex') FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION '이 관리자 계정은 올바른 1회용 초대 링크가 필요합니다.'; END IF;
    PERFORM pg_advisory_xact_lock(hashtext(lower(v_effective)));
    IF EXISTS (SELECT 1 FROM public.roomchat_profiles p WHERE p.nickname_key = lower(v_effective))
       OR EXISTS (SELECT 1 FROM roomchat_private.guest_sessions g WHERE g.nickname_key = lower(v_effective) AND g.expires_at > now()) THEN
      v_effective := roomchat_private.allocate_nickname('크리스탈 시청자', NULL, NULL);
    END IF;
    INSERT INTO public.roomchat_profiles(id, nickname, login_nickname, is_verified)
      VALUES (p_user_id, v_effective, v_login_name, true);
    INSERT INTO roomchat_private.member_roles(user_id, role) VALUES (p_user_id, 'admin');
    UPDATE roomchat_private.admin_invites AS invite SET claimed_by = p_user_id, claimed_at = now()
      WHERE invite.nickname = v_expected_invite AND invite.claimed_by IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION '관리자 초대 링크가 이미 사용되었습니다.'; END IF;
    UPDATE auth.users SET raw_user_meta_data =
      (jsonb_set(jsonb_set(coalesce(raw_user_meta_data, '{}'::jsonb), '{nickname}', to_jsonb(v_effective), true),
      '{login_nickname}', to_jsonb(v_login_name), true) - 'admin_claim_code')
      WHERE id = p_user_id;
    RETURN QUERY SELECT v_effective, true; RETURN;
  END IF;

  IF position('인증됨' IN v_name) > 0 THEN
    RAISE EXCEPTION '인증됨 배지는 지정된 두 관리자 계정에만 표시됩니다.';
  END IF;
  v_effective := roomchat_private.allocate_nickname(v_name, NULL, NULL);
  INSERT INTO public.roomchat_profiles(id, nickname, login_nickname, is_verified)
    VALUES (p_user_id, v_effective, v_login_name, false);
  UPDATE auth.users SET raw_user_meta_data = jsonb_set(
    jsonb_set(coalesce(raw_user_meta_data, '{}'::jsonb), '{nickname}', to_jsonb(v_effective), true),
    '{login_nickname}', to_jsonb(v_login_name), true
  ) WHERE id = p_user_id;
  RETURN QUERY SELECT v_effective, false;
END
$function$
;
-- execute: anon=false, authenticated=false

CREATE OR REPLACE FUNCTION public.roomchat_ai_room_access(p_room_id uuid, p_user_id uuid, p_guest_session_id uuid)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    exists (
      select 1 from public.rooms r
      where r.id = p_room_id
        and not (r.is_featured and r.name = '설명 방')
    )
    and not roomchat_private.is_kicked_now(p_room_id, p_user_id, p_guest_session_id)
    and not roomchat_private.is_muted_now(p_room_id, p_user_id, p_guest_session_id);
$function$
;
-- execute: anon=false, authenticated=false

CREATE OR REPLACE FUNCTION public.roomchat_consume_rate_limit(p_key_hash text, p_bucket text, p_limit integer, p_window_seconds integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_allowed boolean;
begin
  if p_key_hash !~ '^[0-9a-f]{64}$'
     or p_bucket not in ('register', 'login', 'recovery', 'password_change', 'ai_chat')
     or p_limit < 1
     or p_window_seconds < 1 then
    return false;
  end if;

  insert into roomchat_private.auth_rate_limits(key_hash, bucket, window_started, hit_count)
    values (p_key_hash, p_bucket, now(), 1)
  on conflict (key_hash, bucket) do update set
    window_started = case
      when roomchat_private.auth_rate_limits.window_started + make_interval(secs => p_window_seconds) <= now()
      then now() else roomchat_private.auth_rate_limits.window_started end,
    hit_count = case
      when roomchat_private.auth_rate_limits.window_started + make_interval(secs => p_window_seconds) <= now()
      then 1 else roomchat_private.auth_rate_limits.hit_count + 1 end
  returning hit_count <= p_limit into v_allowed;

  delete from roomchat_private.auth_rate_limits
  where window_started < now() - interval '1 day';

  return v_allowed;
end
$function$
;
-- execute: anon=false, authenticated=false

CREATE OR REPLACE FUNCTION public.roomchat_create_room(p_name text, p_guest_session_id uuid, p_guest_token text, p_owner_token text, p_parent_room_id uuid DEFAULT NULL::uuid)
 RETURNS rooms
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_name text := normalize(regexp_replace(btrim(coalesce(p_name, '')), '[[:space:]]+', ' ', 'g'), NFC);
  v_room public.rooms%ROWTYPE;
  v_guest_hash text;
BEGIN
  IF char_length(v_name) < 2 OR char_length(v_name) > 32 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION '방 이름은 2~32자로 입력해 주세요.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.rooms r WHERE lower(r.name) = lower(v_name)) THEN
    RAISE EXCEPTION '같은 이름의 방이 이미 있어요.';
  END IF;

  IF p_parent_room_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.rooms parent
      WHERE parent.id = p_parent_room_id
        AND parent.parent_id IS NULL
    ) THEN
      RAISE EXCEPTION '하위 방은 상위 채널 안에서만 만들 수 있어요. 하위 방 안에 또 다른 방은 만들 수 없습니다.';
    END IF;
  END IF;

  IF auth.uid() IS NULL THEN
    IF p_guest_session_id IS NULL OR char_length(coalesce(p_owner_token, '')) < 32 THEN
      RAISE EXCEPTION '게스트 방장 정보를 확인할 수 없습니다.';
    END IF;
    SELECT token_sha256 INTO v_guest_hash FROM roomchat_private.guest_sessions
      WHERE session_id = p_guest_session_id
        AND token_sha256 = encode(extensions.digest(coalesce(p_guest_token, ''), 'sha256'), 'hex')
        AND expires_at > now();
    IF v_guest_hash IS NULL THEN RAISE EXCEPTION '게스트 세션이 만료되었습니다.'; END IF;
  END IF;

  INSERT INTO public.rooms(name, created_by, is_featured, parent_id)
    VALUES (v_name, auth.uid(), false, p_parent_room_id)
    RETURNING * INTO v_room;

  IF auth.uid() IS NULL THEN
    INSERT INTO roomchat_private.room_owners(room_id, owner_session_id, owner_token_sha256)
      VALUES (v_room.id, p_guest_session_id, encode(extensions.digest(p_owner_token, 'sha256'), 'hex'));
  END IF;
  RETURN v_room;
END
$function$
;
-- execute: anon=true, authenticated=true

CREATE OR REPLACE FUNCTION public.roomchat_create_room(p_name text, p_guest_session_id uuid, p_guest_token text, p_owner_token text, p_parent_room_id uuid DEFAULT NULL::uuid, p_unlimited_messages boolean DEFAULT false)
 RETURNS rooms
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_name text := normalize(regexp_replace(btrim(coalesce(p_name, '')), '[[:space:]]+', ' ', 'g'), NFC);
  v_room public.rooms%ROWTYPE;
  v_guest_hash text;
  v_unlimited boolean := coalesce(p_unlimited_messages, false);
BEGIN
  IF char_length(v_name) < 2 OR char_length(v_name) > 32 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION '방 이름은 2~32자로 입력해 주세요.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.rooms r WHERE lower(r.name) = lower(v_name)) THEN
    RAISE EXCEPTION '같은 이름의 방이 이미 있어요.';
  END IF;
  IF p_parent_room_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rooms parent WHERE parent.id = p_parent_room_id AND parent.parent_id IS NULL
  ) THEN
    RAISE EXCEPTION '하위 방은 상위 채널 안에서만 만들 수 있어요. 하위 방 안에 또 다른 방은 만들 수 없습니다.';
  END IF;
  IF auth.uid() IS NULL THEN
    IF p_guest_session_id IS NULL OR char_length(coalesce(p_owner_token, '')) < 32 THEN
      RAISE EXCEPTION '게스트 방장 정보를 확인할 수 없습니다.';
    END IF;
    SELECT token_sha256 INTO v_guest_hash FROM roomchat_private.guest_sessions
      WHERE session_id = p_guest_session_id
        AND token_sha256 = encode(extensions.digest(coalesce(p_guest_token, ''), 'sha256'), 'hex')
        AND expires_at > now();
    IF v_guest_hash IS NULL THEN RAISE EXCEPTION '게스트 세션이 만료되었습니다.'; END IF;
    v_unlimited := false;
  ELSIF NOT roomchat_private.is_admin() THEN
    v_unlimited := false;
  END IF;
  INSERT INTO public.rooms(name, created_by, is_featured, parent_id, unlimited_messages)
    VALUES (v_name, auth.uid(), false, p_parent_room_id, v_unlimited)
    RETURNING * INTO v_room;
  IF auth.uid() IS NULL THEN
    INSERT INTO roomchat_private.room_owners(room_id, owner_session_id, owner_token_sha256)
      VALUES (v_room.id, p_guest_session_id, encode(extensions.digest(p_owner_token, 'sha256'), 'hex'));
  END IF;
  RETURN v_room;
END
$function$
;
-- execute: anon=true, authenticated=true

CREATE OR REPLACE FUNCTION public.roomchat_keep_latest_30_messages()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.rooms r
    WHERE r.id = NEW.room_id AND r.unlimited_messages = true
  ) THEN
    RETURN NEW;
  END IF;

  DELETE FROM public.messages AS m
  WHERE m.room_id = NEW.room_id
    AND m.id IN (
      SELECT older.id
      FROM public.messages AS older
      WHERE older.room_id = NEW.room_id
      ORDER BY older.created_at DESC, older.id DESC
      OFFSET 30
    );
  RETURN NEW;
END;
$function$
;
-- execute: anon=false, authenticated=false

CREATE OR REPLACE FUNCTION public.roomchat_kick_member(p_room_id uuid, p_user_id uuid DEFAULT NULL::uuid, p_guest_session_id uuid DEFAULT NULL::uuid, p_owner_token text DEFAULT NULL::text, p_minutes integer DEFAULT 1440)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_creator uuid;
  v_is_owner boolean := false;
  v_is_admin boolean := roomchat_private.is_admin();
  v_owner_session uuid;
  v_until timestamptz;
BEGIN
  IF (p_user_id IS NULL) = (p_guest_session_id IS NULL) THEN
    RAISE EXCEPTION '추방 대상 한 명을 선택해 주세요.';
  END IF;
  IF p_minutes IS NULL OR p_minutes NOT IN (1, 5, 10, 30, 60, 180, 360, 720, 1440) THEN
    RAISE EXCEPTION '추방 시간은 1분, 5분, 10분, 30분, 1시간, 3시간, 6시간, 12시간, 하루 중에서 선택해 주세요.';
  END IF;
  SELECT created_by INTO v_creator FROM public.rooms WHERE id = p_room_id;
  IF NOT FOUND THEN RAISE EXCEPTION '방을 찾을 수 없습니다.'; END IF;
  IF auth.uid() IS NOT NULL AND v_creator = auth.uid() THEN v_is_owner := true; END IF;
  IF char_length(coalesce(p_owner_token, '')) >= 32 THEN
    SELECT owner_session_id INTO v_owner_session FROM roomchat_private.room_owners
      WHERE room_id = p_room_id
        AND owner_token_sha256 = encode(extensions.digest(p_owner_token, 'sha256'), 'hex');
    v_is_owner := FOUND;
  END IF;
  IF NOT v_is_admin AND NOT v_is_owner THEN RAISE EXCEPTION '이 방의 운영자만 참여자를 추방할 수 있습니다.'; END IF;
  IF (auth.uid() IS NOT NULL AND p_user_id = auth.uid())
     OR (auth.uid() IS NULL AND v_is_owner AND p_guest_session_id = v_owner_session) THEN
    RAISE EXCEPTION '방장은 자기 자신을 추방할 수 없습니다.';
  END IF;
  IF p_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM roomchat_private.member_roles WHERE user_id = p_user_id AND role = 'admin') THEN
    RAISE EXCEPTION '인증된 관리자는 추방할 수 없습니다.';
  END IF;
  v_until := now() + make_interval(mins => p_minutes);
  IF p_user_id IS NOT NULL THEN
    INSERT INTO roomchat_private.room_kicks(room_id, user_id, kicked_by, expires_at)
      VALUES (p_room_id, p_user_id, auth.uid(), v_until)
    ON CONFLICT (room_id, user_id) WHERE user_id IS NOT NULL
      DO UPDATE SET expires_at = excluded.expires_at, kicked_by = excluded.kicked_by, created_at = now();
  ELSE
    INSERT INTO roomchat_private.room_kicks(room_id, guest_session_id, kicked_by, expires_at)
      VALUES (p_room_id, p_guest_session_id, auth.uid(), v_until)
    ON CONFLICT (room_id, guest_session_id) WHERE guest_session_id IS NOT NULL
      DO UPDATE SET expires_at = excluded.expires_at, kicked_by = excluded.kicked_by, created_at = now();
  END IF;
  DELETE FROM roomchat_private.active_members
    WHERE room_id = p_room_id AND ((p_user_id IS NOT NULL AND user_id = p_user_id)
      OR (p_guest_session_id IS NOT NULL AND guest_session_id = p_guest_session_id));
  RETURN true;
END
$function$
;
-- execute: anon=true, authenticated=true

CREATE OR REPLACE FUNCTION public.roomchat_queue_deleted_message_image()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if old.image_path is not null and btrim(old.image_path) <> '' then
    insert into public.chat_image_cleanup_queue(bucket, object_path)
    values ('chat-images', old.image_path)
    on conflict (bucket, object_path) do nothing;
  end if;
  return old;
end
$function$
;
-- execute: anon=false, authenticated=false

CREATE OR REPLACE FUNCTION public.roomchat_record_usage(p_session_id uuid, p_seconds integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_seconds integer;
begin
  if p_session_id is null then
    raise exception 'session id required';
  end if;
  v_seconds := greatest(0, least(coalesce(p_seconds, 0), 45));
  if v_seconds = 0 then
    return;
  end if;
  insert into public.roomchat_usage_sessions(session_id, total_seconds, last_seen_at)
  values (p_session_id, v_seconds, now())
  on conflict (session_id) do update
    set total_seconds = public.roomchat_usage_sessions.total_seconds + excluded.total_seconds,
        last_seen_at = now();
end;
$function$
;
-- execute: anon=true, authenticated=true

CREATE OR REPLACE FUNCTION public.roomchat_report_dm(p_message_id bigint, p_reason text, p_details text DEFAULT ''::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_me uuid := auth.uid();
  v_message public.roomchat_dms%ROWTYPE;
  v_report_id bigint;
  v_reason text := lower(btrim(coalesce(p_reason,'')));
  v_details text := left(btrim(coalesce(p_details,'')),500);
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION '계정 로그인이 필요합니다.'; END IF;
  IF v_reason NOT IN ('spam','harassment','inappropriate','scam','other') THEN RAISE EXCEPTION '신고 사유를 선택해 주세요.'; END IF;
  SELECT * INTO v_message FROM public.roomchat_dms WHERE id=p_message_id AND recipient=v_me;
  IF NOT FOUND THEN RAISE EXCEPTION '받은 DM만 신고할 수 있어요.'; END IF;
  INSERT INTO public.roomchat_dm_reports(reporter,message_id,reason,details)
    VALUES(v_me,p_message_id,v_reason,v_details)
    ON CONFLICT (reporter,message_id) DO NOTHING
    RETURNING id INTO v_report_id;
  IF v_report_id IS NULL THEN RAISE EXCEPTION '이 메시지는 이미 신고했어요.'; END IF;
  RETURN v_report_id;
END
$function$
;
-- execute: anon=false, authenticated=true

CREATE OR REPLACE FUNCTION public.roomchat_set_admin_room_unlimited()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT roomchat_private.is_admin() THEN
    NEW.unlimited_messages := false;
  END IF;
  RETURN NEW;
END;
$function$
;
-- execute: anon=false, authenticated=false

CREATE OR REPLACE FUNCTION public.roomchat_set_my_display_nickname(p_nickname text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_nickname text := btrim(regexp_replace(normalize(coalesce(p_nickname, ''), NFC), '\s+', ' ', 'g'));
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '28000';
  END IF;
  IF char_length(v_nickname) < 1 OR char_length(v_nickname) > 20
     OR v_nickname ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'display nickname must be 1-20 characters' USING ERRCODE = '22023';
  END IF;
  UPDATE public.roomchat_profiles
  SET nickname = v_nickname, updated_at = now()
  WHERE id = auth.uid();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_nickname;
END;
$function$
;
-- execute: anon=false, authenticated=true

CREATE OR REPLACE FUNCTION public.roomchat_total_usage_seconds()
 RETURNS bigint
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select coalesce(sum(total_seconds), 0)::bigint
  from public.roomchat_usage_sessions;
$function$
;
-- execute: anon=true, authenticated=true

CREATE TRIGGER roomchat_limit_messages_per_room AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION roomchat_keep_latest_30_messages();

CREATE TRIGGER roomchat_queue_deleted_message_image AFTER DELETE ON public.messages FOR EACH ROW EXECUTE FUNCTION roomchat_queue_deleted_message_image();

CREATE TRIGGER roomchat_admin_room_unlimited BEFORE INSERT ON public.rooms FOR EACH ROW EXECUTE FUNCTION roomchat_set_admin_room_unlimited();
