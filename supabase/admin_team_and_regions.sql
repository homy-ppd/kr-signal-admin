-- ============================================================================
-- 초록불 지도 · 운영진 초대 + 주요 지역 설정 (관리자 콘솔 2차 기능)
-- 상태: ★ 미실행 · 승인 대기 ★  (박대원 님 승인 후 Supabase SQL Editor 에서 실행)
-- ----------------------------------------------------------------------------
-- 실행 순서 (기존 순서 유지):
--   schema.sql → lock_api_signals.sql → (rate_limit_patch.sql) → kr_features.sql
--     → admin_rls.sql → ★ 이 파일
--   · 여러 번 실행해도 안전(idempotent)합니다.
--   · 이 파일이 추가하는 것
--       1) public.is_admin()                 — 최고관리자(role = 'admin') 판정
--       2) public.moderator_invites          — 부관리자 이메일 초대 명단 (is_admin() 전용 RLS)
--       3) public.check_my_moderator_invite() — 초대된 이메일 + 메일 인증을 마친 로그인 사용자를
--                                              부관리자(moderator)로 자동 승격 (admin 승격 불가)
--       4) signal_moderators                 — 최고관리자 전용 전체 명단 SELECT / 부관리자 해제 DELETE
--       5) public.site_settings              — 공개 설정(주요 지역 featured_regions)
--                                              읽기 = anon·authenticated 공개 / 쓰기 = is_moderator() 만
--       6) Realtime                          — site_settings 를 supabase_realtime 에 추가
--   · ★ realtime.messages 에 대해 `alter table ... enable row level security` 를 다시 실행하지
--     않습니다. (Supabase 가 이미 소유자로 켜 두었고, SQL Editor 가 다시 켜려 하면
--      must be owner of table messages 오류가 납니다 — 2027-01-01 확인)
--   · 비밀(service_role / sb_secret) 키는 어디에도 넣지 않습니다.
--   · 초대 이메일은 moderator_invites 에만 저장되고, anon·일반 사용자·부관리자는 이 표를
--     읽거나 쓸 수 없습니다(RLS + 권한 회수). 일반 사용자는 auth.users 의 uuid 만 씁니다.
--   · 자기 자신을 admin 으로 올리는 경로는 이 파일 어디에도 없습니다.
--     (승격 함수는 role = 'moderator' 하드코딩 · signal_moderators UPDATE 권한/정책 없음)
-- ============================================================================

-- ────────────────────────────────────────────────────────────────────────────
-- 1) is_admin() — 현재 로그인 사용자가 최고관리자(role = 'admin')인지
--    · security definer 로 signal_moderators 를 조회 (is_moderator() 와 같은 패턴)
--    · anon 은 실행 불가(권한 회수) · auth.uid() 가 없으면 false
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.signal_moderators m
     where m.user_id = auth.uid()
       and m.role = 'admin'
  );
$$;

comment on function public.is_admin() is
  '최고관리자(role = admin) 여부 판정 — 운영진 초대·해제, signal_moderators 전체 명단 조회 정책에서 사용';

revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 2) moderator_invites — 부관리자 이메일 초대 명단
--    · email 이 기본키(소문자·앞뒤 공백 제거 후 저장) · role 은 'moderator' 만 허용
--    · RLS: is_admin() 만 SELECT / INSERT / DELETE (UPDATE 정책·권한 없음)
--      → 일반 사용자·부관리자(moderator)는 초대 명단을 절대 읽거나 바꿀 수 없습니다.
--    · anon 은 테이블 권한 자체가 없습니다(revoke).
-- ────────────────────────────────────────────────────────────────────────────
create table if not exists public.moderator_invites (
  email      text primary key check (char_length(email) between 3 and 254),
  role       text not null default 'moderator' check (role = 'moderator'),
  invited_by uuid default auth.uid() references auth.users(id) on delete set null,
  note       text check (note is null or char_length(note) <= 120),
  created_at timestamptz not null default now()
);

comment on table public.moderator_invites is
  '초록불 지도 부관리자 초대 명단(이메일 허용 목록) — 최고관리자(admin)만 읽기/추가/삭제 가능 · 초대 이메일이 저장되는 유일한 표';

alter table public.moderator_invites enable row level security;

revoke all on table public.moderator_invites from public, anon, authenticated;
grant select, insert, delete on table public.moderator_invites to authenticated;

drop policy if exists "moderator_invites_admin_select" on public.moderator_invites;
create policy "moderator_invites_admin_select"
  on public.moderator_invites for select to authenticated
  using (public.is_admin());

