# 초록불 지도 · 관리자 콘솔 (`web-apps/kr-signal-admin/`)

박대원 님이 들어 주신 피드백·수정사항·신고를 **바로바로(실시간)** 확인하고 처리하는 운영 콘솔입니다.
기존 일반 사이트(`homy-ppd/kr-signal`)와는 완전히 분리된 독립 폴더이며, 그쪽 파일은 수정·배포하지 않았습니다.

- 구성: `index.html` · `styles.css` · `admin.js` · `vendor/supabase.min.js`(v2.121.0 UMD, MIT) · `data/index.json`(커버리지 스냅샷) · `supabase/admin_rls.sql` · `supabase/admin_team_and_regions.sql` · `supabase/allow_calibration_delete.sql` · `supabase/admin_users.sql` · `supabase/admin_promote_superadmin.sql` · `supabase/fix_moderator_comment_update.sql` (★ SQL 모두 미실행·승인 대기)
- 로컬 실행: `cd web-apps/kr-signal-admin && python3 -m http.server 8080` → `http://localhost:8080/`
- 라이브: `https://homy-ppd.github.io/kr-signal-admin/` — GitHub Pages(`.github/workflows/pages.yml`). 배포 빌드에서 `ENABLE_DEMO_PREVIEW = false`(프로덕션)로 바꾸고 `KAKAO_JS_KEY`는 `workflow_dispatch` 입력·저장소 secret/variable 로만 주입합니다(저장소에는 자리표시자만).

---

## 1. 보안 게이트 — "관리자만 들어갈 수 있게"

| 단계 | 동작 |
|---|---|
| ① 로그인 화면 | 이메일(아이디) + 비밀번호 입력 → `supabase.auth.signInWithPassword` (`autocomplete="username"` / `current-password`). **비밀번호는 HTML/JS 어디에도 하드코딩하지 않았습니다.** |
| ② 권한 확인 | 로그인 직후 `signal_moderators` 에서 `user_id = auth.uid()` 행을 조회(RLS: 본인 행만 SELECT). **이 확인을 통과하기 전에는 운영 테이블을 단 한 번도 요청하지 않습니다.** |
| ③ 권한 없음 | `"관리자 권한이 없는 계정이에요"` 안내 + **로그아웃 버튼**. 앱 셸·데이터·지도·도우미 전부 차단. |
| ④ 확인 실패 | fail-closed — 권한 테이블 조회가 오류면 자동 로그아웃 후 게이트에 머묾. |
| ⑤ 세션 만료 | `expires_at` 타이머 + 탭 복귀 시 `getSession()` 재확인 + API 401/JWT 만료 감지 + `onAuthStateChange(SIGNED_OUT)` → "세션이 만료됐어요" 안내 후 데이터 폐기·게이트 복귀. |
| ⑥ 로그인 시도 제한 | 연속 5회 실패 시 30초 입력 잠금(UX 보조·클라이언트) + Supabase Auth 서버 rate limit(429)·캡차 오류를 안내 문구로 변환. 진짜 제한은 Supabase Auth 서버가 담당(§1-1 ⑤). |
| ⑦ 비밀키 금지 | 공개 메타(`supabase-url`, `supabase-anon-key`)만 사용. `service_role`/`secret` 키는 값·안내문 모두 금지(입력창에 넣어도 거부). |
| ⑧ 실제 차단 | 브라우저 UI와 별개로 **DB RLS(`signal_moderators` + `is_moderator()`)** 가 비관리자·anon 의 접근을 차단합니다. (`supabase/admin_rls.sql`, 승인 후 실행) |

### 연결된 공개 메타 (kr-signal 과 동일)
- `supabase-url`: `https://aevucdwmfnqmxzpsnsfa.supabase.co`
- `supabase-anon-key`: `sb_publishable_qSoPkOU-2WSMagEu2kFi5w_pqMGlw3M`
- 게이트 하단 "연결 대상" 에서 다른 프로젝트의 **공개 URL·publishable 키**로 바꿀 수 있습니다(sessionStorage 에만 보관).
- 카카오 키는 `index.html` 의 `<meta name="kakao-js-key" content="__KAKAO_JS_KEY__">` **자리표시자만** 있으며 저장소에 실제 키를 하드코딩하지 않습니다.

### 데모 미리보기 (실데이터와 완전 분리)
- 게이트의 **`미리보기(데모 데이터)`** 버튼(또는 `#demo`)으로 진입하며, 화면 상단에 **`데모 데이터 · 실서버 미연결`** 배지가 항상 표시됩니다.
- 데모에서의 상태 변경·댓글 복구·지도 편집·되돌리기는 **이 화면(브라우저) 안에서만** 적용되고 서버로 전송하지 않습니다.
- `admin.js` 최상단:
  ```js
  var ENABLE_DEMO_PREVIEW = true;   // 실제 배포 시 false 로 바꾸면 버튼·#demo 진입이 완전히 막힘
  ```
  검증 E에서 `false` 빌드로 버튼 숨김 + `#demo` 진입 차단 + 해시 제거까지 확인했습니다.
- **로컬 호스트 가드(2차 방어선)**: `IS_LOCAL_HOST`(`localhost`·`127.0.0.1`·`::1`)가 아니면 플래그와 무관하게 `DEMO_ALLOWED=false`가 되어 데모 버튼·`#demo` 진입이 막힙니다(`DEMO_ALLOWED = ENABLE_DEMO_PREVIEW && IS_LOCAL_HOST`). GitHub Pages 같은 프로덕션 호스트에서 깜빡하고 플래그를 안 끄더라도 데모가 열리지 않습니다(검증 E2).

---

## 1-1. 보안 강화 점검 (누루 02:47 피드백 반영)

### ① Realtime 구독도 관리자만 (RLS)
- **postgres_changes**: 실시간 이벤트는 구독자 JWT의 **원본 테이블 SELECT RLS**를 그대로 따릅니다. `admin_rls.sql`의 `*_moderator_read` 정책으로 관리자만 전체 행을 받고, 일반 사용자는 기존 정책(본인 행·공개 댓글) 범위만 받습니다.
- **private 채널**: 콘솔은 `sb.channel('kr-signal-admin-live', { config: { private: true } })`로 구독합니다. `admin_rls.sql` 7-b)가 `realtime.messages`에 RLS를 켜고 `kr_admin_realtime_read_moderator_only` / `kr_admin_realtime_write_moderator_only` 정책(`public.is_moderator()` + `realtime.topic() = 'kr-signal-admin-live'`)을 idempotent하게 추가하므로, 비관리자 authenticated·anon은 채널 구독 자체가 거부됩니다.
- `realtime.messages`가 없는 프로젝트에서는 7-b 블록이 아무 것도 하지 않고 넘어갑니다(DO 블록 존재 확인).
- 참고: Realtime Authorization은 private 채널에만 적용되며, 일반 사용자 앱의 public `postgres_changes` 구독은 각 테이블의 기존 RLS 정책이 계속 담당합니다.

### ② `service_role` 키 미포함 재검증
- 프론트 번들(`index.html`·`admin.js`·`styles.css`)에는 공개 `supabase-url`과 `sb_publishable_…` 키만 있습니다.
- `service_role`·`sb_secret_…` 키 값, JWT(`eyJ…`) 형태 토큰은 어느 파일에도 없습니다. `admin.js`의 `service_role` 문자열은 입력 거부 가드(`looksLikeSecretKey`)에만 등장합니다.
- 재검증 명령:
  ```bash
  grep -rnE "sb_secret_|eyJ[A-Za-z0-9_-]{10,}\." web-apps/kr-signal-admin/index.html web-apps/kr-signal-admin/admin.js web-apps/kr-signal-admin/styles.css
  grep -rn "service_role" web-apps/kr-signal-admin/admin.js   # 가드(looksLikeSecretKey)만 나와야 함
  ```
- 공개 키로 로그인해도 서버에서는 `signal_moderators` + `is_moderator()` RLS가 권한을 판정합니다.

### ③ RPC · 뷰 · 스토리지 범위
- **RPC**: security definer 함수는 `public.is_moderator()` 하나뿐이며 `anon` 실행 권한을 회수했습니다(`grant execute … to authenticated`). 관리자용 추가 RPC를 만들 때는 반드시 `if not public.is_moderator() then raise exception` 가드를 넣습니다.
- **뷰**: 관리자 전용 뷰를 만들지 않았습니다. 뷰를 추가하면 `security_invoker = true`로 만들어 호출자 RLS를 따르게 합니다.
- **스토리지**: 관리자 콘솔은 스토리지를 쓰지 않습니다. 첨부 저장이 필요해지면 `public = false` 비공개 버킷 + `is_moderator()` 정책으로만 엽니다.
- 점검용 쿼리는 `supabase/admin_rls.sql` 9)에 주석으로 있습니다(`pg_proc` security definer, `information_schema.views.security_invoker`, `storage.buckets`).

### ④ 프로덕션 배포 체크리스트
- [ ] `admin.js` 최상단 **`var ENABLE_DEMO_PREVIEW = false;`** (필수). 로컬이 아닌 호스트에서는 `IS_LOCAL_HOST` 가드가 2차로 막지만, 플래그 자체를 끄는 것이 1차 규칙입니다.
- [ ] 배포 후 GitHub Pages 주소에서 "미리보기(데모 데이터)" 버튼이 안 보이고 `#demo`로도 진입되지 않는지 확인.
- [ ] `supabase/admin_rls.sql` 실행 + Dashboard → Authentication → Users에서 본인 UUID로 `signal_moderators` 첫 관리자 1줄 등록.
- [ ] `index.html`의 `__KAKAO_JS_KEY__`만 배포 빌드에서 치환(키는 도메인 제한), 공개 `supabase-url`·publishable 키는 그대로.
- [ ] `service_role` 키·JWT·비밀번호가 저장소·번들에 없는지 위 grep으로 확인.
- [ ] Supabase Auth Rate Limits·캡차 설정 확인(아래 ⑤).
- [ ] HTTPS(GitHub Pages)로만 배포하고, 콘솔 에러 0·Realtime 연결됨을 실기기에서 확인.

### ⑤ Supabase Auth rate limit · 캡차 · 세션 만료
- 클라이언트의 "연속 5회 실패 → 30초 잠금"은 UX 보조일 뿐 우회 가능하므로, 서버 측 제한을 함께 켭니다.
- **Rate Limits**: Supabase Dashboard → Authentication → Rate Limits에서 이메일 로그인 시도와 토큰 갱신 한도를 낮게 설정합니다. 429 응답은 `translateLoginError`가 "로그인 시도가 너무 많아요… (Supabase Auth 제한)"으로 안내합니다.
- **캡차(CAPTCHA)**: Authentication → Attack Protection에서 hCaptcha/Turnstile을 켤 수 있습니다. 켜면 `signInWithPassword`에 `options.captchaToken`을 넘겨야 하므로 로그인 화면에 위젯 연동이 필요합니다(현재 빌드는 캡차 토큰 미연동 · 서버 rate limit + 클라이언트 5회 잠금으로 운영). `captcha_failed` 응답은 "보안 확인(캡차)을 통과하지 못했어요…"로 안내합니다.
- **세션 만료**: `expires_at` 타이머 + 탭 복귀 시 `getSession()` 재확인 + API 401/JWT 만료(`PGRST301`/`PGRST303`) 감지 + `onAuthStateChange(SIGNED_OUT)` → 데이터 폐기 후 게이트 복귀(검증 D).

---

## 2. 화면 구성

