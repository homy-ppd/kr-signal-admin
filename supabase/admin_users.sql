-- ============================================================================
-- 초록불 지도 · 회원 관리 + 활동 내역 (관리자 콘솔 [회원] 탭)
-- 상태: ★ 미실행 · 승인 대기 ★  (박대원 님 승인 후 Supabase SQL Editor 에서 실행)
-- ----------------------------------------------------------------------------
-- 실행 순서 (기존 순서 유지):
--   schema.sql → lock_api_signals.sql → (rate_limit_patch.sql) → kr_features.sql
--     → admin_rls.sql → admin_team_and_regions.sql → ★ 이 파일
--   · 여러 번 실행해도 안전(idempotent)합니다.
--   · 이 파일이 추가하는 것
--       1) public.admin_list_users()      — 최고관리자(admin) 전용 가입 회원 목록 RPC
--                                            (uid · 이메일 · 닉네임 · 가입일 · 최근 접속 · 권한 · 활동 건수)
--       2) public.admin_user_activity()   — 최고관리자 전용 특정 회원 활동 상세 RPC
--                                            (수정한 신호 · 남긴 댓글 · 보낸 문의, 최신순)
--       3) public.user_profiles           — (선택) 신규 가입 실시간 알림용 최소 프로필 표
--                                            · 이메일은 저장하지 않습니다 (user_id · nickname · created_at 만)
--                                            · 최고관리자만 SELECT (RLS: is_admin())
--       4) Realtime                       — user_profiles 를 supabase_realtime 에 추가 (idempotent)
--   · ★ realtime.messages 에 대해 `alter table ... enable row level security` 를 절대 실행하지
--     않습니다. (Supabase 가 이미 소유자로 켜 두었고, 다시 켜려 하면 소유권 오류 — 2027-01-01 확인)
--   · 이메일은 admin_list_users() 안에서 auth.users 를 읽어 돌려주기만 하고, 어떤 새 테이블에도
--     복사·저장하지 않습니다. (기존 원칙: 이메일을 표에 저장하지 않음)
--   · 활동 매칭 기준(실제 컬럼):
--       signal_edits.editor_id   (uuid, auth.users.id)   — 보정(수정)한 사람
--       signal_comments.author_id (uuid, auth.users.id)  — 댓글 작성자
--       support_tickets.user_id  (uuid, nullable)        — 문의 작성자 (비로그인 문의는 null → 어느 회원에도 안 붙음)
--   · 두 RPC 모두 security definer 이고 첫 줄에서 public.is_admin() 을 검사합니다.
--     (is_admin() 은 admin_team_and_regions.sql 에서 만든 함수입니다 — 그 파일을 먼저 실행해 두세요.)
--   · anon·public 은 실행 권한 회수, authenticated 만 grant — 다만 함수 안에서 다시 is_admin() 로 막습니다.
--   · 비밀(service_role / sb_secret) 키는 어디에도 넣지 않습니다.
-- ============================================================================