drop policy if exists "moderator_invites_admin_insert" on public.moderator_invites;
create policy "moderator_invites_admin_insert"
  on public.moderator_invites for insert to authenticated
  with check (public.is_admin() and role = 'moderator');

drop policy if exists "moderator_invites_admin_delete" on public.moderator_invites;
create policy "moderator_invites_admin_delete"
  on public.moderator_invites for delete to authenticated
  using (public.is_admin());

-- 이메일 정규화(소문자·앞뒤 공백 제거) + role 고정 + invited_by 보정
-- (관리자 콘솔이 대문자·공백이 섞인 이메일을 보내도 한 행으로 합쳐지게 한다)
create or replace function public.kr_normalize_moderator_invite()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.email := lower(btrim(coalesce(new.email, '')));
  new.role  := 'moderator';
  if new.invited_by is null then
    new.invited_by := auth.uid();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_kr_normalize_moderator_invite on public.moderator_invites;
create trigger trg_kr_normalize_moderator_invite
  before insert or update on public.moderator_invites
  for each row execute function public.kr_normalize_moderator_invite();

-- ────────────────────────────────────────────────────────────────────────────
-- 3) check_my_moderator_invite() — 초대받은 사람이 로그인하면 자동으로 부관리자 승인
--    · authenticated 전용 RPC (security definer · anon 실행 불가)
--    · auth.uid() 의 auth.users 이메일이 moderator_invites 에 있고,
--      이메일 인증(email_confirmed_at)을 마쳤을 때만 signal_moderators 에
--      role = 'moderator' 로 추가한다.
--    · 승격 role 은 'moderator' 하드코딩 — 자기 자신을 admin 으로 올릴 수 없다.
--    · 이미 관리자 행이 있으면 절대 덮어쓰지 않는다 (on conflict do nothing).
--    · 승격에 성공하면 그 이메일의 초대 행은 지운다(1회용 초대).
--    · 반환: jsonb { ok, promoted, role?, already?, reason? }
--        reason = not_authenticated | no_email | email_not_confirmed | no_invite
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.check_my_moderator_invite()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid      uuid := auth.uid();
  v_email    text;
  v_confirmed boolean := false;
  v_role     text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'promoted', false, 'reason', 'not_authenticated');
  end if;

  -- 이메일·인증 여부는 auth.users 원본에서 확인한다 (JWT 클레임은 오래됐을 수 있음).
  select lower(btrim(coalesce(u.email, ''))),
         (u.email_confirmed_at is not null)
    into v_email, v_confirmed
    from auth.users u
   where u.id = v_uid;

  -- 원본을 못 읽은 경우에만 JWT 의 email 클레임으로 대체 (이 경우 인증 완료로 보지 않는다)
  if v_email is null or v_email = '' then
    v_email := lower(btrim(coalesce(auth.jwt() ->> 'email', '')));
  end if;

  if v_email is null or v_email = '' then
    return jsonb_build_object('ok', true, 'promoted', false, 'reason', 'no_email');
  end if;

  -- 이미 관리자(admin·moderator)면 승격하지 않고 현재 역할만 알려 준다.
  select m.role into v_role
    from public.signal_moderators m
   where m.user_id = v_uid;

  if v_role is not null then
    delete from public.moderator_invites i where i.email = v_email;
    return jsonb_build_object('ok', true, 'promoted', false, 'already', true, 'role', v_role);
  end if;

  -- 이메일 인증을 마친 계정만 승격한다.
  if not v_confirmed then
    return jsonb_build_object('ok', true, 'promoted', false, 'reason', 'email_not_confirmed');
  end if;

  -- 초대 명단에 있는 이메일인가?
  if not exists (select 1 from public.moderator_invites i where i.email = v_email) then
    return jsonb_build_object('ok', true, 'promoted', false, 'reason', 'no_invite');
  end if;

  -- 부관리자(moderator)로만 승격한다. admin 승격은 이 함수로 절대 불가능하다.
  insert into public.signal_moderators (user_id, role)
  values (v_uid, 'moderator')
  on conflict (user_id) do nothing;

  delete from public.moderator_invites i where i.email = v_email;

  return jsonb_build_object('ok', true, 'promoted', true, 'role', 'moderator');
end;
$$;

comment on function public.check_my_moderator_invite() is
  '초대된 이메일 + 메일 인증 완료 계정을 부관리자(moderator)로 자동 승격 (admin 승격 불가 · 1회용 초대)';