- **요약 카드 4종**(클릭하면 해당 탭 이동): 미처리 문의(접수+처리 중) · 검토 대기 댓글 · 오늘 보정 수 · API 잠금 신호(활성 접두사+개별 ID).
- **탭 7개**
  1. `문의·제보` — `support_tickets`, **상태 필터 칩(`전체 / 미답변 / 접수 / 처리 중 / 완료`) + 미답변 건수 배지** + 유형 필터, 카드 상단 메타(상태 배지 · 유형 칩 · 복사 가능한 접수번호 · 시간), 본문 → 연결 신호 코드 → **운영팀 답장 박스**(빠른 템플릿 3개 · 글자 수 1~500자 · `답장 보내기` · `답장 + 완료 처리` · `답장 수정`), 상태 셀렉트 `접수(open)`→`처리 중(in_review)`→`완료(resolved)`(+종료 closed), 신호 ID 클릭 = 복사 + 토스트, `지도에서 보기` 버튼.
  2. `댓글·신고` — `signal_comments`/`signal_reports`, `hidden_pending_review` 우선 정렬, **`공개 복구`**(visible + report_count 0 + 신고 기록 삭제) / **`숨김 유지`**(removed) / `숨김 검토로`, 신고 사유 목록.
  3. `최근 보정` — `signal_edits`, 닉네임·신호 ID·변경 값(초록/점멸/빨강/주기)·**신뢰도**(signal_states.confirm_count 기준 높음≥3·보통2·낮음1)·**이상값 경고**(초록 8~90초 · 빨강 15~180초 · 점멸 3~20초 · 주기 30~240초 밖)·**작성자 신뢰 배지**(`trusted`→`✓ 신뢰` · `caution`→`주의`).
  4. `지도·신호` — 아래 3장.
  5. `통계·잠금` — `data/index.json` 시도별 커버리지 막대(14개 시도, 총 104,697곳) + `locked_signal_prefixes`/`locked_signal_ids` 현황 + 지도 잠금 데모 신호.
  6. `운영진` — 최고관리자(`admin`) 전용 **부관리자 이메일 초대·해제 + 최고관리자 격상·강등(메인 책임자 전용 · 메인 책임자 보호)** (아래 3-1 · 3-5).
  7. `주요 지역` — **주요 지역(상단 지역 칩·전국 현황 바로가기) 편집·저장** → 일반 사이트(kr-signal)에 실시간 반영 (아래 3-1).
- **반응형**: 데스크톱 ≥1024 사이드바, ≤1023 상단 7탭 바(390px에서는 탭 바를 가로로 스크롤), 모바일 390×844에서 가로 오버플로 0.

### 돌발 제보 자동 배지 · 초록이 마스코트 · 서비스 현황 카드 · 로그아웃 완전 초기화 (2027-01-03)
- **`[돌발: ...]` 자동 파싱(DB 변경 0)**: 일반 사이트 `v2027.01.07` 의 1탭 돌발 제보가 `support_tickets.description` 앞에 붙이는 `[돌발: 신호 고장]` · `[돌발: 공사 중]` · `[돌발: 빙판·미끄럼]` 접두어를 화면에서만 읽습니다(`BURST_PREFIX_RE` · `parseBurst`). 원본 `description` 문자열은 그대로 보존하고, 카드 상단에 **🚨 신호 고장 / 🚧 공사 중 / ❄️ 빙판·미끄럼** 배지(`.burst-badge` + `돌발` 태그)를 띄우며 본문에는 접두어를 뺀 내용을 보여 줍니다.
- **돌발 제보 원탭 필터 칩**: 문의·제보 탭 상태 필터 줄 끝에 `🚨 돌발 제보` 칩을 추가했습니다. 숫자는 **미처리(접수 + 처리 중) 건수**, 돌발 제보가 없으면 `0`, 한 번 누르면 돌발 제보만 모아 보고 다시 누르면 해제됩니다. 기존 상태 필터 5종(`tstat-chip`) · 유형 필터 · 답장/템플릿/상태 변경/미답변 배지 동작은 그대로입니다.
- **초록이 마스코트**: `downloads/ai-mascot-choroki.png` 를 128px WebP data URI(약 2.3KB · `CHOROKI_AVA`)로 인라인해 추가 이미지 요청 0회로 **작업 도우미 FAB · 사이드바 · AI 헤더 · 업데이트 카드 아바타**에 적용했습니다. AI 응답 대기 로딩 말풍선은 초록이 아바타 + `Workers AI` 배지 + **`초록이가 확인 중…`** 로 표시합니다(감속 모션 존중). 기존 확인 후 원클릭 실행 버튼 · 신호 위치 미니 지도 카드 · `availableTabs` 환각 방어 · 신호 샤드 디코더는 그대로입니다.
- **`통계·잠금` 탭 — `서비스 현황 · 최근 업데이트` 카드**: 일반 사이트 `v2027.01.07 ~ v2027.01.08` 핵심 기능(초록이 마스코트 · 1초 출발 비교 · 극악 신호등 성적표 TOP 5 · 1탭 돌발 제보 · 계정별 데이터 분리/로그아웃 격리)을 요약하고 **`초록불 지도 ↗`**(`https://homy-ppd.github.io/kr-signal/`) · **`홍보 랜딩 ↗`**(`https://homy-ppd.github.io/kr-signal-landing/`) 바로 열기 링크를 둡니다(새 탭 · `noopener noreferrer`). 금지 문구 0건.
- **로그아웃 · 계정 전환 완전 초기화(`clearAdminSession`)**: 게이트로 돌아갈 때(`showGate`) 메모리 상태(티켓·댓글·신고·보정·신호 작업 공간·회원·운영진·지역·API 상태·AI 대화/초안/제안·되돌리기·탭을 `tickets` 로)와 DOM 목록·지도 마커·토스트·비밀번호 칸을 모두 비웁니다. 실서버 작업 공간 키는 계정 UID 별 **`kr_admin_ws_v1_live_<uid>`** 로 분리해 다음 계정에 다른 관리자의 신호·감사 로그가 보이지 않습니다. 로그아웃 뒤 늦게 도착한 데이터 로드·Workers AI 응답도 폐기합니다.

### 문의 답장 · 문의 탭 UI 개선 (2027-01-02)
- **운영팀 답장 (`support_tickets.admin_reply`)**: 각 문의 카드 안의 `운영팀 답장` 박스에서 1~500자 답장을 작성해 `답장 보내기`(상태 유지) 또는 `답장 + 완료 처리`(상태 `resolved` 함께)로 저장합니다. 저장 호출은 `update({ admin_reply, admin_replied_at, admin_replied_by, status? }).eq('ticket_no', …).select('*').maybeSingle()` 이며, DB 트리거가 `admin_replied_at/by` 를 서버에서 덮어씁니다. 이미 답장이 있으면 내용·시각·`답장 수정` 버튼을 보여 주고, 수정 모드에는 `취소` 가 있습니다. 빠른 템플릿(`확인했습니다. 반영할게요` · `현장 확인 후 업데이트했습니다` · `추가 정보가 필요해요`)을 누르면 입력칸에 바로 채워집니다. 글자 수(`N / 500`) 실시간 표시·빈 값/500자 초과 차단, 답장 내용은 `textContent` 로만 렌더합니다(XSS 방지).
- **SQL 미적용 방어**: `admin_reply` 컬럼/권한이 아직 없어 `42703` · `PGRST204` · `42501` 오류가 오면 `support_tickets_self_service_and_replies.sql 적용 후 답장할 수 있어요` 라고 카드와 토스트에 안내하고 입력한 초안은 그대로 둡니다. 이때도 기존 상태 변경(`update({ status })`)은 정상 동작합니다.
- **실시간**: 다른 관리자가 답장하면 `운영팀이 문의에 답장했어요`, 사용자가 본문을 수정하면 `사용자가 문의를 수정했어요`, 사용자가 문의를 삭제하면 `사용자가 문의를 삭제했어요` 토스트와 함께 카드가 즉시 갱신/제거됩니다. 회원 상세 서랍의 문의 타임라인에도 답장 한 줄 요약(`운영팀 답장` 배지 + 80자)이 보이고, 열려 있는 회원 상세에서 문의가 삭제되면 타임라인과 문의 수에서 빠집니다.
- **문의 탭 UI**: 상태 필터 5종(유형 필터와 조합 가능)과 눈에 띄는 `미답변 N건` 배지, 카드 상단 메타 순서(상태 배지 → 유형 칩 → 복사 가능한 접수번호 → 시간), 헤어라인으로 구분한 본문 → 연결 신호 → 운영팀 답장 박스 흐름으로 정리했습니다. 390px 모바일에서는 상태 칩 가로 스크롤·입력칸 16px·버튼 터치 높이 42px로 겹침/가로 넘침이 없습니다.

### 회원 신뢰 등급 · 승급 후보 · AI 연동 (2027-01-02)
- **회원 등급 3단계**: `일반(normal)` / `✓ 신뢰 회원(trusted)` / `주의(caution)` — DB 는 `kr-signal` 쪽 `community_phase2.sql` 이 만드는 `public.user_profiles.trust_level` · `trust_note` · `trust_updated_at` · `referred_by` 와 `public.trust_endorsements` · `admin_set_trust_level(p_user_id, p_level, p_note)` RPC 를 사용합니다(이 저장소에는 SQL 을 중복 생성하지 않았습니다).
- **회원 탭 목록**: 각 회원 카드에 신뢰 등급 배지 + `추천 N · 초대 N`(추천 = `trust_endorsements` 건수 · 초대 = `referred_by` 로 초대된 수) + **`승급 후보`** 배지(아직 `normal` 이면서 보정 `edit_count >= 5` 또는 추천 `endorsement_count >= 3`). 요약 칩에 `✓ 신뢰 회원` · `주의` · `승급 후보` 건수를 추가했습니다.
- **회원 상세 서랍(최고관리자 전용)**: `#udTrust` 신뢰 패널 — 현재 등급 배지 · 승급 후보 · `추천 N · 초대 N` · 세그먼트(`일반` / `✓ 신뢰 회원` / `주의`) · 선택 메모(120자 · 카운터) · **`등급 저장`**. 누르면 확인 모달(`관리자 확인 필요 · 신뢰 등급`, 대상 · 이전→새 등급 · 메모) → `[등급 저장]`을 눌러야만 `sb.rpc('admin_set_trust_level', { p_user_id, p_level, p_note })` 를 호출합니다. 저장하면 카드 · 서랍 · 최근 보정 배지가 즉시 갱신됩니다. 부관리자(moderator)는 회원 탭이 읽기 전용이므로 등급 편집 UI 없이 배지만 보이고(`canEditTrust()`), AI 변경 요청도 `최고관리자(admin)만 할 수 있어요` 로 안내합니다.
- **SQL 미적용 방어**: `community_phase2.sql` 미적용 오류(`PGRST202` · `42883` · `42703` · `42501` 등)면 회원 탭과 서랍에 `community_phase2.sql 적용 후 등급을 변경할 수 있어요` 안내 배너/메시지만 띄우고, 회원 목록 · 활동 내역 · 검색/정렬 · 실시간 · 다른 탭은 그대로 동작합니다. 신뢰 컬럼을 읽지 못하면 배지는 기본 `일반` 으로 표시됩니다. 일반 오류(`XX000` 등)는 저장 실패 메시지만 보여 주고 SQL 배너는 띄우지 않습니다.
- **실서버 데이터 보강**: `admin_list_users()` 결과가 `trust_level` · `endorsement_count` · `invite_count` 를 포함하면 그대로 쓰고, 없으면 로그인 직후 최고관리자에 한해 `user_profiles`(신뢰 컬럼 · `referred_by`)와 `trust_endorsements` 를 조용히 읽어 `State.trustMap` 에 보강합니다(회원 탭 30초 자동 갱신과 같은 주기).
- **작업 도우미 AI**: `tabCapabilities` 의 `회원` = `회원 목록·이메일·닉네임·활동 내역 열람 및 최고관리자의 신뢰 등급(일반/신뢰/주의) 변경 가능`. `"OO 신뢰 가능으로 바꿔"` / `"OO 신뢰 회원으로 올려줘"` / `"OO 주의로 바꿔"` (데모 · 실서버 공통 · 로컬 규칙과 Workers AI 답변 후처리 모두) → 해당 닉네임 회원을 찾아 **`[신뢰 회원으로 변경]`**(또는 `[주의로 변경]`) + **`[회원 탭 열기]`** 버튼을 제안합니다. 클릭 → 확인 모달(`신뢰 등급 변경 확인 (AI 제안)` · `관리자 확인 필요 · AI 제안`) → `[확인 후 실행]`을 눌러야만 RPC 가 호출됩니다(클릭 전 RPC 0). 못 찾으면 `「OO」 닉네임과 일치하는 회원을 찾지 못했어요` + `[회원 탭 열기]`, 이미 같은 등급이면 `이미 [✓ 신뢰 회원] 등급이에요` + `[회원 탭 열기]` 안내만 합니다.
- **데모 미리보기**: 샘플 등급 — 송천동주민 `trusted`(추천 5 · 초대 2) · 테스트계정 `caution` · 유성구러버/동작구산책 `normal` + `승급 후보`(추천 4/3) · 그 외 `normal`.

