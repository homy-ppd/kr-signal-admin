-- ============================================================================
-- 초록불 지도 · 최고관리자 격상 + 메인 책임자(is_owner) 보호 (관리자 콘솔)
-- 상태: ★ 미실행 · 승인 대기 ★  (박대원 님 승인 후 Supabase SQL Editor 에서 실행)
-- ----------------------------------------------------------------------------
-- 실행 순서 (기존 순서 유지):
--   schema.sql → lock_api_signals.sql → (rate_limit_patch.sql) → kr_features.sql
--     → admin_rls.sql → admin_team_and_regions.sql → admin_users.sql → ★ 이 파일
--   · 여러 번 실행해도 안전(idempotent)합니다.
--   · 이 파일이 추가하는 것
--       1) signal_moderators.is_owner — 메인 책임자(최초 최고관리자 1명) 보호 열
--          · 아직 is_owner = true 인 행이 하나도 없을 때만, 기존 role = 'admin' 행 중
--            가장 먼저 등록된 1명(order by created_at asc nulls last, user_id asc)을
--            자동으로 메인 책임자(true)로 지정합니다. (두 번째 실행부터는 바뀌지 않음)
--       2) public.is_owner() — 현재 로그인 사용자가 메인 책임자인지 판정
--       3) public.admin_set_moderator_role(p_user_id uuid, p_role text, p_note text)
--          — 최고관리자(admin) 전용 운영 권한 변경 RPC
--            p_role: 'admin' | 'moderator' | 'none'
--       4) signal_moderators DELETE RLS 정책에 is_owner = false 보호 추가
--   · ★ realtime.messages 를 건드리지 않습니다.
--   · 비밀(service_role / sb_secret) 키는 어디에도 넣지 않습니다.
--   · 꺾쇠 기호와 백틱을 쓰지 않습니다(SQL Editor 에 그대로 복사할 수 있게).
--   · 보호 규칙
--       - 첫 줄에서 public.is_admin() 검사 (부관리자·일반 사용자·anon 차단 · ADMIN_ONLY 42501)
--       - 대상이 메인 책임자(is_owner = true)이면 누구도 강등·해제·수정 불가
--         (OWNER_PROTECTED 42501)
--       - 'admin' 부여와 기존 admin 행의 강등·해제는 메인 책임자(is_owner())만 가능
--         (OWNER_ONLY 42501)
--       - 자기 자신의 강등·해제 불가 (CANNOT_DEMOTE_SELF 42501)
--       - 마지막 최고관리자 보호 (LAST_ADMIN 42501)
--       - is_owner 열은 이 함수로도 바꾸지 않으며, 클라이언트 UPDATE 권한도 회수합니다.
-- ============================================================================

-- ────────────────────────────────────────────────────────────────────────────
-- 1) is_owner 열 추가 + 최초 메인 책임자 자동 지정 (idempotent)
-- ────────────────────────────────────────────────────────────────────────────
alter table public.signal_moderators
  add column if not exists is_owner boolean not null default false;

comment on column public.signal_moderators.is_owner is
  '메인 책임자(최초 최고관리자) 보호 표시 — 누구도 강등·해제·수정 불가, is_owner() 만 최고관리자 격상·강등 가능';

-- 클라이언트가 is_owner · role · note 를 직접 UPDATE 하지 못하게 권한 회수(변경은 RPC 로만).
revoke update on table public.signal_moderators from public, anon, authenticated;

do $$
declare
  v_owner uuid;
begin
  if not exists (select 1 from public.signal_moderators m where m.is_owner = true) then
    select m.user_id
      into v_owner
      from public.signal_moderators m
     where m.role = 'admin'
     order by m.created_at asc nulls last, m.user_id asc
     limit 1;
    if v_owner is not null then
      update public.signal_moderators m
         set is_owner = true
       where m.user_id = v_owner;
    end if;
  end if;
end $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 2) is_owner() — 현재 로그인 사용자가 메인 책임자(is_owner = true · role = 'admin')인지
--    · security definer · auth.uid() 가 없으면 false · anon 실행 불가
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.is_owner()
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
       and m.is_owner = true
  );
$$;

comment on function public.is_owner() is
  '메인 책임자(is_owner = true · role = admin) 여부 — 최고관리자 격상·강등 권한 판정에 사용';

