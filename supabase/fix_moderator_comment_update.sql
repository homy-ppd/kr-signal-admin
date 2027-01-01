-- ============================================================================
-- 초록불 지도 · 운영자(moderator/admin) 댓글 숨김·공개 복구 권한 복구 SQL (idempotent)
-- ----------------------------------------------------------------------------
-- 왜 필요한가요?
--   · 2026-12-31 에 적용한 allow_own_comment_edit_delete.sql 이
--       revoke update, delete on public.signal_comments from anon, authenticated;
--     를 실행한 뒤 grant update (body) 만 남겨서, admin_rls.sql 의
--       grant update (moderation_status, report_count) ...;
--     컬럼 권한이 회수되었습니다. (관리자 콘솔에서 "숨김 처리하지 못했어요 ·
--     permission denied for table signal_comments" 오류)
--   · 같은 SQL 이 만든 BEFORE UPDATE 트리거 public.signal_comments_before_update() 가
--     moderation_status · report_count 변경과 숨김 상태 행 수정을 전부 막아,
--     운영자의 「숨김 처리 / 공개 복구 / 숨김 유지」까지 차단하고 있었습니다.
--
-- 이 파일이 하는 일
--   1) signal_comments 컬럼 UPDATE 권한 재부여
--      - 기존 grant update (body) · grant delete 는 그대로 유지합니다.
--      - grant update (moderation_status, report_count) 를 다시 부여합니다.
--   2) 관리자(moderator · admin) 정책을 admin_rls.sql 과 동일하게 idempotent 재보장
--      - signal_comments_moderator_read · signal_comments_moderator_update
--      - signal_reports_moderator_read · signal_reports_moderator_delete
--      - grant delete on public.signal_reports to authenticated (신고 기록 정리용)
--   3) BEFORE UPDATE 트리거 함수 교체
--      - public.is_moderator() 가 true 면(moderator · admin) moderation_status · report_count
--        변경과 숨김 행 수정을 허용하고, 보호 컬럼(comment_id · signal_id · author_id ·
--        created_at) 변경만 계속 차단합니다.
--      - 일반 사용자는 기존 규칙 그대로: moderation_status · report_count 변경 차단,
--        old.moderation_status 가 visible 이 아니면 차단, body trim 후 2자 미만 차단.
--      - is_moderator() 가 NULL 이면 coalesce 로 false 처리(일반 사용자).
--      - security definer · set search_path = public 유지.
--   4) 변경한 함수 정의를 PostgREST 스키마 캐시에 알립니다.
--
-- 실행 방법
--   · Supabase 대시보드 SQL Editor 에 이 파일 전체를 붙여넣고 Run 한 번 누르면 됩니다.
--     https://supabase.com/dashboard/project/aevucdwmfnqmxzpsnsfa/sql/new
--   · 여러 번 실행해도 안전합니다(idempotent).
--   · 실행 순서: schema.sql → lock_api_signals.sql → kr_features.sql → allow_own_comment_edit_delete.sql
--               → admin_rls.sql → admin_team_and_regions.sql → admin_users.sql → ★ 이 파일
--   · 이 파일에는 비교 연산자 기호(꺾쇠 괄호)를 쓰지 않았습니다(채팅 복붙 안전).
--   · 비밀값 · 서비스 키 · 실제 UUID 는 없습니다.
-- ============================================================================

-- 1) 테이블 RLS 유지
alter table public.signal_comments enable row level security;
alter table public.signal_reports enable row level security;

-- 2) 신호 댓글 컬럼 UPDATE 권한 재부여
--    · allow_own_comment_edit_delete.sql 의 grant update (body) · grant delete 는 유지
--    · 관리자 숨김/복구용 moderation_status · report_count 권한을 다시 부여
grant update (moderation_status, report_count) on public.signal_comments to authenticated;
grant update (body) on public.signal_comments to authenticated;
grant delete on public.signal_comments to authenticated;

-- 3) signal_comments 관리자 정책 재보장 (admin_rls.sql 4) 항목과 동일)
drop policy if exists "signal_comments_moderator_read" on public.signal_comments;
create policy "signal_comments_moderator_read"
  on public.signal_comments for select to authenticated
  using (public.is_moderator());