revoke all on function public.check_my_moderator_invite() from public, anon;
grant execute on function public.check_my_moderator_invite() to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 4) signal_moderators — 최고관리자 전용 전체 명단 조회 / 부관리자 해제
--    · 기존 정책(signal_moderators_select_self: 자기 행만)은 그대로 두고 OR 로 더한다.
--      → 최고관리자(admin)는 전체 명단을, 부관리자(moderator)는 자기 행만 본다.
--    · DELETE 는 is_admin() 이고 role <> 'admin' 인 행만 → 최고관리자는 해제 불가
--      (마지막 최고관리자가 사라져 콘솔이 잠기는 일을 DB에서 막는다).
--    · UPDATE 정책·권한은 없다 → 관리자 콘솔로 역할(role)을 바꿀 수 없다.
-- ────────────────────────────────────────────────────────────────────────────
grant delete on table public.signal_moderators to authenticated;

drop policy if exists "signal_moderators_admin_select" on public.signal_moderators;
create policy "signal_moderators_admin_select"
  on public.signal_moderators for select to authenticated
  using (public.is_admin());

drop policy if exists "signal_moderators_admin_delete_moderator" on public.signal_moderators;
create policy "signal_moderators_admin_delete_moderator"
  on public.signal_moderators for delete to authenticated
  using (public.is_admin() and role <> 'admin');

-- ────────────────────────────────────────────────────────────────────────────
-- 5) site_settings — 사이트 공개 설정 (key → jsonb)
--    · 읽기: anon · authenticated 공개 (SELECT 만)
--    · 쓰기: is_moderator() 만 INSERT / UPDATE (DELETE 권한·정책 없음)
--    · updated_by · updated_at 은 트리거가 서버에서 채운다(클라이언트 값 신뢰 안 함)
--    · key = 'featured_regions' : 일반 사이트(kr-signal) 상단 지역 칩과
--      「전국 현황」 주요 지역 바로가기에 보이는 시군구 코드 배열 (5자리, 1~12개)
--      기본 시드: ["30200","41110","52130","31140","11590"]
--        = 대전 유성구 · 경기 수원시 · 전북 군산시 · 울산 남구 · 서울 동작구
--        (특정 동네를 강조하지 않는 전국 서비스용 중립 기본값)
-- ────────────────────────────────────────────────────────────────────────────
create table if not exists public.site_settings (
  key        text primary key check (char_length(key) between 1 and 64),
  value      jsonb not null default 'null'::jsonb,
  updated_by uuid default auth.uid() references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

comment on table public.site_settings is
  '초록불 지도 공개 설정(key → jsonb). 읽기는 anon·authenticated 공개, 쓰기는 관리자(is_moderator)만. featured_regions = 상단 지역 칩·전국 현황 주요 지역 코드 배열';

alter table public.site_settings enable row level security;

revoke all on table public.site_settings from public, anon, authenticated;
grant select on table public.site_settings to anon, authenticated;
grant insert, update on table public.site_settings to authenticated;

drop policy if exists "site_settings_public_read" on public.site_settings;
create policy "site_settings_public_read"
  on public.site_settings for select to anon, authenticated
  using (true);

drop policy if exists "site_settings_moderator_insert" on public.site_settings;
create policy "site_settings_moderator_insert"
  on public.site_settings for insert to authenticated
  with check (public.is_moderator());

drop policy if exists "site_settings_moderator_update" on public.site_settings;
create policy "site_settings_moderator_update"
  on public.site_settings for update to authenticated
  using (public.is_moderator())
  with check (public.is_moderator());

-- updated_at · updated_by 자동 기록 + featured_regions 값 검증
-- (일반 사이트가 읽는 값이므로 5자리 시군구 코드 문자열 배열 1~12개만 저장 허용)
create or replace function public.kr_site_settings_before_write()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_elem jsonb;
  v_cnt  int := 0;
begin
  new.key := btrim(coalesce(new.key, ''));
  new.updated_at := now();
  if auth.uid() is not null then
    new.updated_by := auth.uid();
  end if;

  if new.key = 'featured_regions' then
    if jsonb_typeof(new.value) is distinct from 'array' then
      raise exception 'featured_regions 값은 5자리 시군구 코드 배열이어야 합니다.' using errcode = '23514';
    end if;
    for v_elem in select e.v from jsonb_array_elements(new.value) as e(v) loop
      v_cnt := v_cnt + 1;
      if jsonb_typeof(v_elem) <> 'string' or (v_elem #>> '{}') !~ '^[0-9]{5}$' then
        raise exception 'featured_regions 값에는 5자리 숫자 문자열만 넣을 수 있습니다.' using errcode = '23514';
      end if;
    end loop;
    if v_cnt < 1 or v_cnt > 12 then
      raise exception 'featured_regions 값은 1개 이상 12개 이하이어야 합니다.' using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_kr_site_settings_before_write on public.site_settings;
create trigger trg_kr_site_settings_before_write
  before insert or update on public.site_settings
  for each row execute function public.kr_site_settings_before_write();

-- 기본 시드 — 이미 값이 있으면(관리자가 바꿨으면) 덮어쓰지 않는다.
insert into public.site_settings (key, value)
values ('featured_regions', '["30200","41110","52130","31140","11590"]'::jsonb)
on conflict (key) do nothing;

-- ────────────────────────────────────────────────────────────────────────────
-- 6) Realtime — site_settings 를 supabase_realtime 에 추가 (idempotent)
--    · 일반 사이트(kr-signal)는 site_settings 변경을 실시간 구독해
--      관리자가 저장한 주요 지역을 새로고침 없이 바로 반영한다.
--    · SELECT 는 공개(위 정책)이므로 실시간 이벤트도 누구나 받을 수 있다.
--      (moderator_invites 는 관리자 전용이라 publication 에 넣지 않는다.)
--    · ★ realtime.messages 관련 alter table 은 이 파일에 넣지 않는다(소유권 오류 방지).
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
       and tablename = 'site_settings'
  ) then
    execute 'alter publication supabase_realtime add table public.site_settings';
  end if;