### 실시간 공공 API 연동 상태 모니터 (읽기 전용 · 다크 옵스 콘솔)
- **위치**: 로그인한 관리자 화면의 요약 카드 바로 아래 `#apiStatusPanel` (모든 탭에서 항상 표시 · `READ-ONLY` 태그).
- **표시 행 3개** (서비스별 상태 도트 · 배지 · 엔드포인트 경로 · `HTTP 200` · 실측 응답시간 `ms` · 갱신 경과 `N초 전`):
  1. `Worker 서버` — `GET /health`: 정상 / 지연 / 키 미설정 / 장애 · `울산 키 ON · 서울 키 ON` · TTL(20s / 서울 10s)
  2. `울산 차량신호` — `GET /api/live/ulsan`: 정상 / 연동 지연(`stale`) · `활성 394곳 (전체 399)` · 기준 시각 · 수신 지연
  3. `서울 보행신호 샘플` — `GET /api/live/seoul?itstId=20386` (`20386 망원역(연등)`): 실시간 보행신호 / 연동 지연 · 보행 상태·남은 초 · 기준 시각
- **하단 헬스 체크 로그**: 메모리 내 최근 5줄 — `13:54:02 GET /api/live/ulsan → 200 (142ms) · 394 active` (새로고침/폴링마다 1줄씩 추가, 오래된 줄부터 자동 삭제).
- **수동 새로고침**: `↻ 새로고침` 버튼 1개(진행 중 비활성).
- **자동 갱신(한도 보호)**: `API_AUTO_MS = 60000`(60초 간격) · 탭이 숨겨지면 타이머·틱커 해제 및 요청 0(`visibilitychange`) · 복귀 시 60초 경과 시점 기준으로 재개 · 하루 자동 조회 상한 **서울 300회 · 울산 600회**(`localStorage kr_admin_api_calls_v1`, 도달 시 해당 자동 조회를 skip하고 로그·안내 표시, 수동 새로고침은 가능). 서울 T-Data 일 1,000회 한도와 울산 5,000회 한도를 공유 사용자 전체가 나눠 쓰므로 자동 호출을 상한으로 묶었습니다.
- **읽기 전용**: Worker 공개 프록시에 `GET` 만 사용하며 신호 값·잠금·DB 를 바꾸는 조작은 없습니다. `service_role`·비밀 키는 여전히 0건입니다.
- **보안**: Worker 상태 모니터는 **로그인(live) 이후에만** 시작하고, 로그아웃·세션 만료·게이트 진입 시 `stopApiMonitor()` 로 타이머를 해제합니다. 비로그인 게이트와 데모 미리보기에서는 Worker 요청 **0건**입니다.
- **다크 옵스 콘솔 테마**: `#0B0F14` 배경 · `#11161D` 카드 · `1px` 헤어라인 `rgba(255,255,255,.08)` · `#E6EDF3` 텍스트 · `#22C55E` 정상 도트(미세 pulse) · `JetBrains Mono / ui-monospace` + `tabular-nums` 로 `ms`·교차로 수·TTL·갱신 시각·`HTTP 200` 표기. 로그인 게이트(`.gate-console` 상태줄 `kr-signal-admin / gate · rls: signal_moderators · LOCKED`)도 같은 톤으로 통일했습니다(외부 폰트·리소스 요청 0).

### 실시간(Realtime) — "연동 바로바로"
- 관리자 권한 확인 후 `sb.channel(...).on('postgres_changes', …)` 로 `support_tickets` · `signal_comments` · `signal_reports` · `signal_edits` 4개 테이블을 구독합니다.
- INSERT/UPDATE 수신 시 → 목록·요약 카드·섹션 부제·**신규 배지**·안읽음 점(다른 탭에 있을 때)이 즉시 갱신되고 **토스트**가 뜹니다. (예: "실시간 수신 · 새 문의 KR-…", "신고 누적으로 댓글이 숨겨졌어요", "실시간 수신 · 새 보정 … 이상값 의심")
- 헤더 상태 점: `실시간 연결됨`(초록) / `실시간 연결 중…` / `실시간 재연결 중…`(빨강) / `실시간 연결 끊김` / 데모는 `데모 · 실시간 시뮬레이션`.
- 재연결(`SUBSCRIBED` 복귀) 시 놓친 변경을 채우도록 조용히 전체 재동기화합니다.
- 실시간 이벤트도 구독자 JWT 의 SELECT RLS 를 따르므로, 관리자 정책이 있는 계정만 전체 행을 받습니다.
- **데모 모드**: 섹션 바의 **`＋ 새 문의 실시간 수신 시뮬레이션`** 버튼 1개로 실시간 수신과 동일한 경로(`ingestTicket`)를 실행해 목록·요약·신규 배지·토스트·안읽음 점을 바로 검증할 수 있습니다.

### 지도·신호 (추가 · 수정 · 삭제 · 되돌리기)
- **카카오맵**: `index.html` 의 `__KAKAO_JS_KEY__` 자리표시자를 배포 빌드에서 치환하면 `https://dapi.kakao.com/v2/maps/sdk.js` 를 지도 탭 첫 진입 시 지연 로드합니다. 키가 없거나(자리표시자) 로드 실패 시 **오프라인 지도(격자·도로 배경 + 좌표 투영 마커)** 로 폴백합니다. 두 모드 모두 같은 마커 DOM(`CustomOverlay`)을 씁니다.
- **문의·신호 목록 클릭 → 즉시 이동·강조**: `문의·제보` 카드의 `지도에서 보기`, 지도 탭의 `문의·제보 위치` 목록, `신호 목록` 모두 해당 좌표로 중심 이동 + 선택 마커 링/라벨 + 편집 카드 갱신.
- **`＋ 신호등 추가`**: 추가 모드에서 **지도를 클릭**하면 그 위치 좌표가 자동 입력(임시 마커 표시), 또는 위도/경도·이름·타입(횡단보도/교차로/OSM)·초록/점멸/빨강·API 잠금을 직접 입력. 유효성 검사 후 마커·목록 즉시 추가(자동 ID `cw-|sg-|o-admin-xxxx`).
- **수정**: 신호 목록의 `수정` 또는 마커 클릭 → 편집 카드에서 이름·타입·초록·점멸·빨강·잠금 여부·좌표를 바꿔 `수정 저장` → 마커·라벨·목록에 즉시 반영.
- **삭제(소프트 삭제)**: 편집 카드의 `삭제` → 하드 삭제하지 않고 `deletedAt`·`deletedBy`를 찍어 목록·지도·마커에서 숨깁니다.
- **삭제된 신호 · 복구 대기**: 신호 목록 아래에 `deletedAt`(누가·언제)과 **`복구`** 버튼이 있는 목록이 표시됩니다. `복구`를 누르면 즉시 되살아나고 감사 로그에 `복구`로 기록됩니다(이미 복구된 신호의 대기 중 삭제 Undo 항목은 자동 정리).
- **`↶ 되돌리기(Undo)`**: 추가/수정/삭제를 스택(최대 30)에 쌓아 두고 1탭으로 원상복구. 삭제 Undo는 `deletedAt`을 해제해 복구합니다. 버튼에 남은 단계 수 표시.
- **`변경 이력 · 감사 로그`**: 추가·수정·삭제·복구·되돌리기 로그(최근 50건)를 **누가 · 언제(절대시각+상대시각) · 이전 값(이름·id·타입·초록/점멸/빨강·좌표·잠금·deletedAt)**과 함께 펼쳐 봅니다. AI가 제안해 관리자 확인을 거친 실행은 `AI 제안 → 관리자 확인 실행`으로 표기됩니다. 모든 변경은 토스트로도 안내합니다.
- **저장 위치**: 지도 작업 공간(신호 목록 + 변경 이력)은 이 브라우저의 `localStorage`(`kr_admin_ws_v1_demo` / 실서버 `kr_admin_ws_v1_live_<내 UID>`)에 저장됩니다. **DB에는 신호 이름·좌표 테이블이 아직 없어**(schema.sql 참고) 지도 작업은 서버로 전송하지 않는 관리자 초안입니다. 되돌리기 스택은 새로고침 시 초기화됩니다.
- 지도 조작: 드래그 이동(오프라인), `＋/－` 확대·축소, 홈 버튼(기본 위치 · 전북 전주시 덕진구).

### 관리자 작업 도우미 AI (Cloudflare Workers AI 무료 + 로컬 규칙 폴백)
- 우측 도킹 드로어(≥1220px) / 오버레이 드로어(<1220px, 모바일은 배경 탭·Escape로 닫기), 플로팅 `작업 도우미` 버튼과 사이드바 `작업 도우미 AI`.
- **로그인(live) 상태의 자유 질문 = 진짜 AI**: `POST https://kr-signal-live-proxy.p477645.workers.dev/api/ai/admin` 로 Supabase 세션 토큰(`Authorization: Bearer <access_token>`)과 대시보드 요약 컨텍스트(현재 수치·문의/신고 제목·API 상태 JSON, 최대 6,000자), 최근 6턴(12메시지) history 를 보내 **Cloudflare Workers AI**(`@cf/meta/llama-3.1-8b-instruct` · `max_tokens: 512` · 추가 키 0개 · 0원) 답변을 받습니다.
- 답변 배지: 진짜 AI 답변은 **`Workers AI`**, 데모·로컬 규칙 답변은 **`오프라인 규칙 폴백`**. Worker 가 아직 `env.AI` 미연결(`503 AI_BINDING_MISSING`)이거나 오류·네트워크 문제면 기존 로컬 규칙 도우미로 매끄럽게 폴백하고 **`Workers AI 연결 대기 중 · 임시 규칙 응답`** 이라고 정직하게 표시합니다.
- Worker 는 **관리자 JWT 검증**(`Authorization: Bearer` 없으면 401, Supabase `is_moderator` RPC 가 `true` 가 아니면 403)을 통과한 관리자만 호출할 수 있어 비로그인·일반 사용자가 AI 쿼터를 쓸 수 없습니다. AI 는 조언 텍스트만 돌려주고 어떤 쓰기 작업도 직접 실행하지 않습니다(시스템 프롬프트: 한국어 간결 · 데이터 근거 없는 추측 금지 · 쓰기 작업은 제안만).
- 빠른 칩 4개는 로컬 규칙으로 즉시 계산하고, 자유 질문은 live 에서 Workers AI 로 보냅니다(데모 미리보기는 항상 로컬 규칙).
- 빠른 칩 4개 + 자유 질문(키워드 매칭):
  1. **`미처리 요약`** — 검토 대기 댓글·미처리 문의·이상값 건수와 우선순위(① 댓글→② 오래된 문의→③ 이상값) 브리핑 + 바로가기 칩.
  2. **`이상값 점검`** — 범위를 벗어난 보정 즉시 추출(닉네임·신호·값·사유).
  3. **`답변 초안`** — 선택된 문의(없으면 가장 오래된 미처리 문의) 유형별 친절한 답변 문구 생성 + `답변 복사`·`문의 카드 보기`·`미처리 문의로 바꾸기`.
  4. **`최근 변경 되돌리기 안내`** — 되돌리기 스택 요약 + `되돌리기 제안 (N)`·`지도 탭 열기`·`변경 이력 보기` 칩.
