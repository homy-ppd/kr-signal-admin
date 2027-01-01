-- ============================================================================
-- 초록불 지도 · 관리자 콘솔 권한(RLS) + Realtime 패키지
-- 상태: ★ 미실행 · 승인 대기 ★  (박대원 님 승인 후 Supabase SQL Editor 에서 실행)
-- ----------------------------------------------------------------------------
-- 실행 순서 (기존 순서 유지):
--   schema.sql → lock_api_signals.sql → (rate_limit_patch.sql) → kr_features.sql → ★ 이 파일
--   · 여러 번 실행해도 안전(idempotent)합니다.
--   · 이 파일은 관리자(운영자)만 운영 데이터를 읽고/고칠 수 있게 DB(RLS)에서 강제합니다.
--     브라우저(관리자 콘솔)에는 공개 publishable/anon 키만 들어가고,
--     관리자 여부는 오직 signal_moderators 테이블 + is_moderator() 로만 판단합니다.
--   · Realtime: postgres_changes 이벤트는 구독자 JWT 의 원본 테이블 SELECT RLS 를 따르고,
--     관리자 콘솔이 여는 private 채널(kr-signal-admin-live)은 7-b) realtime.messages RLS 로
--     관리자만 구독할 수 있습니다.
--   · RPC·뷰·스토리지 범위 점검은 아래 9) 검증용 쿼리와 README "보안 강화 점검" 참고.
--   · 비밀(secret / service_role) 키는 절대 브라우저·앱 코드·저장소에 넣지 않습니다.
--     관리자 지정은 SQL Editor(소유자 권한)에서만 합니다.
--   · 이메일은 어느 테이블에도 저장하지 않습니다(작성자 식별은 auth.users uuid만).
-- ============================================================================

-- ────────────────────────────────────────────────────────────────────────────
-- 1) 관리자 명단 테이블
--    · SELECT 정책: 로그인한 사용자가 "자기 행"만 읽기 (콘솔의 권한 확인 쿼리용)
--    · INSERT/UPDATE/DELETE 정책 없음 + 권한 회수 → authenticated 는 명단을 못 바꿈
--    · Supabase 대시보드 / SQL Editor(또는 service_role 서버 작업)만 등록 가능
-- ────────────────────────────────────────────────────────────────────────────
create table if not exists public.signal_moderators (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  role       text not null default 'moderator' check (role in ('admin', 'moderator')),
  note       text check (note is null or char_length(note) <= 120),
  created_at timestamptz not null default now()
);

comment on table public.signal_moderators is
  '초록불 지도 관리자 명단 — signal_moderators 에 있는 auth.users uuid 만 관리자 콘솔(RLS)에 접근 가능';

alter table public.signal_moderators enable row level security;

revoke all on public.signal_moderators from anon, authenticated;
grant select on public.signal_moderators to authenticated;

drop policy if exists "signal_moderators_select_self" on public.signal_moderators;
create policy "signal_moderators_select_self"
  on public.signal_moderators
  for select
  to authenticated
  using (user_id = auth.uid());

-- ────────────────────────────────────────────────────────────────────────────
-- 2) is_moderator() — 현재 로그인 사용자가 관리자인지 (security definer 로 명단 조회)
--    · anon 은 실행 불가(권한 회수) · auth.uid() 가 없으면 false
-- ────────────────────────────────────────────────────────────────────────────
create or replace function public.is_moderator()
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
  );
$$;

comment on function public.is_moderator() is
  '관리자 여부 판정: signal_moderators 에 auth.uid() 가 있는지 (관리자 RLS 정책에서 사용)';

revoke all on function public.is_moderator() from public, anon;
grant execute on function public.is_moderator() to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 3) support_tickets — 관리자 전체 조회 + 상태 변경(접수→처리 중→완료)
--    기존 정책(본인 INSERT/SELECT)은 그대로 유지되고 관리자 정책이 OR 로 더해집니다.
-- ────────────────────────────────────────────────────────────────────────────
drop policy if exists "support_tickets_moderator_read" on public.support_tickets;
create policy "support_tickets_moderator_read"
  on public.support_tickets for select to authenticated
  using (public.is_moderator());

drop policy if exists "support_tickets_moderator_update" on public.support_tickets;
create policy "support_tickets_moderator_update"
  on public.support_tickets for update to authenticated
  using (public.is_moderator())
  with check (
    public.is_moderator()
    and status in ('open', 'in_review', 'resolved', 'closed')
  );