end $$;

alter table public.site_settings replica identity full;

-- 스키마 변경을 PostgREST 에 즉시 반영
notify pgrst, 'reload schema';

-- ────────────────────────────────────────────────────────────────────────────
-- 7) 운영 메모 (주석)
--    · 최고관리자 등록은 admin_rls.sql 8) 의 한 줄을 SQL Editor 에서 실행합니다.
--      (관리자 콘솔 [운영진] 탭에서는 최고관리자를 새로 만들지 못합니다.)
--    · 부관리자 초대: 관리자 콘솔 [운영진] 탭 → 이메일 입력 → `부관리자 초대`
--    · 초대받은 사람: 초록불 지도 가입 → 메일 인증 → 관리자 콘솔에 같은 이메일로 로그인
--      (로그인할 때 check_my_moderator_invite() 가 자동으로 부관리자로 승격)
--    · 부관리자 해제: 관리자 콘솔 [운영진] 탭 → `부관리자 해제`
--      또는 SQL Editor: delete from public.signal_moderators where user_id = '<uuid>' and role <> 'admin';
--    · 주요 지역 변경: 관리자 콘솔 [주요 지역] 탭 → 순서 변경/추가/삭제 → 저장
-- ────────────────────────────────────────────────────────────────────────────

-- ────────────────────────────────────────────────────────────────────────────
-- 8) 검증용 (참고 — 주석을 풀고 실행해 확인)
-- ────────────────────────────────────────────────────────────────────────────
-- select public.is_admin();          -- 최고관리자 JWT 로 호출 시 true (anon 은 실행 불가)
-- select public.check_my_moderator_invite();  -- 초대·인증된 계정이면 {"promoted": true}
--
-- select relname, relrowsecurity from pg_class
--   where relname in ('moderator_invites', 'site_settings', 'signal_moderators');
--   -- 모두 true
-- select tablename, policyname, cmd from pg_policies
--   where schemaname = 'public' and tablename in ('moderator_invites', 'site_settings', 'signal_moderators')
--   order by tablename, policyname;
--   -- moderator_invites: admin 전용 select/insert/delete (moderator 용 정책 없음)
--   -- site_settings: public_read(select) + moderator_insert + moderator_update
--   -- signal_moderators: select_self + admin_select + admin_delete_moderator
-- select has_table_privilege('anon', 'public.moderator_invites', 'select') as anon_invites,   -- false
--        has_table_privilege('authenticated', 'public.moderator_invites', 'select') as auth_invites; -- true(RLS 로 차단)
-- select key, jsonb_typeof(value), value->>0 as first_code, updated_at from public.site_settings;
--   -- featured_regions | array | 30200
-- select tablename from pg_publication_tables
--   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'site_settings'; -- 1행
-- select proname, prosecdef from pg_proc
--   where pronamespace = 'public'::regnamespace and proname in ('is_admin', 'is_moderator', 'check_my_moderator_invite')
--   order by proname;   -- 모두 true (security definer)