- **AI 쓰기 안전장치(제안 → 관리자 확인 모달 → 실행)**: 작업 도우미 AI는 어떤 상태도 직접 바꾸지 않습니다. `되돌리기 제안 (N)`을 누르면 **확인 모달**(대상·내용·되돌리면 이전 값·감사 로그 안내)만 뜨고 아무것도 바뀌지 않습니다. 모달의 **`확인 후 실행`**을 눌러야 `undoLast({ viaAI: true, confirmed: true })`가 실행되며, `확인` 없이 AI 경로로 호출하면 코드가 거부합니다. 실행 결과는 감사 로그에 `되돌리기 · AI 제안 → 관리자 확인 실행`(누가·언제·이전 값)으로 기록됩니다. `취소`/배경 클릭/Escape는 상태 변화 없이 닫힙니다. (지도 도구 모음의 Undo는 관리자가 직접 누르는 버튼이라 바로 실행됩니다.) `신호등 추가` 칩은 추가 입력 폼을 여는 이동 동작일 뿐 저장하지 않습니다(저장은 관리자가 [신호 추가]를 눌러야 적용).
- 모든 응답은 즉시 재계산되어 실시간 변경·되돌리기 결과가 다음 답변에 반영됩니다.
- **신호 위치 질문(sg-·cw-·osm-·tgis-·레거시 c-/s-/o- ID → 지역·좌표 lookup)**: 질문에 신호 ID 가 있을 때만 `homy-ppd/kr-signal` 공개 샤드(`data/shards/<코드>.json` · 레거시 `eco-legacy.json`)를 온디맨드로 받아(세션 내 캐시 `SIGNAL_SHARD_CACHE`) 해당 행의 좌표·도로명·지번·지역 라벨을 찾아 `context.signalLookup` 에 넣습니다. 공개 샤드 경로는 **jsDelivr(`cdn.jsdelivr.net/gh/homy-ppd/kr-signal@main/data/`) → `raw.githubusercontent.com/homy-ppd/kr-signal/main/data/` → GitHub Pages** 순으로 시도합니다(라이브 `kr-signal` Pages 는 번들 `data.json` 만 제공해 `data/shards/*.json` 은 404). AI 가 `전북 전주시 덕진구 · 송천동2가 1325-5 부근(위도 35.87503, 경도 127.12722) · 도로명 세병로` 와 공유 링크 `https://homy-ppd.github.io/kr-signal/?signal=<id>` 를 근거로 답하고, 없는 ID·조회 실패·`api-seoul-*`(정적 좌표 없음)는 추측하지 않고 없다고 답합니다. `tickets`·`pendingComments`·`recentEdits` 각 항목에도 `signal_region` 라벨이 붙고 상단 문구는 **`작업 신호 N개`** 로 표시합니다. **Worker `/api/ai/admin` 은 클라이언트 `context` 문자열을 시스템 프롬프트에 그대로 붙이므로 수정·재배포하지 않았습니다.**
- **AI "확인 후 원클릭 실행" 버튼**: 답변 아래에 상황에 맞는 실행 버튼을 자동 제안합니다(최대 4개 · 실제 탭/기존 관리자 함수만 연결). API 상태/오류 질문 → **`API 상태 다시 체크`**(`apiRefresh(true)` 실제 재조회 후 결과 요약을 채팅에 보고) · **`통계·잠금 탭 열기`**; 문의(`KR-…`) 언급 → **`문의·제보 탭 열기`** · **`처리 중으로 변경`** · **`완료 처리`**; 검토 대기 댓글 언급 → **`댓글·신고 탭 열기`** · **`공개 복구`** · **`숨김 유지`** / **`숨김 처리`**; 답장/초안 → **`답장 초안 그대로 보내기`**. 쓰기 버튼은 클릭 시 기존 확인 모달(`확인 후 실행`)을 띄우고 확인을 눌러야 `onTicketStatusChange` · `moderateComment` · `sendTicketReply` 가 실행됩니다 — AI 가 클릭 없이 DB 를 바꾸는 경로는 없습니다. `"너가 해결해봐"` · `"직접 해줘"` 요청이나 `"읽기 전용이라 못 해요"` 답변에는 `제가 바로 실행할 수 있는 버튼을 준비했어요 (확인 후 실행).` 문구와 함께 현 상태 기준 버튼을 붙입니다(로컬 규칙 `buildSolveResponse` + 답변 후처리).
- **환각 방어 · 신뢰 등급 연동**: AI 컨텍스트에 탭별 실제 기능 `tabCapabilities` 와 `capabilitiesNote` 를 함께 싣습니다(`회원` = `회원 목록·이메일·닉네임·활동 내역 열람 및 최고관리자의 신뢰 등급(일반/신뢰/주의) 변경 가능`, `최근 보정` = 보정 내역 확인·이상값 점검·보정 삭제 등). 신뢰 등급 질문·변경 요청(`"신뢰 가능"` · `"신뢰 회원으로 올려줘"` · `"주의로 바꿔"` 등)은 로컬 규칙과 Workers AI 답변 후처리(`buildTrustResponse`)가 실제 콘솔 기능 기준으로 다시 씁니다 — 회원을 찾으면 `[신뢰 회원으로 변경]`(확인 모달 후 `admin_set_trust_level` RPC) + `[회원 탭 열기]`, 못 찾으면 `[회원 탭 열기]` 안내만. `회원 승인` · `수정 이력 설정` · `신호 검색` 탭 같은 없는 기능은 여전히 안내하지 않습니다.
- **안전한 마크다운 렌더(`renderAIMarkdown`)**:AI 답변(Workers AI·로컬 규칙 공통 `pushAIBot` lead)에서 `**굵게**` → `strong`, `` `코드` `` → `code`, 줄머리 `* `·`- ` → `ul.ai-md-list li`, 빈 줄 단락 → `p.ai-md-p`, 개행을 **DOM 노드(textContent)만으로** 조립합니다(HTML 태그는 글자 그대로 표시 · XSS 없음). 스타일은 다크 옵스 테마의 `.ai-md` 계열.
- Worker 503 등의 폴백(`answerAIFree`)에서도 질문에 ID 가 있으면 같은 lookup 으로 위치·공유 링크를 로컬 규칙 답변으로 보여 주고, lookup 이 없으면 찾지 못했다고 정직하게 안내합니다.

### 댓글·신고 탭 안내문(.hint) 레이아웃 수정
- `.hint` 가 `display:flex` 라 텍스트 노드와 `<code>hidden_pending_review</code>` 가 각각 flex 아이템이 되어 390px 에서 글자가 세로로 한 글자씩 쪼개지고 코드 박스가 거대해지던 문제를 **`display:block` 텍스트 흐름**(`.hint-dot` `inline-grid` · `.hint-text` span · `code` inline · `overflow-wrap:anywhere`)으로 고쳤습니다. 다른 탭의 `.hint` 도 390px 에서 넘침·깨짐 0 을 검증했습니다.

### 보정 삭제 (최근 보정 · 지도·신호 상세 · reset 감사 로그)
- 「최근 보정」 탭의 각 보정 항목에 위험 스타일 **`삭제`** 버튼, 지도·신호 상세의 `공유 보정값` 박스에 **`보정 삭제`** 버튼. 클릭하면 **2단계 확인 모달**(신호 ID·지역·기존 초록/점멸/빨강 값 + "원본 기본값으로 돌아가며 감사 로그에 남습니다")이 먼저 뜨고, `확인 후 실행 (보정 삭제)`를 눌러야 적용됩니다.
- 삭제 성공 시 목록·요약 카드(`오늘 보정 수`)·이상값 경고가 **즉시 갱신**되고 토스트로 안내합니다. `signal_edits` 는 **append-only 감사 로그**: 기록을 지우지 않고 삭제된 보정의 과거 기록은 `삭제됨` 배지로 보존하며, `note` 가 `[보정 삭제] 원본 기본값 복원 · 관리자 삭제` 인 감사 로그 1줄이 추가됩니다.
- 실제 삭제는 `supabase/allow_calibration_delete.sql` 의 관리자 RPC `admin_delete_calibration(p_signal_id)` 가 `signal_states` 행을 삭제하고 같은 트랜잭션에서 `signal_edits` 감사 로그를 남깁니다. **SQL 미적용**(`PGRST202` · `42501` · `403`)이면 "보정 삭제 SQL 적용 후 사용할 수 있어요" 라고 정직하게 안내하고 상태를 바꾸지 않습니다.

---

### 홈 화면 앱 아이콘 · PWA 메타 (다크 옵스)
- `pages.yml` 은 `index.html`·`admin.js`·`styles.css`·`data/`·`vendor/`만 `_site/`로 복사하므로(워크플로 미수정), 아이콘·매니페스트는 `index.html` `<head>`에 **inline data URI**로 직접 넣었습니다.
- 소스: 사용자 선택 앰버 다크 옵스 아이콘 `downloads/admin-exact-amber.png`(512×512) → `apple-touch-icon.png`(180×180, 14,827 B) · `icon-192.png`(192×192, 16,954 B) · `icon-512.png`(512×512, 86,129 B) · `favicon.png`(64×64, 3,456 B) · `manifest.webmanifest`(저장소 동봉 — Pages `_site/` 복사 대상은 아님). 256색 MEDIANCUT 팔레트(리사이즈 원본 대비 PSNR 42.9~43.5 dB) + zopfli 재압축. 이전 `app-icon.svg`(1024×1024, 초록 점등)는 초기 다크 옵스 마스터로 남겨 둡니다.
- 디자인: 딥 네이비 배경 + 세로 신호등 실루엣(위 두 칸 다크 그레이 · 맨 아래 앰버 점등과 호박색 발광), 우하단 앰버 `>_` 터미널 배지.
- `<head>` 추가: `apple-touch-icon` 180 data URI · `icon` 64 data URI · `manifest` data URI(안에 192×192·512×512 아이콘 data URI, `short_name` `초록불 관리자`, `display` standalone, 테마/배경 `#0B0F14`) + `apple-mobile-web-app-capable`·`mobile-web-app-capable`·`apple-mobile-web-app-title="초록불 관리자"`·`apple-mobile-web-app-status-bar-style="black-translucent"`·`theme-color="#0B0F14"`.
- **한계(정직)**: iOS 는 `data:` URI `apple-touch-icon`을 일부 버전에서 무시하거나 홈 화면 추가 시 실제 HTTPS PNG 경로를 우선할 수 있습니다. Chrome 도 `data:` 매니페스트의 설치 가능성(installability)을 보장하지 않습니다. 실기기에서 아이콘이 안 잡히면 `pages.yml` 에 세 파일 복사 한 줄을 추가해 상대 경로로 참조하는 후속 작업이 필요합니다(현재는 지시대로 `pages.yml` 미수정).
- 미리보기: `/workspace/browser/kr-admin-app-icon-preview.png`

## 3. Supabase SQL — `supabase/admin_rls.sql` (★ 미실행 · 승인 대기)

아직 Supabase에서 **실행하지 않았습니다.** 박대원 님 승인 후 SQL Editor 에서 실행해 주세요.

- 실행 순서: `schema.sql` → `lock_api_signals.sql` → (`rate_limit_patch.sql`) → `kr_features.sql` → **`admin_rls.sql`** (여러 번 실행해도 안전)
- 내용
  1. `signal_moderators(user_id uuid pk references auth.users, role text check admin|moderator, note, created_at)` + RLS(본인 행만 SELECT, 변경 권한 회수)
  2. `is_moderator()` (security definer, anon 실행 불가)
  3. `support_tickets`: 관리자 SELECT/UPDATE + `update (status)` 컬럼 그랜트만
  4. `signal_comments`: 관리자 SELECT/UPDATE + `update (moderation_status, report_count)` 컬럼 그랜트만
  5. `signal_reports`: 관리자 SELECT + DELETE(공개 복구 시 신고 기록 정리)
  6. `locked_signal_prefixes`·`locked_signal_ids`: 읽기 공개 유지 + 관리자 INSERT/UPDATE/DELETE 정책·그랜트
  7. `supabase_realtime` publication 에 `support_tickets`·`signal_comments`·`signal_reports`·`signal_edits` idempotent 추가 + `replica identity full`
  7-b. **Realtime 채널 구독 RLS**: `realtime.messages` RLS 켬 + `kr_admin_realtime_read_moderator_only` / `kr_admin_realtime_write_moderator_only` 정책(`is_moderator()` + `realtime.topic() = 'kr-signal-admin-live'`) → private 채널(`config.private=true`)은 관리자만 구독
  8. 첫 관리자 등록 **1줄 주석 템플릿**(실제 UUID 추측 금지 — Dashboard→Authentication→Users 에서 복사):
     ```sql
     -- insert into public.signal_moderators (user_id, role)
     -- values ('PASTE-YOUR-AUTH-USER-UUID-HERE', 'admin')
     -- on conflict (user_id) do update set role = excluded.role;
     ```
  9. 검증용 주석 쿼리 (7-b realtime.messages 정책 · RPC/뷰/스토리지 점검 포함).