-- ────────────────────────────────────────────────────────────────────────────
-- 1) admin_list_users() — 최고관리자 전용 회원 목록
--    · 반환: user_id · email · nickname · created_at · last_sign_in_at · role · edit_count · comment_count · ticket_count
--    · nickname 우선순위: 가입 시 저장한 user_metadata.nickname → user_metadata.name → 이메일 앞부분 → '이웃'
--    · role: signal_moderators.role ('admin' | 'moderator'), 없으면 'user'
--    · 최신 가입순, 최대 500명
--    · is_admin() 이 아니면 ADMIN_ONLY (SQLSTATE 42501) 예외 — 부관리자·일반 사용자·anon 모두 차단
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.admin_list_users()
returns table (
  user_id          uuid,
  email            text,
  nickname         text,
  created_at       timestamptz,
  last_sign_in_at  timestamptz,
  role             text,
  edit_count       bigint,
  comment_count    bigint,
  ticket_count     bigint
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_admin() then
    raise exception 'ADMIN_ONLY' using errcode = '42501';
  end if;

  return query
  with edit_counts as (
    select e.editor_id as uid, count(*)::bigint as cnt
      from public.signal_edits e
     where e.editor_id is not null
     group by e.editor_id
  ),
  comment_counts as (
    select c.author_id as uid, count(*)::bigint as cnt
      from public.signal_comments c
     where c.author_id is not null
     group by c.author_id
  ),
  ticket_counts as (
    select t.user_id as uid, count(*)::bigint as cnt
      from public.support_tickets t
     where t.user_id is not null
     group by t.user_id
  )
  select u.id as user_id,
         coalesce(u.email::text, '') as email,
         coalesce(
           nullif(btrim(coalesce(u.raw_user_meta_data ->> 'nickname', '')), ''),
           nullif(btrim(coalesce(u.raw_user_meta_data ->> 'name', '')), ''),
           nullif(split_part(coalesce(u.email::text, ''), '@', 1), ''),
           '이웃'
         ) as nickname,
         u.created_at,
         u.last_sign_in_at,
         coalesce(m.role, 'user') as role,
         coalesce(ec.cnt, 0) as edit_count,
         coalesce(cc.cnt, 0) as comment_count,
         coalesce(tc.cnt, 0) as ticket_count
    from auth.users u
    left join public.signal_moderators m on m.user_id = u.id
    left join edit_counts ec on ec.uid = u.id
    left join comment_counts cc on cc.uid = u.id
    left join ticket_counts tc on tc.uid = u.id
   order by u.created_at desc
   limit 500;
end;
$$;

comment on function public.admin_list_users() is
  '최고관리자(admin) 전용 회원 목록 — auth.users + signal_moderators + 활동 건수(보정·댓글·문의). is_admin() 이 아니면 ADMIN_ONLY(42501)';

revoke all on function public.admin_list_users() from public, anon;
grant execute on function public.admin_list_users() to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 2) admin_user_activity(p_user_id uuid) — 특정 회원 활동 상세 (최신순)
--    · 반환(jsonb):
--        { ok, user_id, found, edits: [...], comments: [...], tickets: [...] }
--      - edits    : signal_edits.editor_id = p_user_id, 최신순 최대 50건
--                   { edit_id, signal_id, green_sec, warn_sec, red_sec, phase, note, created_at }
--      - comments : signal_comments.author_id = p_user_id, 최신순 최대 50건
--                   { comment_id, signal_id, body, moderation_status, report_count, created_at }
--      - tickets  : support_tickets.user_id = p_user_id, 최신순 최대 50건
--                   { ticket_no, ticket_type, description, signal_id, region, status, created_at }
--    · p_user_id 가 null 이면 USER_ID_REQUIRED (22023) 예외
--    · is_admin() 이 아니면 ADMIN_ONLY (42501) 예외
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.admin_user_activity(p_user_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid      uuid := p_user_id;
  v_found    boolean := false;
  v_edits    jsonb := '[]'::jsonb;
  v_comments jsonb := '[]'::jsonb;
  v_tickets  jsonb := '[]'::jsonb;
begin
  if not public.is_admin() then
    raise exception 'ADMIN_ONLY' using errcode = '42501';
  end if;

  if v_uid is null then
    raise exception 'USER_ID_REQUIRED' using errcode = '22023';
  end if;

  select exists (select 1 from auth.users u where u.id = v_uid) into v_found;

  select coalesce(jsonb_agg(x.obj order by x.created_at desc, x.ord desc), '[]'::jsonb)
    into v_edits
    from (
      select jsonb_build_object(
               'edit_id',   e.edit_id,
               'signal_id', e.signal_id,
               'green_sec', e.green_sec,
               'warn_sec',  e.warn_sec,
               'red_sec',   e.red_sec,
               'phase',     e.phase,
               'note',      coalesce(e.note, ''),
               'created_at', e.created_at
             ) as obj,
             e.created_at,
             e.edit_id as ord
        from public.signal_edits e
       where e.editor_id = v_uid
       order by e.created_at desc, e.edit_id desc
       limit 50
    ) x;

  select coalesce(jsonb_agg(y.obj order by y.created_at desc, y.ord desc), '[]'::jsonb)
    into v_comments
    from (
      select jsonb_build_object(
               'comment_id',        c.comment_id,
               'signal_id',         c.signal_id,
               'body',              c.body,
               'moderation_status', c.moderation_status,
               'report_count',      c.report_count,
               'created_at',        c.created_at
             ) as obj,
             c.created_at,
             c.comment_id as ord
        from public.signal_comments c
       where c.author_id = v_uid
       order by c.created_at desc, c.comment_id desc
       limit 50
    ) y;

  select coalesce(jsonb_agg(z.obj order by z.created_at desc, z.ord desc), '[]'::jsonb)
    into v_tickets
    from (
      select jsonb_build_object(
               'ticket_no',   t.ticket_no,
               'ticket_type', t.ticket_type,
               'description', t.description,
               'signal_id',   coalesce(t.signal_id, ''),
               'region',      coalesce(t.region, ''),
               'status',      t.status,
               'created_at',  t.created_at
             ) as obj,
             t.created_at,
             t.ticket_no as ord
        from public.support_tickets t
       where t.user_id = v_uid
       order by t.created_at desc, t.ticket_no desc
       limit 50
    ) z;

  return jsonb_build_object(
    'ok', true,
    'user_id', v_uid,
    'found', v_found,
    'edits', v_edits,
    'comments', v_comments,
    'tickets', v_tickets
  );
end;
$$;

comment on function public.admin_user_activity(uuid) is
  '최고관리자(admin) 전용 회원 활동 상세 — 수정한 신호(editor_id)·남긴 댓글(author_id)·보낸 문의(user_id) 최신순 50건씩. is_admin() 이 아니면 ADMIN_ONLY(42501)';

revoke all on function public.admin_user_activity(uuid) from public, anon;
grant execute on function public.admin_user_activity(uuid) to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 3) (선택) user_profiles — 신규 가입 실시간 알림용 최소 프로필
--    · auth.users 에 INSERT 트리거를 달아 신규 가입 시 user_id · nickname · created_at 만 기록합니다.
--      (이메일은 저장하지 않음 · 최고관리자만 SELECT)
--    · auth.users 는 Supabase Auth 소유라 SQL Editor 역할이 소유자가 아니면 트리거 생성이
--      거부될 수 있습니다. 그 경우에는 조용히 건너뛰고(안내 메시지), 신규 가입은 콘솔의
--      회원 탭 30초 자동 갱신·수동 새로고침으로 그대로 보입니다. (회원가입 자체를 막지 않음)
--    · 트리거 함수는 예외를 모두 삼켜 회원가입을 방해하지 않습니다.
-- ────────────────────────────────────────────────────────────────────────────
create table if not exists public.user_profiles (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  nickname   text check (nickname is null or char_length(nickname) between 0 and 40),
  created_at timestamptz not null default now()
);