revoke all on function public.is_owner() from public, anon;
grant execute on function public.is_owner() to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 3) admin_set_moderator_role(p_user_id uuid, p_role text, p_note text default null)
--    · 최고관리자(admin) 전용 · security definer · set search_path = public
--    · p_role: 'admin' | 'moderator' | 'none'
--        - 'admin' / 'moderator' → signal_moderators 에 추가 또는 역할 변경
--            (빈 메모로 덮어쓰지 않고 기존 메모를 유지)
--        - 'none' → signal_moderators 행 삭제(운영 권한 해제)
--    · 반환(jsonb): { ok, user_id, role, note, removed }
--    · 예외: ADMIN_ONLY · OWNER_PROTECTED · OWNER_ONLY · CANNOT_DEMOTE_SELF ·
--            LAST_ADMIN (이상 SQLSTATE 42501) · INVALID_ROLE · INVALID_USER (22023)
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.admin_set_moderator_role(
  p_user_id uuid,
  p_role text,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller_owner boolean := false;
  v_target_role  text;
  v_target_owner boolean := false;
  v_admin_count  integer := 0;
  v_note         text;
  v_removed      boolean := false;
begin
  if not public.is_admin() then
    raise exception 'ADMIN_ONLY' using errcode = '42501';
  end if;

  if p_role is null or p_role not in ('admin', 'moderator', 'none') then
    raise exception 'INVALID_ROLE' using errcode = '22023';
  end if;

  if p_user_id is null then
    raise exception 'INVALID_USER' using errcode = '22023';
  end if;

  -- 자기 자신의 강등·해제 차단
  if p_user_id = auth.uid() and p_role is distinct from 'admin' then
    raise exception 'CANNOT_DEMOTE_SELF' using errcode = '42501';
  end if;

  select m.role, coalesce(m.is_owner, false)
    into v_target_role, v_target_owner
    from public.signal_moderators m
   where m.user_id = p_user_id;
  v_target_owner := coalesce(v_target_owner, false);

  -- 메인 책임자 보호 — 대상이 is_owner = true 이면 누구도 강등·해제·수정 불가
  if v_target_owner = true then
    raise exception 'OWNER_PROTECTED' using errcode = '42501';
  end if;

  v_caller_owner := public.is_owner();

  -- 'admin' 부여 및 기존 admin 행의 강등·해제는 메인 책임자만 가능
  if not v_caller_owner and (p_role = 'admin' or v_target_role = 'admin') then
    raise exception 'OWNER_ONLY' using errcode = '42501';
  end if;

  -- 마지막 최고관리자 보호 (현재 admin 행이 1개 이하이고 그 행을 admin 이 아니게 바꾸려 할 때)
  select count(*)::integer
    into v_admin_count
    from public.signal_moderators m
   where m.role = 'admin';

  if v_target_role = 'admin' and v_admin_count between 0 and 1 and p_role is distinct from 'admin' then
    raise exception 'LAST_ADMIN' using errcode = '42501';
  end if;

  if p_role = 'none' then
    delete from public.signal_moderators m where m.user_id = p_user_id;
    v_removed := found;
    return jsonb_build_object('ok', true, 'user_id', p_user_id, 'role', 'none', 'note', null, 'removed', v_removed);
  end if;

  insert into public.signal_moderators (user_id, role, note)
  values (p_user_id, p_role, left(coalesce(trim(p_note), ''), 120))
  on conflict (user_id) do update
    set role = excluded.role,
        note = coalesce(nullif(excluded.note, ''), signal_moderators.note)
  returning note into v_note;

  return jsonb_build_object('ok', true, 'user_id', p_user_id, 'role', p_role, 'note', v_note, 'removed', false);
end;
$$;

comment on function public.admin_set_moderator_role(uuid, text, text) is
  '최고관리자 전용 운영 권한 변경(admin/moderator/none) — 메인 책임자 보호(OWNER_PROTECTED) · 격상·강등은 is_owner() 만(OWNER_ONLY) · 본인 강등(CANNOT_DEMOTE_SELF) · 마지막 최고관리자(LAST_ADMIN) 보호';

revoke all on function public.admin_set_moderator_role(uuid, text, text) from public, anon;
grant execute on function public.admin_set_moderator_role(uuid, text, text) to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 4) signal_moderators DELETE RLS 정책 — 부관리자 해제만 허용
--    · admin 행(role = 'admin')과 메인 책임자(is_owner = true) 행은 직접 삭제 불가
--      (role is distinct from 'admin' and is_owner = false)
-- ────────────────────────────────────────────────────────────────────────────
grant delete on table public.signal_moderators to authenticated;

drop policy if exists "signal_moderators_admin_delete_moderator" on public.signal_moderators;
create policy "signal_moderators_admin_delete_moderator"
  on public.signal_moderators for delete to authenticated
  using (public.is_admin() and role is distinct from 'admin' and is_owner = false);

-- 스키마 변경을 PostgREST 에 즉시 반영
notify pgrst, 'reload schema';

-- ────────────────────────────────────────────────────────────────────────────
-- 5) 운영 메모 (주석)
--    · 최초 실행 시 기존 role = 'admin' 중 가장 먼저 등록된 1명이 자동으로 메인 책임자
--      (is_owner = true)가 됩니다. 이후 메인 책임자는 SQL 로만 바꿀 수 있습니다.
--    · 부관리자 → 최고관리자 격상, 최고관리자 → 부관리자 변경·권한 해제:
--      관리자 콘솔 [운영진] 탭 또는 [회원] 상세 서랍의 「운영 권한」 패널
--      (메인 책임자에게만 버튼 표시 · 격상은 체크박스 2단계 확인 모달)
--    · 메인 책임자 계정은 콘솔 UI 와 DB(OWNER_PROTECTED) 양쪽에서 변경할 수 없습니다.
--    · SQL Editor 확인 예시:
--        select user_id, role, is_owner from public.signal_moderators order by created_at;
--        select public.is_owner();
-- ────────────────────────────────────────────────────────────────────────────