> SQL 실행 + 첫 관리자 등록 전까지는 실제 로그인(관리자 권한 확인)이 동작하지 않습니다. 그동안은 **데모 미리보기**로 화면을 확인할 수 있습니다.

---

## 3-1. 운영진 관리 · 주요 지역 관리 (관리자 콘솔 2차 기능 · `supabase/admin_team_and_regions.sql` ★ 미실행 · 승인 대기)

`admin_rls.sql` 다음 순서로 실행합니다: `… → admin_rls.sql → ★ admin_team_and_regions.sql` (여러 번 실행해도 안전·idempotent).
`realtime.messages` 의 `enable row level security` 는 이 파일에도 넣지 않습니다(Supabase 소유 — 다시 실행하면 `must be owner` 오류).

### ① `운영진` 탭 — 부관리자 이메일 초대·해제 (최고관리자 `admin` 전용)

| 구분 | 내용 |
|---|---|
| 초대 (`moderator_invites`) | 이메일 입력 → **`＋ 부관리자 초대`** → `INSERT moderator_invites(email 소문자·공백 제거, role='moderator', invited_by=내 id, note)` · 중복·형식 오류는 안내문 |
| 대기 목록 | 대기 중인 초대(이메일·메모·추가 시각) + **`삭제`**(`DELETE moderator_invites where email=…`) |
| 현재 운영진 | `signal_moderators` 전체 명단(역할·UID·메모·참여 시각) + 부관리자 행의 **`부관리자 해제`**(`DELETE signal_moderators where user_id=…`) |
| 최고관리자 보호 | `admin` 행에는 해제 버튼이 없고(UI), DB RLS 도 `role <> 'admin'` 만 삭제 허용 · 본인 행 해제 거부 · UPDATE 권한/정책 없음(역할 변경 불가) |
| 부관리자(`moderator`)에게는 | 초대 카드·초대 명단 **숨김** + 읽기 전용 안내 배너. 초대 명단은 요청조차 하지 않고(RLS), 운영진 목록은 본인 행만 표시 |

**초대 → 승격 흐름(자동)**: 초대된 이메일로 초록불 지도에 가입 → 메일 인증 → 관리자 콘솔에 같은 이메일로 로그인하면,
`verifyModerator()` 가 먼저 RPC **`public.check_my_moderator_invite()`** 를 호출합니다. 이 함수(security definer · authenticated 전용)는
`auth.uid()` 의 `auth.users.email` 이 `moderator_invites` 에 있고 `email_confirmed_at` 이 있을 때만
`signal_moderators(user_id, role='moderator')` 를 추가하고 초대 행을 지웁니다(1회용). 승격 role 은 `'moderator'` 하드코딩이라 **자기 자신을 admin 으로 올릴 수 없습니다**(`on conflict do nothing`).
SQL 미실행 상태에서는 이 RPC 가 없어 조용히 무시되고 기존 권한 확인으로 넘어갑니다.

### ② `주요 지역` 탭 — 상단 지역 칩·`전국 현황` 주요 지역 바로가기 (관리자 수정 → 일반 사이트 실시간 반영)

- 값은 **`public.site_settings`** 의 `key = 'featured_regions'` (jsonb 배열 · 5자리 시군구 코드 1~12개) 에 저장합니다.
  - **읽기**: `anon` · `authenticated` 공개(`SELECT` 만) / **쓰기**: `is_moderator()` 만 `INSERT` · `UPDATE` (DELETE 없음) · `updated_by`/`updated_at` 은 트리거가 서버에서 기록
  - 값 검증 트리거: 5자리 숫자 문자열 배열 1~12개가 아니면 저장 거부(`23514`)
  - 기본 시드: `["30200","41110","52130","31140","11590"]` = **대전 유성구 · 경기 수원시 · 전북 군산시 · 울산 남구 · 서울 동작구** (특정 동네 강조 없는 중립 기본값 · `on conflict do nothing` 이라 관리자가 바꾼 값을 덮어쓰지 않음)
  - `supabase_realtime` publication 에 `site_settings` idempotent 추가(+ `replica identity full`) → 변경이 접속 중인 일반 사이트에 바로 전달
- **관리자 콘솔 UI**: `data/index.json`(5자리 시군구 92곳) 검색으로 **추가**, 행마다 **↑ · ↓ 순서 이동 · ✕ 삭제**(마지막 1곳은 삭제 불가, 최대 12곳), **`저장 · 사이트에 반영`**(`site_settings` upsert, `onConflict: 'key'`), **`되돌리기`**(저장값으로 복원). 저장 전 변경은 `저장 전 변경이 있어요` 로 표시하고 저장 버튼이 활성화됩니다. 다른 관리자가 저장하면 Realtime 으로 목록이 즉시 바뀝니다(편집 중이면 덮어쓰지 않음).
- **SQL 미실행/미연결일 때**: `site_settings` 가 없으면(PGRST205) `admin_team_and_regions.sql 을 실행하면…` 안내만 보여 주고 **기본 5개 도시**로 계속 동작합니다. 데모 미리보기에서는 로컬 저장만 하고 서버로 보내지 않습니다.
- **일반 사이트(`homy-ppd/kr-signal`) 연동**: 앱 시작 시 `site_settings?key=eq.featured_regions` 를 한 번 읽어(성공하고 유효한 5자리 코드 배열일 때만) 상단 지역 칩·`전국 현황` 주요 지역 바로가기·검색 추천을 **실시간 갱신**합니다. SQL 미실행(404)이거나 값이 잘못되면 조용히 기본 5개 도시로 동작합니다.

---

## 3-2. 보정 삭제 권한 · 감사 로그 RPC — `supabase/allow_calibration_delete.sql` (★ 미실행 · 승인 대기)

`admin_rls.sql` → (`admin_team_and_regions.sql`) 다음 순서로 실행합니다(여러 번 실행해도 안전·idempotent). **아직 실행하지 않았습니다** — 박대원 님 승인 후 SQL Editor 에서 실행해 주세요.

- 기존 `schema.sql` 의 `signal_states` 에는 SELECT/INSERT/UPDATE 정책만 있고 관리자 DELETE 정책·권한이 없어 이 파일로 준비했습니다.
- 내용: ① `public.is_moderator()`·테이블 존재 확인(없으면 안내 후 중단) ② `signal_states_moderator_delete` DELETE 정책(`using (public.is_moderator())`) + `grant delete on public.signal_states to authenticated` ③ RPC `public.admin_delete_calibration(p_signal_id text)` — `security definer`, 내부에서 `auth.uid()`·`is_moderator()` 재검사, `signal_states` 행 삭제 + `signal_edits` 에 `[보정 삭제] 원본 기본값 복원 · 관리자 삭제` 감사 로그 1줄 삽입(실패 시 전체 롤백), `anon` 실행 불가 · `authenticated` 만 실행.
- 실행 전에는 UI 에서 삭제를 시도하면 `PGRST202`(RPC 없음)·`42501`(권한 없음) → "보정 삭제 SQL 적용 후 사용할 수 있어요" 안내가 뜨고 아무것도 바뀌지 않습니다(테스트로 검증).

---

## 3-3. 회원 관리 · 활동 내역 · 실시간 — `supabase/admin_users.sql` (★ 미실행 · 승인 대기)

실행 순서: `… → admin_rls.sql → admin_team_and_regions.sql → ★ admin_users.sql` (여러 번 실행해도 안전·idempotent).
`realtime.messages` 의 `alter table` 은 이 파일에도 넣지 않습니다(Supabase 소유 — 다시 실행하면 `must be owner` 오류).

### ① `회원` 탭 — 가입한 회원 목록 (최고관리자 `admin` 전용)

| 구분 | 내용 |
|---|---|
| 목록 (`admin_list_users()`) | `auth.users` + `signal_moderators` + 활동 건수 → **닉네임(이름) · 이메일 · 권한 배지(`최고관리자`/`부관리자`/`일반`) · 가입일 · 최근 접속 · `수정 N / 댓글 N / 문의 N`** · 최신 가입순 최대 500명 |
| 활동 매칭 컬럼 | `signal_edits.editor_id`(수정) · `signal_comments.author_id`(댓글) · `support_tickets.user_id`(문의, 비로그인 null 은 어느 회원에도 안 붙음) |
| 검색 · 정렬 | 검색창(이메일·닉네임·UID 부분일치) · 정렬(최근 가입순 / 최근 접속순 / 활동 많은 순) |
| 회원 클릭 → 상세 서랍 | `admin_user_activity(p_user_id)` → **수정한 신호 / 남긴 댓글 / 보낸 문의** 타임라인(최신순 · 종류별 탭 · 각 최대 50건). **신호 ID 클릭 = 복사 + 토스트**. 데스크톱은 우측 서랍, 모바일은 하단 시트 · `Esc`/배경/× 로 닫기 |
| 권한 차단 | 부관리자(`moderator`)에게는 **"최고관리자만 열람할 수 있습니다"** 안내만 보여 주고 RPC 를 호출하지 않음(DB 에서도 두 RPC 모두 첫 줄 `is_admin()` 검사 → `ADMIN_ONLY` 42501) |
| SQL 미실행(`PGRST202`/42883/404) | 깨지지 않고 **"admin_users.sql 적용 대기 중"** 배너 표시 · 다른 탭은 정상 |

### ② 실시간 — 회원 통계 · 열린 상세 즉시 갱신 + 30초 자동 재조회

- 이미 구독 중인 private 채널(`kr-signal-admin-live`)의 `signal_edits` · `signal_comments` · `support_tickets` 이벤트가 오면 **목록의 활동 건수와 열려 있는 상세 내역이 즉시 갱신**됩니다(`applyRealtimeToUsers`).
- (선택) `public.user_profiles` — `auth.users` INSERT 트리거가 `user_id · nickname · created_at` 만 기록(이메일 미저장 · 최고관리자만 SELECT · `supabase_realtime` 에 idempotent 추가). 콘솔은 `user_profiles` INSERT 를 받으면 "새 회원 가입" 토스트 + 목록 자동 재조회.
  - `auth.users` 는 Supabase Auth 소유라 SQL Editor 역할에 소유권이 없으면 트리거 부착을 **조용히 건너뜁니다**(notice 만 출력 · 회원가입 무영향 · 트리거 함수는 예외를 모두 삼킴). 이 경우에도 신규 가입은 30초 자동 갱신·수동 새로고침으로 보입니다.
- **회원 탭이 열려 있는 동안 30초마다 자동 재조회**(`USERS_POLL_MS = 30000`, 탭을 숨기면 건너뛰고 복귀 시 30초 경과면 즉시 재조회) · 탭을 벗어나면 타이머 해제 · 수동 `↻ 새로고침` 버튼.

---

## 3-4. 운영자 댓글 숨김·공개 복구 권한 복구 — `supabase/fix_moderator_comment_update.sql` (★ 사용자 실행 대기)