-- 상태 컬럼만 UPDATE 허용 (티켓 내용·작성자 위조 불가). DELETE 권한 없음.
revoke update, delete on public.support_tickets from anon, authenticated;
grant update (status) on public.support_tickets to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 4) signal_comments — 관리자 전체 조회 + 숨김/공개 복구(검토 대기 → 공개/숨김 확정)
--    공개(visible) 댓글은 기존처럼 누구나 읽습니다. 관리자는 숨김 댓글까지 봅니다.
-- ────────────────────────────────────────────────────────────────────────────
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

-- 상태·신고 수 컬럼만 UPDATE 허용 (본문·작성자·signal_id 위조 불가)
revoke update, delete on public.signal_comments from anon, authenticated;
grant update (moderation_status, report_count) on public.signal_comments to authenticated;

-- ────────────────────────────────────────────────────────────────────────────
-- 5) signal_reports — 관리자 전체 조회 + (공개 복구 시) 신고 기록 정리용 DELETE
--    · 신고 행은 사용자가 만들고, 관리자만 지울 수 있습니다.
--    · 공개 복구 후 옛 신고가 남아 있으면 다음 신고 한 번에 다시 3건으로 집계되어
--      곧바로 숨김 처리되므로, 복구 시 신고 기록을 함께 비웁니다.
-- ────────────────────────────────────────────────────────────────────────────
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

-- ────────────────────────────────────────────────────────────────────────────
-- 6) locked_signal_prefixes · locked_signal_ids — 읽기는 공개, 변경은 관리자만
--    (기존 lock_api_signals.sql 의 "읽기만 공개" 정책 위에 관리자 쓰기 정책을 추가)
-- ────────────────────────────────────────────────────────────────────────────
grant insert, update, delete on public.locked_signal_prefixes to authenticated;

drop policy if exists "locked_signal_prefixes_moderator_insert" on public.locked_signal_prefixes;
create policy "locked_signal_prefixes_moderator_insert"
  on public.locked_signal_prefixes for insert to authenticated
  with check (public.is_moderator());

drop policy if exists "locked_signal_prefixes_moderator_update" on public.locked_signal_prefixes;
create policy "locked_signal_prefixes_moderator_update"
  on public.locked_signal_prefixes for update to authenticated
  using (public.is_moderator())
  with check (public.is_moderator());

drop policy if exists "locked_signal_prefixes_moderator_delete" on public.locked_signal_prefixes;
create policy "locked_signal_prefixes_moderator_delete"
  on public.locked_signal_prefixes for delete to authenticated
  using (public.is_moderator());

grant insert, update, delete on public.locked_signal_ids to authenticated;

drop policy if exists "locked_signal_ids_moderator_insert" on public.locked_signal_ids;
create policy "locked_signal_ids_moderator_insert"
  on public.locked_signal_ids for insert to authenticated
  with check (public.is_moderator());

drop policy if exists "locked_signal_ids_moderator_update" on public.locked_signal_ids;
create policy "locked_signal_ids_moderator_update"
  on public.locked_signal_ids for update to authenticated
  using (public.is_moderator())
  with check (public.is_moderator());

drop policy if exists "locked_signal_ids_moderator_delete" on public.locked_signal_ids;
create policy "locked_signal_ids_moderator_delete"
  on public.locked_signal_ids for delete to authenticated
  using (public.is_moderator());

-- 참고: signal_edits(보정 이력)는 schema.sql 에서 이미 누구나 읽기(public read)라
--       관리자 콘솔의 "최근 보정" 탭이 별도 정책 없이 읽을 수 있습니다. 추가·삭제 정책은 두지 않습니다.

