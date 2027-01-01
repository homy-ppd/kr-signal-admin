-- ============================================================================
-- 초록불 지도 관리자 콘솔 · 보정 삭제(reset) 권한 + 감사 로그 RPC
-- 파일: supabase/allow_calibration_delete.sql
-- 상태: ★ 준비만 완료 · 미실행 · 사용자 승인 대기 ★
-- 실행 순서: admin_rls.sql → (필요 시) admin_team_and_regions.sql → ★ 이 파일
-- 실행 방법: 승인 후 Supabase 대시보드 → SQL Editor → New query → 이 파일 전체 붙여넣고 Run.
-- 여러 번 실행해도 안전하도록(idempotent) 작성했습니다.
-- ----------------------------------------------------------------------------
-- 왜 필요한가?
--   · 공유 보정은 public.signal_states(신호 1개 = 1행)에 저장됩니다. 지금은
--     SELECT/INSERT/UPDATE 정책만 있고 DELETE 정책·권한이 없어서 관리자도 보정을 지울 수 없습니다.
--   · 관리자가 보정을 삭제하면(원본 기본값으로 복원) 그 사실을 append-only 감사 로그인
--     public.signal_edits 에 1줄 남겨야 합니다. signal_edits 는 UPDATE/DELETE 권한이 없는
--     추가 전용 로그라서 기존 기록은 절대 지우지 않습니다.
--
-- 이 파일이 하는 일
--   1) public.is_moderator() 존재 확인 (없으면 안내와 함께 중단 · admin_rls.sql 먼저)
--   2) signal_states 관리자 DELETE 정책(signal_states_moderator_delete · is_moderator()) + DELETE 권한
--   3) 관리자 전용 RPC public.admin_delete_calibration(p_signal_id text)
--        · security definer + 내부 is_moderator() 검사(2중 방어)
--        · signal_states 행을 삭제하고
--        · signal_edits 에 note = '[보정 삭제] 원본 기본값 복원 · 관리자 삭제' 감사 로그 1줄을 같은 트랜잭션으로 삽입
--        · 실패하면 전체 롤백(감사 로그 없이 삭제되지 않음)
--      → 관리자 콘솔 「최근 보정」 탭의 [삭제] · 지도·신호 상세의 [보정 삭제] 버튼이 이 RPC 를 호출합니다.
--   4) 권한 최소화: anon 은 실행 불가, authenticated 만 RPC 실행 가능(내부에서 is_moderator() 로 재검사)
--
-- 주의
--   · 이 파일은 기본 schema.sql 로 만들어진 signal_states · signal_edits 구조를
--     전제로 합니다(컬럼: id, green_sec, warn_sec, red_sec, phase_epoch_ms, phase, editor_nick... /
--     signal_edits: edit_id, signal_id, green_sec, red_sec, warn_sec, phase_epoch_ms, phase,
--     editor_id, editor_nick, note, created_at).
--   · signal_edits 의 기존 도배 방지 트리거(같은 관리자·같은 신호 10초에 1회)가 걸리면
--     RATE_LIMITED 로 롤백됩니다. (삭제만 되고 감사 로그가 빠지는 일을 막기 위한 의도된 동작)
--   · 관리자 콘솔은 이 SQL 이 아직 실행되지 않았을 때(PGRST202 · 42501 · 403)
--     "보정 삭제 SQL 적용 후 사용할 수 있어요" 라고 정직하게 안내합니다.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0) 선행 조건: public.is_moderator() (admin_rls.sql)
-- ----------------------------------------------------------------------------
do $$
begin
  if to_regprocedure('public.is_moderator()') is null then
    raise exception '선행 SQL 이 필요합니다: public.is_moderator() 가 없습니다. admin_rls.sql 을 먼저 실행해 주세요.';
  end if;
  if to_regclass('public.signal_states') is null or to_regclass('public.signal_edits') is null then
    raise exception 'signal_states / signal_edits 테이블이 없습니다. 기본 schema.sql 을 먼저 실행해 주세요.';
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 1) signal_states — 관리자 DELETE 정책 + 권한 (RLS 로 is_moderator() 만 허용)
-- ----------------------------------------------------------------------------
alter table public.signal_states enable row level security;

drop policy if exists "signal_states_moderator_delete" on public.signal_states;
create policy "signal_states_moderator_delete"
  on public.signal_states
  for delete
  to authenticated
  using (public.is_moderator());