- **증상(실서버)**: 「댓글·신고」 탭에서 `숨김 처리` / `공개 복구` / `숨김 유지` → 토스트 `숨김 처리하지 못했어요 · permission denied for table signal_comments`.
- **원인**: `allow_own_comment_edit_delete.sql` 의 `revoke update, delete on public.signal_comments from anon, authenticated; grant update (body) ...;` 가 그 전에 적용된 `admin_rls.sql` 의 `grant update (moderation_status, report_count) ...` 컬럼 권한을 회수했고, 같은 SQL 이 만든 `signal_comments_before_update()` 트리거가 `moderation_status`·`report_count` 변경과 `old.moderation_status != 'visible'`(숨김 행) 수정을 전부 차단하고 있었습니다.
- **이 파일(idempotent · 꺾쇠 괄호 `<` `>` 문자 0개 — 채팅 복붙 안전 · pglast 파싱 20문 성공)**:
  1. `grant update (moderation_status, report_count) on public.signal_comments to authenticated;` 재부여 (기존 `grant update (body)` · `grant delete on public.signal_comments` 유지 · `revoke update/delete` 없음).
  2. `signal_comments_moderator_read` · `signal_comments_moderator_update` 정책, `signal_reports_moderator_read` · `signal_reports_moderator_delete` 정책과 `grant delete on public.signal_reports to authenticated;` 를 `admin_rls.sql` 과 동일하게 idempotent 재보장.
  3. `signal_comments_before_update()` 교체(`security definer` · `set search_path = public`): `coalesce(public.is_moderator(), false)` 가 true 면 `moderation_status`·`report_count` 변경과 숨김 상태 행 수정 허용 — 보호 컬럼(`comment_id`·`signal_id`·`author_id`·`created_at`) 변경만 계속 차단. 일반 사용자는 기존 규칙 그대로(보호 컬럼·`moderation_status`·`report_count` 변경 차단 · `old.moderation_status is distinct from 'visible'` 차단 · `body` trim 후 `between 0 and 1` 이면 `INVALID_BODY` 차단).
  4. `notify pgrst, 'reload schema';`
- **실행 방법**: Supabase SQL Editor `https://supabase.com/dashboard/project/aevucdwmfnqmxzpsnsfa/sql/new` 에 파일 전체를 붙여넣고 **Run** → 관리자 콘솔 새로고침(`?v=...`). 실행 순서: `… → admin_rls.sql → admin_team_and_regions.sql → admin_users.sql → ★ fix_moderator_comment_update.sql`.
- **검증 상태**: 정적(SQL 문법·정책·함수 분기·꺾쇠 0개)과 클라이언트 fake 흐름만 검증했습니다. 실서버 SQL 미실행이며 `signal_comments` 의 moderator 권한으로 실제 PATCH 하는 동작은 **사용자 실기기 확인 대기**입니다(anon-key REST 직접 호출은 차단 401 수준만 확인 가능).

---

## 3-5. 최고관리자 격상 · 메인 책임자(is_owner) 보호 — `supabase/admin_promote_superadmin.sql` (★ 미실행 · 승인 대기)

실행 순서: `… → admin_rls.sql → admin_team_and_regions.sql → admin_users.sql → ★ admin_promote_superadmin.sql` (여러 번 실행해도 안전·idempotent · 꺾쇠 기호와 백틱 0건이라 SQL Editor 에 그대로 복붙 가능).

### ① SQL — `admin_set_moderator_role(p_user_id uuid, p_role text, p_note text default null)`
- `signal_moderators.is_owner boolean not null default false` 열 추가. 아직 `is_owner = true` 행이 하나도 없을 때만 기존 `role = 'admin'` 중 가장 먼저 등록된 1명(`order by created_at asc nulls last, user_id asc limit 1`)을 **메인 책임자**로 자동 지정합니다(두 번째 실행부터는 바뀌지 않음).
- `public.is_owner()` — 현재 로그인 사용자가 `is_owner = true and role = 'admin'` 인지 반환(`security definer`, `set search_path = public`, `anon` 차단, `authenticated` 만 실행).
- `admin_set_moderator_role` — `security definer` · 첫 줄 `public.is_admin()` 검사(`ADMIN_ONLY` 42501). `p_role = 'admin' | 'moderator' | 'none'`.
  - 대상이 **메인 책임자(`is_owner = true`)** 이면 누구도 강등·해제·수정 불가 → `OWNER_PROTECTED` 42501.
  - **`'admin'` 부여 · 기존 `admin` 행 강등·해제는 메인 책임자(`is_owner()`)만** 가능 → `OWNER_ONLY` 42501.
  - 자기 자신 강등·해제 차단(`CANNOT_DEMOTE_SELF` 42501) · 마지막 최고관리자 보호(`LAST_ADMIN` 42501) · `INVALID_ROLE`/`INVALID_USER`(22023).
  - `admin`/`moderator` → `signal_moderators` upsert(빈 메모면 기존 메모 유지 · 메모 120자) / `none` → 행 삭제. `is_owner` 열은 이 함수로도 바꾸지 않고 클라이언트 UPDATE 권한도 회수합니다.
  - `signal_moderators` DELETE RLS 정책에 `role is distinct from 'admin' and is_owner = false` 보호를 다시 보장합니다.
- 전체 고정 규칙 문구: `최고관리자 권한을 부여하면 모든 회원 정보, 댓글·문의, 운영진 초대·해제 및 다른 회원 격상 권한을 갖게 돼요.`

### ② 콘솔 UI — 메인 책임자만 격상·강등, 메인 책임자는 누구도 변경 불가
- **운영진 탭**: `👑 메인 책임자` 행은 `본인 · 최고관리자`(본인) 또는 `보호 계정` 배지만 보이고 버튼이 없습니다(다른 최고관리자가 볼 때는 `메인 책임자 계정은 보호되어 변경할 수 없어요` 안내). 일반 `최고관리자`(격상된 사람, `is_owner = false`) 행은 메인 책임자에게만 `부관리자로 변경` · `권한 해제` 버튼이 보입니다. 부관리자 행에는 기존 `부관리자 해제` 를 유지하고 메인 책임자에게만 `최고관리자로 격상` 버튼이 추가됩니다.
- **2단계 위험 확인 모달**: `최고관리자로 격상` 을 누르면 경고 문구 강조 + 확인 체크박스가 나타나고, 체크해야만 `[최고관리자로 격상]` 버튼이 활성화됩니다. 확인해야만 `sb.rpc('admin_set_moderator_role', { p_user_id, p_role, p_note })` 를 호출합니다. 취소하면 RPC 0회이며, 성공 시 운영진 목록 · 회원 목록/상세 배지가 즉시 갱신되고 토스트가 뜹니다.
- **회원 상세 서랍**: 신뢰 등급 패널(`#udTrust`)과 **별도로** `운영 권한` 패널(`#udAdminRole`) — 현재 권한 배지(`일반`/`부관리자`/`최고관리자`/`👑 메인 책임자`) + 세그먼트(메인 책임자에게는 3개, 격상된 최고관리자에게는 일반/부관리자 2개) + 변경 시 확인 모달. 본인 행과 메인 책임자 행은 버튼이 없고 보호 문구가 표시됩니다.
- **SQL 미적용 방어**: RPC 가 없으면(`PGRST202`/`42883`) `supabase/admin_promote_superadmin.sql 실행 필요` 안내만 표시하고 아무것도 바꾸지 않습니다. `is_owner` 열이 없으면(`42703`) 로그인·운영진 목록은 그대로 동작하고(`ownerPending`) 격상 버튼을 숨깁니다. 기존 기능(초대·해제·회원 신뢰 등급·문의 답장·AI·댓글·신고·API 모니터)은 그대로입니다.
- **작업 도우미 AI `tabCapabilities`**: `회원` 에 운영 권한(일반/부관리자/최고관리자) 변경 가능(최고관리자 격상·강등은 메인 책임자만 · 메인 책임자 보호), `운영진` 에 최고관리자 격상 · 부관리자 변경/권한 해제를 간결히 반영했습니다.
- **검증**: `verify_superadmin.py` — 정적(SQL pglast · 꺾쇠 0 · 규칙) + 데모(모달·체크박스·격상/강등/해제·운영 권한 패널·스크린샷 2장) + 실서버 fake(메인 책임자 / 격상된 최고관리자 보호 · OWNER_PROTECTED/OWNER_ONLY/CANNOT_DEMOTE_SELF · PGRST202 · 42703 fallback · 부관리자 차단) + 라이브.

---

## 4. 검증 결과 (Playwright · Chromium headless)

- 스크립트
  - `kr-signal-admin-verify/verify_admin_update.py` — **돌발 제보 필터·초록이 마스코트·최신 업데이트 카드·로그아웃 완전 초기화 신규 검증**(정적 · 데모 1280/390 · 실서버 fake 돌발 3종 배지/답장/상태 변경 · Workers AI 로딩 상태 `초록이가 확인 중…` · 로그아웃 후 메모리/DOM/AI/신호/회원 0 · admin→mod 계정 전환 잔상 0 · AI 대기 중 로그아웃 늦은 응답 폐기 · 캡처 2장): **71 passed / 0 failed** (`admin_update_report.json`)
  - `kr-signal-admin-verify/verify.py` (+ `fake_supabase.js`) — 전체 회귀(정적·데모·모바일·실서버 fake·운영진/주요 지역·프로덕션 가드 + AI 업그레이드·보정 삭제): **384 passed / 0 failed** (`verify_report.json`)
  - `kr-signal-admin-verify/verify_api_monitor.py` (+ `api_fixtures/` Worker 목업) — 실시간 공공 API 상태판·한도 보호·다크 옵스 콘솔: **59 passed / 0 failed** (`api_monitor_report.json`)
  - `kr-signal-admin-verify/verify_users.py` — **회원 탭 신규 검증**(정적 + SQL pglast 파싱 · 데모 검색/정렬/상세 서랍/복사/XSS · 실서버 fake RPC·Realtime 즉시 갱신·신규 가입·30초 감시 · 부관리자 차단·SQL 미실행 안내 · 라이브 배포·게이트 보안): **123 passed / 0 failed** (`users_report.json`)
  - `kr-signal-admin-verify/live_verify.py` — GitHub Pages 라이브(비로그인 게이트·다크 콘솔·Worker 요청 0·다크 옵스 앱 아이콘/PWA 메타·manifest 파싱): **84 passed / 0 failed** (`live_report.json`)
  - `kr-signal-admin-verify/verify_aifix.py` — **댓글 권한 SQL · 힌트 레이아웃 · AI 신호 위치 lookup · 마크다운 렌더 검증**(정적 SQL pglast · 390px .hint · 컨텍스트 signalLookup/signal_region · 온디맨드 샤드 조회·세션 캐시·폴백 · 마크다운/XSS · Worker 503 폴백 · 라이브 배포 반영): **92 passed / 0 failed** (`aifix_report.json`)
  - `kr-signal-admin-verify/verify_ticket_reply.py` — **문의 답장 · 문의 탭 UI · AI 확인 후 원클릭 실행 버튼 · 환각 방어 검증**(정적 · 데모 1280/390 · 실서버 fake · SQL 미적용 42703/PGRST204/42501 · realtime · AI 버튼/모달/취소/실행/API 재체크/신뢰 등급 변경 안내): **129 passed / 0 failed** (`--live` 포함 137 · `ticket_reply_report.json`)
  - `kr-signal-admin-verify/verify_trust_level.py` — **회원 신뢰 등급 · 승급 후보 · 보정 카드 배지 · AI 연동 신규 검증**(정적 · 데모 1280/390(캡처 2장) · 실서버 fake(보강 조회·AI 버튼/모달/취소/RPC/배지·수동 저장·주의 변경) · SQL 미적용 PGRST202/42703/42501 · 일반 오류 XX000 · 부관리자 차단 · 라이브 배포 반영): **113 passed / 0 failed** (`--live` 포함 121 · `trust_level_report.json`)
  - `kr-signal-admin-verify/verify_superadmin.py` — **최고관리자 격상 · 운영 권한 변경 · 메인 책임자(is_owner) 보호 신규 검증**(정적 SQL pglast + parse_plpgsql · 꺾쇠/백틱 0 · 데모 1280/390(캡처 2장) · 실서버 fake 메인 책임자/격상된 최고관리자 보호 · OWNER_PROTECTED/OWNER_ONLY/CANNOT_DEMOTE_SELF · PGRST202 · 42703 fallback · 부관리자 차단 · 라이브 배포 반영): **106 passed / 0 failed** (`--live` 포함 115 · `superadmin_report.json`)