-- ────────────────────────────────────────────────────────────────────────────
-- 7) Realtime — 관리자 콘솔이 구독하는 4개 테이블을 supabase_realtime 에 추가
--    · 실시간 이벤트도 구독자 JWT 의 SELECT RLS 를 따릅니다.
--      → 관리자(위 moderator_read 정책)만 전체 행 이벤트를 받고,
--        일반 사용자는 자기 행(own)만 받습니다.
--    · UPDATE/DELETE 이벤트의 old 값 식별을 위해 replica identity full 설정
-- ────────────────────────────────────────────────────────────────────────────
do $$
declare
  t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;

  foreach t in array array['support_tickets', 'signal_comments', 'signal_reports', 'signal_edits']
  loop
    if not exists (
      select 1
        from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

alter table public.support_tickets replica identity full;
alter table public.signal_comments replica identity full;
alter table public.signal_reports replica identity full;
alter table public.signal_edits    replica identity full;

-- 스키마 변경을 PostgREST 에 즉시 반영
notify pgrst, 'reload schema';

-- ────────────────────────────────────────────────────────────────────────────
-- 7-b) Realtime 채널 구독 자체를 관리자만 — Realtime Authorization (private channel)
--    · 관리자 콘솔은 채널을 { config: { private: true } } 로 구독합니다 (admin.js).
--    · private 채널은 realtime.messages 의 RLS 를 통과한 JWT 만 구독할 수 있습니다.
--      → 비관리자 authenticated · anon 은 관리자 채널(kr-signal-admin-live) 구독 자체가 거부됩니다.
--      → postgres_changes 이벤트는 추가로 원본 테이블 SELECT RLS 를 따릅니다
--        (support_tickets · signal_comments · signal_reports · signal_edits = moderator_read 정책).
--    · 실시간 메시지 테이블이 있는 Supabase 프로젝트에서만 실행됩니다(idempotent).
--    · 참고: Realtime Authorization 은 private 채널에만 적용됩니다. 일반 사용자 앱의
--      public 채널(postgres_changes)은 각 테이블의 기존 RLS 정책을 그대로 따릅니다.
-- ────────────────────────────────────────────────────────────────────────────
do $$
begin
  if exists (
    select 1 from information_schema.tables
     where table_schema = 'realtime' and table_name = 'messages'
  ) then
    execute 'drop policy if exists "kr_admin_realtime_read_moderator_only" on realtime.messages';
    execute $p$
      create policy "kr_admin_realtime_read_moderator_only"
        on realtime.messages for select to authenticated
        using (
          public.is_moderator()
          and (select realtime.topic()) = 'kr-signal-admin-live'
        )
    $p$;

    execute 'drop policy if exists "kr_admin_realtime_write_moderator_only" on realtime.messages';
    execute $p$
      create policy "kr_admin_realtime_write_moderator_only"
        on realtime.messages for insert to authenticated
        with check (
          public.is_moderator()
          and (select realtime.topic()) = 'kr-signal-admin-live'
        )
    $p$;
  end if;
end $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 8) 첫 관리자 등록 (박대원 님 계정) — ★ 주석 템플릿 ★
--    · 실제 UUID 는 추측하지 않습니다. Supabase Dashboard → Authentication → Users
--      에서 본인 계정의 UUID 를 복사해 아래 한 줄의 자리표시자를 바꿔 실행하세요.
--      (또는 아래 SELECT 로 이메일과 UUID 를 확인)
--
--    select id, email, created_at from auth.users order by created_at desc limit 10;
--
--    insert into public.signal_moderators (user_id, role)
--    values ('PASTE-YOUR-AUTH-USER-UUID-HERE', 'admin')
--    on conflict (user_id) do update set role = excluded.role;
--
--    · 관리자 해제: delete from public.signal_moderators where user_id = '...';
--    · 이 SQL 로 등록된 계정만 관리자 콘솔에 들어갈 수 있습니다.
-- ────────────────────────────────────────────────────────────────────────────

-- ────────────────────────────────────────────────────────────────────────────
-- 9) 검증용 (참고 — 주석을 풀고 실행해 확인)
-- ────────────────────────────────────────────────────────────────────────────
-- select public.is_moderator();  -- 관리자 계정 JWT 로 호출 시 true
-- select tablename, rowsecurity from pg_tables
--   where schemaname = 'public'
--     and tablename in ('signal_moderators','support_tickets','signal_comments','signal_reports','locked_signal_prefixes','locked_signal_ids');
-- select tablename from pg_publication_tables
--   where pubname = 'supabase_realtime' and schemaname = 'public'
--   order by tablename;   -- signal_comments, signal_edits, signal_reports, signal_states, support_tickets ...
-- select policyname, tablename, cmd from pg_policies
--   where schemaname = 'public' and policyname like '%moderator%' order by tablename, policyname;
--
-- -- (7-b) Realtime private 채널 정책 확인
-- select relname, relrowsecurity from pg_class where oid = 'realtime.messages'::regclass;
-- select policyname, cmd, qual from pg_policies
--   where schemaname = 'realtime' and tablename = 'messages' order by policyname;
--
-- -- RPC·뷰·스토리지 범위 점검 (관리자 전용 백도어가 없는지)
-- select proname, prosecdef from pg_proc
--   where pronamespace = 'public'::regnamespace and prosecdef
--   order by proname;                          -- security definer 함수는 is_moderator() 뿐이어야 함
-- select table_name, security_invoker from information_schema.views
--   where table_schema = 'public' order by table_name;   -- 뷰는 security_invoker=YES 여야 함
-- select id, name, public from storage.buckets;
-- select policyname, tablename, cmd from pg_policies where schemaname = 'storage';