comment on table public.user_profiles is
  '신규 가입 실시간 알림용 최소 프로필(user_id · nickname · created_at, 이메일 미저장) — 최고관리자만 SELECT, 서버 트리거가 기록';

alter table public.user_profiles enable row level security;

revoke all on table public.user_profiles from public, anon, authenticated;
grant select on table public.user_profiles to authenticated;

drop policy if exists "user_profiles_admin_select" on public.user_profiles;
create policy "user_profiles_admin_select"
  on public.user_profiles for select to authenticated
  using (public.is_admin());

create or replace function public.kr_sync_user_profile()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  begin
    insert into public.user_profiles (user_id, nickname, created_at)
    values (
      new.id,
      nullif(left(coalesce(
        nullif(btrim(coalesce(new.raw_user_meta_data ->> 'nickname', '')), ''),
        nullif(btrim(coalesce(new.raw_user_meta_data ->> 'name', '')), '')
      ), 40), ''),
      coalesce(new.created_at, now())
    )
    on conflict (user_id) do nothing;
  exception when others then
    -- 프로필 기록 실패가 회원가입 자체를 막지 않도록 조용히 무시합니다.
    null;
  end;
  return new;
end;
$$;

comment on function public.kr_sync_user_profile() is
  'auth.users INSERT 시 public.user_profiles 에 최소 프로필(닉네임·가입 시각)만 기록 — 예외는 삼켜 가입을 막지 않음';

revoke all on function public.kr_sync_user_profile() from public, anon, authenticated;

-- 트리거 부착 — auth.users 소유권이 없으면 조용히 건너뛴다 (idempotent · 회원가입 무영향)
do $$
begin
  if exists (
    select 1 from pg_trigger
     where tgname = 'trg_kr_sync_user_profile'
       and tgrelid = 'auth.users'::regclass
  ) then
    return;
  end if;

  begin
    execute 'create trigger trg_kr_sync_user_profile after insert on auth.users for each row execute function public.kr_sync_user_profile()';
  exception
    when insufficient_privilege then
      raise notice 'auth.users 트리거 권한 없음 — user_profiles 자동 기록을 건너뜁니다(신규 가입은 회원 탭 자동 갱신으로 보입니다).';
    when others then
      raise notice 'auth.users 트리거 부착을 건너뜁니다: %', sqlerrm;
  end;