- 스크린샷
  - `/workspace/browser/kr-admin-burst-filter.png` — 1280×1180, 실서버 fake `문의·제보` 탭 — `🚨 돌발 제보 2` 필터 칩 활성 + 돌발 3종 배지(❄️ 빙판·미끄럼 / 🚧 공사 중 / 🚨 신호 고장)
  - `/workspace/browser/kr-admin-choroki-ai.png` — 1280×900, `통계·잠금` 탭 `서비스 현황 · 최근 업데이트` 카드 + 초록이 작업 도우미 AI 드로어(헤더 초록이 아바타 · Workers AI 답변 · 확인 후 실행 버튼)
  - `/workspace/browser/kr-admin-desktop.png` — 1280×900, 데모 `지도·신호` 탭 + 도우미 AI 열림(미처리 요약 응답)
  - `/workspace/browser/kr-admin-mobile.png` — 390×844(@2x), 데모 `문의·제보` 탭
  - `/workspace/browser/kr-admin-api-status-desktop.png` — 1280×900, 라이브 로그인 게이트(다크 옵스 콘솔)
  - `/workspace/browser/kr-admin-api-status-panel.png` — 1280×900, 로그인 후 실시간 공공 API 상태판(Worker 목업 정상 3줄 로그)
  - `/workspace/browser/kr-admin-users-preview.png` — 1280×900, 데모 미리보기 `회원` 탭 + 회원 활동 상세 서랍(수정한 신호·남긴 댓글·보낸 문의 타임라인)
  - `/workspace/browser/kr-admin-app-icon-preview.png` — 1320×700, 다크 옵스 앱 아이콘 미리보기(마스터·홈 화면 squircle·180/192/64 실물 파일·팔레트)
  - `/workspace/browser/kr-admin-live-comments-hint-390.png` — 라이브 390×844(@2x), 댓글·신고 탭 `.hint` 정상 표시(코드 inline · 3줄 줄바꿈 · 가로 넘침 0)
  - `/workspace/browser/kr-admin-live-ai-location.png` — 라이브 1280×900, 작업 도우미 AI `sg-52113-caa378 어디쯤 신호등이야?` → 지역·좌표·공유 링크 답변 + 굵은 글씨/코드/불릿 렌더 (라이브 빌드 · fake 인증 · Worker 응답 목업, 샤드 조회는 실제 공개 데이터)
  - `/workspace/browser/kr-admin-fix-hint-390-demo.png` — 로컬 데모 빌드 390×844(@2x), 댓글·신고 탭 `.hint` (보조 캡처)
  - `/workspace/browser/kr-admin-ticket-reply-desktop.png` — 1280×900, 데모 문의·제보 탭(상태 필터 · 미답변 배지 · 답장 표시 카드 + 편집 중 카드)
  - `/workspace/browser/kr-admin-ticket-reply-mobile.png` — 390×844(@2x), 데모 문의·제보 탭(답장 입력칸 · 템플릿 · 버튼) 
  - `/workspace/browser/kr-admin-trust-desktop.png` — 1280×900, 데모 `회원` 탭(신뢰 등급 배지 · 승급 후보 · 추천/초대)
  - `/workspace/browser/kr-admin-trust-mobile.png` — 390×844(@2x), 데모 회원 상세 하단 시트(신뢰 등급 세그먼트 · 메모 · 등급 저장)
  - `/workspace/browser/kr-admin-promote-team.png` — 1280×900, 데모 `운영진` 탭(메인 책임자 보호 배지 · 부관리자 행 `최고관리자로 격상` 버튼)
  - `/workspace/browser/kr-admin-promote-modal.png` — 1280×900, 데모 최고관리자 격상 2단계 위험 확인 모달(경고 문구 · 확인 체크박스 · 비활성 버튼)
- **문의 답장 SQL 안내**: `admin_reply` · `admin_replied_at` · `admin_replied_by` 컬럼과 UPDATE/DELETE 정책·트리거(`support_tickets_self_service_and_replies.sql`)는 `kr-signal` 쪽 작업에서 작성하며, 이 저장소에는 SQL 을 중복 생성하지 않았습니다. 사용자가 SQL Editor 에서 실행하기 전까지 답장 전송은 "support_tickets_self_service_and_replies.sql 적용 후 답장할 수 있어요" 안내와 함께 멈추고 상태 변경은 정상 동작합니다.
- **신뢰 등급 SQL 안내**: `user_profiles.trust_level` · `trust_endorsements` · `admin_set_trust_level` RPC 는 `kr-signal` 쪽 `community_phase2.sql` 에서 작성하며, 이 저장소에는 SQL 을 중복 생성·실서버 실행하지 않았습니다. SQL 미적용 동안에는 `community_phase2.sql 적용 후 등급을 변경할 수 있어요` 안내 배너만 뜨고 회원 탭·다른 탭은 정상 동작합니다.
- 커버 범위
  - **A 정적**: 비밀번호/비밀키 하드코딩 없음, 공개 메타·카카오 자리표시자, `ENABLE_DEMO_PREVIEW`·`IS_LOCAL_HOST` 가드, 소프트 삭제(`deletedAt`)·복구·감사 로그·AI 확인 모달 정적 점검, `doUndo` 가 `undoLast` 를 직접 부르지 않음, `private:true` 채널, SQL 구성요소(7-b realtime.messages RLS · RPC/뷰/스토리지 쿼리 포함)·UUID 추측 금지·미실행 표기, 전체 번들 service_role/sb_secret/JWT 값 없음, README 보안 체크리스트, index.json 동일성 + **AI 업그레이드 정적 점검**(`POST /api/ai/admin` · Bearer 토큰 · 배지 3종 · 정직 폴백 · 컨텍스트 6,000자 · history 12메시지 · live 전용 호출 · 쓰기 확인 모달 유지) + **보정 삭제 정적 점검**(2단계 확인 모달 · `admin_delete_calibration` RPC · SQL 미적용 안내 · signal_edits 삭제/update 없음) + **SQL3 정적**(`allow_calibration_delete.sql` idempotent · is_moderator DELETE 정책 · RPC security definer · 감사 로그 1줄 · append-only · 중립 문구) + 배포 저장소(deploy) 반영·`ENABLE_DEMO_PREVIEW=false` 유지.
  - **B 데스크톱 데모**: 게이트(외부 요청 0) → 배지 → 카드 4값(6/3/오늘/4) → 유형 필터 → 상태 3단계 변경 → 신호 ID 복사(실제 클립보드) → 지도에서 보기 → 댓글 우선 정렬·공개 복구/숨김 유지(요약·신고 수 즉시 갱신) → 보정 신뢰도·이상값 2건 → 통계 14개 시도 막대·잠금 4개 → 지도 마커 7개·목록 이동·**추가(지도 클릭 좌표)→수정** → **AI 4기능(요약/이상값/초안+복사/되돌리기 안내) + 「오프라인 규칙 폴백」 배지** → **AI 쓰기 안전장치: 되돌리기 제안 → 확인 모달(대상·이전 값·감사 로그) → 취소(상태 변화 0) → 재제안 → 확인 후 실행** → 감사 로그 1행(누가·언제·이전 값·AI 제안 확인 실행) → **보정 삭제: [삭제] → 2단계 확인 모달(신호 ID·지역·기존 초록/점멸/빨강·"원본 기본값으로 돌아가며 감사 로그에 남습니다") → 취소(상태 변화 0) → 확인 후 실행 → 기록 3건 「삭제됨」 배지 + reset 감사 기록 1건 추가(총 11건, 기록 삭제 0) · 요약 카드(오늘 보정 수) 감소 · 이상값 경고 2→1 · 변경 이력 감사 로그** → **지도·신호 상세 보정 삭제(공유 보정값 박스 → 확인 모달 → 실행 시 박스 숨김·reset 1건 추가)** → **소프트 삭제(deletedAt·deletedBy·목록/마커 숨김·복구 대기 목록) → Undo 복구 → 재삭제 → 복구 버튼** → 감사 로그 삭제/복구 행(누가·언제·이전 값) → 시뮬레이션 2회(토스트·요약·신규 배지·안읽음 점) → XSS(문의·닉네임·본문 3종, 실행 0·img 0) → 탭별 오버플로 0 → 콘솔/pageerror/외부 요청 0.
  - **C 모바일 390×844**: 7탭 표시(가로 스크롤), 카드 2×2, 터치 높이(탭 46/시뮬 38/칩 34/상태 30/버튼 36+), 탭별 오버플로 0, 지도 추가·수정·Undo, **AI 확인 모달 뷰포트 내 표시·취소(상태 변화 0)**, AI 열기·응답·배경 탭 닫기, 댓글 복구.
  - **D 실서버 흐름(fake Supabase 주입, 실제 네트워크 0)**: 잘못된 비밀번호, 연속 실패 잠금 안내, **권한 없는 계정 → "관리자 권한이 없는 계정이에요" + 로그아웃 버튼 + 운영 테이블 요청 0**, 관리자 로그인 → `실시간 연결됨` + **Realtime 채널 `{ config: { private: true } }` 구독 확인**, 데이터 로드·신뢰도, Realtime INSERT/UPDATE(문의·댓글·신고·보정), 실서버 UPDATE/DELETE 호출, UPDATE 실패 롤백, 채널 오류→재연결, 세션 만료→게이트 복귀, 권한 테이블 오류 fail-closed + **작업 도우미 AI(Worker 목업)**: live 자유 질문 → `POST /api/ai/admin` + `Authorization: Bearer fake-token` + message + 대시보드 컨텍스트(문의 제목·API 상태 JSON·6,000자 이하) → `Workers AI` 배지 답변, 2번째 질문 history 2메시지 포함, **503(`AI_BINDING_MISSING`)·502(모델 오류) → 로컬 규칙 폴백 + 「Workers AI 연결 대기 중 · 임시 규칙 응답」 배지**, AI 는 데이터 변화 0 + **실서버 보정 삭제**: [삭제]→확인 모달(신호 c-6435·지역 전주 덕진구·기존 값 28/6/62)→취소(변화 0)→확인 후 실행 → `rpc('admin_delete_calibration', { p_signal_id: 'c-6435' })` 호출 · fake `signal_states` 삭제 · `signal_edits` append-only(기존 2건 보존 + `[보정 삭제]` 감사 로그 1줄) · 목록 3건(삭제됨 1·reset 1) · 요약 감소 + **SQL 미적용 `PGRST202`·권한 오류 `42501` → "보정 삭제 SQL 적용 후 사용할 수 있어요" 안내 · 상태 변화 0**.
  - **B2 운영진·주요 지역(데모)**: 운영진 탭 — 최고관리자 전용 초대 카드·읽기 전용 배너·admin 행 해제 버튼 없음, 잘못된 이메일·중복 안내, 초대(소문자 정규화·메모)→대기 목록, 초대 삭제, 부관리자 해제→최고관리자만 남음. 주요 지역 탭 — 기본 5개 도시 순서, ↑/↓ 이동·추가·삭제·되돌리기·저장(데모 로컬 미리보기), 마지막 1곳 삭제 불가, 데스크톱 오버플로 0.
  - **C 모바일 추가**: 7개 탭(탭 바 가로 스크롤)·운영진/주요 지역 탭 오버플로 0·터치 높이(해제 36·이동 36)·입력칸 16px.
  - **D2 실서버(가짜 Supabase) 운영진·주요 지역**: 초대받은 계정 로그인 → `check_my_moderator_invite` RPC 자동 승격→부관리자 진입·축하 토스트, 부관리자 읽기 전용(초대 명단 요청 0·본인 행만·해제 버튼 0), 부관리자도 주요 지역 저장(upsert), 최고관리자 초대 INSERT(payload 검증)·초대 DELETE·부관리자 해제 DELETE·주요 지역 upsert(순서·updated_by), Realtime `site_settings` UPDATE 즉시 반영, SQL 미실행(PGRST205·RPC 없음) 시 안내문 + 기본 5개 유지 + 앱 오류 0.
  - **SQL2 정적**: `admin_team_and_regions.sql` — `is_admin()`(security definer·anon 차단), `moderator_invites`(email PK·role moderator만·is_admin 전용 RLS 3종·권한 회수), `check_my_moderator_invite()`(인증 완료·초대 일치 시 moderator 하드코딩 승격·admin 승격 코드 0), `signal_moderators` admin 전체 SELECT·`role <> 'admin'` 만 DELETE, `site_settings`(공개 SELECT·is_moderator 쓰기·값 검증 트리거·중립 5개 시드), `supabase_realtime` 추가, `realtime.messages` 실행문 없음(소유권 오류 방지).
  - **E**: `ENABLE_DEMO_PREVIEW=false` 빌드에서 데모 버튼 숨김·`#demo` 차단.
  - **E2**: `ENABLE_DEMO_PREVIEW=true` 그대로인 빌드를 로컬 아닌 호스트(`admin.example.test`)로 열었을 때 `DEMO_ALLOWED=false`·버튼 숨김·`#demo` 차단(프로덕션 호스트 가드).
  - **F**: 최종 스크린샷 2장 + 해당 화면 콘솔 에러 0.
  - **G 회원 탭 (verify_users.py · 123 passed)**: 정적 — `admin_users.sql` pglast 문법 0건 · 두 RPC security definer + 첫 줄 `is_admin()`/`ADMIN_ONLY(42501)` · anon 권한 회수 · `realtime.messages` alter 없음 · `user_profiles` 이메일 미저장/RLS/트리거 예외 삼킴 · 비교 연산자 `<`/`>` 미사용 · `ENABLE_DEMO_PREVIEW=false` 유지 · 에코시티 0건. 데모(배포 폴더 임시 복사본에서만 플래그 on) — 회원 11명 카드(닉네임·이메일·권한 배지·가입일·최근 접속·수정/댓글/문의) · 검색(이메일/닉네임/UID/빈 결과) · 정렬 3종 · 상세 서랍(수정2/댓글1/문의2 · 종류별 탭 · 최신순 · 신호 ID 복사 토스트) · 닫기(×/Esc/배경) · XSS 미실행 · 데스크톱/모바일 오버플로 0 · 모바일 하단 시트. 실서버(fake) — `admin_list_users`/`admin_user_activity(p_user_id)` 호출 · Realtime `signal_edits` INSERT 로 열린 상세 즉시 추가·수정 1→2 · `signal_comments` INSERT · `support_tickets` UPDATE 상태 "완료" 반영 · `user_profiles` INSERT → 새 회원 토스트 + 목록 5→6 · 수동 새로고침 · 30초 타이머 등록/해제/복귀 재조회. 가드 — 부관리자 차단 안내+ RPC 0회, SQL 미실행(PGRST202) 목록·상세 배너, 오류 안내.
  - **H 댓글 권한 SQL · 힌트 · AI 위치 lookup · 마크다운 (verify_aifix.py · 83 passed)**: 정적 — `fix_moderator_comment_update.sql` pglast 20문 파싱·idempotent·꺾쇠 0개·UUID/service_role 0 · 권한 재부여(body/delete 유지) · moderator 정책 재보장 · `signal_comments_before_update()` 운영자 분기 선행 + 보호 컬럼 4종만 차단 + 일반 사용자 규칙 유지 · `.hint` block/inline CSS · `renderAIMarkdown`/`SIGNAL_SHARD_BASES`/`signalLookup`/`signal_region`. 데모 390px — `.hint` display block·code inline(147×15)·같은 줄·가로 넘침 0·모든 탭 `.hint` 정상 · 로컬 위치 답변(`sg-52113-caa378` → 전북 전주시 덕진구·송천동2가 1325-5·35.87503/127.12722·세병로·공유 링크)·없는 ID 정직 안내·샤드 1회 요청. 실서버(fake) — ID 없는 질문 shard 요청 0·`signalLookup:[]`·`signal_region`(대전 유성구/전북특별자치도 전주시 덕진구)·마크다운 strong 2·code 1·li 2·p 2·`**`/백틱 잔존 0·`<img onerror>` 미실행 · 위치 질문 jsDelivr 503 → raw 폴백 · `signalLookup` location/좌표/도로명/지번/shareUrl · 세션 캐시 추가 요청 0 · 없는 ID·레거시 `c-6435`(eco-legacy)·`api-seoul` 미지원 · Worker 503 폴백 위치 답변 · 전 호스트 실패 정직 안내. 라이브 — 배포 자산 == 배포 폴더·`ENABLE_DEMO_PREVIEW=false`·kakao 키 주입·에코시티 0 · 라이브 390px `.hint` 정상(캡처 ①) · 라이브 빌드에서 실제 샤드 조회(`sg-52113-caa378` found·35.87503/127.12722·전북 전주시 덕진구·송천동2가 1325-5·세병로) → AI 답변 굵은 글씨/불릿/코드 렌더(캡처 ②).