drop policy if exists "signal_comments_moderator_update" on public.signal_comments;
create policy "signal_comments_moderator_update"
  on public.signal_comments for update to authenticated
  using (public.is_moderator())
  with check (
    public.is_moderator()
    and moderation_status in ('visible', 'hidden_pending_review', 'removed')
  );

-- 4) signal_reports 관리자 정책·DELETE 권한 재보장 (admin_rls.sql 5) 항목과 동일)
--    · 공개 복구 시 signal_reports.delete().eq('comment_id', ...) 로 신고 기록을 정리합니다.
drop policy if exists "signal_reports_moderator_read" on public.signal_reports;
create policy "signal_reports_moderator_read"
  on public.signal_reports for select to authenticated
  using (public.is_moderator());

drop policy if exists "signal_reports_moderator_delete" on public.signal_reports;
create policy "signal_reports_moderator_delete"
  on public.signal_reports for delete to authenticated
  using (public.is_moderator());

revoke delete on public.signal_reports from anon, authenticated;
grant delete on public.signal_reports to authenticated;

-- 5) BEFORE UPDATE 트리거 함수 교체 (운영자 허용 · 일반 사용자 규칙 유지)
create or replace function public.signal_comments_before_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_mod boolean := coalesce(public.is_moderator(), false);
begin
  -- 보호 컬럼(comment_id · signal_id · author_id · created_at)은 운영자도 변경 불가
  if new.comment_id is distinct from old.comment_id
     or new.signal_id is distinct from old.signal_id
     or new.author_id is distinct from old.author_id
     or new.created_at is distinct from old.created_at then
    raise exception 'FORBIDDEN_COLUMN: 보호 컬럼은 수정할 수 없어요.'
      using errcode = '42501';
  end if;

  -- 운영자(moderator · admin): moderation_status · report_count 변경과
  -- 숨김(hidden_pending_review · removed) 상태 행의 수정을 허용합니다.
  -- pg_trigger_depth() 가 1 보다 크면 내부 트리거(신고 누적 자동 숨김
  -- signal_reports_after_insert 등)의 중첩 UPDATE 이므로 허용합니다.
  if v_is_mod or pg_trigger_depth() not between 0 and 1 then
    new.body := left(btrim(new.body), 80);
    return new;
  end if;

  -- 일반 사용자: moderation_status · report_count 변경 금지 (본문만 수정 가능)
  if new.moderation_status is distinct from old.moderation_status
     or new.report_count is distinct from old.report_count then
    raise exception 'FORBIDDEN_COLUMN: 댓글은 본문만 수정할 수 있어요.'
      using errcode = '42501';
  end if;

  -- 일반 사용자: 지금 공개(visible) 상태인 댓글만 수정 가능
  if old.moderation_status is distinct from 'visible' then
    raise exception 'COMMENT_HIDDEN: 숨김·검토 대기 중인 댓글은 수정할 수 없어요.'
      using errcode = '42501';
  end if;

  -- 일반 사용자: 본문 정리 후 2자 이상 (2자 미만이면 차단)
  new.body := left(btrim(new.body), 80);
  if char_length(new.body) between 0 and 1 then
    raise exception 'INVALID_BODY: 내용을 두 글자 이상 적어 주세요.'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_signal_comments_before_update on public.signal_comments;
create trigger trg_signal_comments_before_update
  before update on public.signal_comments
  for each row execute function public.signal_comments_before_update();

comment on function public.signal_comments_before_update() is
  '댓글 수정 트리거: 운영자(moderator/admin)와 내부 트리거는 숨김·공개 복구와 숨김 행 수정 허용, 일반 사용자는 본문만(공개 행 · 2자 이상) (fix_moderator_comment_update.sql)';

-- 6) PostgREST 스키마 캐시 갱신 알림
notify pgrst, 'reload schema';

-- 확인용 (적용 후 SQL Editor 에서 실행해 보기):
--   select grantee, privilege_type, column_name from information_schema.column_privileges
--    where table_name = 'signal_comments' and grantee = 'authenticated' order by column_name;
--   select policyname, cmd from pg_policies
--    where tablename in ('signal_comments', 'signal_reports') and policyname like '%moderator%' order by tablename, policyname;
--   select tgname, proname from pg_trigger t join pg_proc p on p.oid = t.tgfoid
--    where t.tgrelid = 'public.signal_comments'::regclass;