revoke delete on public.signal_states from anon;
grant delete on public.signal_states to authenticated;

-- ----------------------------------------------------------------------------
-- 2) 관리자 보정 삭제 RPC — 삭제 + 감사 로그 1줄을 원자적으로
--    · 반환: jsonb { ok, deleted, signal_id, audit_logged, audit: { edit_id, ... } }
--    · 보정 행이 없으면 { ok:false, error:'NOT_FOUND' } (예외 아님)
-- ----------------------------------------------------------------------------
create or replace function public.admin_delete_calibration(p_signal_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid       uuid := auth.uid();
  v_nick      text;
  v_row       public.signal_states%rowtype;
  v_phase     text;
  v_note      text := '[보정 삭제] 원본 기본값 복원 · 관리자 삭제';
  v_edit_id   bigint;
  v_created   timestamptz;
begin
  -- 인증 · 권한 검사 (security definer 라도 반드시 내부에서 다시 확인)
  if v_uid is null then
    raise exception 'AUTH_REQUIRED: 관리자 로그인이 필요합니다.' using errcode = '42501';
  end if;
  if not public.is_moderator() then
    raise exception 'MODERATOR_ONLY: 관리자(moderator)만 보정을 삭제할 수 있습니다.' using errcode = '42501';
  end if;
  if p_signal_id is null or char_length(btrim(p_signal_id)) < 1 or char_length(p_signal_id) > 64 then
    raise exception 'INVALID_SIGNAL_ID: 신호 ID 는 1~64자여야 합니다.' using errcode = '22023';
  end if;

  -- 대상 행 잠금 후 삭제
  select * into v_row from public.signal_states where id = p_signal_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND', 'signal_id', p_signal_id);
  end if;

  -- 감사 로그용 닉네임: 1~20자, '@' 금지 (signal_edits.editor_nick 제약)
  v_nick := btrim(coalesce(auth.jwt() ->> 'nickname', ''));
  if v_nick = '' or char_length(v_nick) > 20 or position('@' in v_nick) > 0 then
    v_nick := btrim(split_part(coalesce(auth.jwt() ->> 'email', ''), '@', 1));
  end if;
  v_nick := replace(v_nick, '@', '');
  v_nick := left(v_nick, 20);
  if v_nick = '' then v_nick := '관리자'; end if;

  v_phase := case when v_row.phase in ('green', 'red') then v_row.phase else 'green' end;

  delete from public.signal_states where id = p_signal_id;

  -- append-only 감사 로그 1줄 (기존 signal_edits 기록은 건드리지 않음)
  insert into public.signal_edits
    (signal_id, green_sec, red_sec, warn_sec, phase_epoch_ms, phase, editor_id, editor_nick, note)
  values
    (p_signal_id,
     least(greatest(v_row.green_sec, 5), 180),
     least(greatest(v_row.red_sec, 5), 300),
     least(greatest(v_row.warn_sec, 3), 60),
     least(greatest(v_row.phase_epoch_ms, 1577836800000), 4102444800000),
     v_phase,
     v_uid,
     v_nick,
     v_note)
  returning edit_id, created_at into v_edit_id, v_created;

  return jsonb_build_object(
    'ok', true,
    'deleted', true,
    'signal_id', p_signal_id,
    'audit_logged', true,
    'audit', jsonb_build_object(
      'edit_id', v_edit_id,
      'signal_id', p_signal_id,
      'green_sec', v_row.green_sec,
      'warn_sec', v_row.warn_sec,
      'red_sec', v_row.red_sec,
      'phase', v_phase,
      'editor_nick', v_nick,
      'note', v_note,
      'created_at', v_created
    )
  );
end;
$$;

comment on function public.admin_delete_calibration(text) is
  '관리자 보정 삭제: signal_states 행 삭제(원본 기본값 복원) + signal_edits 에 [보정 삭제] 감사 로그 1줄 기록. is_moderator() 필수 · security definer';

revoke all on function public.admin_delete_calibration(text) from public, anon;
grant execute on function public.admin_delete_calibration(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 3) 실행 후 확인 쿼리 (선택)
-- ----------------------------------------------------------------------------
-- select proname, prosecdef from pg_proc where pronamespace = 'public'::regnamespace and proname = 'admin_delete_calibration';
-- select polname, polcmd from pg_policy where polrelid = 'public.signal_states'::regclass and polname = 'signal_states_moderator_delete';
-- select grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and table_name='signal_states' and grantee='authenticated';