### 아직 확인/진행하지 않은 것
- **SQL 미실행**: `supabase/admin_rls.sql` 실행과 박대원 님 계정 첫 관리자 등록은 승인 후 진행.
- **`supabase/fix_moderator_comment_update.sql` 도 사용자 실행 대기(2027-01-02)**: 실서버 `permission denied for table signal_comments` 는 이 SQL 을 SQL Editor 에서 실행한 뒤에야 풀립니다. 파일은 idempotent 하며 꺾쇠 괄호 0개입니다. 실행 전에는 관리자 콘솔의 댓글 「숨김 처리/공개 복구/숨김 유지」가 실서버에서 계속 권한 오류를 내고, 실행 후 실기기에서 한 번 확인해야 합니다.
- **실서버 Workers AI 의 실제 위치 답변 문장은 미확인**: 라이브 캡처②는 라이브 빌드 + fake 인증 + Worker 응답 목업이며, 요청 컨텍스트에 실제 공개 샤드 조회 결과(`signalLookup`)가 들어간 것까지만 검증했습니다. 실제 Workers AI(`llama-3.1-8b-instruct`)가 그 컨텍스트로 같은 위치를 답하는지는 사용자 실기기 질문으로 확인이 남아 있습니다. Worker 프롬프트는 수정하지 않았습니다(컨텍스트 문자열을 시스템 프롬프트에 그대로 붙임).
- **공개 샤드 URL 주의**: `https://homy-ppd.github.io/kr-signal/data/shards/<code>.json` 은 GitHub Pages 빌드에 포함되지 않아 404 이며, 콘솔은 jsDelivr → raw.githubusercontent → GitHub Pages 순으로 조회합니다(실제 200 · CORS 허용 확인).
- **`supabase/admin_users.sql` 도 미실행**: `admin_list_users()`·`admin_user_activity()`·`user_profiles` 는 승인 후 SQL Editor 에서 실행해야 켜집니다. 실행 전에는 `회원` 탭에 "admin_users.sql 적용 대기 중" 배너가 뜨고 다른 탭은 정상 동작합니다. 실행 후 실제 프로젝트에서 ① 가입 회원 목록에 이메일·닉네임·활동 건수가 맞게 나오는지 ② 회원 상세(수정·댓글·문의)와 실시간 갱신 ③ `auth.users` 트리거 부착 여부(권한 없으면 notice 후 건너뜀 — 신규 가입은 30초 자동 갱신으로 보임)를 한 번 더 확인해야 합니다(현재는 fake Supabase 로 클라이언트 흐름만 검증).
- **`supabase/allow_calibration_delete.sql`도 미실행**: 보정 삭제 DELETE 정책·`admin_delete_calibration` RPC 는 승인 후 SQL Editor 에서 실행해야 켜집니다. 실행 전에는 관리자 콘솔이 "보정 삭제 SQL 적용 후 사용할 수 있어요" 라고 안내합니다.
- **Worker AI 배포 전**: `wrangler.toml [ai] binding = "AI"` + `POST /api/ai/admin` 은 아직 Cloudflare 에 배포하지 않았습니다. 배포 전에는 live 자유 질문도 "Workers AI 연결 대기 중 · 임시 규칙 응답" 배지와 함께 로컬 규칙으로 폴백합니다.
- **관리자 콘솔 최신 빌드(최고관리자 격상 · 메인 책임자 보호)는 라이브에 배포 완료** — GitHub Pages workflow_dispatch run `53298001107` 성공 · `verify_superadmin.py --live` 115 passed.
- **`supabase/admin_promote_superadmin.sql` 도 미실행**: `is_owner` 열 · `is_owner()` · `admin_set_moderator_role` RPC 는 승인 후 SQL Editor 에서 실행해야 켜집니다. 실행 전에는 격상/강등 시도 시 `supabase/admin_promote_superadmin.sql 실행 필요` 안내만 뜨고(DB·화면 변화 0) 기존 부관리자 초대·해제는 정상 동작합니다. 실행 후 실제 프로젝트에서 ① 최초 관리자 1명이 자동으로 메인 책임자(`is_owner = true`)가 되는지 ② 메인 책임자가 부관리자→최고관리자 격상/강등/해제 ③ 격상된 최고관리자의 메인 책임자 보호(`OWNER_PROTECTED`)·격상 차단(`OWNER_ONLY`)을 한 번 더 확인해야 합니다(현재는 fake Supabase 로 클라이언트 흐름·DB 규칙 분기만 검증).
- **`supabase/admin_team_and_regions.sql`(2차 기능)도 미실행**: `is_admin()` · `moderator_invites` · `check_my_moderator_invite()` · `site_settings` · `site_settings` Realtime 은 승인 후 SQL Editor 에서 실행해야 켜집니다. 실행 전에는 운영진 탭에서 초대 명단 자리에 안내문이, 주요 지역 저장 시 `site_settings 테이블이 아직 없어요` 안내가 뜹니다(기본 5개 도시·일반 사이트는 정상 동작). 실행 후 실제 프로젝트에서 ① 초대→가입·인증→자동 승격 ② 주요 지역 저장→일반 사이트 실시간 반영을 한 번 더 확인해야 합니다(현재는 fake Supabase 로 클라이언트 흐름만 검증).
- **Realtime private 채널·realtime.messages RLS(7-b)** 도 같은 SQL에 포함되어 있어, SQL 실행 전에는 실제 Realtime 구독이 승인되지 않습니다. 위 D는 fake 클라이언트로 `private:true` 옵션·흐름만 검증한 것이므로, SQL 실행 후 실제 프로젝트에서 `실시간 연결됨`을 한 번 더 확인해야 합니다.
- **실제 Supabase 로그인/Realtime 실연동**은 SQL 실행 전이라 실서버에서 확인하지 못했고, 위 D는 fake 클라이언트로 클라이언트 로직·권한 분기를 검증한 것입니다.
- **카카오 실지도**는 `__KAKAO_JS_KEY__` 주입 후에만 동작(로컬·검증은 오프라인 지도 폴백). 실기기 회전/마커 확인 필요.
- **홈 화면 아이콘 실기기 확인 필요**: iOS·Android 실기기에서 홈 화면에 추가해 아이콘·앱 이름(`초록불 관리자`)·상태바(`black-translucent`)가 적용되는지 확인하지 않았습니다(특히 `data:` URI 아이콘·매니페스트는 일부 OS 버전에서 제한될 수 있음).
- **지도 신호 추가/수정의 DB 저장**은 신호 좌표 테이블이 아직 없어 브라우저 작업 공간(로컬)에만 저장됩니다. 서버 반영이 필요하면 별도 테이블 + SQL 패치가 다음 단계입니다.
- 배포 완료: GitHub Pages `https://homy-ppd.github.io/kr-signal-admin/` (프로덕션 빌드 — 데모 진입 차단, 비로그인 시 로그인 게이트만 노출). 실제 Supabase 관리자 로그인·Realtime 실연동·카카오 실지도는 `supabase/admin_rls.sql` 실행 + 첫 관리자 등록 후 실기기에서 확인이 남아 있습니다.