end $$;

-- 기존 가입자 백필 (이미 있으면 덮어쓰지 않음 · 실패해도 스크립트는 계속)
do $$
begin
  begin
    insert into public.user_profiles (user_id, nickname, created_at)
    select u.id,
           nullif(left(coalesce(
             nullif(btrim(coalesce(u.raw_user_meta_data ->> 'nickname', '')), ''),
             nullif(btrim(coalesce(u.raw_user_meta_data ->> 'name', '')), '')
           ), 40), ''),
           coalesce(u.created_at, now())
      from auth.users u
    on conflict (user_id) do nothing;
  exception
    when others then
      raise notice 'user_profiles 백필을 건너뜁니다: %', sqlerrm;
  end;
end $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 4) Realtime — user_profiles 를 supabase_realtime 에 추가 (idempotent)
--    · 관리자 콘솔은 이미 구독 중인 private 채널(kr-signal-admin-live)에 user_profiles INSERT
--      이벤트를 하나 더 붙입니다. SELECT RLS(is_admin) 라 최고관리자만 이벤트를 받습니다.
--    · ★ realtime.messages alter table 은 이 파일에 넣지 않습니다(소유권 오류 방지).
-- ────────────────────────────────────────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;

  if not exists (
    select 1
      from pg_publication_tables
     where pubname = 'supabase_realtime'
       and schemaname = 'public'
       and tablename = 'user_profiles'
  ) then
    execute 'alter publication supabase_realtime add table public.user_profiles';
  end if;
end $$;

alter table public.user_profiles replica identity full;

-- 스키마 변경을 PostgREST 에 즉시 반영
notify pgrst, 'reload schema';

-- ────────────────────────────────────────────────────────────────────────────
-- 5) 운영 메모
--    · 실행 후 관리자 콘솔 [회원] 탭에서 가입 회원(이메일 · 닉네임 · 권한 · 가입일 · 최근 접속 ·
--      수정 N / 댓글 N / 문의 N)을 보고, 회원을 누르면 수정한 신호 · 남긴 댓글 · 보낸 문의를
--      최신순으로 확인합니다.
--    · 실행 전에는 [회원] 탭에 "admin_users.sql 적용 대기 중" 안내가 뜨고 다른 탭은 정상 동작합니다.
--    · 부관리자(moderator)는 [회원] 탭에서 "최고관리자만 열람할 수 있습니다" 안내만 봅니다
--      (RPC 도 is_admin() 으로 막혀 있어 DB 에서도 거부됩니다).
--    · 실시간: signal_edits · signal_comments · support_tickets 실시간 이벤트가 오면 통계와 열린
--      활동 내역이 즉시 갱신되고, 회원 탭이 열려 있는 동안 30초마다 자동 재조회합니다.
-- ────────────────────────────────────────────────────────────────────────────

-- ────────────────────────────────────────────────────────────────────────────
-- 6) 검증용 (참고 — 주석을 풀고 실행해 확인)
-- ────────────────────────────────────────────────────────────────────────────
-- select public.admin_list_users();                     -- 최고관리자 JWT 로 호출 시 회원 목록
-- select public.admin_user_activity('PASTE-USER-UUID');  -- 최고관리자 JWT 로 호출 시 활동 상세 jsonb
-- select proname, prosecdef from pg_proc
--   where pronamespace = 'public'::regnamespace
--     and proname in ('admin_list_users', 'admin_user_activity', 'is_admin', 'kr_sync_user_profile')
--   order by proname;                                   -- 모두 true (security definer)
-- select has_function_privilege('anon', 'public.admin_list_users()', 'execute') as anon_exec,   -- false
--        has_function_privilege('anon', 'public.admin_user_activity(uuid)', 'execute') as anon_act; -- false
-- select relrowsecurity from pg_class where oid = 'public.user_profiles'::regclass;  -- true
-- select policyname, cmd from pg_policies where schemaname = 'public' and tablename = 'user_profiles'; -- admin select
-- select tgname from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'trg_kr_sync_user_profile'; -- (권한 있으면 1행)
-- select tablename from pg_publication_tables
--   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'user_profiles'; -- 1행
