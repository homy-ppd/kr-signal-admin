/* ══════════════════════════════════════════════════════════════════════════
   초록불 지도 · 관리자 콘솔 (kr-signal-admin) — admin.js
   · 보안 게이트: Supabase Auth 로그인 + signal_moderators 권한 확인(RLS) 전에는
     어떤 운영 데이터도 요청하지 않습니다. (fail-closed)
   · 실데이터 모드: support_tickets · signal_comments · signal_reports · signal_edits
     Realtime(postgres_changes) 구독 → 목록·요약·신규 배지·토스트 즉시 갱신
   · 데모 미리보기: ENABLE_DEMO_PREVIEW 플래그로 실제 서버와 완전히 분리된 정적 샘플
   · 지도·신호: 카카오맵(배포 시 주입하는 Kakao JS 키, 없으면 오프라인 지도 폴백)
     신호등 추가 · 수정 · 삭제 · 되돌리기(Undo 스택) · 변경 이력
   · 작업 도우미 AI: 무료 로컬 규칙 기반 어시스턴트 (외부 API 호출 0회)
   · 비밀번호·비밀 키는 코드에 하드코딩하지 않습니다. (공개 publishable 키만 사용)
   ══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* ── 배포 플래그 ─────────────────────────────────────────────────────────
     실제 배포 시 ENABLE_DEMO_PREVIEW = false 로 바꾸면
     "미리보기(데모 데이터)" 버튼과 #demo 진입이 완전히 막힙니다. */
  var ENABLE_DEMO_PREVIEW = false;
  /* 배포 호스트 안전장치 — 로컬(localhost · 127.0.0.1 · ::1)이 아니면 플래그와 무관하게 데모 진입을 막습니다.
     프로덕션 빌드에서는 ENABLE_DEMO_PREVIEW = false 로 바꾸는 것이 1차 규칙이고, 이 가드는 2차 방어선입니다. */
  var IS_LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(String(location.hostname || ''));
  var DEMO_ALLOWED = ENABLE_DEMO_PREVIEW && IS_LOCAL_HOST;

  var MAX_LOGIN_FAILS = 5;
  var LOGIN_LOCK_MS = 30000;
  var TABLES = ['support_tickets', 'signal_comments', 'signal_reports', 'signal_edits'];
  var TICKET_TYPES = ['신호 위치·누락', '시간 오차', 'API 잠금 신호 오류', '댓글·악용 신고', '기능 건의'];
  /* ── 돌발 제보([돌발: ...]) 자동 파싱 ────────────────────────────────────────
     · 일반 사이트 v2027.01.07 의 1탭 돌발 제보가 support_tickets.description 앞에 붙이는
       접두어([돌발: 신호 고장] · [돌발: 공사 중] · [돌발: 빙판·미끄럼])를 화면에서만 읽어
       배지·필터로 보여 줍니다. DB 스키마 변경 0 · 원본 description 문자열은 그대로 보존. */
  var BURST_PREFIX_RE = /^\s*\[돌발\s*:\s*([^\]]+?)\s*\]\s*/;
  var BURST_KINDS = [
    { key: 'fail', label: '신호 고장', ico: '🚨', cls: 'burst-fail' },
    { key: 'work', label: '공사 중', ico: '🚧', cls: 'burst-work' },
    { key: 'ice', label: '빙판·미끄럼', ico: '❄️', cls: 'burst-ice' }
  ];
  function parseBurst(desc) {
    var m = BURST_PREFIX_RE.exec(String(desc == null ? '' : desc));
    if (!m) return null;
    var raw = String(m[1]).trim();
    var hit = null;
    for (var i = 0; i < BURST_KINDS.length; i++) {
      if (raw === BURST_KINDS[i].label || raw.indexOf(BURST_KINDS[i].label) >= 0) { hit = BURST_KINDS[i]; break; }
    }
    return {
      key: hit ? hit.key : 'etc',
      label: hit ? hit.label : raw,
      ico: hit ? hit.ico : '🚨',
      cls: hit ? hit.cls : 'burst-etc',
      body: String(desc == null ? '' : desc).replace(BURST_PREFIX_RE, '').replace(/^\s+/, '')
    };
  }
  function isBurstTicket(t) { return !!(t && parseBurst(t.description)); }
  function ticketIsPending(t) { return !!(t && (t.status === 'open' || t.status === 'in_review')); }
  var STATUS_LABEL = { open: '접수', in_review: '처리 중', resolved: '완료', closed: '종료' };
  var STATUS_ORDER = ['open', 'in_review', 'resolved', 'closed'];
  /* 문의 탭 상태 필터 — 미답변(운영팀 답장 없음)을 맨 앞에 두어 바로 처리할 문의를 찾기 쉽게 합니다. */
  var TICKET_STATUS_FILTERS = [
    { value: 'all', label: '전체' },
    { value: 'unanswered', label: '미답변' },
    { value: 'open', label: '접수' },
    { value: 'in_review', label: '처리 중' },
    { value: 'resolved', label: '완료' }
  ];
  /* 운영팀 답장 — support_tickets.admin_reply (1~500자) · 자주 쓰는 빠른 답변 템플릿 */
  var REPLY_MAX = 500;
  var REPLY_TEMPLATES = ['확인했습니다. 반영할게요', '현장 확인 후 업데이트했습니다', '추가 정보가 필요해요'];
  var REPLY_SQL_MSG = 'support_tickets_self_service_and_replies.sql 적용 후 답장할 수 있어요';
  var TYPE_CLASS = { '신호 위치·누락': 'type-loc', '시간 오차': 'type-time', 'API 잠금 신호 오류': 'type-api', '댓글·악용 신고': 'type-abuse', '기능 건의': 'type-idea' };
  var MOD_LABEL = { visible: '공개', hidden_pending_review: '검토 대기', removed: '숨김 확정' };
  var TABS = {
    tickets: { title: '문의·제보', panel: 'panel-tickets' },
    comments: { title: '댓글·신고', panel: 'panel-comments' },
    edits: { title: '최근 보정', panel: 'panel-edits' },
    map: { title: '지도·신호', panel: 'panel-map' },
    stats: { title: '통계·잠금', panel: 'panel-stats' },
    users: { title: '회원 관리', panel: 'panel-users' },
    team: { title: '운영진 관리', panel: 'panel-team' },
    regions: { title: '주요 지역 관리', panel: 'panel-regions' }
  };
  /* 회원 탭 — 최고관리자(admin) 전용. 탭이 열려 있는 동안 30초마다 자동 재조회합니다. */
  var USERS_POLL_MS = 30000;
  var USER_ROLE_LABEL = { admin: '최고관리자', moderator: '부관리자', user: '일반' };
  var USER_SORT_LABEL = { recent_join: '최근 가입순', recent_signin: '최근 접속순', most_active: '활동 많은 순' };
  var USERS_PENDING_MSG = 'admin_users.sql 적용 대기 중 — Supabase SQL Editor에서 supabase/admin_users.sql을 실행하면 회원 목록이 표시돼요. 지금은 다른 탭이 정상 동작해요.';
  var USERS_ONLY_MSG = '최고관리자만 열람할 수 있습니다 — 회원 목록과 활동 내역은 최고관리자(admin)만 볼 수 있어요.';
  /* 회원 신뢰 등급 — community_phase2.sql 의 user_profiles.trust_level (normal · trusted · caution)
     · 최고관리자만 [회원] 상세에서 변경(admin_set_trust_level RPC · 확인 모달 거침). 부관리자는 읽기 전용 배지만.
     · 승급 후보 = 아직 일반(normal)이면서 보정 5건 이상 또는 다른 회원 추천 3명 이상.
     · SQL 미적용 시에는 배지만 기본값(일반)으로 두고 "community_phase2.sql 적용 후 등급을 변경할 수 있어요" 안내만 띄웁니다. */
  var TRUST_LEVEL_LABEL = { normal: '일반', trusted: '✓ 신뢰 회원', caution: '주의' };
  var TRUST_SHORT_LABEL = { normal: '일반', trusted: '✓ 신뢰', caution: '주의' };
  var TRUST_NOTE_MAX = 120;
  var TRUST_PROMOTE_EDITS = 5;
  var TRUST_PROMOTE_ENDORSEMENTS = 3;
  var TRUST_SQL_MSG = 'community_phase2.sql 적용 후 등급을 변경할 수 있어요';
  var TYPE_LABEL = { crosswalk: '횡단보도', signal: '교차로', osm: 'OSM' };
  var HIST_LABEL = { add: '추가', edit: '수정', delete: '삭제', restore: '복구', undo: '되돌리기' };
  var UNDO_KIND = { add: '추가', edit: '수정', delete: '삭제' };
  /* 주요 지역 기본값 — 전국 서비스용 중립 5개 도시(대전 유성구 · 경기 수원시 · 전북 군산시 · 울산 남구 · 서울 동작구).
     site_settings(key='featured_regions') 값이 없거나 아직 SQL 을 실행하지 않았을 때 이 값으로 동작합니다. */
  var FEATURED_DEFAULT = ['30200', '41110', '52130', '31140', '11590'];
  var FEATURED_MAX = 12;
  var ROLE_LABEL = { admin: '최고관리자', moderator: '부관리자', demo: '데모 미리보기' };
  var SITE_SETTINGS_KEY = 'featured_regions';
  /* ── 운영 권한 변경 · 메인 책임자(is_owner) 보호 (supabase/admin_promote_superadmin.sql) ──
     · 최고관리자(admin)가 [운영진] 탭·[회원] 상세의 「운영 권한」 패널에서 운영 권한을 바꿉니다.
     · 최고관리자 격상과 최고관리자 강등·해제는 메인 책임자(is_owner)만 가능합니다.
     · 메인 책임자 계정은 누구도 변경할 수 없습니다(UI 숨김 + DB OWNER_PROTECTED). */
  var ADMIN_ROLE_LABEL = { admin: '최고관리자', moderator: '부관리자', none: '일반', user: '일반' };
  var ADMIN_ROLE_SQL_MSG = 'supabase/admin_promote_superadmin.sql 실행 필요 — Supabase SQL Editor에서 실행하면 운영 권한 변경이 켜져요.';
  var SUPERADMIN_WARN = '최고관리자 권한을 부여하면 모든 회원 정보, 댓글·문의, 운영진 초대·해제 및 다른 회원 격상 권한을 갖게 돼요.';
  var OWNER_PROTECTED_MSG = '메인 책임자 계정은 보호되어 변경할 수 없어요';
  var OWNER_ONLY_MSG = '최고관리자 격상·강등은 메인 책임자만 할 수 있어요';
  var DEFAULT_CONFIRM_NOTE = '작업 도우미 AI는 제안만 만들고 상태를 직접 바꾸지 않아요. [확인 후 실행]을 눌러야 적용되고, 실행 결과는 변경 이력(누가·언제·이전 값)에 감사 로그로 기록됩니다.';

  /* ── 실시간 공공 API 상태 모니터 (읽기 전용) ───────────────────────────────
     · 로그인(live) 상태에서만 조회합니다. 게이트(비로그인)에서는 요청 0건.
     · Worker(kr-signal-live-proxy) 공개 프록시의 GET 만 사용하며 쓰기·수정은 없습니다.
     · 자동 갱신은 60초 간격, 탭이 숨겨지면 중단합니다(서울 T-Data 일 1,000회 한도 보호).
     · 자동 조회는 하루 상한(서울 300 · 울산 600)을 넘으면 쉬고, 수동 새로고침은 사용자가 누를 때만 동작합니다. */
  var API_BASE = 'https://kr-signal-live-proxy.p477645.workers.dev';
  var API_AUTO_MS = 60000;
  var API_SEOUL_ITST = '20386';
  var API_SEOUL_LABEL = '20386 망원역(연등)';
  var API_TIMEOUT_MS = 8000;
  var API_LOG_MAX = 5;
  var API_SEOUL_AUTO_CAP = 300;
  var API_ULSAN_AUTO_CAP = 600;
  var API_STORE_KEY = 'kr_admin_api_calls_v1';

  var CFG = { url: '', key: '', valid: false, hasLib: false };

  var State = {
    mode: 'gate', user: null, role: '', isOwner: false, sb: null, channel: null,
    tab: 'tickets', filterType: 'all', filterComment: 'all', filterStatus: 'all',
    ticketReply: {},      // ticket_no → { editing, text, busy, error } (운영팀 답장 편집 상태)
    replyFocusNo: null,
    tickets: [], comments: [], reports: [], edits: [], statesById: {}, prefixes: [], lockedIds: [],
    index: null, indexError: '', loadError: '', loading: false,
    unseen: { tickets: 0, comments: 0, edits: 0 },
    newTickets: {}, newComments: {}, newEdits: {},
    selectedTicketNo: null,
    signals: [], selectedSignalId: null, formMode: 'edit',
    undoStack: [], history: [], historyOpen: false, proposal: null,
    aiMessages: [],   // 작업 도우미 AI 대화 기록(후속 질문 「이 신호」의 ID 해석용 · role·text)
    pickPreview: null, mapFocus: null,
    simSeq: 0,
    loginFails: 0, loginLockUntil: 0, sessionTimer: null,
    rt: { status: 'off', everConnected: false },
    _prevSummary: null,
    promoted: false,
    team: { invites: [], moderators: [], loaded: false, loading: false, error: '', inviteError: '', busy: false, ownerPending: false, roleBusy: false, roleMsg: '' },
    users: {
      list: [], loaded: false, loading: false, error: '', pending: false,
      query: '', sort: 'recent_join', lastAt: 0, pollTimer: null, reloadTimer: null,
      selectedId: null, detail: null, detailOpen: false, detailLoading: false, detailError: '', detailPending: false, detailTab: 'all', demoDetail: null,
      trustPending: false, trustLoaded: false, trustLoading: false
    },
    trustMap: {},       // user_id → { trust_level, trust_note, trust_updated_at, endorsement_count, invite_count }
    trustEdit: { uid: '', level: 'normal', note: '', busy: false, dirty: false, error: '', msg: '' },
    regions: { codes: FEATURED_DEFAULT.slice(), saved: FEATURED_DEFAULT.slice(), loaded: false, loading: false, error: '', msg: '', busy: false, query: '', updatedAt: '', updatedBy: '', dirty: false },
    api: {
      running: false, gen: 0, timer: null, ticker: null, busy: false, pending: false,
      data: { health: null, ulsan: null, seoul: null }, log: [], lastAt: 0, nextAt: 0,
      calls: { day: '', seoul: 0, ulsan: 0 }, skip: { ulsan: false, seoul: false }
    }
  };

  var AI = { open: false, greeted: false, lastDraft: '', lastDraftTicket: '', pending: false, history: [], lastMode: '', lastQuestion: '' };
  /* ── 작업 도우미 AI 업그레이드 ──
     · 로그인(live) 상태의 자유 질문은 Worker 의 POST /api/ai/admin (Cloudflare Workers AI · 0원)로 보낸다.
       요청에는 Supabase 세션 토큰(Authorization: Bearer)과 대시보드 요약 컨텍스트를 함께 싣는다.
     · Worker 가 503 AI_BINDING_MISSING 이거나 오류·네트워크 문제면 로컬 규칙 도우미로 매끄럽게 폴백하고
       답변 배지에 「Workers AI 연결 대기 중 · 임시 규칙 응답」이라고 정직하게 표시한다.
     · AI 응답은 조언 텍스트만 표시한다. 쓰기 작업(신호 수정·삭제·복구, 보정 삭제)은 기존 2단계 확인 모달을
       반드시 거쳐야 하며, AI 가 상태를 직접 바꾸는 경로는 없다. */
  var AI_ENDPOINT = API_BASE + '/api/ai/admin';
  var AI_BADGE = 'Workers AI';
  var AI_BADGE_LOCAL = '오프라인 규칙 폴백';
  var AI_BADGE_FALLBACK = 'Workers AI 연결 대기 중 · 임시 규칙 응답';
  var AI_TIMEOUT_MS = 20000;
  /* 초록이 마스코트(128px WebP data URI) — 버튼·헤더·로딩 상태에 인라인으로 씁니다(추가 요청 0회). */
  var CHOROKI_AVA = 'data:image/webp;base64,UklGRr4GAABXRUJQVlA4ILIGAAAQIwCdASqAAIAAPlUkjkSjoiEXSsV8OAVEsQBnkwm/quzS5v6f8nObK6C8Jc32gHrg/Y/cV8I/WN4qPTS8w/7Q/pz7wfos/Jn3AP2m6zv0AP2A9Mr9zvhQ/uH+19J/VLWfci1ubl1cMdK/M08iX1fwKkWJLC+2CaHEcm/b3Jc1y0xCLbgZZFcZB/YOnH2vretGqQB1sEMN9i/LahVvMJRjYXuHiS6tvEQ38o79PC6jkPnP0V9JvCA7VW6raSwqpDNcestLfEGAQ8Vek4ZGTI4LJxQ77qXrRi1SCTH0Xf/kCVceb2IkJXT4Lg9mP7lVJjDtbZo9mvcxv+yMosT2/g3r9FLedpsMsSBi5l3zhTXwwmPWbo/S9PKvOcCbLWACAWcAAP79VCurbjE8ZbSE1uojQoQCickxhvnxt9lHTv4M6LJNO0qh7+weQfbjDu27bQLo+O4UGZEe4cOZUUNLJinIh8wukid7zciVewRLI1yFrgvLYv/P51zokl3s4GmoYU9wubWB43r6B7twvNCYZ9eWi3VoTFXNi7cf/iCiaAv4CAgEmUz1avTs0xG5vt7NZ/1DxDy112VDE6nmGDoDx9F8eBe+HuqJmuxwrdhmWUg0t5DmVuOgR7gMeusCYwDThmqPl2L5R3obxtCy4a/vF6j8e49iRTqzh732W92f/RBNi8v8m5WEzzKp1N89od7a8Az6LznMBD6xXEWJ5k3UzCY6fW1dW64cA86NJW86JT/5q1lbrkAewHd/am+IN1c1lYXvz/ioM52/Li3K29lPoF+EV7W7jFAnNCbbb2JH2kCwVZ171yrlr0TeaNi6Ht0NldonyOrZVwigl9iwMZkA+EtK6oQAZD6tPUwq8Zb8iyxqQxW45ogmvZpASs047d3zSUotW8SB3ovysJ89SBdo5F8Wi7L+YnIlN9B+uCwGtUFAN38CBEu5GGLs4q+L53VnrU92MZ2ScwyYlYfSPvpsTQkQ0LwdHsIuxvfeIeaPci94RqJqzb6OYh3NO1uAwvrhYfb/YDd1JlxarlKV1NXEHQjS+KaYVmMmwM7NiilVg88edyMrm+4b4I5161JPEUqWI8xmv5c0ffbjO/O3PTKVqsogILA72P5SO07yjBxYgMD2UeNV2oxg1itCT+gdDmtqJ4TgXYX5OyhKBrj+mNUKmKYmHQML9HroannID7PECu3SYwc7YpySMfmdZzYkGwtfZOcxmMBq6uNw+0DAn/Od/uyPsr///LKT+/PCbeMXTTPI2grBLpKrGGd/TKQ9/+JKsrjlB6o962cLZnGhS5SieOT/DXbz4aOCQekdt8sJUPFSlC5+gVZ3ZA6/DWebJQ7sa5o+amWFDkHxYZKew2861j4JPo7bG5Q+LEGOoYlQQFACRAYLfzMGfY+utWVLGVxEFRVygTh2sTcx5bWQFk++YGff5QSjIqJiKnUBZU8nv0LH3IuBnUOyt9v2v6MfAP//l/p/fTxxD4KBl+xBO//Od/uQuvNj8gawt3YC8JWve2rJf3Y6TRUPoSDYMYAjcnPug5TJjHz/Y1rk3YUB5+x9zFtxoWrwDtut6Cbc8n/9JkyIDHIj+nGQvbCw/jkTagUyxjBw1xKWVTZBXyAAy+4vDd382cfzdDdjwVogqxbw7FZGHLD4mX/OHEyEoDDzWVGfhHspmLvJsWhpV6z54nEC+JEOun2a6BkXVVP950lS0grd7uziB+f323qa6/2koEWof1hxX+egsiiNBCXXiPd4ZQ5B/wc0SzxHwaw4wYNHkY13cLzz8F27fAw3sax22Rqq2t01QHIEksGIzouJCNYDhNZNpyc7YYIwVfcUHa60nByEWUxXpMhTD2IYucCbsawVvEQ2+Iso/CFZVFufQ9bAs/O5PLw7uKLDv1SrnwcfnK7WiaMiDkKEmXYNrdA9WDaEer4hzIAR9Evk3Z5/NYf7tiSUfNlV0iN6vMhaaxyKUQKJhzqDXiT44JvmEPJXVJe2EdLss45gI+dOvnLpPe017YIc/nl6/F6CxpZO+bVrpnBPV/8IorlPr+1p+SNWbj66pKH8Loj64Wg/m1kHY+gKJ7eSDiSHTJgoGdDs6JZmmG6Re0YtUhMtSYzqkmcP75EkBRpyip73wToDTmilTa6UcW3fL15B6cdx6wquA+6APErsoRbjbY8Oh9ROFxZVNGOpQT9OgYN36P7CxX9jCklrfj6PbFvlm9Nnbj3hfGrGZBT6s9Fr9I4kvP7tvKLSPWwirKoVSPaxQjI3tlko8NEWGpVN4yTdWyoRVHW76RjJCmIDqwAA';
  var AI_HISTORY_MAX_MESSAGES = 12;
  var AI_CONTEXT_MAX_CHARS = 6000;
  /* 작업 도우미 AI — "확인 후 원클릭 실행" 액션 버튼
     · AI 는 어떤 변경도 스스로 실행하지 않는다. 버튼을 누르면 기존 관리자 함수(로그인·권한 검증 포함)로 실행한다.
     · 쓰기 작업(상태 변경·댓글 숨김/복구·답장 저장)은 반드시 확인 모달에서 [확인 후 실행]을 눌러야 반영된다.
     · 답변당 실행 버튼은 최대 4개(기존 버튼 포함)로 제한한다. */
  var AI_ACTIONS_MAX = 4;
  var AI_EXEC_NOTE = '제가 바로 실행할 수 있는 버튼을 준비했어요 (확인 후 실행).';

  var MapView = {
    inited: false, mode: 'offline', container: null, domLayer: null,
    center: { lat: 35.8752, lng: 127.1302 }, homeCenter: { lat: 35.8752, lng: 127.1302 },
    zoomIdx: 3,
    spans: [
      { lat: 1.2, lng: 1.7 },
      { lat: 0.5, lng: 0.7 },
      { lat: 0.16, lng: 0.22 },
      { lat: 0.026, lng: 0.034 },
      { lat: 0.008, lng: 0.011 }
    ],
    kakao: null, kMap: null, kOverlays: [],
    dragging: false, justDragged: false, dragStart: null,
    picking: false
  };

  /* ══════════════════════════ 유틸 ══════════════════════════ */
  function $(id) { return document.getElementById(id); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtNum(n) { var v = Number(n); if (!isFinite(v)) return '0'; return v.toLocaleString('ko-KR'); }
  function truncate(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  function firstChar(s) { var t = String(s == null ? '' : s).trim(); return t ? t.charAt(0) : '?'; }
  function hashCode(s) { var h = 0; s = String(s || ''); for (var i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; } return Math.abs(h); }
  function ymdLocal(ts) { var d = new Date(ts); return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()); }
  function dayKey(ts) { return ymdLocal(ts); }
  function round5(n) { return Math.round(n * 100000) / 100000; }
  function typeShort(t) { return t === 'signal' ? 'sg' : t === 'osm' ? 'osm' : 'cw'; }
  function randCode(len) {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var out = '';
    try {
      if (window.crypto && window.crypto.getRandomValues) {
        var arr = new Uint32Array(len); window.crypto.getRandomValues(arr);
        for (var i = 0; i < len; i++) out += chars.charAt(arr[i] % chars.length);
        return out;
      }
    } catch (e) { /* fall through */ }
    for (var j = 0; j < len; j++) out += chars.charAt(Math.floor(Math.random() * chars.length));
    return out;
  }
  function fmtRel(iso) {
    var t = new Date(iso).getTime();
    if (!isFinite(t)) return '—';
    var diff = Date.now() - t;
    if (diff < 0) diff = 0;
    var m = Math.floor(diff / 60000);
    if (m < 1) return '방금 전';
    if (m < 60) return m + '분 전';
    var h = Math.floor(m / 60);
    if (h < 24) return h + '시간 전';
    var d = new Date(t), now = new Date();
    if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '월 ' + d.getDate() + '일 ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return d.getFullYear() + '. ' + (d.getMonth() + 1) + '. ' + d.getDate() + '.';
  }
  function fmtAbs(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function fmtClock() { var d = new Date(); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }

  /* DOM 헬퍼 — 데이터는 언제나 text(textContent)로만 넣습니다 (XSS 방지).
     html 은 코드에 박혀 있는 신뢰된 정적 SVG 아이콘에만 사용합니다. */
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        var v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k === 'html') n.innerHTML = v;
        else if (k === 'dataset') { for (var d in v) { if (Object.prototype.hasOwnProperty.call(v, d)) n.dataset[d] = v[d]; } }
        else if (k === 'on') { for (var ev in v) { if (Object.prototype.hasOwnProperty.call(v, ev)) n.addEventListener(ev, v[ev]); } }
        else if (k === 'attrs') { for (var a in v) { if (Object.prototype.hasOwnProperty.call(v, a)) n.setAttribute(a, v[a]); } }
        else if (k in n && k !== 'list' && k !== 'form') { try { n[k] = v; } catch (e) { n.setAttribute(k, v); } }
        else n.setAttribute(k, v);
      }
    }
    if (children != null) {
      if (!Array.isArray(children)) children = [children];
      children.forEach(function (c) {
        if (c == null || c === false) return;
        n.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
      });
    }
    return n;
  }

  var IC = {
    inbox: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5V7.5A1.5 1.5 0 0 1 5.5 6h13A1.5 1.5 0 0 1 20 7.5v5"/><path d="M4 12.5h4.2l1.2 2.2h5.2l1.2-2.2H20v4A1.5 1.5 0 0 1 18.5 18h-13A1.5 1.5 0 0 1 4 16.5z"/></svg>',
    chat: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.5h14A1.5 1.5 0 0 1 20.5 8v7a1.5 1.5 0 0 1-1.5 1.5h-7.2L7 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V8A1.5 1.5 0 0 1 5 6.5z"/><path d="M8 10.5h8M8 13.2h5"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h9M17 7h3M4 17h3M11 17h9M4 12h5M13 12h7"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/><circle cx="11" cy="12" r="2"/></svg>',
    lock: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg>',
    lockSm: '<svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg>',
    copy: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/></svg>',
    pin: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s6.5-5.6 6.5-11a6.5 6.5 0 1 0-13 0C5.5 15.4 12 21 12 21z"/><circle cx="12" cy="10" r="2.3"/></svg>',
    map: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4.5 3.5 6.8v12.7L9 17.2l6 2.3 5.5-2.3V4.5L15 6.8z"/><path d="M9 4.5v12.7M15 6.8v12.7"/></svg>',
    warn: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4.5 21 19.5H3z"/><path d="M12 10v4.2M12 16.8v.2"/></svg>'
  };

  /* ── 토스트 ── */
  function toast(msg, kind) {
    var box = $('toasts'); if (!box) return;
    var t = el('div', { class: 'toast' + (kind ? ' ' + kind : ''), attrs: { role: 'status' } }, [
      el('i', { class: 'toast-dot' }), el('span', { text: String(msg) })
    ]);
    var done = false;
    function dismiss() {
      if (done) return; done = true;
      t.classList.add('leaving');
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 240);
    }
    t.addEventListener('click', dismiss);
    box.appendChild(t);
    while (box.children.length > 4) box.removeChild(box.firstChild);
    setTimeout(dismiss, 4200);
  }

  function copyText(text, okMsg, failMsg) {
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', '');
        ta.style.position = 'fixed'; ta.style.left = '-9999px';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) toast(okMsg || ('복사됐어요 · ' + text), 'ok');
        else toast(failMsg || '복사하지 못했어요. 길게 눌러 직접 복사해 주세요.', 'warn');
      } catch (e) { toast(failMsg || '복사하지 못했어요.', 'warn'); }
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(String(text)).then(function () { toast(okMsg || ('복사됐어요 · ' + text), 'ok'); }, fallback);
      } else fallback();
    } catch (e) { fallback(); }
  }

  /* ══════════════════════════ 설정 · Supabase ══════════════════════════ */
  function metaContent(name) {
    var m = document.querySelector('meta[name="' + name + '"]');
    return m ? String(m.content || '').trim() : '';
  }
  function readConfig() {
    var url = '', key = '';
    try { url = sessionStorage.getItem('kr_admin_sb_url') || ''; key = sessionStorage.getItem('kr_admin_sb_key') || ''; } catch (e) {}
    if (!url) url = metaContent('supabase-url');
    if (!key) key = metaContent('supabase-anon-key');
    if (url.indexOf('__') >= 0) url = '';
    if (key.indexOf('__') >= 0) key = '';
    return { url: url, key: key };
  }
  function looksLikeSecretKey(key) {
    if (!key) return false;
    if (/service_role|sb_secret/i.test(key)) return true;
    var parts = String(key).split('.');
    if (parts.length === 3) {
      try {
        var b = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
        var p = JSON.parse(b);
        if (p && (p.role === 'service_role' || p.role === 'supabase_admin')) return true;
      } catch (e) { /* not a jwt */ }
    }
    return false;
  }
  function applyConfig() {
    var c = readConfig();
    CFG.url = c.url; CFG.key = c.key;
    CFG.hasLib = !!(window.supabase && window.supabase.createClient);
    CFG.valid = /^https:\/\/[a-z0-9.-]+/i.test(c.url) && c.key.length > 20 && !looksLikeSecretKey(c.key);
    var ep = $('gateEndpoint'); if (ep) ep.textContent = c.url ? (c.url + ' · 공개 키 ' + c.key.slice(0, 12) + '…') : '공개 Supabase 설정이 비어 있어요.';
    return CFG.valid;
  }
  function initSupabase() {
    applyConfig();
    State.sb = null;
    if (!CFG.valid || !CFG.hasLib) return false;
    try {
      State.sb = window.supabase.createClient(CFG.url, CFG.key, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
      });
      State.sb.auth.onAuthStateChange(function (ev) {
        if (ev === 'SIGNED_OUT') {
          if (State.mode === 'live') showGate({ message: '로그아웃됐어요. 다시 로그인해 주세요.', info: true });
          else if ($('gateDenied') && !$('gateDenied').hidden) { State.user = null; showGate({ message: '로그아웃했어요. 관리자 계정으로 로그인해 주세요.', info: true }); }
        }
      });
      return true;
    } catch (e) { State.sb = null; return false; }
  }

  /* ══════════════════════════ 보안 게이트 ══════════════════════════ */
  function updateDemoVisibility() { $('gateDemoWrap').hidden = !DEMO_ALLOWED; }

  function showGateMsg(text, info) {
    var msg = $('gateMsg');
    msg.hidden = false;
    msg.className = 'gate-msg' + (info ? ' info' : '');
    msg.textContent = text;
  }
  function setGateBusy(busy) {
    var b = $('gateSubmit');
    b.disabled = !!busy;
    b.textContent = busy ? '확인 중…' : '로그인';
  }
  /* ── 로그아웃 · 세션 만료 · 계정 전환 시 완전 초기화 ────────────────────────
     이전 계정의 문의·신고·보정·회원·신호·AI 대화가 메모리나 DOM에 남아
     다음 계정 화면에 잠깐이라도 비치지 않도록 전부 비웁니다. */
  function clearAdminSession() {
    stopRealtime();
    stopApiMonitor();
    stopUsersWatch();
    clearSessionTimer();
    closeUserDrawer(true);
    closeAI(true);
    closeConfirmModal();
    State.user = null; State.role = ''; State.isOwner = false; State.promoted = false;
    State.tab = 'tickets';
    State.tickets = []; State.comments = []; State.reports = []; State.edits = [];
    State.statesById = {}; State.prefixes = []; State.lockedIds = [];
    State.index = null; State.indexError = ''; State.loadError = ''; State.loading = false;
    State.unseen = { tickets: 0, comments: 0, edits: 0 };
    State.newTickets = {}; State.newComments = {}; State.newEdits = {};
    State.selectedTicketNo = null; State.ticketReply = {}; State.replyFocusNo = null;
    State.filterType = 'all'; State.filterComment = 'all'; State.filterStatus = 'all';
    State._prevSummary = null;
    State.signals = []; State.selectedSignalId = null; State.formMode = 'edit';
    State.undoStack = []; State.history = []; State.historyOpen = false;
    State.proposal = null; State.pickPreview = null; State.mapFocus = null;
    State.aiMessages = [];
    State.team = { invites: [], moderators: [], loaded: false, loading: false, error: '', inviteError: '', busy: false, ownerPending: false, roleBusy: false, roleMsg: '' };
    State.users = {
      list: [], loaded: false, loading: false, error: '', pending: false,
      query: '', sort: 'recent_join', lastAt: 0, pollTimer: null, reloadTimer: null,
      selectedId: null, detail: null, detailOpen: false, detailLoading: false, detailError: '', detailPending: false, detailTab: 'all', demoDetail: null,
      trustPending: false, trustLoaded: false, trustLoading: false
    };
    State.trustMap = {};
    State.trustEdit = { uid: '', level: 'normal', note: '', busy: false, dirty: false, error: '', msg: '' };
    State.regions = { codes: FEATURED_DEFAULT.slice(), saved: FEATURED_DEFAULT.slice(), loaded: false, loading: false, error: '', msg: '', busy: false, query: '', updatedAt: '', updatedBy: '', dirty: false };
    var api = State.api;
    api.running = false; api.busy = false; api.pending = false; api.lastAt = 0; api.nextAt = 0;
    api.data = { health: null, ulsan: null, seoul: null }; api.log = []; api.skip = { ulsan: false, seoul: false };
    AI.open = false; AI.greeted = false; AI.lastDraft = ''; AI.lastDraftTicket = ''; AI.pending = false;
    AI.history = []; AI.lastMode = ''; AI.lastQuestion = '';
    ['summaryCards', 'ticketList', 'ticketChips', 'ticketStatusChips', 'commentList', 'commentChips', 'editList', 'sigList', 'deletedSigList', 'historyList', 'mapTicketList', 'userList', 'userStats', 'usersStatus', 'inviteList', 'staffList', 'regList', 'regSearchList', 'regSearchSub', 'apiRows', 'apiLog', 'covList', 'lockList', 'lockIdsWrap', 'demoLockList', 'aiMsgs', 'udBody', 'udMeta', 'udTrust', 'udAdminRole'].forEach(function (id) {
      var n = $(id); if (n) n.textContent = '';
    });
    var lb = $('loadBanner'); if (lb) { lb.hidden = true; lb.textContent = ''; }
    var hlog = $('historyLog'); if (hlog) hlog.hidden = true;
    var mfc = $('mapFocusCard'); if (mfc) mfc.hidden = true;
    var tst = $('toasts'); if (tst) tst.textContent = '';
    var aiIn = $('aiInput'); if (aiIn) aiIn.value = '';
    var aiCtx = $('aiCtx'); if (aiCtx) aiCtx.textContent = '지금 데이터를 확인하고 있어요…';
    var pw = $('gatePw'); if (pw) pw.value = '';
    try { if (MapView.inited) MapView.render(); } catch (e) {}
  }
  function showGate(opts) {
    opts = opts || {};
    State.mode = 'gate';
    document.body.dataset.mode = 'gate';
    clearAdminSession();
    $('appView').hidden = true;
    $('gateView').hidden = false;
    $('gateChecking').hidden = !opts.checking;
    if (opts.checking) $('gateCheckingText').textContent = opts.checkingText || '권한을 확인하고 있어요…';
    var denied = !!opts.denied;
    $('gateDenied').hidden = !denied;
    if (denied) {
      $('gateDeniedText').textContent = (opts.email ? opts.email + ' 계정은 ' : '이 계정은 ') +
        'signal_moderators에 등록되어 있지 않아서 운영 데이터를 볼 수 없어요. 관리자 계정으로 다시 로그인하거나 아래 로그아웃 버튼을 눌러 주세요.';
    }
    $('gateForm').hidden = denied || !!opts.checking;
    updateDemoVisibility();
    if (opts.message) showGateMsg(opts.message, opts.info); else $('gateMsg').hidden = true;
    setGateBusy(false);
    if (denied) { try { $('gateLogoutBtn').focus(); } catch (e) {} }
  }

  function translateLoginError(err) {
    var msg = String((err && (err.message || err.error_description)) || '');
    var status = err && (err.status || err.statusCode);
    if (status === 429 || /rate limit|too many/i.test(msg)) return '로그인 시도가 너무 많아요. 잠시 후 다시 시도해 주세요. (Supabase Auth 제한)';
    if (/captcha/i.test(msg)) return '보안 확인(캡차)을 통과하지 못했어요. 다시 시도해 주세요.';
    if (/invalid login credentials|invalid_credentials/i.test(msg)) return '이메일 또는 비밀번호가 올바르지 않아요.';
    if (/email not confirmed/i.test(msg)) return '이메일 인증이 아직 완료되지 않았어요. 받은 메일함을 확인해 주세요.';
    if (/failed to fetch|network/i.test(msg)) return '네트워크에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.';
    if (/invalid.*email/i.test(msg)) return '이메일 형식을 확인해 주세요.';
    return msg ? ('로그인하지 못했어요 · ' + msg) : '로그인하지 못했어요. 잠시 후 다시 시도해 주세요.';
  }
  function registerLoginFail() {
    State.loginFails++;
    if (State.loginFails >= MAX_LOGIN_FAILS) {
      State.loginFails = 0;
      State.loginLockUntil = Date.now() + LOGIN_LOCK_MS;
    }
  }
  async function onGateSubmit(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (State.mode === 'live') return;
    var now = Date.now();
    if (now < State.loginLockUntil) {
      showGateMsg('로그인 시도가 많아요. ' + Math.ceil((State.loginLockUntil - now) / 1000) + '초 뒤에 다시 시도해 주세요.', false);
      return;
    }
    var email = $('gateEmail').value.trim();
    var pw = $('gatePw').value;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { showGateMsg('이메일 주소를 확인해 주세요.', false); return; }
    if (!pw) { showGateMsg('비밀번호를 입력해 주세요.', false); return; }
    if (!State.sb) { showGateMsg('Supabase 공개 설정을 확인할 수 없어요. 아래 "연결 대상"에서 공개 URL·키를 확인해 주세요.', false); return; }
    setGateBusy(true);
    var res;
    try { res = await State.sb.auth.signInWithPassword({ email: email, password: pw }); }
    catch (err) { res = { error: err }; }
    setGateBusy(false);
    if (res && res.error) {
      registerLoginFail();
      showGateMsg(translateLoginError(res.error), false);
      if (Date.now() < State.loginLockUntil) {
        showGateMsg(translateLoginError(res.error) + ' · 연속 실패가 많아 ' + (LOGIN_LOCK_MS / 1000) + '초 동안 로그인이 잠겨요.', false);
      }
      return;
    }
    State.loginFails = 0; State.loginLockUntil = 0;
    $('gatePw').value = '';
    var user = res && res.data && res.data.user ? res.data.user : null;
    if (!user) { showGateMsg('로그인 응답을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.', false); return; }
    await verifyModerator(user);
  }

  async function verifyModerator(user) {
    State.user = user;
    State.promoted = false;
    State.isOwner = false;
    showGate({ checking: true, checkingText: '관리자 권한을 확인하고 있어요…' });
    /* 초대받은 이메일 + 메일 인증을 마친 계정이면 부관리자로 자동 승격(서버 RPC · security definer · moderator 전용 role).
       SQL(admin_team_and_regions.sql) 미실행이면 함수가 없어 오류가 오지만 조용히 무시하고 기존 권한 확인으로 넘어갑니다. */
    try {
      var claim = await State.sb.rpc('check_my_moderator_invite');
      if (claim && !claim.error && claim.data && claim.data.promoted === true) State.promoted = true;
    } catch (eClaim) { /* 초대 승격은 덤 — 실패해도 권한 확인은 그대로 진행 */ }
    var role = null, err = null, ownerRow = false;
    try {
      var res = await State.sb.from('signal_moderators').select('role,is_owner').eq('user_id', user.id).maybeSingle();
      if (res && res.error) {
        var rc = String(res.error.code || ''), rm = String(res.error.message || '');
        if (rc === '42703' || rc === 'PGRST204' || /is_owner/i.test(rm)) {
          /* admin_promote_superadmin.sql 미적용 — is_owner 열이 없어도 기존 권한 확인은 그대로 진행 */
          var res1 = await State.sb.from('signal_moderators').select('role').eq('user_id', user.id).maybeSingle();
          if (res1 && res1.error) err = res1.error;
          else { role = res1 && res1.data ? res1.data.role : null; ownerRow = false; }
        } else err = res.error;
      } else {
        role = res && res.data ? res.data.role : null;
        ownerRow = !!(res && res.data && res.data.is_owner === true && role === 'admin');
      }
    } catch (e2) { err = e2; }
    if (err) {
      // fail-closed — 권한 테이블을 확인할 수 없으면 절대 들여보내지 않습니다.
      try { await State.sb.auth.signOut(); } catch (e3) {}
      State.user = null;
      showGate({ message: '관리자 권한을 확인하지 못했어요. 관리자 테이블(signal_moderators)과 RLS 적용 여부를 확인해 주세요.' + (err.message ? ' (' + err.message + ')' : ''), info: false });
      return;
    }
    if (!role) {
      showGate({ denied: true, email: user.email || '' });
      return;
    }
    State.isOwner = ownerRow;
    await enterLive(user, role);
  }

  async function onDeniedLogout() {
    try { if (State.sb) await State.sb.auth.signOut(); } catch (e) {}
    State.user = null;
    showGate({ message: '로그아웃했어요. 관리자 계정으로 로그인해 주세요.', info: true });
  }

  function onCfgApply() {
    var url = $('cfgUrl').value.trim();
    var key = $('cfgKey').value.trim();
    if (looksLikeSecretKey(key)) { showGate({ message: '비밀(secret) 키는 브라우저에 넣을 수 없어요. 공개 publishable/anon 키만 입력해 주세요.', info: false }); return; }
    if (url && !/^https:\/\/[a-z0-9.-]+/i.test(url)) { showGate({ message: 'Supabase URL은 https:// 로 시작해야 해요.', info: false }); return; }
    try {
      if (url) sessionStorage.setItem('kr_admin_sb_url', url); else sessionStorage.removeItem('kr_admin_sb_url');
      if (key) sessionStorage.setItem('kr_admin_sb_key', key); else sessionStorage.removeItem('kr_admin_sb_key');
    } catch (e) {}
    if (!initSupabase()) { showGate({ message: '공개 URL·키를 확인해 주세요. (publishable 키는 20자 이상)', info: false }); return; }
    State.user = null;
    showGate({ message: '연결 설정을 바꿨어요. 이제 관리자 계정으로 로그인해 주세요.', info: true });
  }
  function onCfgReset() {
    try { sessionStorage.removeItem('kr_admin_sb_url'); sessionStorage.removeItem('kr_admin_sb_key'); } catch (e) {}
    $('cfgUrl').value = ''; $('cfgKey').value = '';
    initSupabase();
    showGate({ message: '기본 공개 설정으로 되돌렸어요.', info: true });
  }

  /* 세션 만료 감시 */
  function clearSessionTimer() { if (State.sessionTimer) { clearTimeout(State.sessionTimer); State.sessionTimer = null; } }
  function scheduleSessionWatch() {
    clearSessionTimer();
    if (State.mode !== 'live' || !State.sb) return;
    Promise.resolve(State.sb.auth.getSession()).then(function (res) {
      var s = res && res.data ? res.data.session : null;
      if (!s) { handleSessionExpired(); return; }
      if (s.expires_at) {
        var ms = s.expires_at * 1000 - Date.now();
        var delay = Math.min(Math.max(ms + 1200, 1000), 3600000);
        State.sessionTimer = setTimeout(checkSessionAlive, delay);
      }
    }).catch(function () {});
  }
  async function checkSessionAlive() {
    if (State.mode !== 'live' || !State.sb) return;
    try {
      var res = await State.sb.auth.getSession();
      var s = res && res.data ? res.data.session : null;
      if (!s || (s.expires_at && s.expires_at * 1000 < Date.now() - 5000)) { handleSessionExpired(); return; }
      scheduleSessionWatch();
    } catch (e) { handleSessionExpired(); }
  }
  function handleSessionExpired() {
    if (State.mode !== 'live') return;
    toast('세션이 만료됐어요. 다시 로그인해 주세요.', 'warn');
    showGate({ message: '세션이 만료됐어요. 보안을 위해 다시 로그인해 주세요.', info: true });
    try { if (State.sb) State.sb.auth.signOut(); } catch (e) {}
  }
  function isExpiredError(e) {
    if (!e) return false;
    var arr = Array.isArray(e) ? e : [e];
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i]; var err = x && x.error ? x.error : x; if (!err) continue;
      var code = String(err.code || '');
      var msg = String(err.message || '');
      if (err.status === 401 || code === 'PGRST301' || code === 'PGRST303' || /jwt expired|invalid jwt|token.*expired/i.test(msg)) return true;
    }
    return false;
  }

  /* ══════════════════════════ 앱 진입 · 종료 ══════════════════════════ */
  function showApp() {
    $('gateView').hidden = true;
    $('appView').hidden = false;
    document.body.dataset.mode = State.mode;
    $('demoBanner').hidden = State.mode !== 'demo';
    $('simBtn').hidden = State.mode !== 'demo';
    if (State.mode === 'demo') {
      if (DEMO_ALLOWED && location.hash !== '#demo') { try { history.replaceState(null, '', location.pathname + location.search + '#demo'); } catch (e) {} }
    } else if (location.hash === '#demo') {
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    }
  }
  function setupAccountUI() {
    var name = '관리자', role = '', av = '관';
    if (State.mode === 'demo') { name = '데모 미리보기'; role = '정적 샘플 · 서버 미연결'; av = '데'; }
    else if (State.user) {
      name = State.user.email || '관리자 계정';
      role = State.role === 'admin' ? '관리자 · admin' : '관리자 · ' + (State.role || 'moderator');
      av = firstChar(name);
    }
    $('accName').textContent = name; $('accName').title = name;
    $('accRole').textContent = role;
    $('accAvatar').textContent = av;
    var label = State.mode === 'demo' ? '데모 미리보기 종료' : '로그아웃';
    ['signOutBtn', 'exitBtnM'].forEach(function (id) {
      var b = $(id); if (!b) return;
      b.title = label; b.setAttribute('aria-label', label);
    });
  }
  async function onLogoutClick() {
    closeAI(true);
    if (State.mode === 'demo') {
      showGate({ message: '데모 미리보기를 종료했어요. 실제 데이터는 서버에 전송되지 않았어요.', info: true });
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
      return;
    }
    var sb = State.sb;
    try { if (sb) await sb.auth.signOut(); } catch (e) {}
    State.user = null;
    showGate({ message: '로그아웃했어요. 관리자 계정으로 로그인해 주세요.', info: true });
  }

  async function enterLive(user, role) {
    State.mode = 'live';
    State.user = user; State.role = role;
    State.loadError = ''; State.loading = true;
    State.ticketReply = {}; State.filterStatus = 'all'; State.replyFocusNo = null;
    showApp();
    setupAccountUI();
    setRealtime('connecting');
    renderAll();
    scheduleSessionWatch();
    await loadLiveData(false);
    State.loading = false;
    subscribeRealtime();
    renderAll();
    if (State.promoted) { State.promoted = false; toast('초대가 승인돼 부관리자(moderator) 권한이 생겼어요 · 환영합니다!', 'ok'); }
    /* 운영진·주요 지역은 탭을 열 때도 읽지만, 사이드바 숫자와 실시간 반영을 위해 로그인 직후 조용히 한 번 읽습니다. */
    loadTeamData(true);
    loadRegionsData(true);
    loadUsersData(true);
    /* 실시간 공공 API 상태 모니터 시작 — 로그인(live) 이후에만 Worker 를 조회합니다. */
    startApiMonitor();
  }

  function enterDemo() {
    if (!DEMO_ALLOWED) return;
    stopRealtime();
    stopApiMonitor();
    clearSessionTimer();
    State.mode = 'demo';
    State.user = null; State.role = 'demo'; State.isOwner = true;
    State.loadError = ''; State.loading = false;
    State.newTickets = {}; State.newComments = {}; State.newEdits = {};
    State.unseen = { tickets: 0, comments: 0, edits: 0 };
    State.selectedTicketNo = null;
    State.filterType = 'all'; State.filterComment = 'all'; State.filterStatus = 'all';
    State.ticketReply = {}; State.replyFocusNo = null;
    State._prevSummary = null;
    buildDemoData();
    buildDemoTeamAndRegions();
    buildDemoUsers();
    stopUsersWatch();
    loadWorkspace();
    showApp();
    setRealtime('demo');
    setupAccountUI();
    State.tab = State.tab && TABS[State.tab] ? State.tab : 'tickets';
    renderAll();
    loadCoverage();
  }

  /* ══════════════════════════ 데이터 (데모 · 실서버) ══════════════════════════ */
  function normalizeTicket(raw) {
    raw = raw || {};
    var st = String(raw.status || 'open');
    if (!STATUS_LABEL[st]) st = 'open';
    var type = String(raw.ticket_type || '');
    if (!type) type = '기타';
    return {
      ticket_no: String(raw.ticket_no || ''),
      ticket_type: type,
      description: String(raw.description || ''),
      signal_id: raw.signal_id ? String(raw.signal_id) : '',
      region: raw.region ? String(raw.region) : '',
      status: st,
      user_id: raw.user_id ? String(raw.user_id) : '',
      created_at: raw.created_at ? String(raw.created_at) : new Date().toISOString(),
      updated_at: raw.updated_at ? String(raw.updated_at) : '',
      admin_reply: raw.admin_reply != null ? String(raw.admin_reply) : '',
      admin_replied_at: raw.admin_replied_at ? String(raw.admin_replied_at) : '',
      admin_replied_by: raw.admin_replied_by ? String(raw.admin_replied_by) : ''
    };
  }
  function normalizeComment(raw) {
    raw = raw || {};
    var ms = String(raw.moderation_status || 'visible');
    if (['visible', 'hidden_pending_review', 'removed'].indexOf(ms) < 0) ms = 'visible';
    return {
      comment_id: raw.comment_id != null ? raw.comment_id : null,
      signal_id: raw.signal_id ? String(raw.signal_id) : '',
      author_id: raw.author_id ? String(raw.author_id) : '',
      author_nick: raw.author_nick ? String(raw.author_nick) : '이웃',
      body: String(raw.body || ''),
      moderation_status: ms,
      report_count: Math.max(0, Number(raw.report_count) || 0),
      created_at: raw.created_at ? String(raw.created_at) : new Date().toISOString()
    };
  }
  function normalizeReport(raw) {
    raw = raw || {};
    return {
      report_id: raw.report_id != null ? raw.report_id : null,
      comment_id: raw.comment_id != null ? raw.comment_id : null,
      signal_id: raw.signal_id ? String(raw.signal_id) : '',
      reporter_id: raw.reporter_id ? String(raw.reporter_id) : '',
      reason: raw.reason ? String(raw.reason) : '',
      created_at: raw.created_at ? String(raw.created_at) : new Date().toISOString()
    };
  }
  function normalizeEdit(raw) {
    raw = raw || {};
    return {
      edit_id: raw.edit_id != null ? raw.edit_id : null,
      signal_id: raw.signal_id ? String(raw.signal_id) : '',
      green_sec: Number(raw.green_sec) || 0,
      warn_sec: Number(raw.warn_sec) || 0,
      red_sec: Number(raw.red_sec) || 0,
      phase: raw.phase === 'red' ? 'red' : 'green',
      editor_id: raw.editor_id ? String(raw.editor_id) : '',
      editor_nick: raw.editor_nick ? String(raw.editor_nick) : '이웃',
      note: raw.note ? String(raw.note) : '',
      created_at: raw.created_at ? String(raw.created_at) : new Date().toISOString(),
      confirmCount: raw.confirmCount != null ? Number(raw.confirmCount) : null
    };
  }
  function normalizeUser(raw) {
    raw = raw || {};
    var role = String(raw.role || 'user');
    if (role !== 'admin' && role !== 'moderator') role = 'user';
    var email = String(raw.email || '');
    var nick = String(raw.nickname || '').trim();
    if (!nick) nick = email ? email.split('@')[0] : '이웃';
    return {
      user_id: String(raw.user_id || ''),
      email: email,
      nickname: nick,
      created_at: raw.created_at ? String(raw.created_at) : '',
      last_sign_in_at: raw.last_sign_in_at ? String(raw.last_sign_in_at) : '',
      role: role,
      edit_count: Math.max(0, Number(raw.edit_count) || 0),
      comment_count: Math.max(0, Number(raw.comment_count) || 0),
      ticket_count: Math.max(0, Number(raw.ticket_count) || 0),
      trust_level: normalizeTrustLevel(raw.trust_level),
      trust_note: raw.trust_note ? String(raw.trust_note).slice(0, TRUST_NOTE_MAX) : '',
      trust_updated_at: raw.trust_updated_at ? String(raw.trust_updated_at) : '',
      endorsement_count: Math.max(0, Number(raw.endorsement_count) || 0),
      invite_count: Math.max(0, Number(raw.invite_count) || 0)
    };
  }
  function normalizeTrustLevel(v) {
    var s = String(v || '').trim().toLowerCase();
    return (s === 'trusted' || s === 'caution') ? s : 'normal';
  }
  function trustLabel(level) { return TRUST_LEVEL_LABEL[normalizeTrustLevel(level)] || TRUST_LEVEL_LABEL.normal; }
  function trustShortLabel(level) { return TRUST_SHORT_LABEL[normalizeTrustLevel(level)] || TRUST_SHORT_LABEL.normal; }
  function isPromotionCandidate(u) {
    if (!u) return false;
    if (normalizeTrustLevel(u.trust_level) !== 'normal') return false;
    return (Number(u.edit_count) || 0) >= TRUST_PROMOTE_EDITS || (Number(u.endorsement_count) || 0) >= TRUST_PROMOTE_ENDORSEMENTS;
  }
  function trustBadgeEl(level, opts) {
    opts = opts || {};
    var lv = normalizeTrustLevel(level);
    return el('span', {
      class: 'trust-badge trust-' + lv + (opts.cls ? ' ' + opts.cls : ''),
      text: opts.short ? trustShortLabel(lv) : trustLabel(lv),
      attrs: { title: '신뢰 등급 · ' + trustLabel(lv) }
    });
  }
  function trustPromoteBadgeEl(cls) {
    return el('span', {
      class: 'trust-promote' + (cls ? ' ' + cls : ''), text: '승급 후보',
      attrs: { title: '아직 일반 등급 · 보정 ' + TRUST_PROMOTE_EDITS + '건 이상 또는 추천 ' + TRUST_PROMOTE_ENDORSEMENTS + '명 이상' }
    });
  }
  function isTrustSqlError(err) {
    var c = String((err && err.code) || '');
    return c === 'PGRST202' || c === '42883' || c === '42703' || c === '42501' || c === 'PGRST204' || c === '42P01' || c === 'PGRST205' || Number(err && err.status) === 404;
  }
  function normalizeUserActivity(raw) {
    raw = raw || {};
    var edits = Array.isArray(raw.edits) ? raw.edits.map(normalizeEdit) : [];
    var comments = Array.isArray(raw.comments) ? raw.comments.map(normalizeComment) : [];
    var tickets = Array.isArray(raw.tickets) ? raw.tickets.map(normalizeTicket) : [];
    return { user_id: raw.user_id ? String(raw.user_id) : '', found: raw.found !== false, edits: edits, comments: comments, tickets: tickets };
  }

  function buildDemoData() {
    var now = Date.now();
    function ago(min) { return new Date(now - min * 60000).toISOString(); }
    function tno(min, code) { return 'KR-' + ymdLocal(now - min * 60000) + '-' + code; }

    State.tickets = [
      { ticket_no: tno(7, 'A7K2'), ticket_type: '신호 위치·누락', description: '전주 덕진구 4차 상가 앞 횡단보도가 지도에 안 보여요. 어린이집 건너편이에요.', signal_id: '', region: '전북특별자치도 전주시 덕진구', status: 'open', created_at: ago(7) },
      { ticket_no: tno(19, 'B3QX'), ticket_type: '시간 오차', description: '초록불이 24초쯤인데 앱에는 32초로 나와요. 두 번 쟀어요.', signal_id: 'cw-30200-91bd4e', region: '대전광역시 유성구', status: 'open', created_at: ago(19) },
      { ticket_no: tno(34, 'C9MD'), ticket_type: 'API 잠금 신호 오류', description: '울산 삼산로 실시간 신호가 5분째 「연동 지연」으로만 떠요.', signal_id: 'api-ulsan-demo-1', region: '울산광역시 남구', status: 'open', created_at: ago(34) },
      { ticket_no: tno(52, 'D2RF'), ticket_type: '댓글·악용 신고', description: '같은 사람이 같은 교차로에 광고성 글을 여러 번 올려요.', signal_id: 'sg-28237-77aa10', region: '인천광역시 남동구', status: 'in_review', created_at: ago(52) },
      { ticket_no: tno(95, 'E8TN'), ticket_type: '기능 건의', description: '숨김 처리한 제보를 다시 확인할 수 있는 목록이 있으면 좋겠어요.', signal_id: '', region: '전북특별자치도 전주시 덕진구', status: 'in_review', created_at: ago(95) },
      { ticket_no: tno(180, 'F4WP'), ticket_type: '시간 오차', description: '신호 주기가 바뀐 것 같아 다시 쟀어요. 28/6/62로 맞췄어요.', signal_id: 's-132', region: '전북특별자치도 전주시 덕진구', status: 'resolved', created_at: ago(180), admin_reply: '현장 확인 후 업데이트했습니다. 측정해 주신 28/6/62 주기로 보정했어요.', admin_replied_at: ago(150), admin_replied_by: 'demo-u-admin' },
      { ticket_no: tno(300, 'G6HC'), ticket_type: '신호 위치·누락', description: '사당역 4번 출구 앞 신호등 위치가 20m 정도 어긋나요.', signal_id: 'sg-11590-3c0f2a', region: '서울특별시 동작구', status: 'resolved', created_at: ago(300) },
      { ticket_no: tno(360, 'H5ZJ'), ticket_type: '기능 건의', description: '지도에서 즐겨찾기한 신호만 모아 보는 화면이 있으면 좋겠어요.', signal_id: '', region: '충청남도 천안시', status: 'open', created_at: ago(360) },
      { ticket_no: tno(1560, 'J7VB'), ticket_type: '신호 위치·누락', description: '<img src=x onerror="window.__xssTicket=1"> 위치가 잘못 표시돼요', signal_id: 'cw-11590-0a9b7c', region: '서울특별시 동작구', status: 'resolved', created_at: ago(1560) }
    ].map(normalizeTicket);

    State.comments = [
      { comment_id: 101, signal_id: 'c-6435', author_id: 'demo-u-101', author_nick: '전주덕진주민', body: '앱 만든 사람이 데이터 대충 넣은 듯 ㅋㅋ 믿지 마세요', moderation_status: 'hidden_pending_review', report_count: 3, created_at: ago(12) },
      { comment_id: 102, signal_id: 'cw-30200-91bd4e', author_id: 'demo-u-102', author_nick: '테스트계정', body: '카톡 문의 주시면 빠르게 답장해요', moderation_status: 'hidden_pending_review', report_count: 3, created_at: ago(26) },
      { comment_id: 103, signal_id: 'sg-11590-3c0f2a', author_id: 'demo-u-103', author_nick: '<svg/onload=__x1=1>', body: '<img src=x onerror="window.__xssComment=1"> 신호 이상', moderation_status: 'hidden_pending_review', report_count: 3, created_at: ago(40) },
      { comment_id: 104, signal_id: 'cw-30200-91bd4e', author_id: 'demo-u-104', author_nick: '유성구러버', body: '유성구 이 교차로 빨강이 생각보다 길어요', moderation_status: 'visible', report_count: 1, created_at: ago(64) },
      { comment_id: 105, signal_id: 'sg-11590-3c0f2a', author_id: 'demo-u-105', author_nick: '동작구산책', body: '사당역 4번 출구 쪽 점멸이 6초 정도예요', moderation_status: 'visible', report_count: 0, created_at: ago(130) },
      { comment_id: 106, signal_id: 'c-6435', author_id: 'demo-u-106', author_nick: '송천동주민', body: '전주 중앙공원 앞 초록 29초 찍었어요', moderation_status: 'visible', report_count: 0, created_at: ago(240) },
      { comment_id: 107, signal_id: 'cw-28185-2f7b1c', author_id: 'demo-u-107', author_nick: '광고봇', body: '부업으로 하루 20만원 버는 법 알려드려요', moderation_status: 'removed', report_count: 4, created_at: ago(1320) }
    ].map(normalizeComment);

    var rpts = [];
    function addReports(cid, sig, count, reasons, startMin) {
      for (var i = 0; i < count; i++) {
        rpts.push({
          report_id: 900 + rpts.length, comment_id: cid, signal_id: sig,
          reporter_id: 'demo-r-' + cid + '-' + i, reason: reasons[i % reasons.length],
          created_at: ago(Math.max(1, startMin - i * 2))
        });
      }
    }
    addReports(101, 'c-6435', 3, ['허위 정보·근거 없는 비방', '허위 정보', '비방'], 10);
    addReports(102, 'cw-30200-91bd4e', 3, ['광고·도배'], 24);
    addReports(103, 'sg-11590-3c0f2a', 3, ['스팸·홍보'], 38);
    addReports(104, 'cw-30200-91bd4e', 1, ['의견 불일치'], 60);
    addReports(107, 'cw-28185-2f7b1c', 4, ['광고·도배', '광고·도배', '스팸·홍보', '광고·도배'], 1300);
    State.reports = rpts.map(normalizeReport);

    State.edits = [
      { edit_id: 510, signal_id: 'c-6435', green_sec: 28, warn_sec: 6, red_sec: 62, editor_nick: '송천동주민', note: '초록 12초 구간에서 측정', created_at: ago(3), confirmCount: 4 },
      { edit_id: 509, signal_id: 's-132', green_sec: 31, warn_sec: 8, red_sec: 70, editor_nick: '전주신호러버', note: '', created_at: ago(9), confirmCount: 2 },
      { edit_id: 508, signal_id: 'cw-30200-91bd4e', green_sec: 25, warn_sec: 5, red_sec: 58, editor_nick: '유성구러버', note: '전광판 숫자 직접 입력', created_at: ago(16), confirmCount: 1 },
      { edit_id: 507, signal_id: 'sg-11590-3c0f2a', green_sec: 24, warn_sec: 6, red_sec: 58, editor_nick: '동작구산책', note: '', created_at: ago(27), confirmCount: 1 },
      { edit_id: 506, signal_id: 'cw-30200-91bd4e', green_sec: 5, warn_sec: 3, red_sec: 5, editor_nick: '테스트계정', note: '아무 값이나 넣어 봤어요', created_at: ago(41), confirmCount: 1 },
      { edit_id: 505, signal_id: 'c-6435', green_sec: 29, warn_sec: 6, red_sec: 62, editor_nick: '송천동주민', note: '', created_at: ago(70), confirmCount: 4 },
      { edit_id: 504, signal_id: 'sg-11590-3c0f2a', green_sec: 178, warn_sec: 60, red_sec: 295, editor_nick: '밤산책', note: '잘못 눌렀어요', created_at: ago(140), confirmCount: 1 },
      { edit_id: 503, signal_id: 'cw-30200-91bd4e', green_sec: 26, warn_sec: 5, red_sec: 59, editor_nick: '유성구러버', note: '', created_at: ago(264), confirmCount: 2 },
      { edit_id: 502, signal_id: 'sg-11590-3c0f2a', green_sec: 22, warn_sec: 5, red_sec: 55, editor_nick: '서울워커', note: '', created_at: ago(540), confirmCount: 3 },
      { edit_id: 501, signal_id: 's-132', green_sec: 31, warn_sec: 8, red_sec: 70, editor_nick: '전주신호러버', note: '', created_at: ago(1560), confirmCount: 2 }
    ].map(normalizeEdit);

    State.statesById = {};
    State.edits.forEach(function (e) {
      if (!State.statesById[e.signal_id]) State.statesById[e.signal_id] = { id: e.signal_id, confirm_count: e.confirmCount };
    });

    State.prefixes = [
      { prefix: 'api-ulsan-', source: '행안부 15157604 실시간 신호잔여시간(울산 C-ITS)', reason: '공식 실시간 API 연동 신호 · 수동 보정 금지', active: true },
      { prefix: 'api-seoul-', source: '서울 T-Data V2X 실시간 신호', reason: '공식 실시간 API 연동 신호 · 수동 보정 금지', active: true },
      { prefix: 'api-gyeongchal-', source: '경찰청 15159340 TOD(인천·대전·대구)', reason: '공식 실시간 API 연동 신호 · 수동 보정 금지', active: true },
      { prefix: 'api-', source: '공식 실시간 API 연동 신호(전체 접두사)', reason: '공식 실시간 API 연동 신호 · 수동 보정 금지', active: true }
    ];
    State.lockedIds = [];
  }

  async function loadLiveData(silent) {
    if (State.mode !== 'live' || !State.sb) return;
    var sb = State.sb;
    var sessionUid = State.user ? State.user.id : '';
    if (!silent) { State.loadError = ''; State.loading = true; renderLoadBanner(); }
    try {
      var results = await Promise.all([
        sb.from('support_tickets').select('*').order('created_at', { ascending: false }).limit(300),
        sb.from('signal_comments').select('*').order('created_at', { ascending: false }).limit(300),
        sb.from('signal_reports').select('*').order('created_at', { ascending: false }).limit(500),
        sb.from('signal_edits').select('*').order('created_at', { ascending: false }).limit(100),
        sb.from('locked_signal_prefixes').select('*').order('prefix', { ascending: true }),
        sb.from('locked_signal_ids').select('*').order('id', { ascending: true })
      ]);
      /* 로그아웃·계정 전환이 먼저 일어났으면 늦게 온 응답을 버린다(이전 계정 데이터 잔상 방지). */
      if (State.mode !== 'live' || State.sb !== sb || !State.user || State.user.id !== sessionUid) return;
      if (isExpiredError(results)) { handleSessionExpired(); return; }
      var names = ['문의(support_tickets)', '댓글(signal_comments)', '신고(signal_reports)', '보정(signal_edits)', '잠금 접두사(locked_signal_prefixes)'];
      var fatal = [];
      for (var i = 0; i < 5; i++) {
        if (results[i] && results[i].error) fatal.push(names[i] + ' — ' + (results[i].error.message || results[i].error.code || '오류'));
      }
      if (fatal.length) {
        State.loadError = '데이터를 불러오지 못했어요 · ' + fatal[0] + (fatal.length > 1 ? ' 외 ' + (fatal.length - 1) + '건' : '');
        State.loading = false;
        renderLoadBanner();
        return;
      }
      State.tickets = (results[0].data || []).map(normalizeTicket).filter(function (t) { return !!t.ticket_no; });
      State.comments = (results[1].data || []).map(normalizeComment);
      State.reports = (results[2].data || []).map(normalizeReport);
      State.edits = (results[3].data || []).map(normalizeEdit);
      State.prefixes = Array.isArray(results[4].data) ? results[4].data : [];
      State.lockedIds = (results[5] && !results[5].error && Array.isArray(results[5].data)) ? results[5].data : [];
      await loadStatesForEdits();
      if (State.mode !== 'live' || State.sb !== sb || !State.user || State.user.id !== sessionUid) return;
      State.loadError = '';
    } catch (e) {
      if (isExpiredError(e)) { handleSessionExpired(); return; }
      State.loadError = '데이터를 불러오지 못했어요 · ' + (e && e.message ? e.message : '네트워크 오류');
    }
    State.loading = false;
    renderLoadBanner();
    if (!silent) renderAll();
  }
  async function loadStatesForEdits() {
    var ids = [];
    State.edits.forEach(function (e) { if (e.signal_id && ids.indexOf(e.signal_id) < 0) ids.push(e.signal_id); });
    ids = ids.slice(0, 80);
    if (!ids.length) { State.statesById = {}; return; }
    try {
      var r = await State.sb.from('signal_states').select('id,confirm_count,updated_at').in('id', ids);
      if (r && !r.error && Array.isArray(r.data)) {
        var m = {}; r.data.forEach(function (row) { m[row.id] = row; });
        State.statesById = m;
      }
    } catch (e) { /* 신뢰도 표시는 기본값(1명)으로 폴백 */ }
  }
  function loadCoverage() {
    State.index = null; State.indexError = '';
    try {
      fetch('data/index.json', { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (j) {
        if (State.mode === 'gate') return;
        State.index = j;
        if (State.tab === 'stats') renderStats();
        if (State.tab === 'regions') renderRegions();
        renderSecBar(); renderSummary();
      }).catch(function () {
        State.indexError = '커버리지 통계(data/index.json)를 불러오지 못했어요.';
        if (State.tab === 'stats') renderStats();
      });
    } catch (e) { State.indexError = '커버리지 통계(data/index.json)를 불러오지 못했어요.'; }
  }

  function renderLoadBanner() {
    var b = $('loadBanner'); if (!b) return;
    b.textContent = '';
    if (!State.loadError) { b.hidden = true; return; }
    b.hidden = false;
    b.appendChild(el('span', { text: State.loadError }));
    b.appendChild(el('button', { class: 'btn ghost sm', type: 'button', text: '다시 시도', on: { click: function () { onRefresh(); } } }));
  }

  /* ══════════════════════════ 실시간(Realtime) ══════════════════════════ */
  function setRealtime(status) {
    State.rt.status = status;
    var map = {
      off: ['연결 확인 중', '실시간 연결 상태를 확인하고 있어요'],
      connecting: ['실시간 연결 중…', 'Realtime 채널을 여는 중이에요'],
      connected: ['실시간 연결됨', '4개 테이블 실시간 구독 중 (문의·댓글·신고·보정)'],
      error: ['실시간 재연결 중…', '연결이 끊겨 자동으로 다시 연결하고 있어요'],
      closed: ['실시간 연결 끊김', '실시간 채널이 닫혔어요 · 새로고침해 주세요'],
      demo: ['데모 · 실시간 시뮬레이션', '데모 모드 · 서버 미연결 (시뮬레이션 버튼으로 수신 테스트)']
    };
    var m = map[status] || map.off;
    var pill = $('rtPill'), text = $('rtText'), conn = $('sbConn'), sbText = $('sbRtText'), sbSub = $('sbRtSub');
    if (pill) pill.dataset.rt = status;
    if (text) text.textContent = m[0];
    if (conn) conn.dataset.rt = status;
    if (sbText) sbText.textContent = m[0];
    if (sbSub) sbSub.textContent = m[1];
    document.body.dataset.rt = status;
  }
  function stopRealtime() {
    var ch = State.channel;
    State.channel = null;
    if (ch && State.sb) { try { State.sb.removeChannel(ch); } catch (e) {} }
    State.rt.everConnected = false;
    setRealtime('off');
  }
  function subscribeRealtime() {
    if (State.mode !== 'live' || !State.sb) return;
    if (State.channel) { try { State.sb.removeChannel(State.channel); } catch (e) {} State.channel = null; }
    setRealtime('connecting');
    try {
      /* private: true — Realtime Authorization(realtime.messages RLS)으로 관리자만 구독
         (admin_rls.sql 7-b 정책 + postgres_changes 자체는 원본 테이블 SELECT RLS 를 따름) */
      var ch = State.sb.channel('kr-signal-admin-live', { config: { private: true } });
      TABLES.forEach(function (table) {
        ch = ch.on('postgres_changes', { event: '*', schema: 'public', table: table }, function (payload) {
          handleRealtime(table, payload);
        });
      });
      /* 주요 지역 설정(site_settings) 변경도 실시간 반영 — 일반 사이트가 보는 값과 같은 행을 구독 */
      ch = ch.on('postgres_changes', { event: '*', schema: 'public', table: 'site_settings' }, function (payload) {
        handleRealtime('site_settings', payload);
      });
      /* (선택) admin_users.sql 적용 후 신규 가입 실시간 알림 — user_profiles 는 최고관리자만 SELECT(RLS) */
      ch = ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'user_profiles' }, function (payload) {
        handleRealtime('user_profiles', payload);
      });
      State.channel = ch;
      ch.subscribe(function (status) {
        if (State.mode !== 'live' || State.channel !== ch) return;
        if (status === 'SUBSCRIBED') {
          var recovering = State.rt.status === 'error' || State.rt.status === 'closed';
          setRealtime('connected');
          if (State.rt.everConnected && recovering) {
            toast('실시간 연결이 복구됐어요 · 최신 데이터를 다시 확인할게요', 'ok');
            loadLiveData(true);
          }
          State.rt.everConnected = true;
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setRealtime('error');
        } else if (status === 'CLOSED') {
          setRealtime('closed');
        }
      });
    } catch (e) { setRealtime('error'); }
  }
  function handleRealtime(table, payload) {
    if (State.mode !== 'live') return;
    var ev = (payload && (payload.eventType || payload.event_type)) || 'INSERT';
    var row = (payload && payload.new) || {};
    var old = (payload && payload.old) || {};
    /* 회원 탭 통계·열린 상세 내역 선반영 (기존 목록 렌더 직전에 반영) */
    applyRealtimeToUsers(table, ev, row, old);
    if (table === 'support_tickets') {
      if (ev === 'INSERT') ingestTicket(row, 'realtime');
      else if (ev === 'UPDATE') mergeTicket(row, 'realtime');
      else if (ev === 'DELETE' && old.ticket_no) removeTicketRealtime(old.ticket_no);
    } else if (table === 'signal_comments') {
      if (ev === 'INSERT') ingestComment(row, 'realtime');
      else if (ev === 'UPDATE') mergeComment(row, 'realtime');
      else if (ev === 'DELETE' && old.comment_id != null) { State.comments = State.comments.filter(function (c) { return String(c.comment_id) !== String(old.comment_id); }); renderAll(); }
    } else if (table === 'signal_reports') {
      if (ev === 'INSERT') ingestReport(row, 'realtime');
      else if (ev === 'DELETE' && old.report_id != null) { State.reports = State.reports.filter(function (r2) { return String(r2.report_id) !== String(old.report_id); }); renderAll(); }
    } else if (table === 'signal_edits') {
      if (ev === 'INSERT') ingestEdit(row, 'realtime');
    } else if (table === 'site_settings') {
      if (row && row.key === SITE_SETTINGS_KEY) {
        var scodes = sanitizeRegionCodes(row.value);
        if (row.updated_at) State.regions.updatedAt = String(row.updated_at);
        if (row.updated_by) State.regions.updatedBy = String(row.updated_by);
        if (scodes.length && !State.regions.dirty) {
          State.regions.codes = scodes.slice();
          State.regions.saved = scodes.slice();
          State.regions.loaded = true; State.regions.error = '';
          if (State.tab === 'regions') renderRegions();
          renderNav();
        }
      }
    }
  }

  function ingestTicket(raw, source) {
    var t = normalizeTicket(raw);
    if (!t.ticket_no) return;
    var idx = State.tickets.findIndex(function (x) { return x.ticket_no === t.ticket_no; });
    if (idx >= 0) { State.tickets[idx] = t; renderAll(); return; }
    State.tickets.unshift(t);
    State.newTickets[t.ticket_no] = true;
    if (State.tab !== 'tickets') State.unseen.tickets++;
    if (source === 'sim') toast('실시간 수신(시뮬레이션) · 새 문의 ' + t.ticket_no + ' · ' + t.ticket_type, 'info');
    else toast('실시간 수신 · 새 문의 ' + t.ticket_no + ' · ' + t.ticket_type, 'info');
    renderAll();
  }
  function mergeTicket(raw) {
    var t = normalizeTicket(raw);
    if (!t.ticket_no) return;
    var idx = State.tickets.findIndex(function (x) { return x.ticket_no === t.ticket_no; });
    if (idx < 0) { ingestTicket(raw, 'realtime'); return; }
    var prev = State.tickets[idx];
    State.tickets[idx] = t;
    var selfId = (State.user && State.user.id) ? String(State.user.id) : '';
    /* 다른 관리자가 답장을 달았으면 편집 중인 초안을 닫고 새 답장을 보여 줍니다. */
    var r = State.ticketReply[t.ticket_no];
    var replyChanged = String(prev.admin_reply || '') !== String(t.admin_reply || '');
    var fromOtherAdmin = replyChanged && !!t.admin_reply && String(t.admin_replied_by || '') !== selfId;
    if (r && fromOtherAdmin && !r.busy) { r.editing = false; r.error = ''; r.text = ''; }
    if (prev.status !== t.status) toast('문의 상태 변경 · ' + t.ticket_no + ' → ' + (STATUS_LABEL[t.status] || t.status), 'info');
    else if (fromOtherAdmin) toast('운영팀이 문의에 답장했어요 · ' + t.ticket_no, 'info');
    else if (prev.description !== t.description || prev.ticket_type !== t.ticket_type) toast('사용자가 문의를 수정했어요 · ' + t.ticket_no, 'info');
    renderAll();
  }
  function removeTicketRealtime(ticketNo) {
    var before = State.tickets.length;
    State.tickets = State.tickets.filter(function (t) { return t.ticket_no !== ticketNo; });
    delete State.newTickets[ticketNo];
    delete State.ticketReply[ticketNo];
    if (State.replyFocusNo === ticketNo) State.replyFocusNo = null;
    if (before !== State.tickets.length) toast('사용자가 문의를 삭제했어요 · ' + ticketNo, 'info');
    renderAll();
  }
  function ingestComment(raw) {
    var c = normalizeComment(raw);
    if (c.comment_id == null) return;
    var idx = State.comments.findIndex(function (x) { return String(x.comment_id) === String(c.comment_id); });
    if (idx >= 0) { mergeComment(raw); return; }
    State.comments.unshift(c);
    State.newComments[c.comment_id] = true;
    if (State.tab !== 'comments') State.unseen.comments++;
    if (c.moderation_status === 'hidden_pending_review') toast('실시간 수신 · 새 댓글 ' + (c.author_nick || '이웃') + ' · 검토 대기', 'warn');
    else toast('실시간 수신 · 새 댓글 ' + (c.author_nick || '이웃'), 'info');
    renderAll();
  }
  function mergeComment(raw) {
    var c = normalizeComment(raw);
    if (c.comment_id == null) return;
    var idx = State.comments.findIndex(function (x) { return String(x.comment_id) === String(c.comment_id); });
    if (idx < 0) { ingestComment(raw); return; }
    var prev = State.comments[idx];
    State.comments[idx] = c;
    if (prev.moderation_status === 'visible' && c.moderation_status === 'hidden_pending_review') {
      if (State.tab !== 'comments') State.unseen.comments++;
      toast('신고 누적으로 댓글이 숨겨졌어요 · 검토 대기 (' + (c.author_nick || '이웃') + ')', 'warn');
    }
    renderAll();
  }
  function ingestReport(raw) {
    var r = normalizeReport(raw);
    if (r.report_id == null) return;
    if (State.reports.some(function (x) { return String(x.report_id) === String(r.report_id); })) return;
    State.reports.push(r);
    if (r.comment_id != null) {
      var idx = State.comments.findIndex(function (c) { return String(c.comment_id) === String(r.comment_id); });
      if (idx >= 0) {
        var cnt = State.reports.filter(function (x) { return String(x.comment_id) === String(r.comment_id); }).length;
        if (cnt > State.comments[idx].report_count) State.comments[idx].report_count = cnt;
      }
    }
    toast('실시간 수신 · 새 신고 접수 (' + (r.reason || '사유 미입력') + ')', 'warn');
    renderAll();
  }
  function ingestEdit(raw) {
    var e = normalizeEdit(raw);
    if (e.edit_id == null) return;
    if (State.edits.some(function (x) { return String(x.edit_id) === String(e.edit_id); })) return;
    State.edits.unshift(e);
    State.newEdits[e.edit_id] = true;
    if (State.tab !== 'edits') State.unseen.edits++;
    var reasons = detectAnomaly(e);
    toast('실시간 수신 · 새 보정 · ' + (e.editor_nick || '이웃') + ' · ' + e.signal_id + (reasons.length ? ' · 이상값 의심' : ''), reasons.length ? 'warn' : 'info');
    renderAll();
  }

  /* ══════════════════════════ 렌더링 ══════════════════════════ */
  function detectAnomaly(e) {
    var out = [];
    var g = Number(e.green_sec), w = Number(e.warn_sec), r = Number(e.red_sec);
    var cycle = g + w + r;
    if (!isFinite(g) || g < 8 || g > 90) out.push('초록 ' + g + '초(권장 8~90초)');
    if (!isFinite(r) || r < 15 || r > 180) out.push('빨강 ' + r + '초(권장 15~180초)');
    if (!isFinite(w) || w < 3 || w > 20) out.push('점멸 ' + w + '초(권장 3~20초)');
    if (cycle < 30 || cycle > 240) out.push('주기 ' + cycle + '초(권장 30~240초)');
    return out;
  }
  function confirmOf(e) {
    var row = State.statesById && State.statesById[e.signal_id];
    if (row && row.confirm_count != null) return Math.max(1, Number(row.confirm_count) || 1);
    if (e.confirmCount != null) return Math.max(1, Number(e.confirmCount) || 1);
    return 1;
  }
  function confidenceMeta(n) {
    if (n >= 3) return { label: '높음', cls: 'conf-high' };
    if (n === 2) return { label: '보통', cls: 'conf-mid' };
    return { label: '낮음', cls: 'conf-low' };
  }
  function summaryData() {
    var tOpen = 0, tReview = 0, tDone = 0;
    State.tickets.forEach(function (t) {
      if (t.status === 'open') tOpen++;
      else if (t.status === 'in_review') tReview++;
      else tDone++;
    });
    var cPending = 0;
    State.comments.forEach(function (c) { if (c.moderation_status === 'hidden_pending_review') cPending++; });
    var anomaly = 0, today = 0, last24 = 0;
    var now = Date.now(), todayK = dayKey(now);
    /* 보정 삭제(reset)로 원본 기본값이 된 기록과 삭제 감사 로그는 «현재 유효한 보정» 집계에서 뺀다. */
    activeEdits().forEach(function (e) {
      if (detectAnomaly(e).length) anomaly++;
      var t = new Date(e.created_at).getTime();
      if (dayKey(t) === todayK) today++;
      if (now - t >= 0 && now - t < 86400000) last24++;
    });
    var lockPrefix = State.prefixes.filter(function (p) { return p.active !== false; }).length;
    var lockIds = State.lockedIds.filter(function (p) { return p.active !== false; }).length;
    return {
      pendingTickets: tOpen + tReview, tOpen: tOpen, tInReview: tReview, tDone: tDone,
      cPending: cPending, reportsTotal: State.reports.length,
      anomaly: anomaly, today: today, last24: last24,
      lockPrefix: lockPrefix, lockIds: lockIds, locks: lockPrefix + lockIds
    };
  }

  function renderAll() {
    if (State.mode === 'gate') return;
    renderNav();
    renderSummary();
    renderSecBar();
    renderActivePanel();
    renderLoadBanner();
    if (State.mode === 'live') renderApiPanel(); else { var ap = $('apiStatusPanel'); if (ap) ap.hidden = true; }
    updateAI();
  }

  function renderNav() {
    var s = summaryData();
    Array.prototype.forEach.call(document.querySelectorAll('.nav-btn[data-tab], .tab-btn[data-tab]'), function (b) {
      var on = b.getAttribute('data-tab') === State.tab;
      b.classList.toggle('on', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    function setCount(id, n) { var nEl = $(id); if (!nEl) return; nEl.textContent = fmtNum(n); nEl.classList.toggle('zero', !n); }
    setCount('navCountTickets', s.pendingTickets);
    setCount('navCountComments', s.cPending);
    setCount('tabBadgeTickets', s.pendingTickets);
    setCount('tabBadgeComments', s.cPending);
    function setDot(navId, tabId, n) {
      var a = $(navId), b = $(tabId);
      if (a) a.hidden = !n;
      if (b) b.hidden = !n;
    }
    setDot('navDotTickets', 'tabDotTickets', State.unseen.tickets);
    setDot('navDotComments', 'tabDotComments', State.unseen.comments);
    setDot('navDotEdits', 'tabDotEdits', State.unseen.edits);
    /* 운영진: 대기 중인 초대 수(최고관리자·데모만) · 주요 지역: 현재 주요 지역 수 */
    setCount('navCountTeam', (State.mode === 'demo' || State.role === 'admin') ? State.team.invites.length : 0);
    setCount('navCountRegions', State.regions.codes.length);
    /* 회원: 최고관리자·데모에서만 총 회원 수 표시 (부관리자에게는 0) */
    var ucnt = canViewUsers() ? (State.users.list || []).length : 0;
    setCount('navCountUsers', ucnt);
    setCount('tabBadgeUsers', ucnt);
  }

  function renderSummary() {
    var box = $('summaryCards'); if (!box) return;
    var s = summaryData();
    var prev = State._prevSummary || {};
    var cards = [
      { key: 'tickets', goto: 'tickets', tint: 'tint-blue', icon: IC.inbox, label: '미처리 문의', val: s.pendingTickets, unit: '건', sub: '접수 ' + s.tOpen + ' · 처리 중 ' + s.tInReview + ' · 완료 ' + s.tDone, unseen: State.unseen.tickets },
      { key: 'comments', goto: 'comments', tint: 'tint-amber', icon: IC.chat, label: '검토 대기 댓글', val: s.cPending, unit: '건', sub: '신고 누적 ' + s.reportsTotal + '건 · 전체 댓글 ' + State.comments.length + '건', unseen: State.unseen.comments },
      { key: 'edits', goto: 'edits', tint: 'tint-green', icon: IC.sliders, label: '오늘 보정 수', val: s.today, unit: '건', sub: '최근 24시간 ' + s.last24 + '건 · 이상값 ' + s.anomaly + '건', unseen: State.unseen.edits },
      { key: 'locks', goto: 'stats', tint: 'tint-indigo', icon: IC.lock, label: 'API 잠금 신호', val: s.locks, unit: '개', sub: '접두사 ' + s.lockPrefix + ' · 개별 ID ' + s.lockIds, unseen: 0 }
    ];
    var next = {};
    box.textContent = '';
    cards.forEach(function (c) {
      next[c.key] = c.val;
      var bumped = prev[c.key] !== undefined && prev[c.key] !== c.val;
      var valKids = [el('span', { text: fmtNum(c.val) }), el('span', { class: 'unit', text: c.unit })];
      if (c.unseen > 0) valKids.push(el('span', { class: 'stat-new', text: '신규 +' + c.unseen }));
      box.appendChild(el('button', {
        class: 'stat-card' + (bumped ? ' bump' : ''), type: 'button',
        dataset: { goto: c.goto },
        attrs: { 'aria-label': c.label + ' ' + c.val + c.unit + ' · ' + TABS[c.goto].title + ' 탭 열기' },
        on: { click: function () { switchTab(c.goto); } }
      }, [
        el('div', { class: 'stat-top' }, [el('span', { class: 'stat-ico ' + c.tint, html: c.icon }), el('span', { text: c.label })]),
        el('div', { class: 'stat-val' }, valKids),
        el('div', { class: 'stat-sub', text: c.sub })
      ]));
    });
    State._prevSummary = next;
  }

  function renderSecBar() {
    var s = summaryData();
    var t = TABS[State.tab] || TABS.tickets;
    var sub = '';
    if (State.tab === 'tickets') sub = '접수 ' + State.tickets.length + '건 · 미처리 ' + s.pendingTickets + '건';
    else if (State.tab === 'comments') sub = '검토 대기 ' + s.cPending + '건 · 신고 ' + s.reportsTotal + '건';
    else if (State.tab === 'edits') sub = '최근 보정 ' + State.edits.length + '건 · 이상값 의심 ' + s.anomaly + '건';
    else if (State.tab === 'map') sub = '작업 신호 ' + activeSignals().length + '개' + (deletedSignals().length ? ' · 삭제됨 ' + deletedSignals().length + '개' : '') + ' · 되돌리기 ' + State.undoStack.length + '단계';
    else if (State.tab === 'stats') sub = (State.index ? '시도 ' + (State.index.coverageBySido || []).length + '곳' : '커버리지 불러오는 중') + ' · 잠금 규칙 ' + s.locks + '개';
    else if (State.tab === 'team') sub = (State.mode === 'demo' || State.role === 'admin' ? '최고관리자 전용' : '읽기 전용 · 최고관리자만 변경') + ' · 대기 초대 ' + State.team.invites.length + '명 · 운영진 ' + State.team.moderators.length + '명';
    else if (State.tab === 'regions') sub = '주요 지역 ' + State.regions.codes.length + '곳' + (State.regions.dirty ? ' · 저장 전 변경 있음' : ' · 사이트 상단 칩·전국 현황에 반영');
    else if (State.tab === 'users') sub = !canViewUsers() ? '최고관리자만 열람할 수 있습니다' : ('최고관리자 전용 · 회원 ' + State.users.list.length + '명' + (State.users.pending ? ' · admin_users.sql 적용 대기' : (State.users.lastAt ? ' · 30초 자동 갱신' : '')));
    $('secTitle').textContent = t.title;
    $('secSub').textContent = sub;
    $('simBtn').hidden = State.mode !== 'demo';
    Object.keys(TABS).forEach(function (k) {
      var p = $(TABS[k].panel); if (p) p.hidden = k !== State.tab;
    });
  }

  function renderActivePanel() {
    if (State.tab === 'tickets') renderTickets();
    else if (State.tab === 'comments') renderComments();
    else if (State.tab === 'edits') renderEdits();
    else if (State.tab === 'map') renderMapPanel();
    else if (State.tab === 'stats') renderStats();
    else if (State.tab === 'team') renderTeam();
    else if (State.tab === 'regions') renderRegions();
    else if (State.tab === 'users') renderUsers();
  }

  function switchTab(tab) {
    if (!TABS[tab] || State.mode === 'gate') return;
    State.tab = tab;
    if (tab === 'tickets') State.unseen.tickets = 0;
    if (tab === 'comments') State.unseen.comments = 0;
    if (tab === 'edits') State.unseen.edits = 0;
    if (tab === 'map') { ensureMapInit(); }
    if (tab === 'team') loadTeamData(false);
    if (tab === 'regions') loadRegionsData(false);
    if (tab === 'users') { loadUsersData(false); startUsersWatch(); } else { stopUsersWatch(); }
    renderAll();
    if (tab === 'map') { MapView.relayoutAndRender(); }
  }

  /* ── ① 문의·제보 ── */
  function buildChipRow(container, items, active, onPick) {
    container.textContent = '';
    items.forEach(function (it) {
      container.appendChild(el('button', {
        class: 'chip' + (it.value === active ? ' on' : ''), type: 'button',
        dataset: { type: it.value }, attrs: { 'aria-pressed': it.value === active ? 'true' : 'false' },
        on: { click: function () { onPick(it.value); } }
      }, [el('span', { text: it.label }), el('span', { class: 'cnum', text: fmtNum(it.count) })]));
    });
  }
  function ticketHasReply(t) { return !!(t && t.admin_reply && String(t.admin_reply).trim()); }
  function ticketMatchesStatus(t, f) {
    if (f === 'all') return true;
    if (f === 'unanswered') return !ticketHasReply(t);
    if (f === 'burst') return isBurstTicket(t);
    return t.status === f;
  }
  function replyUi(ticketNo) {
    var k = String(ticketNo || '');
    if (!State.ticketReply[k]) State.ticketReply[k] = { editing: false, text: '', busy: false, error: '' };
    return State.ticketReply[k];
  }
  function renderTicketStatusChips(typeScoped) {
    var box = $('ticketStatusChips');
    if (box) {
      box.textContent = '';
      TICKET_STATUS_FILTERS.forEach(function (f) {
        var n = typeScoped.filter(function (t) { return ticketMatchesStatus(t, f.value); }).length;
        var b = el('button', {
          class: 'chip tstat-chip tstat-' + f.value + (f.value === 'unanswered' ? ' tstat-unanswered' : '') + (State.filterStatus === f.value ? ' on' : ''),
          type: 'button', dataset: { status: f.value },
          attrs: { 'aria-pressed': State.filterStatus === f.value ? 'true' : 'false' }
        }, [
          el('span', { text: f.label }),
          el('span', { class: 'cnum' + (f.value === 'unanswered' ? ' unread-num' : ''), text: fmtNum(n) })
        ]);
        b.addEventListener('click', function () { State.filterStatus = f.value; renderTickets(); });
        box.appendChild(b);
      });
      /* 돌발 제보 원탭 필터 칩 — 일반 사이트의 [돌발: ...] 제보만 모아 봅니다. 숫자는 미처리(접수·처리 중) 건수. */
      var burstAll = typeScoped.filter(isBurstTicket);
      var burstPending = burstAll.filter(ticketIsPending).length;
      var burstOn = State.filterStatus === 'burst';
      var bb = el('button', {
        class: 'chip burst-chip' + (burstOn ? ' on' : '') + (burstPending ? ' has-pending' : ''),
        type: 'button', dataset: { status: 'burst' },
        attrs: {
          'aria-pressed': burstOn ? 'true' : 'false',
          title: '돌발 제보만 보기 · 미처리 ' + burstPending + '건 / 전체 ' + burstAll.length + '건',
          'aria-label': '돌발 제보 필터 · 미처리 ' + burstPending + '건'
        }
      }, [
        el('span', { class: 'burst-chip-ico', text: '🚨', attrs: { 'aria-hidden': 'true' } }),
        el('span', { text: '돌발 제보' }),
        el('span', { class: 'cnum' + (burstPending ? ' burst-num' : ''), text: fmtNum(burstPending) })
      ]);
      bb.addEventListener('click', function () {
        State.filterStatus = State.filterStatus === 'burst' ? 'all' : 'burst';
        renderTickets();
      });
      box.appendChild(bb);
    }
    var un = typeScoped.filter(function (t) { return !ticketHasReply(t); }).length;
    var badge = $('ticketUnansweredBadge');
    if (badge) {
      badge.textContent = '미답변 ' + fmtNum(un) + '건';
      badge.hidden = false;
      badge.classList.toggle('zero', un === 0);
    }
  }
  function renderTickets() {
    var all = State.tickets;
    var typeItems = [{ value: 'all', label: '전체', count: all.length }];
    TICKET_TYPES.forEach(function (t) {
      typeItems.push({ value: t, label: t, count: all.filter(function (x) { return x.ticket_type === t; }).length });
    });
    buildChipRow($('ticketChips'), typeItems, State.filterType, function (v) {
      State.filterType = v; renderTickets();
    });
    var typeScoped = all.filter(function (t) { return State.filterType === 'all' || t.ticket_type === State.filterType; });
    renderTicketStatusChips(typeScoped);
    var list = $('ticketList'); list.textContent = '';
    if (State.loading && State.mode === 'live' && !all.length) {
      list.appendChild(el('div', { class: 'empty', text: '문의를 불러오는 중이에요…' }));
      return;
    }
    var items = typeScoped.filter(function (t) { return ticketMatchesStatus(t, State.filterStatus); });
    items = items.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
    if (!items.length) {
      var msg;
      if (!all.length) msg = '아직 접수된 문의·제보가 없어요.';
      else if (State.filterStatus === 'all' && State.filterType !== 'all') msg = '이 유형의 문의가 없어요. 다른 유형을 눌러 보세요.';
      else msg = '조건에 맞는 문의가 없어요. 필터를 바꿔 보세요.';
      list.appendChild(el('div', { class: 'empty', text: msg }));
      return;
    }
    items.forEach(function (t) { list.appendChild(buildTicketCard(t)); });
    restoreReplyFocus();
  }
  function restoreReplyFocus() {
    if (!State.replyFocusNo) return;
    var list = $('ticketList'); if (!list) return;
    var tas = list.querySelectorAll('textarea.tr-input');
    for (var i = 0; i < tas.length; i++) {
      if (String(tas[i].dataset.replyInput) === String(State.replyFocusNo)) {
        try { tas[i].focus(); var v = tas[i].value; tas[i].setSelectionRange(v.length, v.length); } catch (e) {}
        break;
      }
    }
  }
  function metaSpan(iconHtml, text) {
    var s = el('span', { class: 'meta-item' });
    if (iconHtml) s.appendChild(el('span', { class: 'mi-ico', html: iconHtml }));
    s.appendChild(el('span', { text: text }));
    return s;
  }
  function buildTicketCard(t) {
    var isNew = !!State.newTickets[t.ticket_no];
    var sig = t.signal_id ? activeSignalById(t.signal_id) : null;
    var burst = parseBurst(t.description);
    var sel = el('select', {
      class: 'status-select status-' + t.status, dataset: { ticket: t.ticket_no },
      attrs: { 'aria-label': t.ticket_no + ' 상태 변경' }
    }, STATUS_ORDER.map(function (st) { return el('option', { value: st, text: STATUS_LABEL[st] }); }));
    sel.value = t.status;
    var burstBadge = burst ? el('span', {
      class: 'burst-badge ' + burst.cls, dataset: { burst: burst.key },
      attrs: { title: '일반 사이트 1탭 돌발 제보 · [돌발: ' + burst.label + ']' }
    }, [
      el('span', { class: 'bb-ico', text: burst.ico, attrs: { 'aria-hidden': 'true' } }),
      el('span', { class: 'bb-label', text: burst.label }),
      el('span', { class: 'bb-tag', text: '돌발' })
    ]) : null;
    var top = el('div', { class: 'tc-top' }, [
      sel,
      burstBadge,
      el('span', { class: 'type-pill ' + (TYPE_CLASS[t.ticket_type] || 'type-loc'), text: t.ticket_type || '기타' }),
      el('button', {
        class: 'ticket-no copy-no', type: 'button', dataset: { copyNo: t.ticket_no },
        attrs: { title: '접수번호 복사 · ' + t.ticket_no, 'aria-label': t.ticket_no + ' 접수번호 복사' },
        on: { click: function () { copyText(t.ticket_no, '접수번호가 복사됐어요 · ' + t.ticket_no); } }
      }, [el('span', { text: t.ticket_no }), el('span', { class: 'copy-ico', html: IC.copy })]),
      isNew ? el('span', { class: 'new-pill', text: '신규' }) : null,
      el('span', { class: 'tc-spacer' }),
      el('span', { class: 'tc-time', text: fmtRel(t.created_at), attrs: { title: fmtAbs(t.created_at) } })
    ]);
    var meta = [];
    meta.push(metaSpan(IC.pin, t.region || '지역 미지정'));
    if (t.signal_id) {
      meta.push(el('button', {
        class: 'sig-chip', type: 'button', dataset: { copy: t.signal_id }, attrs: { title: '신호 ID 복사' },
        on: { click: function () { copyText(t.signal_id, '신호 ID가 복사됐어요 · ' + t.signal_id); } }
      }, [el('span', { text: t.signal_id }), el('span', { html: IC.copy })]));
    }
    if (sig) {
      meta.push(el('button', {
        class: 'map-jump-btn', type: 'button', attrs: { 'aria-label': '지도에서 ' + (sig.name || t.signal_id) + ' 보기' },
        on: { click: function () { jumpToSignal(sig.id, t.ticket_no); } }
      }, [el('span', { html: IC.map }), el('span', { text: '지도에서 보기' })]));
    }
    return el('article', {
      class: 'ticket-card' + (isNew ? ' is-new' : '') + (burst ? ' is-burst' : '') + (ticketHasReply(t) ? ' is-replied' : ' is-unanswered'),
      dataset: { ticket: t.ticket_no }
    }, [
      top,
      el('p', { class: 'tc-desc', text: (burst && burst.body) ? burst.body : t.description }),
      el('div', { class: 'tc-meta' }, meta),
      buildTicketReplyBox(t)
    ]);
  }
  function buildTicketReplyBox(t) {
    var r = replyUi(t.ticket_no);
    var has = ticketHasReply(t);
    if (has && !r.editing) {
      return el('div', { class: 'tr-box has-reply', dataset: { reply: t.ticket_no, replyState: 'replied' } }, [
        el('div', { class: 'tr-head' }, [
          el('span', { class: 'tr-badge' }, [el('span', { class: 'tr-dot', attrs: { 'aria-hidden': 'true' } }), el('span', { text: '운영팀 답장' })]),
          t.admin_replied_at ? el('span', { class: 'tr-time', text: fmtRel(t.admin_replied_at), attrs: { title: fmtAbs(t.admin_replied_at) } }) : null,
          el('span', { class: 'tc-spacer' }),
          el('button', {
            class: 'tr-edit-btn', type: 'button', dataset: { replyEdit: t.ticket_no },
            attrs: { 'aria-label': t.ticket_no + ' 답장 수정' },
            on: { click: function () { startReplyEdit(t.ticket_no); } }
          }, [el('span', { text: '답장 수정' })])
        ]),
        el('p', { class: 'tr-text', text: t.admin_reply })
      ]);
    }
    var len = String(r.text || '').length;
    var ta = el('textarea', {
      class: 'tr-input', rows: 3, maxlength: REPLY_MAX,
      dataset: { replyInput: t.ticket_no },
      attrs: { 'aria-label': t.ticket_no + ' 운영팀 답장 입력', placeholder: '운영팀 답장을 입력하세요 (1~500자)' }
    });
    ta.value = r.text || '';
    var count = el('span', { class: 'tr-count' + (len >= 450 && len <= REPLY_MAX ? ' near' : '') + (len > REPLY_MAX ? ' over' : ''), text: len + ' / ' + REPLY_MAX });
    function syncCount() {
      var n = ta.value.length;
      count.textContent = n + ' / ' + REPLY_MAX;
      count.classList.toggle('near', n >= 450 && n <= REPLY_MAX);
      count.classList.toggle('over', n > REPLY_MAX);
    }
    ta.addEventListener('input', function () { r.text = ta.value; r.error = ''; syncCount(); });
    ta.addEventListener('focus', function () { State.replyFocusNo = t.ticket_no; });
    ta.addEventListener('blur', function () {
      setTimeout(function () {
        var ae = document.activeElement;
        if (!ae || !ae.classList || !ae.classList.contains('tr-input')) State.replyFocusNo = null;
      }, 0);
    });
    var tpls = el('div', { class: 'tr-tpls', attrs: { role: 'group', 'aria-label': '빠른 답변 템플릿' } },
      REPLY_TEMPLATES.map(function (tpl) {
        return el('button', {
          class: 'chip tr-tpl', type: 'button', dataset: { replyTpl: tpl },
          on: { click: function () { r.text = tpl; ta.value = tpl; r.error = ''; syncCount(); try { ta.focus(); ta.setSelectionRange(tpl.length, tpl.length); } catch (e) {} } }
        }, [el('span', { text: tpl })]);
      }));
    var acts = el('div', { class: 'tr-actions' }, [
      el('button', {
        class: 'tr-send primary', type: 'button', dataset: { replySend: t.ticket_no }, disabled: r.busy,
        on: { click: function () { sendTicketReply(t.ticket_no, false); } }
      }, [el('span', { text: r.busy ? '보내는 중…' : '답장 보내기' })]),
      el('button', {
        class: 'tr-send resolve', type: 'button', dataset: { replyResolve: t.ticket_no }, disabled: r.busy,
        on: { click: function () { sendTicketReply(t.ticket_no, true); } }
      }, [el('span', { text: r.busy ? '보내는 중…' : '답장 + 완료 처리' })]),
      has ? el('button', {
        class: 'tr-cancel', type: 'button', dataset: { replyCancel: t.ticket_no }, disabled: r.busy,
        on: { click: function () { cancelReplyEdit(t.ticket_no); } }
      }, [el('span', { text: '취소' })]) : null
    ]);
    return el('div', { class: 'tr-box is-editing', dataset: { reply: t.ticket_no, replyState: has ? 'editing' : 'empty' } }, [
      el('div', { class: 'tr-head' }, [
        el('span', { class: 'tr-badge editing' }, [el('span', { class: 'tr-dot', attrs: { 'aria-hidden': 'true' } }), el('span', { text: has ? '운영팀 답장 수정' : '운영팀 답장' })]),
        el('span', { class: 'tc-spacer' }),
        count
      ]),
      ta,
      tpls,
      acts,
      r.error ? el('p', { class: 'tr-err', text: r.error, attrs: { role: 'alert' } }) : null
    ]);
  }
  function startReplyEdit(ticketNo) {
    var t = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
    if (!t) return;
    var r = replyUi(ticketNo);
    r.editing = true; r.error = ''; r.busy = false; r.text = t.admin_reply || '';
    State.replyFocusNo = ticketNo;
    renderAll();
  }
  function cancelReplyEdit(ticketNo) {
    var t = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
    var r = replyUi(ticketNo);
    r.editing = false; r.error = ''; r.busy = false; r.text = t ? (t.admin_reply || '') : '';
    State.replyFocusNo = null;
    renderAll();
  }
  function isReplySqlMissingError(err) {
    if (!err) return false;
    var code = String(err.code || '');
    var msg = String(err.message || err.details || '');
    if (code === '42703' || code === 'PGRST204' || code === '42501') return true;
    return /admin_reply|admin_replied_at|admin_replied_by|column .*does not exist|could not find the .* column|permission denied/i.test(msg);
  }
  function replyErrorText(err) {
    if (isReplySqlMissingError(err)) return REPLY_SQL_MSG;
    return '답장을 보내지 못했어요 · ' + ((err && err.message) || '권한 또는 네트워크 오류');
  }
  async function sendTicketReply(ticketNo, alsoResolve) {
    var t = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
    if (!t) return;
    var r = replyUi(ticketNo);
    if (r.busy) return;
    var text = String(r.text || '').trim();
    if (!text) { r.error = '답장 내용을 입력해 주세요.'; renderAll(); return; }
    if (text.length > REPLY_MAX) { r.error = '답장은 ' + REPLY_MAX + '자까지 쓸 수 있어요.'; renderAll(); return; }
    r.busy = true; r.error = '';
    renderAll();
    if (State.mode === 'demo') {
      t.admin_reply = text; t.admin_replied_at = new Date().toISOString(); t.admin_replied_by = 'demo-admin';
      if (alsoResolve) t.status = 'resolved';
      r.busy = false; r.editing = false; r.text = '';
      State.replyFocusNo = null;
      toast(alsoResolve ? '답장을 보내고 [완료]로 바꿨어요 · 데모(서버 미전송)' : '답장을 보냈어요 · 데모(서버 미전송)', 'ok');
      renderAll();
      return;
    }
    var now = new Date().toISOString();
    var patch = { admin_reply: text, admin_replied_at: now, admin_replied_by: (State.user && State.user.id) ? State.user.id : null };
    if (alsoResolve) patch.status = 'resolved';
    var res;
    try { res = await State.sb.from('support_tickets').update(patch).eq('ticket_no', ticketNo).select('*').maybeSingle(); }
    catch (e) { res = { error: e }; }
    if (!res || res.error || !res.data) {
      if (res && res.error && isExpiredError(res.error)) { r.busy = false; handleSessionExpired(); return; }
      r.busy = false;
      r.error = (res && res.error) ? replyErrorText(res.error) : '답장을 저장하지 못했어요 · 권한을 확인해 주세요.';
      toast(r.error, 'err');
      renderAll();
      return;
    }
    var nt = normalizeTicket(res.data);
    var idx = State.tickets.findIndex(function (x) { return x.ticket_no === ticketNo; });
    if (idx >= 0) State.tickets[idx] = nt;
    r.busy = false; r.editing = false; r.text = ''; r.error = '';
    State.replyFocusNo = null;
    toast(alsoResolve ? '답장을 보내고 상태를 [완료]로 바꿨어요' : '답장을 보냈어요 · 사용자가 「내 문의」에서 확인할 수 있어요', 'ok');
    renderAll();
  }
  async function onTicketStatusChange(ticketNo, next, selectEl) {
    var t = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
    if (!t) return;
    var prev = t.status;
    if (prev === next) return;
    if (State.mode === 'demo') {
      t.status = next;
      toast('상태를 [' + STATUS_LABEL[next] + ']로 바꿨어요 · 데모(서버 미전송)', next === 'resolved' ? 'ok' : 'info');
      renderAll();
      return;
    }
    t.status = next; renderAll();
    var res;
    try { res = await State.sb.from('support_tickets').update({ status: next }).eq('ticket_no', ticketNo).select('*').maybeSingle(); }
    catch (e) { res = { error: e }; }
    if (!res || res.error) {
      if (isExpiredError(res && res.error)) { handleSessionExpired(); return; }
      t.status = prev;
      toast('상태를 바꾸지 못했어요 · ' + ((res && res.error && res.error.message) || '권한 또는 네트워크 오류'), 'err');
      renderAll();
      return;
    }
    if (res.data) {
      var nt = normalizeTicket(res.data);
      var idx = State.tickets.findIndex(function (x) { return x.ticket_no === ticketNo; });
      if (idx >= 0) State.tickets[idx] = nt;
    }
    toast('상태를 [' + STATUS_LABEL[next] + ']로 바꿨어요', next === 'resolved' ? 'ok' : 'info');
    renderAll();
  }

  /* ── ② 댓글·신고 ── */
  function commentRank(c) {
    if (c.moderation_status === 'hidden_pending_review') return 0;
    if (c.moderation_status === 'visible' && c.report_count > 0) return 1;
    if (c.moderation_status === 'visible') return 2;
    return 3;
  }
  function renderComments() {
    var all = State.comments;
    var items = [
      { value: 'all', label: '전체', count: all.length },
      { value: 'pending', label: '검토 대기', count: all.filter(function (c) { return c.moderation_status === 'hidden_pending_review'; }).length },
      { value: 'visible', label: '공개', count: all.filter(function (c) { return c.moderation_status === 'visible'; }).length },
      { value: 'removed', label: '숨김 확정', count: all.filter(function (c) { return c.moderation_status === 'removed'; }).length }
    ];
    buildChipRow($('commentChips'), items, State.filterComment, function (v) { State.filterComment = v; renderComments(); });
    var list = $('commentList'); list.textContent = '';
    if (State.loading && State.mode === 'live' && !all.length) { list.appendChild(el('div', { class: 'empty', text: '댓글을 불러오는 중이에요…' })); return; }
    var filtered = all.filter(function (c) {
      if (State.filterComment === 'all') return true;
      if (State.filterComment === 'pending') return c.moderation_status === 'hidden_pending_review';
      if (State.filterComment === 'visible') return c.moderation_status === 'visible';
      if (State.filterComment === 'removed') return c.moderation_status === 'removed';
      return true;
    });
    filtered = filtered.slice().sort(function (a, b) {
      return commentRank(a) - commentRank(b) || (new Date(b.created_at) - new Date(a.created_at));
    });
    if (!filtered.length) { list.appendChild(el('div', { class: 'empty', text: '조건에 맞는 댓글이 없어요.' })); return; }
    filtered.forEach(function (c) { list.appendChild(buildCommentCard(c)); });
  }
  function buildCommentCard(c) {
    var reports = State.reports.filter(function (r) { return String(r.comment_id) === String(c.comment_id); });
    var isPending = c.moderation_status === 'hidden_pending_review';
    var isNew = !!State.newComments[c.comment_id];
    var cls = isPending ? 'comment-card is-pending' : 'comment-card';
    if (isNew) cls += ' is-new';
    var modCls = isPending ? 'mod-pending' : c.moderation_status === 'visible' ? 'mod-visible' : 'mod-removed';
    var top = el('div', { class: 'cc-top' }, [
      el('span', { class: 'avatar a' + (hashCode(c.author_nick) % 5), text: firstChar(c.author_nick) }),
      el('span', { class: 'cc-nick', text: c.author_nick || '이웃' }),
      el('span', { class: 'mod-pill ' + modCls, text: MOD_LABEL[c.moderation_status] || c.moderation_status }),
      c.report_count > 0 ? el('span', { class: 'report-pill', text: '신고 ' + c.report_count + '회' }) : null,
      isNew ? el('span', { class: 'new-pill', text: '신규' }) : null,
      el('span', { class: 'tc-spacer' }),
      el('span', { class: 'ec-time', text: fmtRel(c.created_at), attrs: { title: fmtAbs(c.created_at) } })
    ]);
    var kids = [top, el('p', { class: 'cc-body', text: c.body })];
    var meta = [];
    meta.push(el('span', { class: 'meta-item', text: '댓글 #' + c.comment_id }));
    if (c.signal_id) {
      meta.push(el('button', {
        class: 'sig-chip', type: 'button', dataset: { copy: c.signal_id }, attrs: { title: '신호 ID 복사' },
        on: { click: function () { copyText(c.signal_id, '신호 ID가 복사됐어요 · ' + c.signal_id); } }
      }, [el('span', { text: c.signal_id }), el('span', { html: IC.copy })]));
      var sig = activeSignalById(c.signal_id);
      if (sig) meta.push(el('button', { class: 'map-jump-btn', type: 'button', on: { click: function () { jumpToSignal(sig.id, null); } } }, [el('span', { html: IC.map }), el('span', { text: '지도에서 보기' })]));
    }
    kids.push(el('div', { class: 'cc-meta' }, meta));
    if (reports.length) {
      var rep = el('div', { class: 'cc-reports' }, [el('b', { text: '신고 사유 ' + reports.length + '건' })]);
      reports.slice(0, 4).forEach(function (r) {
        rep.appendChild(el('div', { class: 'report-reason' }, [
          el('i'), el('span', { text: (r.reason || '사유 미입력') + ' · ' + fmtRel(r.created_at) })
        ]));
      });
      if (reports.length > 4) rep.appendChild(el('span', { text: '외 ' + (reports.length - 4) + '건' }));
      kids.push(rep);
    }
    var acts = el('div', { class: 'cc-actions' });
    if (isPending) {
      acts.appendChild(el('button', { class: 'act-btn act-restore', type: 'button', text: '공개 복구', on: { click: function () { moderateComment(c.comment_id, 'restore'); } } }));
      acts.appendChild(el('button', { class: 'act-btn act-keep', type: 'button', text: '숨김 유지', on: { click: function () { moderateComment(c.comment_id, 'remove'); } } }));
    } else if (c.moderation_status === 'visible') {
      acts.appendChild(el('button', { class: 'act-btn act-hide', type: 'button', text: c.report_count > 0 ? '숨김 검토로' : '숨김 처리', on: { click: function () { moderateComment(c.comment_id, 'hide'); } } }));
    } else if (c.moderation_status === 'removed') {
      acts.appendChild(el('button', { class: 'act-btn act-restore', type: 'button', text: '공개 복구', on: { click: function () { moderateComment(c.comment_id, 'restore'); } } }));
    }
    if (acts.children.length) kids.push(acts);
    return el('article', { class: cls, dataset: { cid: String(c.comment_id) } }, kids);
  }
  async function moderateComment(commentId, action) {
    var c = State.comments.find(function (x) { return String(x.comment_id) === String(commentId); });
    if (!c) return;
    var before = { moderation_status: c.moderation_status, report_count: c.report_count };
    var prevReports = State.reports;
    var patch = action === 'restore' ? { moderation_status: 'visible', report_count: 0 }
      : action === 'remove' ? { moderation_status: 'removed' }
        : { moderation_status: 'hidden_pending_review' };
    var okLabel = action === 'restore' ? '공개로 복구했어요' : action === 'remove' ? '숨김 유지(removed)로 보관했어요' : '검토 대기로 숨겼어요';
    var errLabel = action === 'restore' ? '공개로 복구하지 못했어요' : action === 'remove' ? '숨김 유지로 바꾸지 못했어요' : '숨김 처리하지 못했어요';
    if (State.mode === 'demo') {
      c.moderation_status = patch.moderation_status;
      if (action === 'restore') {
        c.report_count = 0;
        State.reports = State.reports.filter(function (r) { return String(r.comment_id) !== String(commentId); });
      }
      toast(okLabel + ' · 데모(서버 미전송)', 'ok');
      renderAll();
      return;
    }
    c.moderation_status = patch.moderation_status;
    if (action === 'restore') {
      c.report_count = 0;
      State.reports = State.reports.filter(function (r) { return String(r.comment_id) !== String(commentId); });
    }
    renderAll();
    try {
      if (!State.sb) throw new Error('서버 미연결');
      var res = await State.sb.from('signal_comments').update(patch).eq('comment_id', commentId).select('*').maybeSingle();
      if (!res || res.error) throw (res && res.error) || new Error('업데이트 실패');
      if (res.data) {
        var idx = State.comments.findIndex(function (x) { return String(x.comment_id) === String(commentId); });
        if (idx >= 0) State.comments[idx] = normalizeComment(res.data);
      }
      if (action === 'restore') {
        var del = await State.sb.from('signal_reports').delete().eq('comment_id', commentId);
        if (del && del.error) {
          State.reports = prevReports;
          toast('댓글은 복구했지만 신고 기록 정리에 실패했어요 · ' + (del.error.message || '권한 오류'), 'warn');
        }
      }
      toast(okLabel, 'ok');
    } catch (e) {
      if (isExpiredError(e)) { handleSessionExpired(); return; }
      c.moderation_status = before.moderation_status;
      c.report_count = before.report_count;
      State.reports = prevReports;
      toast(errLabel + ' · ' + ((e && e.message) || '권한 또는 네트워크 오류'), 'err');
    }
    renderAll();
  }

  /* ── ③ 최근 보정 ── */
  /* ── 보정 삭제(reset) · append-only 감사 로그 도우미 ──
     · signal_edits 기록은 지우지 않는다. 대신 삭제된 보정의 과거 기록은 「삭제됨」 배지로 보존하고,
       삭제할 때마다 note 가 '[보정 삭제]' 로 시작하는 감사 로그 1줄을 signal_edits 에 추가한다.
     · 삭제된 보정은 현재 유효한 보정(오늘 보정 수 · 이상값 · 지도 신호 상세)에서 빠지므로
       목록·요약 카드가 즉시 갱신된다. */
  var EDIT_RESET_PREFIX = '[보정 삭제]';
  function isResetEdit(e) { return !!e && String(e.note || '').indexOf(EDIT_RESET_PREFIX) === 0; }
  function latestResetAt(signalId) {
    var t = 0;
    State.edits.forEach(function (x) {
      if (x.signal_id === signalId && isResetEdit(x)) { var v = new Date(x.created_at).getTime(); if (isFinite(v) && v > t) t = v; }
    });
    return t;
  }
  function isEditCleared(e) {
    if (!e || isResetEdit(e)) return false;
    var rt = latestResetAt(e.signal_id);
    return rt > 0 && new Date(e.created_at).getTime() <= rt;
  }
  function activeEdits() {
    return State.edits.filter(function (e) { return !isResetEdit(e) && !isEditCleared(e); });
  }
  function regionForSignal(signalId) {
    if (!signalId) return '';
    var hit = State.tickets.filter(function (t) { return t.signal_id === signalId && t.region; })[0];
    if (hit) return hit.region;
    /* 신호 ID 에 박힌 5자리 시군구 코드(cw-30200-… → 대전 유성구) · 전주 레거시 c-/s-/o- → eco */
    var regs = State.index && Array.isArray(State.index.regions) ? State.index.regions : [];
    var m = /(?:^|-)(\d{5})(?:-|$)/.exec(String(signalId));
    if (m) {
      var r = regs.filter(function (x) { return String(x.code) === m[1]; })[0];
      if (r) return ((r.sido || '') + ' ' + (r.sigungu || '')).trim();
    }
    if (/^(c|s|o)-/.test(String(signalId))) {
      var leg = regs.filter(function (x) { return x.code === 'eco'; })[0];
      if (leg) return ((leg.sido || '') + ' ' + (leg.sigungu || '')).trim();
      return '전북특별자치도 전주시 덕진구';
    }
    var sg = signalById(signalId);
    return sg && sg.region ? sg.region : '';
  }
  function latestCalibrationEdit(signalId) {
    var list = activeEdits().filter(function (e) { return e.signal_id === signalId; }).sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
    return list[0] || null;
  }
  function calibDeleteErrorMsg(err) {
    var code = String((err && err.code) || '');
    var msg = String((err && err.message) || '');
    if (code === 'PGRST202' || /Could not find the function|admin_delete_calibration/i.test(msg)) return '보정 삭제 SQL 적용 후 사용할 수 있어요';
    if (code === '42501' || code === '403' || /permission denied|MODERATOR_ONLY|AUTH_REQUIRED|row-level security/i.test(msg)) return '보정 삭제 SQL 적용 후 사용할 수 있어요 (관리자 권한 오류)';
    return '';
  }
  function applyCalibrationDeleted(signalId, auditRow) {
    if (State.statesById) delete State.statesById[signalId];
    if (auditRow && !State.edits.some(function (e) { return String(e.edit_id) === String(auditRow.edit_id); })) {
      State.edits.unshift(normalizeEdit(auditRow));
    }
  }
  function syncSignalCalibUI(signalId) {
    if (State.tab === 'map' && State.selectedSignalId === signalId) {
      var s = activeSignalById(signalId);
      if (s) fillSignalForm(s); else renderSignalCalib(null);
    }
  }
  function openCalibDeleteModal(edit) {
    if (State.mode === 'gate' || !edit) return;
    var signalId = edit.signal_id ? String(edit.signal_id) : '';
    if (!signalId) return;
    var latest = latestCalibrationEdit(signalId) || edit;
    var region = regionForSignal(signalId) || '지역 미지정';
    var st = State.statesById && State.statesById[signalId];
    var cycle = Number(latest.green_sec || 0) + Number(latest.warn_sec || 0) + Number(latest.red_sec || 0);
    var lines = [
      { dot: 'amber', text: '대상 · 신호 ' + signalId + ' · ' + region },
      { dot: 'red', text: '기존 값 · 초록 ' + latest.green_sec + '초 / 점멸 ' + latest.warn_sec + '초 / 빨강 ' + latest.red_sec + '초 (주기 ' + cycle + '초)' + (st && st.confirm_count != null ? ' · ' + st.confirm_count + '명 확인' : '') },
      { dot: 'blue', text: '삭제 후 · 이 신호는 원본 기본값으로 돌아가며, signal_edits 감사 로그에 「보정 삭제」 기록 1줄이 추가됩니다. 기존 보정 기록은 지우지 않고 「삭제됨」 배지로 보존합니다.' }
    ];
    openConfirmModal({
      kind: 'calibration',
      title: '보정 삭제 실행 확인',
      desc: '신호 ' + signalId + ' 의 공유 보정을 삭제합니다. 이 신호는 원본 기본값으로 돌아가며 감사 로그에 남습니다. 아직 아무것도 바뀌지 않았어요. [확인 후 실행]을 누르면 적용됩니다.',
      lines: lines,
      confirmLabel: '확인 후 실행 (보정 삭제)',
      run: function () { deleteCalibration(edit, latest); }
    });
  }
  async function deleteCalibration(edit, latest) {
    if (State.mode === 'gate') return;
    var signalId = edit && edit.signal_id ? String(edit.signal_id) : '';
    if (!signalId) return;
    var snap = latest || edit;
    if (State.mode === 'demo') {
      applyCalibrationDeleted(signalId, {
        edit_id: 'demo-reset-' + Date.now(), signal_id: signalId,
        green_sec: snap.green_sec, warn_sec: snap.warn_sec, red_sec: snap.red_sec, phase: snap.phase || 'green',
        editor_nick: '데모 관리자', note: EDIT_RESET_PREFIX + ' 원본 기본값 복원 · 관리자 삭제',
        created_at: new Date().toISOString()
      });
      addHistory('delete', '보정 삭제', signalId + ' · 초록 ' + snap.green_sec + '/점멸 ' + snap.warn_sec + '/빨강 ' + snap.red_sec + '초 → 원본 기본값 복원 (감사 로그 기록)',
        { before: null, beforeText: '보정값 초록 ' + snap.green_sec + ' / 점멸 ' + snap.warn_sec + ' / 빨강 ' + snap.red_sec + '초 (신호 ' + signalId + ') · 삭제 후 원본 기본값', after: null });
      saveWorkspace();
      renderAll();
      syncSignalCalibUI(signalId);
      toast('보정을 삭제했어요 · ' + signalId + ' · 원본 기본값으로 복원 (감사 로그 기록)', 'ok');
      return;
    }
    if (State.mode !== 'live' || !State.sb) return;
    var res = null;
    try {
      res = await State.sb.rpc('admin_delete_calibration', { p_signal_id: signalId });
    } catch (e) {
      if (isExpiredError(e)) { handleSessionExpired(); return; }
      toast(calibDeleteErrorMsg(e) || ('보정 삭제에 실패했어요 · ' + ((e && e.message) || '네트워크 오류')), 'err');
      return;
    }
    var err = res && res.error;
    if (err) {
      if (isExpiredError(err)) { handleSessionExpired(); return; }
      var msg = calibDeleteErrorMsg(err) || ('보정 삭제에 실패했어요 · ' + (err.message || err.code || '오류'));
      toast(msg, 'err');
      if (msg.indexOf('SQL 적용 후') >= 0) {
        pushAIBot({ lead: '보정 삭제 기능은 아직 서버 DB에 준비되지 않았어요. 승인 후 Supabase SQL Editor에서 allow_calibration_delete.sql 을 실행하면 바로 쓸 수 있어요. 아무것도 바뀌지 않았어요.' });
      }
      return;
    }
    var data = (res && res.data) || {};
    if (data && data.ok === false) {
      if (data.error === 'NOT_FOUND') {
        if (State.statesById) delete State.statesById[signalId];
        renderAll(); syncSignalCalibUI(signalId);
        toast('이미 원본 기본값이에요 · 삭제할 보정이 없어요', 'info');
        return;
      }
      toast('보정 삭제에 실패했어요 · ' + (data.error || '오류'), 'err');
      return;
    }
    var audit = data.audit || {};
    applyCalibrationDeleted(signalId, {
      edit_id: audit.edit_id != null ? audit.edit_id : ('local-reset-' + Date.now()),
      signal_id: signalId,
      green_sec: snap.green_sec, warn_sec: snap.warn_sec, red_sec: snap.red_sec, phase: snap.phase || 'green',
      editor_nick: audit.editor_nick || '관리자',
      note: audit.note || (EDIT_RESET_PREFIX + ' 원본 기본값 복원 · 관리자 삭제'),
      created_at: audit.created_at || new Date().toISOString()
    });
    addHistory('delete', '보정 삭제', signalId + ' · 초록 ' + snap.green_sec + '/점멸 ' + snap.warn_sec + '/빨강 ' + snap.red_sec + '초 → 원본 기본값 복원 · signal_edits 감사 로그 기록',
      { before: null, beforeText: '보정값 초록 ' + snap.green_sec + ' / 점멸 ' + snap.warn_sec + ' / 빨강 ' + snap.red_sec + '초 (신호 ' + signalId + ') · 삭제 후 원본 기본값', after: null });
    saveWorkspace();
    renderAll();
    syncSignalCalibUI(signalId);
    toast('보정을 삭제했어요 · ' + signalId + ' · 원본 기본값으로 복원 (감사 로그 기록)', 'ok');
  }
  function renderEdits() {
    var list = $('editList'); list.textContent = '';
    if (State.loading && State.mode === 'live' && !State.edits.length) { list.appendChild(el('div', { class: 'empty', text: '보정 기록을 불러오는 중이에요…' })); return; }
    var items = State.edits.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
    if (!items.length) { list.appendChild(el('div', { class: 'empty', text: '아직 보정 기록이 없어요.' })); return; }
    items.forEach(function (e) {
      var reset = isResetEdit(e);
      var cleared = isEditCleared(e);
      var reasons = reset ? [] : detectAnomaly(e);
      var anomaly = reasons.length > 0 && !cleared;
      var isNew = !!State.newEdits[e.edit_id];
      var conf = confirmOf(e);
      var cm = confidenceMeta(conf);
      var cycle = Number(e.green_sec || 0) + Number(e.warn_sec || 0) + Number(e.red_sec || 0);
      var eTrust = trustLevelForUid(e.editor_id);
      var kids = [];
      kids.push(el('div', { class: 'ec-head' }, [
        el('span', { class: 'avatar a' + (hashCode(e.editor_nick) % 5), text: firstChar(e.editor_nick) }),
        el('b', { class: 'ec-nick', text: e.editor_nick || '이웃' }),
        eTrust !== 'normal' ? trustBadgeEl(eTrust, { short: true, cls: 'ec-trust' }) : null,
        el('button', {
          class: 'sig-chip', type: 'button', dataset: { copy: e.signal_id }, attrs: { title: '신호 ID 복사' },
          on: { click: function () { copyText(e.signal_id, '신호 ID가 복사됐어요 · ' + e.signal_id); } }
        }, [el('span', { text: e.signal_id }), el('span', { html: IC.copy })]),
        (cleared || reset) ? el('span', { class: 'del-pill', text: '삭제됨' }) : null,
        isNew ? el('span', { class: 'new-pill', text: '신규' }) : null,
        el('span', { class: 'ec-time', text: fmtRel(e.created_at), attrs: { title: fmtAbs(e.created_at) } })
      ]));
      kids.push(el('div', { class: 'ec-body' }, [
        el('span', { class: 'val v-green' }, ['초록 ', el('b', { text: String(e.green_sec) }), '초']),
        el('span', { class: 'val v-amber' }, ['점멸 ', el('b', { text: String(e.warn_sec) }), '초']),
        el('span', { class: 'val v-red' }, ['빨강 ', el('b', { text: String(e.red_sec) }), '초']),
        el('span', { class: 'val v-cycle' }, ['주기 ', el('b', { text: String(cycle) }), '초']),
        reset ? el('span', { class: 'conf', text: '보정 삭제 감사 기록' }) : el('span', { class: 'conf ' + cm.cls, text: '신뢰도 ' + cm.label + ' · ' + conf + '명 확인' })
      ]));
      if (anomaly && !cleared) kids.push(el('div', { class: 'ec-warn' }, [el('span', { html: IC.warn }), el('span', { text: '이상값 의심 — ' + reasons.join(' · ') })]));
      if (e.note) kids.push(el('p', { class: 'ec-note', text: (reset ? '' : '메모: ') + e.note }));
      if (!reset && !cleared) {
        kids.push(el('div', { class: 'ec-actions' }, [
          el('button', {
            class: 'btn danger-ghost sm edit-del-btn', type: 'button', dataset: { delSignal: e.signal_id },
            text: '삭제', attrs: { title: '이 신호의 보정을 삭제하고 원본 기본값으로 되돌립니다', 'aria-label': '신호 ' + e.signal_id + ' 보정 삭제' },
            on: { click: function () { openCalibDeleteModal(e); } }
          })
        ]));
      }
      list.appendChild(el('article', { class: 'edit-card' + (anomaly ? ' is-anomaly' : '') + (isNew ? ' is-new' : '') + (cleared ? ' is-cleared' : '') + (reset ? ' is-reset' : ''), dataset: { editId: String(e.edit_id), signalId: e.signal_id } }, kids));
    });
  }

  /* ── ⑤ 통계·잠금 ── */
  function renderStats() {
    var idx = State.index;
    var tot = $('covTotals'), list = $('covList'), note = $('covNote');
    list.textContent = '';
    if (!idx) {
      tot.textContent = '';
      note.textContent = '';
      list.appendChild(el('div', { class: 'empty', text: State.indexError || '커버리지 데이터를 불러오는 중이에요…' }));
    } else {
      var t = idx.totals || {};
      tot.textContent = '지역 ' + fmtNum(t.regions) + ' · 횡단보도 ' + fmtNum(t.crosswalks) + ' · 신호등 지점 ' + fmtNum(t.signalPoints) + ' · 합계 ' + fmtNum(t.items);
      var rows = idx.coverageBySido || [];
      var max = rows.reduce(function (m, r) { return Math.max(m, r.items || 0); }, 1);
      rows.forEach(function (r, i) {
        var pct = Math.max(1.6, Math.min(100, Math.round((r.items || 0) / max * 1000) / 10));
        list.appendChild(el('div', {
          class: 'cov-row' + (i === 0 ? ' top' : ''),
          attrs: { title: r.sido + ' · 지역 ' + r.regions + ' · 횡단보도 ' + fmtNum(r.crosswalks) + ' · 신호등 지점 ' + fmtNum(r.signalPoints) }
        }, [
          el('span', { class: 'cov-name', text: r.short || r.sido }),
          el('span', { class: 'cov-track' }, [el('span', { class: 'cov-fill', style: 'width:' + pct + '%' })]),
          el('span', { class: 'cov-val' }, [fmtNum(r.items), el('small', { text: '횡단보도 ' + fmtNum(r.crosswalks) + ' · 신호등 ' + fmtNum(r.signalPoints) })])
        ]));
      });
      var gap = idx.coverageGaps && idx.coverageGaps.note ? idx.coverageGaps.note : '';
      note.textContent = gap + (idx.generatedAt ? ' · 기준 ' + String(idx.generatedAt).replace('T', ' ').slice(0, 16) : '');
    }
    var prefixes = State.prefixes || [];
    var activeN = prefixes.filter(function (p) { return p.active !== false; }).length;
    $('lockSub').textContent = '활성 ' + activeN + ' / 전체 ' + prefixes.length + '개 접두사';
    var ll = $('lockList'); ll.textContent = '';
    if (!prefixes.length) ll.appendChild(el('div', { class: 'empty', text: '등록된 API 잠금 접두사가 없어요.' }));
    prefixes.forEach(function (p) {
      ll.appendChild(el('div', { class: 'lock-item' }, [
        el('div', { class: 'lock-top' }, [
          el('span', { class: 'lock-prefix', text: String(p.prefix || '') }),
          el('span', { class: p.active === false ? 'lock-off' : 'lock-on', text: p.active === false ? '비활성' : '활성' })
        ]),
        el('span', { class: 'lock-src', text: String(p.source || '') }),
        el('span', { class: 'lock-reason', text: String(p.reason || '') })
      ]));
    });
    var lw = $('lockIdsWrap'); lw.textContent = '';
    if (State.lockedIds && State.lockedIds.length) {
      lw.appendChild(el('div', { class: 'box-head sub' }, [el('h3', { text: '개별 잠금 ID' }), el('span', { class: 'box-sub', text: State.lockedIds.length + '개' })]));
      var idsBox = el('div', { class: 'lock-list' });
      State.lockedIds.forEach(function (row) {
        idsBox.appendChild(el('div', { class: 'lock-item' }, [
          el('div', { class: 'lock-top' }, [
            el('span', { class: 'lock-prefix', text: String(row.id || '') }),
            el('span', { class: row.active === false ? 'lock-off' : 'lock-on', text: row.active === false ? '비활성' : '활성' })
          ]),
          el('span', { class: 'lock-src', text: String(row.source || '') })
        ]));
      });
      lw.appendChild(idsBox);
    }
    var dl = $('demoLockList'); dl.textContent = '';
    var demoLocked = (idx && idx.demoLocked) || [];
    if (!demoLocked.length) dl.appendChild(el('div', { class: 'empty', text: '지도 잠금 데모 신호가 없어요.' }));
    demoLocked.forEach(function (d) {
      dl.appendChild(el('div', { class: 'lock-item' }, [
        el('div', { class: 'lock-top' }, [el('span', { class: 'lock-prefix', text: String(d.id || '') }), el('span', { class: 'lock-on', text: 'API 잠금' })]),
        el('span', { class: 'lock-src', text: (d.title || '') + (d.road ? ' · ' + d.road : '') }),
        el('span', { class: 'lock-reason', text: String(d.source || '') })
      ]));
    });
  }

  /* ══════════════════════════ 지도·신호 작업 공간 ══════════════════════════ */
  function seedSignals() {
    var now = new Date().toISOString();
    return [
      { id: 'c-6435', name: '전주 중앙공원 앞', type: 'crosswalk', lat: 35.8756, lng: 127.1306, green: 28, warn: 6, red: 62, locked: false, source: 'demo', updatedAt: now },
      { id: 's-132', name: '전주 4차 상가 교차로', type: 'signal', lat: 35.8739, lng: 127.1332, green: 31, warn: 8, red: 70, locked: false, source: 'demo', updatedAt: now },
      { id: 'cw-35111-0d4e77', name: '세병공원 남쪽 횡단보도', type: 'crosswalk', lat: 35.8801, lng: 127.1268, green: 26, warn: 6, red: 58, locked: false, source: 'demo', updatedAt: now },
      { id: 'sg-35111-5b1c22', name: '송천동 주민센터 사거리', type: 'signal', lat: 35.8721, lng: 127.1259, green: 33, warn: 8, red: 74, locked: false, source: 'demo', updatedAt: now },
      { id: 'o-c_8093722267', name: '전주 6차 상가 앞', type: 'osm', lat: 35.8778, lng: 127.1359, green: 24, warn: 6, red: 55, locked: false, source: 'demo', updatedAt: now },
      { id: 'cw-35111-9a2f10', name: '덕진구청 앞 횡단보도', type: 'crosswalk', lat: 35.8712, lng: 127.1373, green: 30, warn: 7, red: 66, locked: false, source: 'demo', updatedAt: now },
      { id: 'cw-35111-8f2a9c', name: '전주 어린이집 건너편', type: 'crosswalk', lat: 35.8790, lng: 127.1235, green: 22, warn: 5, red: 52, locked: false, source: 'demo', updatedAt: now },
      { id: 'cw-30200-91bd4e', name: '대전 유성구 봉명동 교차로', type: 'crosswalk', lat: 36.3554, lng: 127.3445, green: 25, warn: 5, red: 58, locked: false, source: 'demo', updatedAt: now },
      { id: 'api-ulsan-demo-1', name: '울산 삼산로 실시간 신호(데모)', type: 'signal', lat: 35.5384, lng: 129.3114, green: 28, warn: 6, red: 62, locked: true, source: 'api', updatedAt: now },
      { id: 'sg-11590-3c0f2a', name: '사당역 4번 출구 신호등', type: 'signal', lat: 37.4765, lng: 126.9816, green: 24, warn: 6, red: 58, locked: false, source: 'demo', updatedAt: now },
      { id: 'sg-28237-77aa10', name: '인천 남동구 구월동 교차로', type: 'signal', lat: 37.4487, lng: 126.7314, green: 29, warn: 7, red: 64, locked: false, source: 'demo', updatedAt: now },
      { id: 'cw-28185-2f7b1c', name: '인천 미추홀구 주안역 앞', type: 'crosswalk', lat: 37.4563, lng: 126.7052, green: 27, warn: 6, red: 60, locked: false, source: 'demo', updatedAt: now },
      { id: 'cw-11590-0a9b7c', name: '동작구 사당로 횡단보도', type: 'crosswalk', lat: 37.4788, lng: 126.9734, green: 23, warn: 5, red: 54, locked: false, source: 'demo', updatedAt: now }
    ];
  }
  function normalizeSignals(arr) {
    var out = [];
    (arr || []).forEach(function (s) {
      if (!s || !s.id) return;
      var lat = Number(s.lat), lng = Number(s.lng);
      if (!isFinite(lat) || !isFinite(lng)) return;
      var type = (s.type === 'signal' || s.type === 'osm') ? s.type : 'crosswalk';
      out.push({
        id: String(s.id), name: String(s.name || s.id), type: type,
        lat: round5(lat), lng: round5(lng),
        green: Math.max(1, Number(s.green) || 28), warn: Math.max(0, Number(s.warn) || 6), red: Math.max(1, Number(s.red) || 62),
        locked: !!s.locked, source: String(s.source || 'manual'), updatedAt: s.updatedAt || new Date().toISOString(),
        deletedAt: s.deletedAt ? String(s.deletedAt) : null,
        deletedBy: s.deletedBy ? String(s.deletedBy) : ''
      });
    });
    return out;
  }
  /* ── 소프트 삭제 · 복구 도우미 ── */
  function isDeleted(s) { return !!(s && s.deletedAt); }
  function activeSignals() { return State.signals.filter(function (s) { return !isDeleted(s); }); }
  function deletedSignals() { return State.signals.filter(isDeleted); }
  function activeSignalById(id) {
    if (!id) return null;
    for (var i = 0; i < State.signals.length; i++) if (State.signals[i].id === id && !isDeleted(State.signals[i])) return State.signals[i];
    return null;
  }
  function currentActor() {
    if (State.mode === 'demo') return '데모 관리자(미리보기)';
    if (State.user) return (State.user.email || '관리자') + (State.role ? ' · ' + State.role : '');
    return '관리자';
  }
  function signalSnapshotText(s) {
    if (!s) return '없음(신규 추가)';
    return (s.name || s.id) + ' (' + s.id + ') · ' + (TYPE_LABEL[s.type] || s.type) +
      ' · 초록 ' + s.green + ' / 점멸 ' + s.warn + ' / 빨강 ' + s.red + '초 · 위도 ' + s.lat + ', 경도 ' + s.lng +
      (s.locked ? ' · API 잠금' : ' · 잠금 없음') + (s.deletedAt ? ' · 삭제됨(' + fmtAbs(s.deletedAt) + ')' : '');
  }
  /* 신호 작업 공간 키 — 실서버에서는 계정(UID)별로 분리해 다른 관리자 계정에 신호·감사 로그가 남지 않게 합니다. */
  function wsKey() {
    if (State.mode === 'demo') return 'kr_admin_ws_v1_demo';
    var uid = (State.user && State.user.id) ? String(State.user.id) : 'anon';
    return 'kr_admin_ws_v1_live_' + uid;
  }
  function loadWorkspace() {
    var data = null;
    try { var raw = localStorage.getItem(wsKey()); if (raw) data = JSON.parse(raw); } catch (e) { data = null; }
    if (data && Array.isArray(data.signals) && data.signals.length) {
      State.signals = normalizeSignals(data.signals);
      State.history = Array.isArray(data.history) ? data.history.slice(0, 50) : [];
    } else {
      State.signals = normalizeSignals(seedSignals());
      State.history = [];
    }
    State.undoStack = [];
    var actives = activeSignals();
    State.selectedSignalId = actives.length ? actives[0].id : null;
    State.formMode = 'edit';
    State.pickPreview = null;
    State.historyOpen = false;
    if ($('historyLog')) $('historyLog').hidden = true;
    if ($('historyBtn')) $('historyBtn').setAttribute('aria-expanded', 'false');
    if (actives.length) fillSignalForm(actives[0]); else resetFormEmpty();
  }
  function saveWorkspace() {
    try { localStorage.setItem(wsKey(), JSON.stringify({ signals: State.signals, history: State.history.slice(0, 50) })); } catch (e) {}
  }
  function signalById(id) {
    if (!id) return null;
    for (var i = 0; i < State.signals.length; i++) if (State.signals[i].id === id) return State.signals[i];
    return null;
  }
  function applySignal(sig) {
    var idx = State.signals.findIndex(function (s) { return s.id === sig.id; });
    if (idx >= 0) State.signals[idx] = clone(sig);
  }
  function showFormMsg(text) {
    var m = $('sfMsg');
    if (!text) { m.hidden = true; m.textContent = ''; return; }
    m.hidden = false; m.textContent = text;
  }
  /* 지도·신호 상세 — 이 신호에 공유 보정이 있으면 보정값과 [보정 삭제] 버튼을 보여 준다. */
  function renderSignalCalib(s) {
    var box = $('sigCalibBox'); if (!box) return;
    var id = s && s.id ? String(s.id) : '';
    var e = id ? latestCalibrationEdit(id) : null;
    if (!e) { box.hidden = true; if ($('sigCalibVals')) $('sigCalibVals').textContent = ''; return; }
    box.hidden = false;
    var meta = $('sigCalibMeta');
    if (meta) meta.textContent = '최근 보정 ' + fmtRel(e.created_at) + ' · ' + (e.editor_nick || '이웃');
    var vals = $('sigCalibVals');
    if (vals) {
      vals.textContent = '';
      vals.appendChild(el('span', { class: 'val v-green', text: '초록 ' + e.green_sec + '초' }));
      vals.appendChild(el('span', { class: 'val v-amber', text: '점멸 ' + e.warn_sec + '초' }));
      vals.appendChild(el('span', { class: 'val v-red', text: '빨강 ' + e.red_sec + '초' }));
    }
    var btn = $('sigCalibDelBtn');
    if (btn) btn.onclick = function () { openCalibDeleteModal(e); };
  }
  function resetFormEmpty() {
    $('sigFormTitle').textContent = '신호 선택';
    $('sigFormId').textContent = '—';
    ['sfName', 'sfGreen', 'sfWarn', 'sfRed', 'sfLat', 'sfLng'].forEach(function (id) { $(id).value = ''; });
    $('sfLocked').checked = false;
    $('sigSaveBtn').hidden = true;
    $('sigDeleteBtn').hidden = true;
    $('sigCancelBtn').hidden = State.formMode !== 'add';
    renderSignalCalib(null);
    showFormMsg('선택된 신호가 없어요. [＋ 신호등 추가]로 새 신호를 만들어 보세요.');
  }
  function fillSignalForm(s) {
    if (!s || isDeleted(s)) { resetFormEmpty(); return; }
    State.formMode = 'edit';
    $('sigFormTitle').textContent = '신호 수정';
    $('sigFormId').textContent = s.id;
    $('sfName').value = s.name || '';
    $('sfType').value = s.type || 'crosswalk';
    $('sfLocked').checked = !!s.locked;
    $('sfGreen').value = s.green; $('sfWarn').value = s.warn; $('sfRed').value = s.red;
    $('sfLat').value = s.lat; $('sfLng').value = s.lng;
    $('sigSaveBtn').hidden = false;
    $('sigSaveBtn').textContent = '수정 저장';
    $('sigDeleteBtn').hidden = false;
    $('sigCancelBtn').hidden = true;
    renderSignalCalib(s);
    showFormMsg('');
    $('mapPickHint').hidden = true;
    MapView.picking = false;
    if (MapView.container) MapView.container.classList.remove('picking');
  }
  function openAddForm() {
    if (State.mode === 'gate') return;
    State.formMode = 'add';
    State.pickPreview = null;
    State.mapFocus = null;
    var c = MapView.center;
    $('sigFormTitle').textContent = '신호등 추가';
    $('sigFormId').textContent = '새 신호 · 자동 ID';
    $('sfName').value = '';
    $('sfType').value = 'crosswalk';
    $('sfLocked').checked = false;
    $('sfGreen').value = 28; $('sfWarn').value = 6; $('sfRed').value = 62;
    $('sfLat').value = round5(c.lat); $('sfLng').value = round5(c.lng);
    $('sigSaveBtn').hidden = false;
    $('sigSaveBtn').textContent = '신호 추가';
    $('sigDeleteBtn').hidden = true;
    $('sigCancelBtn').hidden = false;
    renderSignalCalib(null);
    showFormMsg('');
    $('mapPickHint').hidden = false;
    MapView.picking = true;
    if (MapView.container) MapView.container.classList.add('picking');
    MapView.render();
    renderMapPanel();
    try { $('sfName').focus({ preventScroll: true }); } catch (e) {}
    toast('지도를 클릭해 위치를 고르거나 좌표를 직접 입력하세요', 'info');
  }
  function cancelAddForm() {
    State.formMode = 'edit';
    State.pickPreview = null;
    $('mapPickHint').hidden = true;
    MapView.picking = false;
    if (MapView.container) MapView.container.classList.remove('picking');
    var s = activeSignalById(State.selectedSignalId) || activeSignals()[0] || null;
    if (s) { State.selectedSignalId = s.id; fillSignalForm(s); } else resetFormEmpty();
    MapView.render();
    renderMapPanel();
  }
  function readSignalForm() {
    var name = $('sfName').value.trim();
    var type = $('sfType').value;
    var locked = !!$('sfLocked').checked;
    var g = Number($('sfGreen').value), w = Number($('sfWarn').value), r = Number($('sfRed').value);
    var lat = Number($('sfLat').value), lng = Number($('sfLng').value);
    if (name.length < 1) return { error: '이름을 입력해 주세요.' };
    if (name.length > 40) return { error: '이름은 40자 이하로 입력해 주세요.' };
    if (!isFinite(g) || g < 5 || g > 180) return { error: '초록 시간은 5~180초 범위로 입력해 주세요.' };
    if (!isFinite(w) || w < 3 || w > 60) return { error: '점멸 시간은 3~60초 범위로 입력해 주세요.' };
    if (!isFinite(r) || r < 5 || r > 300) return { error: '빨강 시간은 5~300초 범위로 입력해 주세요.' };
    if (!isFinite(lat) || lat < 33 || lat > 39.5) return { error: '위도는 대한민국 범위(33~39.5)로 입력해 주세요.' };
    if (!isFinite(lng) || lng < 124 || lng > 132) return { error: '경도는 대한민국 범위(124~132)로 입력해 주세요.' };
    if (['crosswalk', 'signal', 'osm'].indexOf(type) < 0) type = 'crosswalk';
    return { name: name, type: type, locked: locked, green: Math.round(g), warn: Math.round(w), red: Math.round(r), lat: round5(lat), lng: round5(lng) };
  }
  function diffSignals(before, v) {
    var d = [];
    if (before.name !== v.name) d.push('이름 "' + before.name + '"→"' + v.name + '"');
    if (before.type !== v.type) d.push('타입 ' + (TYPE_LABEL[before.type] || before.type) + '→' + (TYPE_LABEL[v.type] || v.type));
    if (!!before.locked !== !!v.locked) d.push(v.locked ? 'API 잠금 설정' : 'API 잠금 해제');
    if (before.green !== v.green) d.push('초록 ' + before.green + '→' + v.green + '초');
    if (before.warn !== v.warn) d.push('점멸 ' + before.warn + '→' + v.warn + '초');
    if (before.red !== v.red) d.push('빨강 ' + before.red + '→' + v.red + '초');
    if (before.lat !== v.lat || before.lng !== v.lng) d.push('좌표 ' + before.lat + ',' + before.lng + '→' + v.lat + ',' + v.lng);
    return d;
  }
  function onSigSaveClick() {
    var v = readSignalForm();
    if (v.error) { showFormMsg(v.error); return; }
    if (State.formMode === 'add') {
      var prefix = v.type === 'signal' ? 'sg' : v.type === 'osm' ? 'o' : 'cw';
      var id;
      var guard = 0;
      do { id = prefix + '-admin-' + randCode(4).toLowerCase(); guard++; } while (signalById(id) && guard < 20);
      var sig = { id: id, name: v.name, type: v.type, lat: v.lat, lng: v.lng, green: v.green, warn: v.warn, red: v.red, locked: v.locked, source: 'manual', updatedAt: new Date().toISOString(), deletedAt: null, deletedBy: '' };
      State.signals.push(sig);
      State.selectedSignalId = id;
      State.formMode = 'edit';
      State.pickPreview = null;
      pushUndo({ kind: 'add', signalId: id, before: null, after: clone(sig), label: sig.name, changes: ['신호 추가 · ' + id] });
      addHistory('add', '신호 추가', sig.name + ' (' + id + ') · 초록 ' + sig.green + '/점멸 ' + sig.warn + '/빨강 ' + sig.red + '초' + (sig.locked ? ' · API 잠금' : ''), { before: null, after: clone(sig) });
      saveWorkspace();
      fillSignalForm(sig);
      focusMapOn(sig);
      renderAll();
      MapView.render();
      toast('신호를 추가했어요 · ' + sig.name + ' (되돌리기 가능)', 'ok');
      return;
    }
    var cur = activeSignalById(State.selectedSignalId);
    if (!cur) { showFormMsg('수정할 신호를 먼저 선택해 주세요. (삭제된 신호는 복구 후 수정할 수 있어요)'); return; }
    var before = clone(cur);
    var diffs = diffSignals(before, v);
    if (!diffs.length) { showFormMsg('바뀐 내용이 없어요. 값을 고친 뒤 다시 저장해 주세요.'); return; }
    var after = { id: cur.id, name: v.name, type: v.type, lat: v.lat, lng: v.lng, green: v.green, warn: v.warn, red: v.red, locked: v.locked, source: cur.source, updatedAt: new Date().toISOString(), deletedAt: null, deletedBy: '' };
    applySignal(after);
    pushUndo({ kind: 'edit', signalId: cur.id, before: before, after: clone(after), label: after.name, changes: diffs });
    addHistory('edit', '신호 수정', (after.name || after.id) + ' (' + cur.id + ') · ' + diffs.join(' · '), { before: before, after: clone(after) });
    saveWorkspace();
    fillSignalForm(after);
    MapView.render();
    renderAll();
    toast('수정했어요 · ' + diffs.slice(0, 2).join(', ') + (diffs.length > 2 ? ' 외 ' + (diffs.length - 2) + '건' : '') + ' (되돌리기 가능)', 'ok');
  }
  function onSigDeleteClick() {
    if (State.formMode !== 'edit') return;
    var cur = activeSignalById(State.selectedSignalId);
    if (!cur) return;
    var idx = State.signals.indexOf(cur);
    var before = clone(cur);
    var now = new Date().toISOString();
    /* 하드 삭제 대신 소프트 삭제: deletedAt 을 찍고 목록·지도에서 숨김 (복구 가능) */
    cur.deletedAt = now;
    cur.deletedBy = currentActor();
    cur.updatedAt = now;
    var after = clone(cur);
    State.undoStack = State.undoStack.filter(function (x) { return !(x.kind === 'delete' && x.signalId === cur.id); });
    pushUndo({ kind: 'delete', signalId: cur.id, before: before, after: after, label: cur.name, changes: ['소프트 삭제 · ' + cur.id], index: idx });
    addHistory('delete', '신호 삭제(소프트)', (cur.name || cur.id) + ' (' + cur.id + ') · deletedAt ' + now, { before: before, after: after });
    saveWorkspace();
    var next = null;
    for (var i = idx + 1; i < State.signals.length; i++) { if (!isDeleted(State.signals[i])) { next = State.signals[i]; break; } }
    if (!next) for (var j = idx - 1; j >= 0; j--) { if (!isDeleted(State.signals[j])) { next = State.signals[j]; break; } }
    State.formMode = 'edit';
    State.pickPreview = null;
    if (next) { State.selectedSignalId = next.id; fillSignalForm(next); focusMapOn(next); }
    else { State.selectedSignalId = null; resetFormEmpty(); }
    MapView.render();
    renderAll();
    toast('신호를 삭제했어요(소프트 삭제 · 숨김) · [복구] 또는 [되돌리기]로 되살릴 수 있어요', 'warn');
  }
  /* 삭제된 신호 복구 — 복구 버튼에서 호출. 감사 로그에 누가·언제·이전 값을 기록 */
  function restoreSignal(id, origin) {
    if (State.mode === 'gate') return false;
    var s = signalById(id);
    if (!s) return false;
    if (!isDeleted(s)) { toast('이미 복구된 신호예요', 'info'); return false; }
    var before = clone(s);
    var now = new Date().toISOString();
    s.deletedAt = null;
    s.deletedBy = '';
    s.updatedAt = now;
    /* 같은 신호의 대기 중 삭제 되돌리기 항목은 정리(이미 복구됨) */
    State.undoStack = State.undoStack.filter(function (x) { return !(x.kind === 'delete' && x.signalId === id); });
    State.selectedSignalId = id;
    State.formMode = 'edit';
    State.pickPreview = null;
    $('mapPickHint').hidden = true;
    MapView.picking = false;
    if (MapView.container) MapView.container.classList.remove('picking');
    addHistory('restore', '신호 복구', (s.name || s.id) + ' (' + s.id + ') · 삭제됨(' + fmtAbs(before.deletedAt) + ') → 복구' + (origin ? ' · ' + origin : ''), { before: before, after: clone(s) });
    saveWorkspace();
    fillSignalForm(s);
    focusMapOn(s);
    MapView.render();
    renderAll();
    toast('신호를 복구했어요 · ' + (s.name || s.id), 'ok');
    return true;
  }
  function pushUndo(entry) {
    entry.uid = 'u' + Date.now() + '_' + Math.floor(Math.random() * 1e4);
    entry.at = new Date().toISOString();
    State.undoStack.push(entry);
    if (State.undoStack.length > 30) State.undoStack.shift();
    updateUndoUI();
  }
  function updateUndoUI() {
    var c = $('undoCount'); if (c) c.textContent = String(State.undoStack.length);
    var b = $('undoBtn'); if (b) b.disabled = State.undoStack.length === 0;
    var h = $('historyCount'); if (h) h.textContent = String(State.history.length);
  }
  function addHistory(kind, title, detail, meta) {
    meta = meta || {};
    State.history.unshift({
      kind: kind, title: title, detail: detail, at: new Date().toISOString(),
      by: meta.by || currentActor(),
      before: meta.before === undefined ? null : (meta.before ? clone(meta.before) : null),
      beforeText: meta.beforeText || '',
      after: meta.after ? clone(meta.after) : null,
      via: meta.via || ''
    });
    if (State.history.length > 50) State.history.length = 50;
    updateUndoUI();
    renderHistory();
  }
  /* opts: { origin: '지도 도구 모음' | 'AI 제안 → 관리자 확인 실행', viaAI: true, confirmed: true }
     viaAI 로 호출되면 confirmed === true 가 아니면 절대 상태를 바꾸지 않습니다. */
  function undoLast(opts) {
    opts = (opts && typeof opts === 'object' && ('viaAI' in opts || 'origin' in opts || 'confirmed' in opts)) ? opts : {};
    if (State.mode === 'gate') return false;
    if (opts.viaAI && opts.confirmed !== true) { toast('AI는 관리자 확인 없이 되돌릴 수 없어요', 'warn'); return false; }
    if (!State.undoStack.length) { toast('되돌릴 변경이 없어요', 'info'); return false; }
    var e = State.undoStack.pop();
    State.formMode = 'edit';
    State.pickPreview = null;
    $('mapPickHint').hidden = true;
    MapView.picking = false;
    if (MapView.container) MapView.container.classList.remove('picking');
    var msg = '', beforeSnap = null, afterSnap = null;
    var origin = opts.origin ? (' · ' + opts.origin) : '';
    if (e.kind === 'add') {
      var curAdd = signalById(e.signalId);
      beforeSnap = curAdd ? clone(curAdd) : (e.after ? clone(e.after) : null);
      State.signals = State.signals.filter(function (s) { return s.id !== e.signalId; });
      addHistory('undo', '되돌리기', '추가 취소 · ' + e.label + ' (' + e.signalId + ')' + origin, { before: beforeSnap, after: null, via: opts.viaAI ? 'AI 제안 → 관리자 확인' : '' });
      msg = '추가한 "' + e.label + '" 신호를 취소했어요';
      if (State.selectedSignalId === e.signalId) {
        var act = activeSignals();
        var n = act[0] || null;
        State.selectedSignalId = n ? n.id : null;
        if (n) { fillSignalForm(n); focusMapOn(n); } else resetFormEmpty();
      }
    } else if (e.kind === 'edit') {
      var curEdit = signalById(e.signalId);
      beforeSnap = curEdit ? clone(curEdit) : (e.after ? clone(e.after) : null);
      applySignal(clone(e.before));
      afterSnap = clone(e.before);
      addHistory('undo', '되돌리기', '수정 취소 · ' + e.label + ' (' + e.signalId + ') · ' + (e.changes || []).join(' · ') + origin, { before: beforeSnap, after: afterSnap, via: opts.viaAI ? 'AI 제안 → 관리자 확인' : '' });
      State.selectedSignalId = e.signalId; fillSignalForm(e.before);
      focusMapOn(e.before);
      msg = '"' + e.label + '" 수정 이전 값으로 복구했어요';
    } else if (e.kind === 'delete') {
      var curDel = signalById(e.signalId);
      if (!curDel) {
        var at = (typeof e.index === 'number') ? Math.min(e.index, State.signals.length) : State.signals.length;
        curDel = clone(e.before); curDel.deletedAt = null; curDel.deletedBy = '';
        State.signals.splice(at, 0, curDel);
      }
      beforeSnap = clone(curDel);
      if (!isDeleted(curDel)) {
        /* 이미 복구 버튼으로 되살린 신호 — 중복 적용하지 않고 안내만 */
        updateUndoUI();
        toast('이미 복구된 신호예요 · 추가 변경은 없어요', 'info');
        return false;
      }
      curDel.deletedAt = null; curDel.deletedBy = ''; curDel.updatedAt = new Date().toISOString();
      afterSnap = clone(curDel);
      State.selectedSignalId = e.signalId; fillSignalForm(curDel);
      focusMapOn(curDel);
      addHistory('undo', '되돌리기', '삭제 취소 · ' + e.label + ' (' + e.signalId + ') 복구' + origin, { before: beforeSnap, after: afterSnap, via: opts.viaAI ? 'AI 제안 → 관리자 확인' : '' });
      msg = '삭제한 "' + e.label + '" 신호를 복구했어요';
    }
    saveWorkspace();
    MapView.render();
    renderAll();
    toast('되돌렸어요 · ' + msg + ' (남은 되돌리기 ' + State.undoStack.length + '단계)', 'ok');
    return true;
  }
  function toggleHistory() {
    State.historyOpen = !State.historyOpen;
    $('historyLog').hidden = !State.historyOpen;
    $('historyBtn').setAttribute('aria-expanded', State.historyOpen ? 'true' : 'false');
    renderHistory();
    if (State.historyOpen) { try { $('historyLog').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {} }
  }
  function renderHistory() {
    var box = $('historyList'); if (!box) return;
    box.textContent = '';
    if (!State.history.length) {
      box.appendChild(el('p', { class: 'box-note', text: '아직 변경 이력이 없어요. 신호를 추가·수정·삭제·복구하면 누가·언제·이전 값과 함께 여기에 기록돼요.' }));
      return;
    }
    State.history.slice(0, 50).forEach(function (h) {
      var kids = [
        el('div', { class: 'hist-top' }, [
          el('span', { class: 'hist-kind hist-' + h.kind, text: HIST_LABEL[h.kind] || h.kind }),
          el('span', { class: 'hist-text', text: (h.title ? h.title + ' · ' : '') + h.detail })
        ]),
        el('div', { class: 'hist-meta' }, [
          el('span', { class: 'hist-by', text: '누가 · ' + (h.by || '관리자') + (h.via ? ' (' + h.via + ')' : '') }),
          el('span', { class: 'hist-time', text: '언제 · ' + fmtAbs(h.at) + ' (' + fmtRel(h.at) + ')', attrs: { title: fmtAbs(h.at) } })
        ])
      ];
      if (h.before !== undefined || h.beforeText) {
        kids.push(el('div', { class: 'hist-prev', text: '이전 값 · ' + (h.beforeText || signalSnapshotText(h.before)) }));
      }
      box.appendChild(el('div', { class: 'hist-item' }, kids));
    });
  }

  function selectSignal(id, opts) {
    opts = opts || {};
    var s = activeSignalById(id);
    if (!s) {
      if (signalById(id)) toast('삭제된 신호예요 · 「삭제된 신호 · 복구 대기」에서 복구할 수 있어요', 'info');
      return;
    }
    State.selectedSignalId = id;
    State.mapFocus = null;
    if (State.formMode === 'add' && !opts.keepAdd) {
      State.formMode = 'edit'; State.pickPreview = null;
      $('mapPickHint').hidden = true; MapView.picking = false;
      if (MapView.container) MapView.container.classList.remove('picking');
    }
    fillSignalForm(s);
    if (opts.pan !== false) focusMapOn(s);
    MapView.render();
    renderMapPanel();
    if (opts.scrollForm) { try { $('sigFormCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {} }
  }
  function focusMapOn(s) {
    if (!s) return;
    MapView.ensureVisible(s.lat, s.lng);
    MapView.setCenter(s.lat, s.lng);
  }
  /* 작업 공간에 없는 신호라도 콘솔 지도에 임시 포커스 핀 + 위치 카드로 보여 준다. */
  function focusSignalLookupOnConsoleMap(x) {
    if (!x || State.mode === 'gate') return;
    if (!aiValidCoords(x)) { toast('좌표가 없어 지도에서 위치를 표시할 수 없어요.', 'warn'); return; }
    var id = String(x.id || '');
    var la = Number(x.lat), ln = Number(x.lng);
    var active = activeSignalById(id);
    switchTab('map');
    ensureMapInit();
    /* 작업 공간에 이미 있는 신호는 그 신호의 저장 좌표(마커 위치)로, 없으면 lookup 좌표로 맞춘다. */
    var tLat = active ? Number(active.lat) : la;
    var tLng = active ? Number(active.lng) : ln;
    MapView.center = { lat: tLat, lng: tLng };
    if (MapView.mode === 'kakao' && MapView.kakao && MapView.kMap) {
      try { MapView.kMap.setLevel(3); MapView.kMap.setCenter(new MapView.kakao.LatLng(tLat, tLng)); } catch (e) {}
    } else {
      /* 오프라인 지도: 가장 가까운 단계(카카오 level 3 상당)로 맞춘다. */
      MapView.zoomIdx = MapView.spans.length - 1;
      MapView.render();
    }
    if (active) {
      State.mapFocus = null;
      State.selectedSignalId = active.id;
      State.formMode = 'edit'; State.pickPreview = null;
      fillSignalForm(active);
      MapView.relayoutAndRender();
      renderMapPanel();
      toast('지도에서 ' + id + ' 위치로 이동했어요', 'info');
    } else {
      State.mapFocus = {
        id: id, lat: la, lng: ln, kind: String(x.kind || ''), region: String(x.region || ''),
        road: String(x.road || ''), jibun: String(x.jibun || ''), location: String(x.location || ''),
        shareUrl: aiShareLink(x)
      };
      State.selectedSignalId = null;
      State.formMode = 'edit'; State.pickPreview = null;
      resetFormEmpty();
      showFormMsg('AI 위치 미리보기 중이에요. 이 신호는 아직 작업 공간에 없어 지도에 임시 핀으로 표시했어요.');
      MapView.relayoutAndRender();
      renderMapPanel();
      toast('콘솔 지도에서 ' + id + ' 위치를 임시 핀으로 표시했어요', 'info');
    }
    var narrow = window.innerWidth < 1220;
    maybeCloseAINarrow();
    if (narrow) {
      try {
        var mc = document.querySelector('#panel-map .map-card');
        if (mc && mc.getBoundingClientRect) window.scrollTo(0, Math.max(0, mc.getBoundingClientRect().top + window.scrollY - 110));
        else window.scrollTo(0, 0);
      } catch (e) {}
    }
  }
  function onMapFocusClose() {
    State.mapFocus = null;
    var s = activeSignals()[0] || null;
    if (s) { State.selectedSignalId = s.id; fillSignalForm(s); } else { State.selectedSignalId = null; resetFormEmpty(); }
    renderMapPanel();
    MapView.render();
  }
  function renderMapFocusCard() {
    var box = $('mapFocusCard'); if (!box) return;
    var f = State.mapFocus;
    if (!f) { box.hidden = true; return; }
    box.hidden = false;
    var idEl = $('mapFocusId'); if (idEl) idEl.textContent = f.id;
    var meta = $('mapFocusMeta');
    if (meta) {
      var parts = [];
      if (f.kind) parts.push(f.kind);
      if (f.region) parts.push(f.region);
      if (f.jibun) parts.push(f.jibun + ' 부근');
      if (f.road) parts.push('도로명 ' + f.road);
      parts.push('위도 ' + aiFmtCoord(f.lat) + ' · 경도 ' + aiFmtCoord(f.lng));
      meta.textContent = parts.join(' · ');
    }
    var a = $('mapFocusShare'); if (a) a.href = aiShareLink(f);
  }
  function jumpToSignal(id, ticketNo) {
    var s = activeSignalById(id);
    if (!s) {
      if (signalById(id)) { toast('삭제된 신호예요 · 「삭제된 신호 · 복구 대기」에서 복구하면 지도에서 볼 수 있어요', 'warn'); return; }
      toast('이 신호는 아직 지도 작업 공간에 좌표가 없어요. 지도·신호 탭에서 추가할 수 있어요.', 'warn'); return;
    }
    if (ticketNo) State.selectedTicketNo = ticketNo;
    State.tab = 'map'; State.unseen.tickets = 0;
    ensureMapInit();
    State.formMode = 'edit'; State.pickPreview = null;
    State.selectedSignalId = id; State.mapFocus = null; fillSignalForm(s);
    renderAll();
    focusMapOn(s);
    MapView.render();
    renderMapPanel();
    toast('지도에서 "' + (s.name || id) + '" 위치로 이동했어요', 'info');
  }

  function renderMapPanel() {
    var mp = $('panel-map'); if (!mp || !mp.querySelector) return;
    updateUndoUI();
    renderHistory();
    renderMapFocusCard();
    var actives = activeSignals();
    var deleted = deletedSignals();
    // 신호 목록 (활성만 — 소프트 삭제된 신호는 deletedAt 을 찍고 숨김)
    var sigList = $('sigList'); sigList.textContent = '';
    $('sigCount').textContent = actives.length + '개' + (deleted.length ? ' · 삭제됨 ' + deleted.length + '개' : '');
    if (!actives.length) sigList.appendChild(el('div', { class: 'empty', text: '활성 신호가 없어요. [＋ 신호등 추가]로 새 신호를 만들거나 아래 「삭제된 신호」에서 복구해 보세요.' }));
    actives.forEach(function (s) {
      var sel = State.selectedSignalId === s.id;
      var main = el('button', {
        class: 'sig-main', type: 'button', attrs: { 'aria-label': (s.name || s.id) + ' 위치 보기' },
        on: { click: function () { selectSignal(s.id, { pan: true }); } }
      }, [
        el('span', { class: 'sig-dot d-' + typeShort(s.type) }),
        el('span', { class: 'sig-info' }, [
          el('span', { class: 'sig-name', text: s.name || s.id }),
          el('span', { class: 'sig-meta', text: s.id })
        ]),
        el('span', { class: 'sig-vals', text: s.green + '/' + s.warn + '/' + s.red + '초' }),
        s.locked ? el('span', { class: 'sig-lock', text: '잠금' }) : null
      ]);
      var editBtn = el('button', {
        class: 'sig-edit-btn', type: 'button', text: '수정', attrs: { 'aria-label': (s.name || s.id) + ' 수정' },
        on: { click: function (ev) { ev.stopPropagation(); selectSignal(s.id, { pan: true, scrollForm: true }); } }
      });
      sigList.appendChild(el('div', { class: 'sig-item' + (sel ? ' sel' : ''), dataset: { sig: s.id } }, [main, editBtn]));
    });

    // 삭제된 신호 · 복구 대기 (deletedAt 표시 + 복구 버튼)
    var delList = $('deletedSigList');
    if (delList) {
      delList.textContent = '';
      var dc = $('deletedCount'); if (dc) dc.textContent = deleted.length + '개';
      if (!deleted.length) delList.appendChild(el('div', { class: 'box-note', text: '삭제된 신호가 없어요. 삭제해도 deletedAt만 찍고 숨기므로 언제든 여기서 복구할 수 있어요.' }));
      deleted.forEach(function (s) {
        delList.appendChild(el('div', { class: 'sig-item deleted', dataset: { sig: s.id } }, [
          el('span', { class: 'sig-dot d-' + typeShort(s.type), attrs: { 'aria-hidden': 'true' } }),
          el('div', { class: 'sig-info' }, [
            el('span', { class: 'sig-name', text: s.name || s.id }),
            el('span', { class: 'sig-meta', text: s.id }),
            el('span', { class: 'sig-deleted-at', text: 'deletedAt · ' + fmtAbs(s.deletedAt) + (s.deletedBy ? ' · ' + s.deletedBy : '') })
          ]),
          el('button', { class: 'sig-restore-btn', type: 'button', text: '복구', attrs: { 'aria-label': (s.name || s.id) + ' 복구' }, on: { click: function () { restoreSignal(s.id, '복구 버튼'); } } })
        ]));
      });
    }

    // 문의·제보 위치 목록 (활성 신호만)
    var tlk = $('mapTicketList'); tlk.textContent = '';
    var linked = State.tickets.filter(function (t) { return t.signal_id && activeSignalById(t.signal_id); });
    linked = linked.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
    $('mapTicketCount').textContent = linked.length + '건';
    if (!linked.length) tlk.appendChild(el('div', { class: 'empty', text: '좌표가 연결된 문의·제보가 없어요.' }));
    linked.forEach(function (t) {
      var s = activeSignalById(t.signal_id);
      var sel = State.selectedTicketNo === t.ticket_no || State.selectedSignalId === t.signal_id;
      tlk.appendChild(el('button', {
        class: 'map-ticket' + (sel ? ' sel' : ''), type: 'button',
        attrs: { 'aria-label': t.ticket_no + ' 위치로 이동 · ' + (s ? s.name : t.signal_id) },
        on: { click: function () { jumpToSignal(t.signal_id, t.ticket_no); } }
      }, [
        el('span', { class: 'type-pill ' + (TYPE_CLASS[t.ticket_type] || 'type-loc'), text: t.ticket_type }),
        el('span', { class: 'mt-desc', text: t.description }),
        el('span', { class: 'mt-sig', text: t.signal_id }),
        el('span', { class: 'mt-go', text: '이동' })
      ]));
    });
    updateMapModePill();
  }

  function updateMapModePill() {
    var pill = $('mapModePill'); if (!pill) return;
    if (MapView.mode === 'kakao') { pill.textContent = '카카오맵 연결됨'; pill.classList.add('kakao'); }
    else { pill.textContent = '오프라인 지도 · 카카오 키 대기'; pill.classList.remove('kakao'); }
  }

  /* ── 지도 뷰 (카카오맵 or 오프라인 폴백) ── */
  var KakaoSdk = { state: 'idle', callbacks: [] };
  function kakaoSdkReady() {
    return !!(window.kakao && window.kakao.maps && window.kakao.maps.Map && window.kakao.maps.LatLng);
  }
  function kakaoSdkFlush(ok) {
    KakaoSdk.state = 'done';
    var cbs = KakaoSdk.callbacks.slice(); KakaoSdk.callbacks = [];
    cbs.forEach(function (f) { try { f(ok); } catch (e) {} });
  }
  /* 카카오맵 JS SDK 를 세션당 한 번만 불러온다(관리자 지도·AI 미니 지도 공용).
     키 없음 · 오프라인 · 차단 · 오류면 cb(false) — 호출부는 오프라인 폴백을 유지한다. */
  function ensureKakaoSdk(cb) {
    if (kakaoSdkReady()) { if (cb) cb(true); return; }
    if (KakaoSdk.state === 'done') { if (cb) cb(false); return; }
    if (KakaoSdk.state === 'loading') { if (cb) KakaoSdk.callbacks.push(cb); return; }
    var key = metaContent('kakao-js-key');
    var validKey = !!(key && key.indexOf('__') < 0 && key.length >= 20);
    if (!validKey) { if (cb) cb(false); return; }
    KakaoSdk.state = 'loading';
    if (cb) KakaoSdk.callbacks.push(cb);
    var finished = false;
    function finish(ok) { if (finished) return; finished = true; kakaoSdkFlush(!!ok && kakaoSdkReady()); }
    try {
      var s = document.createElement('script');
      s.src = 'https://dapi.kakao.com/v2/maps/sdk.js?appkey=' + encodeURIComponent(key) + '&autoload=false';
      s.async = true;
      s.onload = function () {
        try {
          if (window.kakao && window.kakao.maps && window.kakao.maps.load) window.kakao.maps.load(function () { finish(true); });
          else finish(false);
        } catch (e) { finish(false); }
      };
      s.onerror = function () { finish(false); };
      document.head.appendChild(s);
      setTimeout(function () { finish(kakaoSdkReady()); }, 6000);
    } catch (e) { finish(false); }
  }
  function ensureMapInit() {
    if (MapView.inited) return;
    var container = $('adminMap'); if (!container) return;
    MapView.container = container;
    var key = metaContent('kakao-js-key');
    var validKey = !!(key && key.indexOf('__') < 0 && key.length >= 20);
    if (validKey) {
      if (kakaoSdkReady()) { MapView.inited = true; initKakaoMap(); return; }
      MapView.inited = true;
      initOfflineMap();
      loadKakaoSdk(key, function (ok) {
        if (!ok || State.mode === 'gate') return;
        try { destroyOfflineMap(); initKakaoMap(); MapView.relayoutAndRender(); renderMapPanel(); } catch (e) {}
      });
      return;
    }
    MapView.inited = true;
    initOfflineMap();
  }
  function loadKakaoSdk(key, cb) { ensureKakaoSdk(cb); }
  function initOfflineMap() {
    MapView.mode = 'offline';
    var c = MapView.container; if (!c) return;
    c.textContent = '';
    c.classList.remove('picking');
    c.classList.toggle('picking', MapView.picking);
    c.appendChild(el('div', { class: 'omap-bg', attrs: { 'aria-hidden': 'true' } }));
    MapView.domLayer = el('div', { class: 'omap-layer' });
    c.appendChild(MapView.domLayer);
    bindOfflineMapEvents(c);
    updateMapModePill();
    MapView.render();
  }
  function destroyOfflineMap() {
    var c = MapView.container; if (!c) return;
    unbindOfflineMapEvents();
    c.textContent = '';
    MapView.domLayer = null;
  }
  function initKakaoMap() {
    var km = window.kakao && window.kakao.maps;
    var c = MapView.container;
    if (!km || !c) { initOfflineMap(); return; }
    try {
      c.textContent = '';
      c.classList.remove('picking');
      c.classList.toggle('picking', MapView.picking);
      MapView.kakao = km;
      MapView.mode = 'kakao';
      var center = new km.LatLng(MapView.center.lat, MapView.center.lng);
      MapView.kMap = new km.Map(c, { center: center, level: 7 });
      try {
        km.event.addListener(MapView.kMap, 'click', function (mouseEvent) {
          var ll = mouseEvent && mouseEvent.latLng;
          if (ll && ll.getLat) handleMapClick(ll.getLat(), ll.getLng());
        });
      } catch (e) {}
      updateMapModePill();
      MapView.render();
    } catch (e) {
      MapView.mode = 'offline';
      MapView.kakao = null; MapView.kMap = null;
      initOfflineMap();
    }
  }
  function handleMapClick(lat, lng) {
    if (State.mode === 'gate') return;
    if (State.tab !== 'map') return;
    if (State.formMode !== 'add') return;
    if (!isFinite(lat) || !isFinite(lng)) return;
    lat = round5(lat); lng = round5(lng);
    State.pickPreview = { lat: lat, lng: lng };
    $('sfLat').value = lat; $('sfLng').value = lng;
    MapView.render();
    toast('지도에서 위치를 잡았어요 · 위도 ' + lat + ', 경도 ' + lng, 'info');
  }
  function buildMarkerNode(s, isSel, extraStyle) {
    var kids = [el('span', { class: 'omap-pin' }, [el('i')])];
    if (s.locked) kids.push(el('span', { class: 'omap-lock', attrs: { 'aria-hidden': 'true' }, html: IC.lockSm }));
    if (isSel) kids.push(el('span', { class: 'omap-label', text: s.name || s.id }));
    return el('button', {
      class: 'omap-marker t-' + typeShort(s.type) + (isSel ? ' sel' : ''), type: 'button',
      style: extraStyle, dataset: { sig: s.id },
      attrs: { 'aria-label': (s.name || s.id) + (s.locked ? ' · API 잠금' : '') + ' 마커', 'aria-pressed': isSel ? 'true' : 'false' },
      on: {
        click: function (ev) {
          ev.stopPropagation();
          if (MapView.justDragged) return;
          selectSignal(s.id, { pan: false });
        }
      }
    }, kids);
  }
  function renderOfflineMarkers() {
    var layer = MapView.domLayer; if (!layer) return;
    layer.textContent = '';
    var span = MapView.spans[MapView.zoomIdx];
    var c = MapView.center;
    activeSignals().forEach(function (s) {
      var x = 50 + (s.lng - c.lng) / span.lng * 100;
      var y = 50 - (s.lat - c.lat) / span.lat * 100;
      if (x < -8 || x > 108 || y < -8 || y > 108) return;
      layer.appendChild(buildMarkerNode(s, State.selectedSignalId === s.id, 'left:' + x.toFixed(2) + '%;top:' + y.toFixed(2) + '%'));
    });
    if (State.mapFocus) {
      var f = State.mapFocus;
      var fx = 50 + (f.lng - c.lng) / span.lng * 100;
      var fy = 50 - (f.lat - c.lat) / span.lat * 100;
      if (fx >= -8 && fx <= 108 && fy >= -8 && fy <= 108) {
        layer.appendChild(el('div', {
          class: 'omap-marker focus temp', style: 'left:' + fx.toFixed(2) + '%;top:' + fy.toFixed(2) + '%',
          dataset: { focus: f.id }, attrs: { 'aria-label': f.id + ' AI 위치 포커스' }
        }, [
          el('span', { class: 'omap-pin' }, [el('i')]),
          el('span', { class: 'omap-label', text: f.id })
        ]));
      }
    }
    if (State.formMode === 'add' && State.pickPreview) {
      var p = State.pickPreview;
      var px = 50 + (p.lng - c.lng) / span.lng * 100;
      var py = 50 - (p.lat - c.lat) / span.lat * 100;
      layer.appendChild(el('button', {
        class: 'omap-marker temp', type: 'button', attrs: { 'aria-label': '선택한 위치(임시)', tabindex: '-1' },
        style: 'left:' + px.toFixed(2) + '%;top:' + py.toFixed(2) + '%'
      }, [el('span', { class: 'omap-pin' }, [el('i')])]));
    }
  }
  function renderKakaoMarkers() {
    var km = MapView.kakao, kMap = MapView.kMap;
    if (!km || !kMap) return;
    MapView.kOverlays.forEach(function (o) { try { o.setMap(null); } catch (e) {} });
    MapView.kOverlays = [];
    activeSignals().forEach(function (s) {
      var isSel = State.selectedSignalId === s.id;
      var node = buildMarkerNode(s, isSel, 'position:static;transform:none');
      try {
        var ov = new km.CustomOverlay({
          map: kMap, position: new km.LatLng(s.lat, s.lng), content: node,
          xAnchor: 0.5, yAnchor: 1, clickable: true, zIndex: isSel ? 10 : 1
        });
        MapView.kOverlays.push(ov);
      } catch (e) {}
    });
    if (State.mapFocus) {
      var f = State.mapFocus;
      var fnode = el('div', { class: 'omap-marker focus temp', style: 'position:static;transform:none' }, [
        el('span', { class: 'omap-pin' }, [el('i')]),
        el('span', { class: 'omap-label', text: f.id })
      ]);
      try {
        MapView.kOverlays.push(new km.CustomOverlay({
          map: kMap, position: new km.LatLng(f.lat, f.lng), content: fnode,
          xAnchor: 0.5, yAnchor: 1, clickable: false, zIndex: 12
        }));
      } catch (e) {}
    }
    if (State.formMode === 'add' && State.pickPreview) {
      var p = State.pickPreview;
      var node2 = el('div', { class: 'omap-marker temp', style: 'position:static;transform:none' }, [el('span', { class: 'omap-pin' }, [el('i')])]);
      try {
        MapView.kOverlays.push(new km.CustomOverlay({ map: kMap, position: new km.LatLng(p.lat, p.lng), content: node2, xAnchor: 0.5, yAnchor: 1 }));
      } catch (e) {}
    }
  }
  MapView.render = function () {
    if (!MapView.inited) return;
    if (MapView.mode === 'kakao') renderKakaoMarkers(); else renderOfflineMarkers();
  };
  /* 패널이 보이게 된 뒤 카카오 지도 크기를 다시 재고 마커를 그린다(숨어 있는 동안 만든 지도는 크기가 0이라 마커가 붙지 않음). */
  MapView.relayoutAndRender = function () {
    if (MapView.mode === 'kakao' && MapView.kMap && MapView.kMap.relayout) { try { MapView.kMap.relayout(); } catch (e) {} }
    MapView.render();
  };
  MapView.setCenter = function (lat, lng) {
    MapView.center = { lat: lat, lng: lng };
    if (MapView.mode === 'kakao' && MapView.kakao && MapView.kMap) {
      try { MapView.kMap.setCenter(new MapView.kakao.LatLng(lat, lng)); } catch (e) {}
    } else MapView.render();
  };
  MapView.zoom = function (delta) {
    if (MapView.mode === 'kakao' && MapView.kMap) {
      try {
        var lv = MapView.kMap.getLevel();
        MapView.kMap.setLevel(Math.min(14, Math.max(1, lv - delta)));
      } catch (e) {}
    } else {
      MapView.zoomIdx = Math.min(MapView.spans.length - 1, Math.max(0, MapView.zoomIdx + delta));
      MapView.render();
    }
  };
  MapView.ensureVisible = function (lat, lng) {
    if (MapView.mode === 'kakao') return;
    var span = MapView.spans[MapView.zoomIdx];
    var dLat = Math.abs(lat - MapView.center.lat), dLng = Math.abs(lng - MapView.center.lng);
    if (dLat > span.lat * 0.45 || dLng > span.lng * 0.45) MapView.zoomIdx = Math.min(MapView.zoomIdx, 2);
  };

  /* 오프라인 지도 이벤트(드래그 이동 · 클릭 좌표) */
  function onMapPointerDown(e) {
    if (e.button != null && e.button !== 0) return;
    if (e.target && e.target.closest && e.target.closest('.omap-marker')) return;
    if (e.target && e.target.closest && e.target.closest('.map-ctrl')) return;
    MapView.dragging = false;
    MapView.justDragged = false;
    MapView.dragStart = {
      x: e.clientX, y: e.clientY,
      center: { lat: MapView.center.lat, lng: MapView.center.lng },
      moved: false
    };
    window.addEventListener('pointermove', onMapPointerMove);
    window.addEventListener('pointerup', onMapPointerUp);
  }
  function onMapPointerMove(e) {
    var ds = MapView.dragStart; if (!ds) return;
    var dx = e.clientX - ds.x, dy = e.clientY - ds.y;
    if (!ds.moved && Math.sqrt(dx * dx + dy * dy) < 5) return;
    ds.moved = true;
    MapView.dragging = true;
    if (MapView.container) MapView.container.classList.add('dragging');
    var rect = MapView.container.getBoundingClientRect();
    var span = MapView.spans[MapView.zoomIdx];
    var lng = ds.center.lng - dx / Math.max(1, rect.width) * span.lng;
    var lat = ds.center.lat + dy / Math.max(1, rect.height) * span.lat;
    MapView.center = { lat: round5(lat), lng: round5(lng) };
    MapView.render();
  }
  function onMapPointerUp(e) {
    window.removeEventListener('pointermove', onMapPointerMove);
    window.removeEventListener('pointerup', onMapPointerUp);
    var ds = MapView.dragStart; MapView.dragStart = null;
    if (MapView.container) MapView.container.classList.remove('dragging');
    if (ds && ds.moved) {
      MapView.justDragged = true;
      setTimeout(function () { MapView.justDragged = false; }, 60);
      return;
    }
    // 짧은 클릭 → 지도 좌표 계산
    if (!MapView.container) return;
    var rect = MapView.container.getBoundingClientRect();
    var fx = (e.clientX - rect.left) / Math.max(1, rect.width);
    var fy = (e.clientY - rect.top) / Math.max(1, rect.height);
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return;
    var span = MapView.spans[MapView.zoomIdx];
    var lat = MapView.center.lat + (0.5 - fy) * span.lat;
    var lng = MapView.center.lng + (fx - 0.5) * span.lng;
    handleMapClick(lat, lng);
  }
  function bindOfflineMapEvents(c) { c.addEventListener('pointerdown', onMapPointerDown); }
  function unbindOfflineMapEvents() {
    if (MapView.container) MapView.container.removeEventListener('pointerdown', onMapPointerDown);
    window.removeEventListener('pointermove', onMapPointerMove);
    window.removeEventListener('pointerup', onMapPointerUp);
  }

  /* ══════════════════════════ 작업 도우미 AI (무료 · 로컬) ══════════════════════════ */
  function aiContextText() {
    var s = summaryData();
    return (State.mode === 'demo' ? '데모 데이터' : '실데이터 · Realtime') +
      ' · 문의 ' + State.tickets.length + '(미처리 ' + s.pendingTickets + ') · 댓글 ' + State.comments.length + '(검토 대기 ' + s.cPending + ') · 보정 ' + State.edits.length + '(이상값 ' + s.anomaly + ') · 작업 신호 ' + activeSignals().length + '개' + (deletedSignals().length ? '(삭제됨 ' + deletedSignals().length + ')' : '') + ' · 되돌리기 ' + State.undoStack.length + '단계';
  }
  function updateAI() {
    var ctx = $('aiCtx'); if (ctx) ctx.textContent = '컨텍스트 · ' + aiContextText();
  }
  function pendingTicketsSorted() {
    return State.tickets.filter(function (t) { return t.status === 'open' || t.status === 'in_review'; }).sort(function (a, b) {
      var ra = a.status === 'open' ? 0 : 1, rb = b.status === 'open' ? 0 : 1;
      return ra - rb || (new Date(a.created_at) - new Date(b.created_at));
    });
  }
  /* 작업 도우미 AI 답변용 안전 마크다운 렌더러.
     · 지원: **굵게** · `인라인 코드` · 줄머리 * 또는 - 불릿 · 개행(빈 줄 단락 구분)
     · DOM 노드(textContent)로만 조립하고 HTML 문자열 주입을 쓰지 않는다. HTML 태그는 글자 그대로 표시된다. */
  function renderAIMarkdown(text) {
    var frag = document.createDocumentFragment();
    var src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (!src.trim()) return frag;
    function inline(target, str) {
      var i = 0, buf = '';
      function flush() { if (buf) { target.appendChild(document.createTextNode(buf)); buf = ''; } }
      while (i < str.length) {
        if (str.substr(i, 2) === '**') {
          var bend = str.indexOf('**', i + 2);
          if (bend > i + 2) { flush(); target.appendChild(el('strong', { text: str.slice(i + 2, bend) })); i = bend + 2; continue; }
        }
        if (str.charAt(i) === '`') {
          var cend = str.indexOf('`', i + 1);
          if (cend > i + 1) { flush(); target.appendChild(el('code', { text: str.slice(i + 1, cend) })); i = cend + 1; continue; }
        }
        /* https:// URL 은 새 탭 안전 링크로 바꾼다. javascript: 등 다른 스킴·HTML 태그는 글자 그대로 둔다. */
        if (str.substr(i, 8) === 'https://') {
          var um = str.slice(i).match(/^https:\/\/[^\s<>"'`)\]]+/);
          if (um) {
            var url = um[0];
            while (/[.,;:]$/.test(url)) url = url.slice(0, -1);
            if (url.length > 8) {
              flush();
              target.appendChild(el('a', { class: 'ai-link', text: url, attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' } }));
              i += url.length;
              continue;
            }
          }
        }
        buf += str.charAt(i); i++;
      }
      flush();
    }
    var lines = src.split('\n');
    var list = null;
    function closeList() { if (list) { frag.appendChild(list); list = null; } }
    lines.forEach(function (line) {
      var t = line.replace(/\s+$/, '');
      var bm = t.match(/^\s*(?:[*\-•])\s+(.*)$/);
      if (bm) {
        if (!list) list = el('ul', { class: 'ai-md-list' });
        var li = el('li');
        inline(li, bm[1]);
        list.appendChild(li);
        return;
      }
      if (!t.trim()) { closeList(); return; }
      closeList();
      var para = el('p', { class: 'ai-md-p' });
      inline(para, t.replace(/^\s+/, ''));
      frag.appendChild(para);
    });
    closeList();
    return frag;
  }
  function addAIMessage(role, content) {
    var box = $('aiMsgs'); if (!box) return;
    var wrap = el('div', { class: 'ai-msg ' + role });
    var bubble;
    if (role === 'bot') bubble = (content && content.nodeType === 1) ? content : el('div', { class: 'ai-bubble', text: String(content) });
    else bubble = el('div', { class: 'ai-bubble', text: String(content) });
    if (role === 'bot' && bubble.className.indexOf('ai-bubble') < 0) bubble.className = 'ai-bubble';
    wrap.appendChild(bubble);
    wrap.appendChild(el('span', { class: 'ai-time', text: fmtClock() }));
    /* 후속 질문(「지금 이 신호는 보행자 신호등이야?」)에서 직전 메시지의 신호 ID를 찾을 수 있게 텍스트도 보관 */
    try {
      if (!Array.isArray(State.aiMessages)) State.aiMessages = [];
      State.aiMessages.push({ role: role, text: truncate(String(bubble.textContent || '').replace(/\s+/g, ' ').trim(), 1200) });
      while (State.aiMessages.length > 40) State.aiMessages.shift();
    } catch (e) {}
    box.appendChild(wrap);
    while (box.children.length > 40) { aiMiniMapCleanupNode(box.firstChild); box.removeChild(box.firstChild); }
    box.scrollTop = box.scrollHeight;
  }
  /* ── AI 답변 후처리: 상황에 맞는 "확인 후 실행" 액션 버튼 자동 제안 ──
     · 답변 글·질문에서 맥락(API 상태 · KR- 문의 · 댓글 검토 대기 · 답장/초안)을 읽어
       실제 존재하는 탭 · 기존 관리자 함수에만 연결합니다.
     · 쓰기 액션은 confirm:true 로 표시하고, 클릭 시 확인 모달을 거쳐야만 실행됩니다. */
  function isSolveRequest(q) {
    return /(해결해|해결\s*좀|직접\s*(?:해|처리|실행|고쳐|바꿔|보내)|(?:너가|네가|알아서)\s*(?:해|처리|고쳐|바꿔|해결|보내)|(?:처리|복구|변경|전송|보내|바꿔)\s*해?\s*줘|해\s*버려)/.test(String(q || ''));
  }
  function isAIRefusalAnswer(txt) {
    return /(읽기\s*전용|조언만\s*(?:할|드릴)|직접\s*(?:실행|복구|수정|변경|처리)?\s*할\s*수\s*없|직접\s*(?:못|할\s*수\s*없)|실행할\s*수\s*없|변경할\s*수\s*없|수정할\s*수\s*없|제가\s*(?:직접\s*)?(?:할|처리할)\s*수\s*없)/.test(String(txt || ''));
  }
  function aiTicketStatusActions(t) {
    var arr = [];
    if (!t) return arr;
    if (t.status === 'open') {
      arr.push({ label: '처리 중으로 변경', act: 'ticketStatus:' + t.ticket_no + ':in_review', confirm: true, kind: 'exec', title: t.ticket_no + ' 상태를 [처리 중]으로 바꿔요 · 누르면 확인 모달이 뜨고 [확인 후 실행]을 눌러야 반영돼요' });
    }
    if (t.status !== 'resolved' && t.status !== 'closed') {
      arr.push({ label: '완료 처리', act: 'ticketStatus:' + t.ticket_no + ':resolved', confirm: true, kind: 'exec', title: t.ticket_no + ' 상태를 [완료]로 바꿔요 · 누르면 확인 모달이 뜨고 [확인 후 실행]을 눌러야 반영돼요' });
    }
    return arr;
  }
  function aiCommentModActions(c) {
    var arr = [];
    if (!c) return arr;
    if (c.moderation_status === 'hidden_pending_review') {
      arr.push({ label: '공개 복구', act: 'commentMod:' + c.comment_id + ':restore', confirm: true, kind: 'exec', title: '댓글 #' + c.comment_id + ' 공개 복구 · 확인 후 실행' });
      arr.push({ label: '숨김 유지', act: 'commentMod:' + c.comment_id + ':remove', confirm: true, kind: 'exec', title: '댓글 #' + c.comment_id + ' 숨김 유지 · 확인 후 실행' });
    } else if (c.moderation_status === 'visible') {
      arr.push({ label: '숨김 처리', act: 'commentMod:' + c.comment_id + ':hide', confirm: true, kind: 'exec', title: '댓글 #' + c.comment_id + ' 검토 대기로 숨김 · 확인 후 실행' });
    } else if (c.moderation_status === 'removed') {
      arr.push({ label: '공개 복구', act: 'commentMod:' + c.comment_id + ':restore', confirm: true, kind: 'exec', title: '댓글 #' + c.comment_id + ' 공개 복구 · 확인 후 실행' });
    }
    return arr;
  }
  function findAITicketMention(src) {
    var ids = String(src || '').match(/KR-\d{8}-[A-Z0-9]{3,6}/g) || [];
    for (var i = 0; i < ids.length; i++) {
      var t = State.tickets.find(function (x) { return x.ticket_no === ids[i]; });
      if (t) return t;
    }
    return null;
  }
  function findAICommentMention(src) {
    var m = String(src || '').match(/(?:댓글\s*#?|comment[_\s]?(?:id)?\s*[:=#]?\s*|#)(\d{2,})/);
    if (!m) return null;
    return State.comments.find(function (c) { return String(c.comment_id) === m[1]; }) || null;
  }
  function suggestAIActions(text, question, solve) {
    if (isTrustRuleQuestion(question)) return buildTrustResponse(question).actions.slice();
    var src = String(text || '') + '\n' + String(question || '');
    var out = [], seen = {};
    function add(a) {
      if (!a || !a.act) return;
      if (seen[a.act] || seen['L:' + a.label]) return;
      seen[a.act] = 1; seen['L:' + a.label] = 1; out.push(a);
    }
    var pending = pendingTicketsSorted();
    var pendComments = State.comments.filter(function (c) { return c.moderation_status === 'hidden_pending_review'; });
    var mentionTicket = findAITicketMention(src);
    var mentionComment = findAICommentMention(src);
    if (solve) {
      /* "너가 해결해봐" — 지금 상태에서 바로 실행할 수 있는 쓰기 버튼을 우선 제안 */
      var sc = mentionComment || pendComments[0] || null;
      if (sc) aiCommentModActions(sc).forEach(add);
      var st = mentionTicket || pending[0] || null;
      if (st) {
        var stActs = aiTicketStatusActions(st);
        if (stActs.length) add(stActs[0]);
        add({ label: '문의·제보 탭 열기', act: 'goto:tickets', kind: 'go' });
      }
      if (out.length < AI_ACTIONS_MAX) add({ label: 'API 상태 다시 체크', act: 'apiRecheck', kind: 'run' });
      if (out.length < AI_ACTIONS_MAX && sc) add({ label: '댓글·신고 탭 열기', act: 'goto:comments', kind: 'go' });
      if (!out.length) { add({ label: '문의·제보 탭 열기', act: 'goto:tickets', kind: 'go' }); add({ label: 'API 상태 다시 체크', act: 'apiRecheck', kind: 'run' }); }
      return out.slice(0, AI_ACTIONS_MAX);
    }
    var apiCue = /(API|api|Worker|워커|헬스|health|연동\s*(?:지연|오류|상태|문제)|실시간\s*공공|HTTP\s*[45]\d\d|503|502|타임아웃|timeout)/.test(src);
    var commentCue = /(댓글|신고|검토\s*대기|숨김|공개\s*복구|악용|스팸)/.test(src) || !!mentionComment;
    var ticketCue = /(문의|제보|티켓|접수|미처리|KR-\d)/.test(src) || !!mentionTicket;
    var replyCue = /(답장|답변|초안|회신)/.test(src);
    if (replyCue) {
      var draftNo = AI.lastDraftTicket || '';
      var dt = (draftNo && State.tickets.find(function (x) { return x.ticket_no === draftNo; })) || mentionTicket || pending[0] || null;
      if (dt) add({ label: '답장 초안 그대로 보내기', act: 'sendDraft:' + dt.ticket_no, confirm: true, kind: 'exec', title: dt.ticket_no + ' 문의에 운영팀 답장 저장 · 확인 후 실행' });
    }
    if (apiCue) {
      add({ label: 'API 상태 다시 체크', act: 'apiRecheck', kind: 'run' });
      add({ label: '통계·잠금 탭 열기', act: 'goto:stats', kind: 'go' });
    }
    if (commentCue) {
      add({ label: '댓글·신고 탭 열기', act: 'goto:comments', kind: 'go' });
      var tc = mentionComment || pendComments[0] || null;
      if (tc) aiCommentModActions(tc).forEach(add);
    }
    if (ticketCue) {
      add({ label: '문의·제보 탭 열기', act: 'goto:tickets', kind: 'go' });
      if (mentionTicket) aiTicketStatusActions(mentionTicket).forEach(add);
    }
    return out.slice(0, 8);
  }
  function aiAnswerTextOf(spec) {
    var parts = [];
    if (spec.lead) parts.push(String(spec.lead));
    if (spec.draft) parts.push(String(spec.draft));
    (spec.lines || []).forEach(function (l) { if (l && l.text) parts.push(String(l.text)); });
    (spec.locations || []).forEach(function (x) { if (x) parts.push(String(x.id || '') + ' ' + String(x.location || '')); });
    return parts.join('\n');
  }
  function applyAIActionPostProcess(spec) {
    var q = spec.question != null ? String(spec.question) : String(AI.lastQuestion || '');
    if (isTrustRuleQuestion(q)) {
      /* 회원 신뢰 등급 질문·변경 요청 — Workers AI 답변이 아니라 실제 콘솔 기능 기준으로 다시 씁니다. */
      var trSpec = buildTrustResponse(q);
      spec.lead = trSpec.lead;
      spec.lines = [];
      spec.draft = '';
      spec.actions = trSpec.actions.slice();
      spec.skipAutoActions = true;
      return spec;
    }
    if (spec.draftTicket) AI.lastDraftTicket = String(spec.draftTicket);
    var text = aiAnswerTextOf(spec);
    var solve = isSolveRequest(q);
    var refusal = isAIRefusalAnswer(spec.lead || '');
    var auto = suggestAIActions(text, q, solve || refusal);
    var cur = Array.isArray(spec.actions) ? spec.actions.slice() : [];
    for (var i = 0; i < auto.length && cur.length < AI_ACTIONS_MAX; i++) {
      var a = auto[i];
      if (!cur.some(function (x) { return x && (x.act === a.act || x.label === a.label); })) cur.push(a);
    }
    if (cur.length) spec.actions = cur.slice(0, AI_ACTIONS_MAX);
    if ((solve || refusal) && auto.length && spec.lead && String(spec.lead).indexOf(AI_EXEC_NOTE) < 0) {
      spec.lead = String(spec.lead).replace(/\s+$/, '') + '\n\n' + AI_EXEC_NOTE;
    }
    return spec;
  }
  function pushAIBot(spec) {
    spec = spec || {};
    if (!spec.skipAutoActions) applyAIActionPostProcess(spec);
    var bubble = el('div', { class: 'ai-bubble' + (spec.badge === null ? '' : ' has-badge') });
    var locInsts = [];
    /* 답변 배지: Workers AI(진짜 AI) vs 오프라인 규칙 폴백(로컬 규칙) vs 연결 대기 안내 */
    var badgeText = spec.badge === undefined ? AI_BADGE_LOCAL : spec.badge;
    if (badgeText) bubble.appendChild(el('span', { class: 'ai-badge' + (spec.badgeKind ? ' ' + spec.badgeKind : ''), text: badgeText }));
    if (spec.lead) {
      var leadWrap = el('div', { class: 'ai-lead ai-md' });
      leadWrap.appendChild(renderAIMarkdown(spec.lead));
      bubble.appendChild(leadWrap);
    }
    /* 답변 텍스트 바로 아래에 신호 위치 미니 지도 카드(최대 3장) */
    if (spec.locations && spec.locations.length) {
      var locWrap = el('div', { class: 'ai-locs' });
      spec.locations.slice(0, AI_MAP_CARDS_MAX).forEach(function (x) {
        if (!aiValidCoords(x)) return;
        var built = buildAILocationCard(x);
        locWrap.appendChild(built.card);
        locInsts.push(built.inst);
      });
      if (locWrap.children.length) bubble.appendChild(locWrap);
    }
    if (spec.lines && spec.lines.length) {
      var lines = el('div', { class: 'ai-lines' });
      spec.lines.forEach(function (ln) {
        lines.appendChild(el('div', { class: 'ai-line' }, [
          el('i', { class: 'pdot p-' + (ln.dot || 'blue') }),
          el('span', { class: 'ltext', text: ln.text })
        ]));
      });
      bubble.appendChild(lines);
    }
    if (spec.draft) bubble.appendChild(el('div', { class: 'ai-draft', text: spec.draft }));
    if (spec.actions && spec.actions.length) {
      var acts = el('div', { class: 'ai-actions' });
      spec.actions.forEach(function (a) {
        var cls = 'ai-act' + (a.gray ? ' gray' : '') + (a.kind === 'exec' ? ' exec' : a.kind === 'run' ? ' run' : a.kind === 'go' ? ' go' : '');
        acts.appendChild(el('button', {
          class: cls, type: 'button', text: a.label,
          attrs: a.title ? { title: a.title } : (a.confirm ? { title: '확인 모달에서 [확인 후 실행]을 눌러야 반영돼요' } : null),
          on: { click: function () { runAIAction(a.act); } }
        }));
      });
      bubble.appendChild(acts);
    }
    addAIMessage('bot', bubble);
    locInsts.forEach(function (inst) { aiMiniMapActivate(inst); });
  }
  function buildAIGreeting() {
    return {
      badge: null,
      lead: '안녕하세요! 관리자 작업 도우미 초록이예요. 로그인 상태에서 질문하면 Cloudflare Workers AI(무료 · 추가 키 0개)가 지금 대시보드 데이터를 참고해 간결하게 답하고, 연결 전이거나 문제가 있으면 이 화면 안에서 계산하는 로컬 규칙 도우미가 대신 답해요. 어떤 상태도 직접 바꾸지 않아요.',
      lines: [
        { dot: 'green', text: '지금 컨텍스트: ' + aiContextText() }
      ],
      actions: [{ label: '미처리 요약', act: 'summary' }, { label: '이상값 점검', act: 'anomaly' }, { label: '답변 초안', act: 'draft' }]
    };
  }
  /* AI 컨텍스트: 현재 대시보드 요약 수치·문의/신고 제목·API 상태 JSON (최대 6,000자) */
  function aiApiSummary() {
    var out = {};
    ['health', 'ulsan', 'seoul'].forEach(function (k) {
      var r = State.api && State.api.data ? State.api.data[k] : null;
      if (!r) { out[k] = null; return; }
      var j = r.json || {};
      var row = { http: r.status || 0, ok: !!(r.ok && j.ok !== false), ms: r.ms != null ? r.ms : null, at: r.at || null };
      if (k === 'health') { row.ulsanKey = !!j.ulsanKeyConfigured; row.seoulKey = !!j.seoulKeyConfigured; row.aiConfigured = j.aiConfigured === true; }
      if (k === 'ulsan') { row.count = j.count != null ? j.count : null; row.activeCount = j.activeCount != null ? j.activeCount : null; row.stale = j.stale === true; row.ageMs = j.ageMs != null ? j.ageMs : null; }
      if (k === 'seoul') { row.itstId = j.itstId || API_SEOUL_ITST; row.stale = j.stale === true; row.ageMs = j.ageMs != null ? j.ageMs : null; }
      out[k] = row;
    });
    return out;
  }
  /* ── 신호 ID → 지역·좌표 온디맨드 조회 (공개 샤드 JSON · 세션 내 캐시) ──
     · 질문에 신호 ID(sg-·cw-·osm-·tgis-·api-seoul-·api-ulsan-·레거시 c-/s-/o-)가
       등장할 때만 공개 샤드(kr-signal/data/...)를 받아 해당 행을 찾는다.
     · 공개 샤드 경로: jsDelivr → raw.githubusercontent → GitHub Pages 순서로 시도.
       (GitHub Pages 의 kr-signal 사이트는 번들 data.json 만 올라가 shards/*.json 은 404) */
  var SIGNAL_SHARE_URL = 'https://homy-ppd.github.io/kr-signal/?signal=';
  var SIGNAL_SHARD_BASES = [
    'https://cdn.jsdelivr.net/gh/homy-ppd/kr-signal@main/data/',
    'https://raw.githubusercontent.com/homy-ppd/kr-signal/main/data/',
    'https://homy-ppd.github.io/kr-signal/data/'
  ];
  var SIGNAL_SHARD_CACHE = {};
  /* 관리자 콘솔 실제 탭(화면에 보이는 이름) — AI 가 없는 탭(예: 「신호 검색」)을 지어내지 않도록 컨텍스트에 싣는다. */
  var AI_TAB_LABELS = ['문의·제보', '댓글·신고', '최근 보정', '지도·신호', '통계·잠금', '회원', '운영진', '주요 지역'];
  var AI_TABS_NOTE = '관리자 콘솔의 실제 탭은 availableTabs 8개뿐입니다. availableTabs 에 없는 탭 이름(예: 신호 검색)을 절대 지어내지 마세요. 신호 유형(보행/차량)·출처·좌표는 signalLookup 필드로 답하세요.';
  /* 탭별 실제 가능/불가능 기능 목록 — Worker AI 컨텍스트에 그대로 들어가 없는 기능(회원 승인 등) 환각을 막는다. */
  var AI_TAB_CAPABILITIES = {
    '문의·제보': '문의 목록 · 유형/상태 필터 · 운영팀 답장 작성/수정 · 답장+완료 처리 · 상태 변경(접수/처리 중/완료/종료) · 신호 위치 보기',
    '댓글·신고': '검토 대기 댓글 목록 · 신고 사유 확인 · 공개 복구 · 숨김 유지 · 검토 대기로 숨김',
    '최근 보정': '보정 내역 확인 · 이상값 점검(범위 밖 경고) · 신뢰도(확인 수) 표시 · 작성자 신뢰 배지(✓ 신뢰/주의) · 보정 삭제(원본 기본값 복원 · 감사 로그)',
    '지도·신호': '신호등 추가/수정/소프트 삭제/복구 · 되돌리기 · 변경 이력(감사 로그) · 공유 보정 삭제',
    '통계·잠금': '시도별 커버리지 · 잠금 접두사/ID 현황 (읽기 전용)',
    '회원': '회원 목록·이메일·닉네임·활동 내역 열람 및 최고관리자의 신뢰 등급(일반/신뢰/주의) 변경 가능' + ' · 운영 권한(일반/부관리자/최고관리자) 변경 가능(최고관리자 격상·강등은 메인 책임자만 · 메인 책임자 보호)',
    '운영진': '부관리자 이메일 초대 · 대기 초대 삭제 · 부관리자 해제 · 최고관리자 격상 · 최고관리자 부관리자 변경/권한 해제 (최고관리자 전용 · 격상·강등은 메인 책임자만 · 메인 책임자 계정 보호)',
    '주요 지역': '상단 지역 칩 · 전국 현황 주요 지역 순서 편집/저장'
  };
  var AI_CAPS_NOTE = 'tabCapabilities 는 관리자 콘솔의 실제 기능 전부입니다. 여기에 없는 기능(예: 회원 승인, 회원 수정 이력 설정, 신호 검색 탭)은 존재하지 않으므로 절대 안내하거나 지어내지 마세요. 최고관리자는 [회원] 탭의 회원 상세에서 신뢰 등급(일반/신뢰/주의)을 변경할 수 있고, 운영 권한(일반/부관리자/최고관리자)도 변경할 수 있습니다. 다만 최고관리자 격상·강등은 메인 책임자(is_owner)만 가능하고 메인 책임자 계정은 보호됩니다. AI는 [신뢰 회원으로 변경] 확인 버튼으로 제안만 합니다(클릭·모달 확인 후 admin_set_trust_level RPC).';
  /* ── 회원 신뢰 등급 질문·변경 요청 (데모·실서버 공통) ──
     · "OO 신뢰 가능으로 바꿔" / "OO 신뢰 회원으로 올려줘" → 해당 닉네임 회원을 찾아
       [신뢰 회원으로 변경](확인 모달 → admin_set_trust_level RPC) · [회원 탭 열기] 버튼을 제안합니다.
     · 못 찾으면 [회원 탭 열기] 안내만. AI 가 직접 RPC 를 부르지는 않습니다. */
  function isTrustRuleQuestion(q) {
    return /(신뢰\s*(?:가능|회원|등급|도)|회원.{0,12}(?:신뢰|등급|승인)|수정\s*사항.{0,12}(?:신뢰|등급|승인)|등급\s*(?:을|를)?\s*(?:바꿔|변경|올려|설정)|(?:회원|수정).{0,10}승인|신뢰\s*(?:로|으로)?\s*(?:올려|바꿔|변경|승급)|주의\s*(?:로|으로)\s*(?:바꿔|변경|내려|내림|강등|해))/.test(String(q || ''));
  }
  function isTrustChangeRequest(q) {
    var s = String(q || '');
    if (!isTrustRuleQuestion(s)) return false;
    return /(?:바꿔|올려|내려|승급|강등|설정해|변경해|해\s*줘|해줘|해\s*버려|(?:으로|로)\s*(?:바꿔|변경|올려|해))/.test(s);
  }
  function parseTrustTargetLevel(q) {
    var s = String(q || '');
    if (/주의/.test(s)) return 'caution';
    if (/일반\s*(?:으로|로)?\s*(?:바꿔|변경|내려|돌려|해)/.test(s)) return 'normal';
    return 'trusted';
  }
  function trustQueryCandidate(q) {
    var s = String(q || '');
    var cut = s.search(/(?:수정\s*사항|신뢰\s*(?:회원|가능|등급|도)|회원|등급|승급|주의|일반)/);
    var head = cut > 0 ? s.slice(0, cut) : s;
    head = head.replace(/["'`“”‘’<>()\[\]]/g, ' ').replace(/(?:님|을|를|이|가|은|는|도|좀|에게|한테)\s*$/g, '').trim();
    var parts = head.split(/\s+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }
  function findTrustTargetUser(q) {
    var s = String(q || '').toLowerCase();
    var list = (State.users && State.users.list) || [];
    var best = null, bestLen = 0;
    list.forEach(function (u) {
      var nick = String(u.nickname || '').trim().toLowerCase();
      if (nick.length >= 2 && s.indexOf(nick) >= 0 && nick.length > bestLen) { best = u; bestLen = nick.length; }
      var em = String(u.email || '').trim().toLowerCase();
      if (em.length >= 3 && s.indexOf(em) >= 0 && em.length > bestLen) { best = u; bestLen = em.length; }
    });
    return best;
  }
  function buildTrustResponse(q) {
    var s = String(q || '');
    if (!isTrustChangeRequest(s)) {
      return {
        lead: '최고관리자(admin)는 [회원] 탭의 회원 상세에서 신뢰 등급을 바꿀 수 있어요 — 일반 / ✓ 신뢰 회원 / 주의.\n'
          + '· 승급 후보 = 아직 일반 등급이면서 보정 ' + TRUST_PROMOTE_EDITS + '건 이상 또는 다른 회원 추천 ' + TRUST_PROMOTE_ENDORSEMENTS + '명 이상인 회원\n'
          + '· 등급을 바꾸면 [최근 보정] 카드의 작성자 옆에 ✓ 신뢰 / 주의 배지가 바로 표시돼요.\n'
          + '예: "유성구러버 신뢰 회원으로 올려줘"',
        skipAutoActions: true,
        actions: [{ label: '회원 탭 열기', act: 'goto:users', kind: 'go', title: '회원 탭 — 신뢰 등급 변경·승급 후보 확인' }]
      };
    }
    var lv = parseTrustTargetLevel(s);
    var actionLabel = lv === 'caution' ? '주의로 변경' : lv === 'normal' ? '일반으로 변경' : '신뢰 회원으로 변경';
    if (!canEditTrust()) {
      return {
        lead: '신뢰 등급 변경은 최고관리자(admin)만 할 수 있어요. 지금은 ' + (ROLE_LABEL[State.role] || State.role || '관리자') + ' 권한이에요.',
        skipAutoActions: true,
        actions: [{ label: '회원 탭 열기', act: 'goto:users', kind: 'go' }]
      };
    }
    var target = findTrustTargetUser(s);
    if (!target) {
      var cand = trustQueryCandidate(s);
      var lead;
      if (cand && cand.length >= 2 && !/(신뢰|가능|회원|등급|올려|바꿔|해줘|해|줘|좀|으로|로|수정사항|수정)/.test(cand)) {
        lead = '「' + cand + '」 닉네임과 일치하는 회원을 찾지 못했어요.\n[회원 탭 열기]에서 닉네임·이메일로 검색해 등급을 바꿀 수 있어요.';
      } else {
        lead = '어느 회원을 바꿀지 닉네임을 함께 알려 주세요 · 예: "유성구러버 신뢰 회원으로 올려줘"\n[회원 탭 열기]에서 직접 고를 수도 있어요.';
      }
      return { lead: lead, skipAutoActions: true, actions: [{ label: '회원 탭 열기', act: 'goto:users', kind: 'go' }] };
    }
    var prev = normalizeTrustLevel(target.trust_level);
    if (prev === lv) {
      return {
        lead: '「' + (target.nickname || '회원') + '」 회원은 이미 [' + trustLabel(lv) + '] 등급이에요. 다른 등급으로 바꾸려면 [회원 탭 열기]에서 회원 상세를 열어 주세요.',
        skipAutoActions: true,
        actions: [{ label: '회원 탭 열기', act: 'goto:users', kind: 'go' }]
      };
    }
    return {
      lead: '「' + (target.nickname || '회원') + '」 회원을 [' + trustLabel(prev) + '] → [' + trustLabel(lv) + '](으)로 바꿀 수 있어요.\n'
        + '아래 [' + actionLabel + '] 버튼을 누르면 확인 모달이 뜨고, [확인 후 실행]을 눌러야 저장돼요 (admin_set_trust_level).',
      skipAutoActions: true,
      actions: [
        { label: actionLabel, act: 'trustLevel:' + target.user_id + ':' + lv, confirm: true, kind: 'exec', title: '「' + (target.nickname || '회원') + '」 신뢰 등급을 [' + trustLabel(prev) + '] → [' + trustLabel(lv) + '](으)로 변경 · 확인 후 실행' },
        { label: '회원 탭 열기', act: 'goto:users', kind: 'go' }
      ]
    };
  }
  var SIGNAL_LOOKUP_NOTE = '질문(또는 직전 대화의 「이 신호」·「그거」)에 나온 신호 ID를 초록불 지도 공개 데이터에서 조회한 결과입니다. signalLookup[i]의 found=true 항목은 id·kind·source·signalTypeLabel·hasPedSignal·pedSignalLabel·hasVehicleSignal·isVehicleOnly·vehicleSignalCount·pedestrianSignalCount·features·officialTime·greenSec·redSec·coordNote·location·shareUrl·baseDate 를 그대로 근거로 답하세요. 「보행자 신호등이야, 아님 자동차 신호등이야?」 질문은 signalTypeLabel·hasPedSignal·isVehicleOnly 로 바로 답하세요(isVehicleOnly=true 면 차량 신호등 전용, hasPedSignal=true·pedSignalLabel=있음 이면 보행신호등이 포함된 지점). 출처·좌표 오차 질문은 source·coordNote 로 답하세요(표준데이터는 지번 주소 기준이라 건물 쪽으로 오차 가능, OSM·T-GIS 는 실제 도로·신호등 노드 좌표). found=false 이면 그 사유만 솔직히 말하고 위치·유형을 추측하지 마세요. availableTabs 에 없는 탭(특히 「신호 검색」)이나 없는 버튼을 안내하지 말고, 신호 유형·출처·좌표는 이미 signalLookup 에 있으니 「다른 탭에서 확인하세요」라고 안내하지 마세요.';
  /* 신호 행 디코더가 쓰는 출처·좌표 정확도 문구 (초록불 지도 앱 parseShard·전국 데이터 빌드 기준) */
  var SIGNAL_SRC = {
    sg: '전국신호등표준데이터(행안부 15028198 · 지자체 제출 · 지번 기준이라 실제 위치와 오차 있을 수 있음)',
    cw: '전국횡단보도표준데이터(행안부 15028201 · 지자체 제출 · 지번 기준이라 실제 위치와 오차 있을 수 있음)',
    tgis: '서울특별시 T-GIS 신호등 위치정보(15113147 · 공공누리 제1유형)',
    osmSg: 'OpenStreetMap(© OpenStreetMap contributors · ODbL · highway=traffic_signals · 기여자 태그 기준)',
    osmCw: 'OpenStreetMap(© OpenStreetMap contributors · ODbL · highway=crossing · 기여자 태그 기준)',
    ecoCw: '전북특별자치도 횡단보도 현황(2021-09-30 · 공공누리 제2유형 · 로드뷰 기반 실측)',
    ecoSg: '전북특별자치도 신호등 현황 공간정보(2021-10-30 · 공공누리 제2유형 · 관리번호 66개 그룹)',
    ecoOsm: 'OpenStreetMap 보완(© OpenStreetMap contributors · ODbL · 2026-12 현재)'
  };
  var SIGNAL_COORD_NOTE = {
    std: '지번 주소 중심 좌표라 실제 신호등·횡단보도 위치와 수 m~수십 m 오차 있을 수 있음',
    tgis: 'T-GIS 원본 좌표(EPSG:5186 → WGS84 · 약 1m 그룹)',
    osm: 'OpenStreetMap 실제 도로·횡단보도 노드 좌표',
    eco: '카카오·네이버 로드뷰 기반 실측 좌표'
  };
  function decodeSignalFeatures(flags, isCw) {
    var f = Number(flags) || 0, out = [];
    if (isCw) {
      if (f & 2) out.push('음향신호기');
      if (f & 4) out.push('보행자 작동');
      if (f & 8) out.push('교통섬');
      if (f & 16) out.push('보도턱 낮춤');
      if (f & 32) out.push('점자블록');
      if (f & 64) out.push('고원식');
      if (f & 128) out.push('자전거겸용');
    } else {
      if (f & 2) out.push('음향신호기');
      if (f & 4) out.push('보행자 작동');
      if (f & 8) out.push('잔여시간표시기');
      if (f & 16) out.push('야간 점멸');
    }
    return out;
  }
  /* sg 행 flags(r[5]) 비트: 1 보행자신호등 · 2 음향 · 4 보행자작동 · 8 잔여시간표시기 · 16 야간점멸 · 64 차량신호등
     r[6]/r[7]/r[8] = 차량/보행/기타 신호등 수(표준데이터 TFCLGHT_SE 1/2/기타 행 수, T-GIS 보행등/그 외) */
  function signalSgTypeInfo(flags, veh, ped, other, srcKind) {
    var f = Number(flags) || 0;
    var v = Number(veh) || 0, p = Number(ped) || 0, o = Number(other) || 0;
    var hasPed = !!(f & 1), hasVeh = !!(f & 64);
    if (srcKind === 'osm') {
      return {
        hasPedSignal: null, pedSignalLabel: '미표기', hasVehicleSignal: null, isVehicleOnly: false,
        signalTypeLabel: 'OpenStreetMap 신호등 노드(highway=traffic_signals — OSM 태그에 보행·차량 신호 구분 없음, 현장 확인 필요)'
      };
    }
    var label;
    if (p > 0 && v > 0) label = '차량·보행 신호등이 함께 있는 신호등 지점(보행등 ' + p + '기 · 차량등 ' + v + '기' + (o > 0 ? ' · 기타 ' + o + '기' : '') + ')';
    else if (p > 0) label = '보행자 신호등(공공데이터상 보행등 ' + p + '기 · 차량등 0기' + (o > 0 ? ' · 기타 ' + o + '기' : '') + '. 현장에 차량 신호등이 더 있을 수 있음)';
    else if (v > 0) label = '차량 신호등(공공데이터상 차량등 ' + v + '기 · 보행등 0기 — 보행신호등 없음' + (o > 0 ? ' · 기타 ' + o + '기' : '') + ')';
    else if (hasPed && !hasVeh) label = '보행자 신호등(보행신호 있음 · 차량신호 없음)';
    else if (hasVeh && !hasPed) label = '차량 신호등(차량신호 있음 · 보행신호 없음)';
    else if (hasPed && hasVeh) label = '차량·보행 신호등이 함께 있는 신호등 지점';
    else label = '신호등 지점(보행·차량 신호 구분 정보 없음)';
    return {
      hasPedSignal: hasPed, pedSignalLabel: hasPed ? '있음' : '없음',
      hasVehicleSignal: hasVeh, isVehicleOnly: !!(hasVeh && !hasPed),
      signalTypeLabel: label
    };
  }
  /* cw 행 flags(r[5]) 비트: 1 보행신호등 · 2 음향 · 4 보행자작동 · 8 교통섬 · 16 보도턱낮춤 · 32 점자블록 · 64 고원식 · 128 자전거겸용 */
  function signalCwTypeInfo(flags, kindName, srcKind) {
    var f = Number(flags) || 0;
    var hasPed = !!(f & 1);
    if (srcKind === 'osm') {
      return {
        hasPedSignal: hasPed, pedSignalLabel: hasPed ? '있음' : '없음', hasVehicleSignal: null, isVehicleOnly: false,
        signalTypeLabel: '횡단보도(OpenStreetMap highway=crossing · 신호 태그 ' + (hasPed ? '있음 → 보행신호 횡단보도' : '없음 → 신호 표기 없는 횡단보도') + ' · 기여자 태그 기준)'
      };
    }
    return {
      hasPedSignal: hasPed, pedSignalLabel: hasPed ? '있음' : '없음', hasVehicleSignal: null, isVehicleOnly: false,
      signalTypeLabel: '횡단보도(' + (hasPed ? '보행신호등 있음' : '보행신호등 없음 — 무신호 횡단보도') + (kindName ? ' · 유형 ' + kindName : '') + ')'
    };
  }
  function parseSimpleSignalTime(t) {
    if (!t) return null;
    var parts = String(t).split('+').map(function (x) { return parseInt(x, 10); }).filter(function (x) { return isFinite(x); });
    if (parts.length === 2 && parts[0] >= 5 && parts[1] >= 5) return { greenSec: Math.min(180, parts[0]), redSec: Math.min(300, parts[1]) };
    if (parts.length === 3 && parts[0] >= 5 && parts[2] >= 5) return { greenSec: Math.min(180, parts[0]), redSec: Math.min(300, parts[2]) };
    return null;
  }
  /* 후속 질문(「이 신호는 보행자 신호등이야?」)에서 직전 3개 메시지의 가장 최근 신호 ID를 찾는다. */
  var AI_RECENT_ID_SCAN = 3;
  var AI_SIGNAL_FOLLOWUP_RE = /(?:이|그|저|해당|방금|위)\s*신호|신호등|보행자?\s*신호|보행\s*신호|차량|자동차|보행|신호\s*유형|신호\s*종류|무슨\s*신호|어떤\s*신호|신호야|신호인|그거|저거|이거|여기/;
  /* 짧은 되묻기(「어디쯤이야?」·「출처는?」)만 허용 — 요약·처리·문의 같은 다른 주제 질문에 신호 ID를 잘못 붙이지 않는다. */
  var AI_SHORT_FOLLOWUP_RE = /어디|위치|출처|좌표|기준일|공유\s*링크/;
  var AI_OTHER_TOPIC_RE = /처리|요약|브리핑|초안|답변|문의|댓글|신고|보정|회원|운영진|지역|잠금|통계|지도|추가|수정|삭제|되돌|이상값/;
  function isSignalFollowUpQuestion(q) {
    var t = String(q || '').trim();
    if (!t) return false;
    if (AI_SIGNAL_FOLLOWUP_RE.test(t)) return true;
    return t.length <= 24 && AI_SHORT_FOLLOWUP_RE.test(t) && !AI_OTHER_TOPIC_RE.test(t);
  }
  function recentSignalIdsForFollowUp(q) {
    var msgs = Array.isArray(State.aiMessages) ? State.aiMessages : [];
    var end = msgs.length - 1;
    if (end >= 0 && msgs[end] && msgs[end].role === 'user') {
      var lastTxt = String(msgs[end].text || '').trim();
      var cur = String(q || '').replace(/\s+/g, ' ').trim();
      if (lastTxt && (lastTxt === cur || cur.indexOf(lastTxt) === 0)) end--;
    }
    var out = [], scanned = 0;
    for (var i = end; i >= 0 && scanned < AI_RECENT_ID_SCAN; i--) {
      var m = msgs[i];
      if (!m || !m.text) continue;
      scanned++;
      var ids = extractSignalIds(m.text);
      if (ids.length) {
        for (var k = 0; k < ids.length && out.length < 5; k++) if (out.indexOf(ids[k]) < 0) out.push(ids[k]);
        break;
      }
    }
    return out;
  }
  function signalRegionInfo(id) {
    var sid = String(id || '').trim();
    if (!sid) return null;
    var code = '';
    var m = sid.match(/^(?:osm|tgis|cw|sg)-([0-9A-Za-z]+)-/);
    if (m) code = m[1];
    else if (/^[cso]-\d+$/.test(sid)) code = 'eco';
    else if (/^api-ulsan-/.test(sid)) code = '31140';
    else if (/^api-seoul-/.test(sid)) return { code: 'seoul', label: '서울특별시', sido: '서울특별시', sigungu: '', shard: '', known: true };
    else return null;
    var regs = State.index && Array.isArray(State.index.regions) ? State.index.regions : [];
    for (var i = 0; i < regs.length; i++) {
      var r = regs[i];
      if (r && String(r.code) === code) {
        var sd = String(r.sido || ''), sg = String(r.sigungu || '');
        var lb = String(r.label || '');
        if (!lb || /\(/.test(lb)) lb = (sd + ' ' + sg).trim() || lb;
        return { code: code, label: lb, sido: sd, sigungu: sg, shard: String(r.shard || ('shards/' + code + '.json')), known: true };
      }
    }
    return { code: code, label: '', sido: '', sigungu: '', shard: code === 'eco' ? 'eco-legacy.json' : ('shards/' + code + '.json'), known: false };
  }
  function signalRegionLabel(id) {
    var r = signalRegionInfo(id);
    return r && r.label ? r.label : '';
  }
  function extractSignalIds(text) {
    var s = String(text || ''), out = [];
    var re = /(?:^|[^0-9A-Za-z_-])((?:osm|tgis|cw|sg)-[0-9A-Za-z]+-[0-9A-Za-z]+|api-seoul-\d+|api-ulsan-[0-9A-Za-z_-]+|[cso]-\d+)(?![0-9A-Za-z_-])/g;
    var m;
    while ((m = re.exec(s))) {
      var id = m[1];
      if (out.indexOf(id) < 0) out.push(id);
      if (out.length >= 5) break;
    }
    return out;
  }
  function fetchJsonWithTimeout(url, ms) {
    return new Promise(function (resolve, reject) {
      var ctrl = null, timer = null, done = false;
      function finish(err, val) { if (done) return; done = true; if (timer) clearTimeout(timer); if (err) reject(err); else resolve(val); }
      try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
      if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} finish(new Error('timeout')); }, ms);
      fetch(url, { cache: 'force-cache', signal: ctrl ? ctrl.signal : undefined }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (j) { finish(null, j); }, function (e) { finish(e || new Error('fetch failed')); });
    });
  }
  async function loadSignalShard(code) {
    if (SIGNAL_SHARD_CACHE[code]) return SIGNAL_SHARD_CACHE[code];
    var info = signalRegionInfo('sg-' + code + '-000000');
    var regs = State.index && Array.isArray(State.index.regions) ? State.index.regions : [];
    var reg = null;
    for (var i = 0; i < regs.length; i++) if (regs[i] && String(regs[i].code) === String(code)) reg = regs[i];
    var path = (reg && reg.shard) ? String(reg.shard) : ((info && info.shard) || ('shards/' + code + '.json'));
    var lastErr = null;
    for (var k = 0; k < SIGNAL_SHARD_BASES.length; k++) {
      try {
        var j = await fetchJsonWithTimeout(SIGNAL_SHARD_BASES[k] + path, 9000);
        if (j && typeof j === 'object') { SIGNAL_SHARD_CACHE[code] = { raw: j, region: reg || null }; return SIGNAL_SHARD_CACHE[code]; }
      } catch (e) { lastErr = e; }
    }
    throw (lastErr || new Error('shard fetch failed'));
  }
  function findSignalInShard(shard, id) {
    var raw = shard.raw || {};
    var reg = shard.region || {};
    var regionName = signalRegionLabel(id) || String(reg.label || ((reg.sido || raw.sido || '') + ' ' + (reg.sigungu || raw.sigungu || '')).trim());
    function build(lat, lng, kind, road, jibun, extra) {
      var la = Number(lat), ln = Number(lng);
      if (!isFinite(la) || !isFinite(ln)) return null;
      var jb = String(jibun || '').trim(), rd = String(road || '').trim();
      var loc = (regionName || '지역 미상') + ' · ' + (jb ? (jb + ' 부근') : '좌표 지점') +
        '(위도 ' + la + ', 경도 ' + ln + ')' + (rd ? ' · 도로명 ' + rd : '');
      var out = {
        id: id, found: true, kind: kind, lat: la, lng: ln,
        region: regionName || '', sido: String(reg.sido || raw.sido || ''), sigungu: String(reg.sigungu || raw.sigungu || ''),
        road: rd, jibun: jb, location: loc,
        shareUrl: SIGNAL_SHARE_URL + encodeURIComponent(id)
      };
      if (extra) for (var key in extra) if (Object.prototype.hasOwnProperty.call(extra, key) && extra[key] !== undefined) out[key] = extra[key];
      return out;
    }
    /* 레거시(eco-legacy.json): crosswalks · signals · osm{crosswalks, signals} */
    if (Array.isArray(raw.crosswalks) || Array.isArray(raw.signals) || raw.osm) {
      var i, r;
      if (id.indexOf('c-') === 0) {
        var cseq = id.slice(2);
        for (i = 0; i < (raw.crosswalks || []).length; i++) {
          r = raw.crosswalks[i];
          if (String(r.seq) === cseq) {
            /* 레거시 crosswalks: ped=보행신호 여부 · type=횡단보도 유형 · island/curbRamp/braille/raised/bike */
            var cFlags = r.ped ? 1 : 0;
            var cFeat = [];
            if (r.island) cFeat.push('교통섬');
            if (r.curbRamp) cFeat.push('보도턱 낮춤');
            if (r.braille) cFeat.push('점자블록');
            if (r.raised) cFeat.push('고원식');
            if (r.bike) cFeat.push('자전거겸용');
            var cExtra = Object.assign({
              source: SIGNAL_SRC.ecoCw, baseDate: String(r.baseDate || '2021-09-30'), flags: cFlags,
              features: cFeat, coordNote: SIGNAL_COORD_NOTE.eco,
              crosswalkKind: r.type || '',
              widthM: r.widthM != null ? r.widthM : undefined, lengthM: r.lengthM != null ? r.lengthM : undefined,
              lanes: r.lanes != null ? r.lanes : undefined
            }, signalCwTypeInfo(cFlags, r.type || '', 'std'));
            return build(r.lat, r.lon, '횡단보도', r.road || r.name || '', r.jibun || '', cExtra);
          }
        }
      } else if (id.indexOf('s-') === 0) {
        var sno = id.slice(2);
        for (i = 0; i < (raw.signals || []).length; i++) {
          r = raw.signals[i];
          if (String(r.no) === sno) {
            /* 레거시 signals: vehicleHeads/pedHeads(헤드 수) · nightBlink · audibleSignal · pedPushButton · countdownTimer */
            var sPed = Number(r.pedHeads) || 0, sVeh = Number(r.vehicleHeads) || 0;
            var sFlags = (sPed > 0 ? 1 : 0) | (r.audibleSignal ? 2 : 0) | (r.pedPushButton ? 4 : 0) | (r.countdownTimer ? 8 : 0) | (r.nightBlink ? 16 : 0) | (sVeh > 0 ? 64 : 0);
            var sExtra = Object.assign({
              source: SIGNAL_SRC.ecoSg, baseDate: String(r.baseDate || '2021-10-30'), flags: sFlags,
              vehicleSignalCount: sVeh, pedestrianSignalCount: sPed,
              features: decodeSignalFeatures(sFlags, false), coordNote: SIGNAL_COORD_NOTE.eco,
              sequence: r.sequence || undefined
            }, signalSgTypeInfo(sFlags, sVeh, sPed, 0, 'std'));
            return build(r.lat, r.lon, '신호등 지점', r.road || '', r.jibun || '', sExtra);
          }
        }
      } else if (id.indexOf('o-') === 0 && raw.osm) {
        var oid = id.slice(2), ocs = raw.osm.crosswalks || [], oss = raw.osm.signals || [];
        for (i = 0; i < ocs.length; i++) if (String(ocs[i].osmId || '') === oid) {
          /* 초록불 지도 앱 parseShard 레거시 osm crosswalks: flags 1(보행신호 있음으로 표시) */
          var oCwFlags = 1;
          return build(ocs[i].lat, ocs[i].lon, '횡단보도(OSM)', ocs[i].road || ocs[i].name || '', '', Object.assign({
            source: SIGNAL_SRC.ecoOsm, baseDate: '2026-12 (OSM)', flags: oCwFlags, features: [], coordNote: SIGNAL_COORD_NOTE.osm
          }, signalCwTypeInfo(oCwFlags, '', 'osm')));
        }
        for (i = 0; i < oss.length; i++) if (String(oss[i].osmId || '') === oid) {
          /* 초록불 지도 앱 parseShard 레거시 osm signals: flags 1|64 · veh 1 · ped 1 로 표시 */
          var oSgFlags = 1 | 64;
          return build(oss[i].lat, oss[i].lon, '신호등 지점(OSM)', oss[i].road || oss[i].name || '', '', Object.assign({
            source: SIGNAL_SRC.ecoOsm, baseDate: '2026-12 (OSM)', flags: oSgFlags,
            vehicleSignalCount: 1, pedestrianSignalCount: 1, features: [], coordNote: SIGNAL_COORD_NOTE.osm
          }, signalSgTypeInfo(oSgFlags, 1, 1, 0, 'std')));
        }
      }
      return null;
    }
    /* 일반 샤드 행 형식(초록불 지도 앱 app.js parseShard 와 동일):
       sg: [id, lat, lon, roadIdx, jibun, flags, veh, ped, other, timeIdx]
       cw: [id, lat, lon, roadIdx, jibun, flags, kind, width, length, lanes, green, red] */
    var roads = raw.roads || [], times = raw.times || [];
    var sg = raw.sg || [], cw = raw.cw || [];
    var baseDate = String(raw.baseDate || reg.baseDate || '');
    var k;
    for (k = 0; k < sg.length; k++) {
      var row = sg[k];
      if (!row || row[0] !== id) continue;
      var isOsm = String(id).indexOf('osm-') === 0, isTgis = String(id).indexOf('tgis-') === 0;
      var sFl = Number(row[5]) || 0;
      var sV = Number(row[6]) || 0, sP = Number(row[7]) || 0, sO = Number(row[8]) || 0;
      var sgExtra = {
        source: isOsm ? SIGNAL_SRC.osmSg : (isTgis ? SIGNAL_SRC.tgis : SIGNAL_SRC.sg),
        baseDate: isOsm ? '2027-01-01' : (isTgis ? '2026-11-10' : baseDate),
        flags: sFl, vehicleSignalCount: sV, pedestrianSignalCount: sP,
        features: isOsm ? [] : decodeSignalFeatures(sFl, false),
        coordNote: isOsm ? SIGNAL_COORD_NOTE.osm : (isTgis ? SIGNAL_COORD_NOTE.tgis : SIGNAL_COORD_NOTE.std)
      };
      if (sO > 0) sgExtra.otherSignalCount = sO;
      var tIdx = row[9];
      var timeStr = (typeof tIdx === 'number' && tIdx >= 0 && times[tIdx]) ? String(times[tIdx]) : '';
      if (timeStr) {
        sgExtra.officialTime = timeStr;
        var pt = parseSimpleSignalTime(timeStr);
        if (pt) { sgExtra.greenSec = pt.greenSec; sgExtra.redSec = pt.redSec; }
      }
      return build(row[1], row[2], '신호등 지점', roads[row[3]] || '', row[4] || '',
        Object.assign(sgExtra, signalSgTypeInfo(sFl, sV, sP, sO, isOsm ? 'osm' : 'std')));
    }
    for (k = 0; k < cw.length; k++) {
      var rowc = cw[k];
      if (!rowc || rowc[0] !== id) continue;
      var cOsm = String(id).indexOf('osm-') === 0;
      var cFl = Number(rowc[5]) || 0;
      var cKindName = rowc[6] != null ? String(rowc[6]) : '';
      var cwExtra = {
        source: cOsm ? SIGNAL_SRC.osmCw : SIGNAL_SRC.cw,
        baseDate: cOsm ? '2027-01-01' : baseDate,
        flags: cFl, features: decodeSignalFeatures(cFl, true),
        coordNote: cOsm ? SIGNAL_COORD_NOTE.osm : SIGNAL_COORD_NOTE.std
      };
      if (cKindName) cwExtra.crosswalkKind = cKindName;
      var cwW = Number(rowc[7]) || 0, cwL = Number(rowc[8]) || 0, cwLanes = Number(rowc[9]) || 0;
      if (cwW) cwExtra.widthM = cwW;
      if (cwL) cwExtra.lengthM = cwL;
      if (cwLanes) cwExtra.lanes = cwLanes;
      var cwG = Number(rowc[10]) || 0, cwR = Number(rowc[11]) || 0;
      if (cwG) cwExtra.greenSec = cwG;
      if (cwR) cwExtra.redSec = cwR;
      return build(rowc[1], rowc[2], '횡단보도', roads[rowc[3]] || '', rowc[4] || '',
        Object.assign(cwExtra, signalCwTypeInfo(cFl, cKindName, cOsm ? 'osm' : 'std')));
    }
    return null;
  }
  async function lookupSignalsForQuestion(q) {
    var ids = extractSignalIds(q);
    var fromRecent = false;
    /* 질문에 신호 ID가 없어도 「이 신호」·「그거 보행자야?」 같은 후속 질문이면 직전 메시지의 ID를 이어받는다. */
    if (!ids.length && isSignalFollowUpQuestion(q)) {
      ids = recentSignalIdsForFollowUp(q);
      if (ids.length) fromRecent = true;
    }
    var out = [];
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var info = signalRegionInfo(id);
      var base = { id: id, found: false, shareUrl: SIGNAL_SHARE_URL + encodeURIComponent(id) };
      if (!info) { out.push(Object.assign(base, { reason: '신호 ID 형식을 알아보지 못했어요.' })); continue; }
      if (info.code === 'seoul') { out.push(Object.assign(base, { region: info.label, reason: '서울 실시간 보행신호 ID는 공개 정적 데이터에 좌표가 없어 위치를 조회할 수 없어요.' })); continue; }
      if (!info.known) { out.push(Object.assign(base, { reason: '알 수 없는 지역 코드예요. (지역 코드 ' + info.code + ')' })); continue; }
      try {
        var shard = await loadSignalShard(info.code);
        var hit = findSignalInShard(shard, id);
        if (hit) out.push(hit);
        else out.push(Object.assign(base, { region: info.label || '', reason: (info.label ? info.label + ' 공개 데이터' : '해당 지역 공개 데이터') + '에서 이 신호 ID를 찾지 못했어요.' }));
      } catch (e) {
        out.push(Object.assign(base, { region: info.label || '', reason: '공개 위치 데이터를 불러오지 못했어요.' }));
      }
    }
    if (fromRecent) { for (var j = 0; j < out.length; j++) out[j].resolvedFrom = 'recent'; }
    return out;
  }
  function buildAIContext(signalLookup) {
    var s = summaryData();
    var lookups = Array.isArray(signalLookup) ? signalLookup : [];
    var base = {
      service: '초록불 지도 관리자 콘솔',
      mode: State.mode, role: State.role || '',
      availableTabs: AI_TAB_LABELS.slice(),
      tabsNote: AI_TABS_NOTE,
      tabCapabilities: AI_TAB_CAPABILITIES,
      capabilitiesNote: AI_CAPS_NOTE,
      summary: s,
      totals: { tickets: State.tickets.length, comments: State.comments.length, edits: State.edits.length, activeEdits: activeEdits().length, signals: activeSignals().length, deletedSignals: deletedSignals().length },
      api: aiApiSummary(),
      signalLookup: lookups
    };
    if (lookups.length) base.signalLookupNote = SIGNAL_LOOKUP_NOTE;
    var tickets = State.tickets.slice(0, 12).map(function (t) {
      return { no: t.ticket_no, type: t.ticket_type, status: t.status, region: t.region || '', signal_id: t.signal_id || '', signal_region: signalRegionLabel(t.signal_id), title: truncate(String(t.description || '').replace(/\s+/g, ' '), 60) };
    });
    var comments = State.comments.filter(function (c) { return c.moderation_status === 'hidden_pending_review'; }).slice(0, 8).map(function (c) {
      return { signal_id: c.signal_id, signal_region: signalRegionLabel(c.signal_id), nick: c.author_nick || '', reports: c.report_count, body: truncate(String(c.body || '').replace(/\s+/g, ' '), 50) };
    });
    var edits = State.edits.slice(0, 12).map(function (e) {
      return { signal_id: e.signal_id, signal_region: signalRegionLabel(e.signal_id), green_sec: e.green_sec, warn_sec: e.warn_sec, red_sec: e.red_sec, editor_nick: e.editor_nick, note: truncate(e.note || '', 40), created_at: e.created_at, cleared: isEditCleared(e) || isResetEdit(e) };
    });
    var ctx = Object.assign({}, base, { tickets: tickets, pendingComments: comments, recentEdits: edits });
    var str = JSON.stringify(ctx);
    if (str.length > AI_CONTEXT_MAX_CHARS) {
      ctx = Object.assign({}, base, { tickets: tickets.slice(0, 5), pendingComments: comments.slice(0, 4), recentEdits: edits.slice(0, 5) });
      str = JSON.stringify(ctx);
    }
    if (str.length > AI_CONTEXT_MAX_CHARS) str = JSON.stringify(base);
    if (str.length > AI_CONTEXT_MAX_CHARS) str = str.slice(0, AI_CONTEXT_MAX_CHARS);
    return str;
  }
  function rememberAIHistory(q, answer) {
    AI.history.push({ role: 'user', content: truncate(q, 1000) });
    AI.history.push({ role: 'assistant', content: truncate(answer, 1000) });
    while (AI.history.length > AI_HISTORY_MAX_MESSAGES) AI.history.shift();
    while (AI.history.length && AI.history[0].role !== 'user') AI.history.shift();
  }
  function removeAIPending() {
    var box = $('aiMsgs'); if (!box) return;
    var nodes = box.querySelectorAll('.ai-msg.ai-pending');
    for (var i = 0; i < nodes.length; i++) nodes[i].parentNode.removeChild(nodes[i]);
  }
  function pushAIPending() {
    var box = $('aiMsgs'); if (!box) return;
    var wrap = el('div', { class: 'ai-msg bot ai-pending' });
    var bubble = el('div', { class: 'ai-bubble has-badge ai-pend' });
    var ava = el('img', { class: 'choroki ai-pend-ava', alt: '', attrs: { 'aria-hidden': 'true' } });
    ava.src = CHOROKI_AVA;
    bubble.appendChild(el('div', { class: 'ai-pend-row' }, [
      ava,
      el('div', { class: 'ai-pend-t' }, [
        el('div', { class: 'ai-pend-top' }, [
          el('b', { class: 'ai-pend-name', text: '초록이' }),
          el('span', { class: 'ai-badge lg-ai', text: AI_BADGE })
        ]),
        el('p', { class: 'ai-lead', text: '초록이가 확인 중…' })
      ])
    ]));
    wrap.appendChild(bubble);
    box.appendChild(wrap);
    box.scrollTop = box.scrollHeight;
  }
  async function askWorkersAI(q, signalLookup) {
    if (State.mode !== 'live' || !State.sb) return { ok: false, reason: 'offline' };
    var token = '';
    try {
      var sess = await State.sb.auth.getSession();
      token = (sess && sess.data && sess.data.session && sess.data.session.access_token) || '';
    } catch (e) { token = ''; }
    if (!token) return { ok: false, reason: 'no_session' };
    var ctrl = null, timer = null;
    try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
    if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, AI_TIMEOUT_MS);
    try {
      var res = await fetch(AI_ENDPOINT, {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body: JSON.stringify({ message: truncate(q, 1000), context: buildAIContext(signalLookup), history: AI.history.slice(-AI_HISTORY_MAX_MESSAGES) }),
        signal: ctrl ? ctrl.signal : undefined
      });
      var txt = await res.text();
      var j = null; try { j = JSON.parse(txt); } catch (e) { j = null; }
      if (res.ok && j && j.ok === true && typeof j.answer === 'string' && j.answer.trim()) {
        return { ok: true, answer: j.answer.trim(), model: j.model || '', badge: j.badge || AI_BADGE };
      }
      return { ok: false, reason: 'worker', status: res.status, error: (j && j.error) || ('HTTP ' + res.status) };
    } catch (e) {
      return { ok: false, reason: (e && e.name === 'AbortError') ? 'timeout' : 'network' };
    } finally { if (timer) clearTimeout(timer); }
  }
  async function sendAIQuestion(q) {
    if (AI.pending) { toast('AI가 앞선 질문에 답하는 중이에요 · 잠시만요', 'info'); return; }
    AI.pending = true;
    AI.lastQuestion = String(q || '');
    pushAIPending();
    /* 질문에 신호 ID가 있을 때만 공개 샤드를 온디맨드로 받아 위치를 컨텍스트에 싣는다. */
    var lookups = [];
    try { lookups = await lookupSignalsForQuestion(q); } catch (e) { lookups = []; }
    if (State.mode === 'gate') { AI.pending = false; return; }
    var res = await askWorkersAI(q, lookups);
    if (State.mode === 'gate') { AI.pending = false; return; }
    removeAIPending();
    AI.pending = false;
    if (res.ok) {
      AI.lastMode = 'ai';
      var finalAnswer = res.answer;
      if (isTrustRuleQuestion(q)) {
        var trSpec0 = buildTrustResponse(q);
        rememberAIHistory(q, trSpec0.lead);
        pushAIBot({ lead: trSpec0.lead, actions: trSpec0.actions.slice(), badge: AI_BADGE, badgeKind: 'lg-ai', locations: aiFoundLocations(lookups), question: String(q || ''), skipAutoActions: true });
        return;
      }
      if ((isSolveRequest(q) || isAIRefusalAnswer(res.answer)) && finalAnswer.indexOf(AI_EXEC_NOTE) < 0) {
        finalAnswer = String(finalAnswer).replace(/\s+$/, '') + '\n\n' + AI_EXEC_NOTE;
      }
      rememberAIHistory(q, finalAnswer);
      pushAIBot({ lead: finalAnswer, badge: AI_BADGE, badgeKind: 'lg-ai', locations: aiFoundLocations(lookups), question: String(q || '') });
      return;
    }
    AI.lastMode = 'fallback';
    /* Worker 미연결(503)·오류·네트워크 실패 → 로컬 규칙 도우미로 매끄럽게 폴백 + 정확한 사유 배지 */
    var detail = '';
    if (res && res.reason === 'worker' && res.status) {
      detail = 'HTTP ' + res.status + (res.error && res.error !== ('HTTP ' + res.status) ? ' · ' + res.error : '');
    } else if (res && res.reason) {
      detail = String(res.reason);
    }
    var fbBadge = detail ? (AI_BADGE_FALLBACK + ' (' + detail + ')') : AI_BADGE_FALLBACK;
    answerAIFree(q, { badge: fbBadge, badgeKind: 'lg-warn' }, lookups);
  }
  function buildSummaryResponse() {
    var s = summaryData();
    var lines = [], actions = [];
    if (s.cPending > 0) {
      lines.push({ dot: 'red', text: '숨김 대기 댓글 ' + s.cPending + '건 — 신고가 몰려 숨겨진 댓글이에요. 가장 먼저 「공개 복구」 또는 「숨김 유지」를 정해 주세요.' });
      actions.push({ label: '댓글·신고 열기', act: 'goto:comments' });
    }
    if (s.pendingTickets > 0) {
      var pend = pendingTicketsSorted();
      var urgent = pend[0];
      lines.push({ dot: 'amber', text: '미처리 문의 ' + s.pendingTickets + '건 (접수 ' + s.tOpen + ' · 처리 중 ' + s.tInReview + ') — 가장 오래된 건 ' + urgent.ticket_no + ' · ' + urgent.ticket_type + ' "' + truncate(urgent.description, 28) + '"' });
      actions.push({ label: '문의·제보 열기', act: 'goto:tickets' });
      actions.push({ label: '이 문의 답변 초안', act: 'draftFor:' + urgent.ticket_no });
    }
    if (s.anomaly > 0) {
      lines.push({ dot: 'amber', text: '이상값 의심 보정 ' + s.anomaly + '건 — 상식 범위를 벗어난 신호 시간이에요. 「이상값 점검」으로 이유를 확인해 보세요.' });
      actions.push({ label: '이상값 점검', act: 'anomaly' });
    }
    if (!lines.length) {
      return { lead: '지금 처리할 일이 없어요. 문의·댓글·보정 모두 깔끔해요 ✨', actions: [{ label: '최근 보정 보기', act: 'goto:edits' }, { label: '지도 탭 열기', act: 'goto:map' }] };
    }
    return {
      lead: '지금 처리할 일 ' + (s.cPending + s.pendingTickets + s.anomaly) + '건이에요.\n우선순위: ① 검토 대기 댓글 → ② 오래된 미처리 문의 → ③ 이상값 보정 순이 좋아요.',
      lines: lines, actions: actions
    };
  }
  function buildAnomalyResponse() {
    var items = State.edits.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); })
      .map(function (e) { return { e: e, reasons: detectAnomaly(e) }; })
      .filter(function (x) { return x.reasons.length; });
    if (!items.length) {
      return { lead: '상식 범위를 벗어난 보정은 없어요.\n기준: 초록 8~90초 · 빨강 15~180초 · 점멸 3~20초 · 주기 30~240초', actions: [{ label: '최근 보정 열기', act: 'goto:edits' }] };
    }
    var lines = items.slice(0, 5).map(function (x) {
      var e = x.e, cycle = e.green_sec + e.warn_sec + e.red_sec;
      return { dot: 'amber', text: (e.editor_nick || '이웃') + ' · ' + e.signal_id + ' — 초록 ' + e.green_sec + ' / 점멸 ' + e.warn_sec + ' / 빨강 ' + e.red_sec + ' (주기 ' + cycle + '초) · ' + x.reasons.join(', ') };
    });
    if (items.length > 5) lines.push({ dot: 'blue', text: '외 ' + (items.length - 5) + '건 더 있어요. 최근 보정 탭에서 경고 배지로 확인하세요.' });
    return { lead: '이상값 의심 보정 ' + items.length + '건을 찾았어요.', lines: lines, actions: [{ label: '최근 보정 보기', act: 'goto:edits' }, { label: '미처리 요약', act: 'summary' }] };
  }
  function makeDraft(t) {
    var type = t.ticket_type || '문의';
    var bodyByType = {
      '신호 위치·누락': '말씀하신 위치의 횡단보도·신호등이 지도 데이터에서 빠져 있거나 위치가 어긋난 것으로 보여요. 공공데이터 원본과 현장 위치를 확인한 뒤 다음 업데이트에 반영하겠습니다.',
      '시간 오차': '주민 실측 보정값과 지금 표시되는 신호 주기를 비교해 확인하고 있어요. 현장에서 다시 재신 초록·점멸·빨강 시간을 알려 주시면 더 빠르게 맞출 수 있어요.',
      'API 잠금 신호 오류': '실시간 API와 연동된 신호라 직접 보정은 잠겨 있지만, 연동 상태를 점검하고 있어요. 지연이 계속되면 지도에 「연동 지연」 배지로 안내드릴게요.',
      '댓글·악용 신고': '신고해 주신 댓글을 관리자가 직접 확인한 뒤 숨김 또는 공개 복구로 처리할게요. 같은 내용이 반복되면 이용이 제한될 수 있어요.',
      '기능 건의': '남겨 주신 기능 제안은 운영 검토 목록에 올렸어요. 채택되면 업데이트 내역으로 알려드릴게요.'
    };
    var body = bodyByType[type] || '문의 내용을 확인했어요. 자세히 살펴본 뒤 다시 안내드릴게요.';
    var where = [];
    if (t.region) where.push(t.region);
    if (t.signal_id) where.push('신호 ' + t.signal_id);
    var whereTxt = where.length ? '[' + where.join(' · ') + '] ' : '';
    var excerpt = truncate(String(t.description || '').replace(/\s+/g, ' '), 48);
    return '안녕하세요, 초록불 지도 운영팀입니다.\n' + whereTxt + '「' + type + '」 문의 잘 확인했어요.\n\n' +
      '문의하신 내용: "' + excerpt + '"\n\n' + body + '\n\n접수 번호는 ' + t.ticket_no + '예요. 추가로 알려 주실 내용이 있으면 이 번호와 함께 남겨 주세요.\n감사합니다.\n— 초록불 지도 운영팀';
  }
  function buildDraftResponse() {
    var target = null;
    if (State.selectedTicketNo) target = State.tickets.find(function (t) { return t.ticket_no === State.selectedTicketNo; }) || null;
    if (!target) {
      var pend = pendingTicketsSorted();
      target = pend[0] || State.tickets.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); })[0] || null;
    }
    if (!target) return { lead: '답변 초안을 만들 문의가 없어요. 문의가 들어오면 여기서 바로 초안을 만들어 드릴게요.' };
    var draft = makeDraft(target);
    AI.lastDraft = draft; AI.lastDraftTicket = target.ticket_no;
    var actions = [{ label: '답변 복사', act: 'copyDraft' }];
    if (target.status === 'resolved' || target.status === 'closed') actions.push({ label: '미처리 문의로 바꾸기', act: 'draftOldest' });
    actions.push({ label: '문의 카드 보기', act: 'showTicket:' + target.ticket_no });
    var doneNote = (target.status === 'resolved' || target.status === 'closed') ? ' · 이미 ' + STATUS_LABEL[target.status] + '된 문의예요' : '';
    return {
      lead: '「' + target.ticket_no + '」 ' + (target.ticket_type || '문의') + ' 답변 초안이에요 · ' + (target.region || '지역 미지정') + (target.signal_id ? ' · ' + target.signal_id : '') + doneNote,
      draft: draft,
      draftTicket: target.ticket_no,
      actions: actions
    };
  }
  function buildAPILocalResponse() {
    var actions = [{ label: 'API 상태 다시 체크', act: 'apiRecheck', kind: 'run' }, { label: '통계·잠금 탭 열기', act: 'goto:stats', kind: 'go' }];
    if (State.mode === 'live' && State.api.lastAt) {
      var models = ['health', 'ulsan', 'seoul'].map(apiRowModel);
      var lines = models.map(function (m) {
        return {
          dot: m.state === 'ok' ? 'green' : m.state === 'warn' ? 'amber' : m.state === 'err' ? 'red' : 'blue',
          text: m.name + ' · ' + m.badge + ' · ' + m.http + (m.ms != null ? ' · ' + m.ms + 'ms' : '') + (m.sub ? ' — ' + m.sub : '')
        };
      });
      return { lead: '지금 대시보드의 실시간 공공 API 상태예요. 최신 상태로 다시 확인하려면 [API 상태 다시 체크]를 눌러 주세요.', lines: lines, skipAutoActions: true, actions: actions };
    }
    return {
      lead: '데모 미리보기에서는 실시간 공공 API 모니터를 조회하지 않아요. 로그인한 운영 콘솔에서 [API 상태 다시 체크]를 누르면 Worker 서버·울산 차량신호·서울 보행신호 상태를 바로 확인해 드려요.',
      skipAutoActions: true, actions: actions
    };
  }
  /* "너가 해결해봐" · "직접 해줘" 같은 요청 — 거절하지 않고 지금 처리할 수 있는 쓰기 버튼을
     "확인 후 실행" 모달과 함께 제안한다. AI 가 스스로 바꾸지는 않는다. */
  function buildSolveResponse() {
    var lines = [];
    var pendComments = State.comments.filter(function (c) { return c.moderation_status === 'hidden_pending_review'; });
    if (pendComments.length) {
      var c0 = pendComments[0];
      lines.push({ dot: 'red', text: '검토 대기 댓글 ' + pendComments.length + '건 · 댓글 #' + c0.comment_id + ' (' + (c0.author_nick || '이웃') + ') · 신고 ' + c0.report_count + '회 — [공개 복구] 또는 [숨김 유지]로 결정할 수 있어요.' });
    }
    var pend = pendingTicketsSorted();
    if (pend.length) {
      var t0 = pend[0];
      lines.push({ dot: 'amber', text: '미처리 문의 ' + pend.length + '건 · 가장 오래된 ' + t0.ticket_no + ' (' + (t0.ticket_type || '문의') + ') — [처리 중으로 변경] 또는 [완료 처리]로 바꿀 수 있어요.' });
    }
    var badApi = ['health', 'ulsan', 'seoul'].map(apiRowModel).filter(function (m) { return m.state === 'err' || m.state === 'warn'; });
    if (badApi.length) {
      lines.push({ dot: 'amber', text: '실시간 API 확인 필요 ' + badApi.length + '곳 · ' + badApi.map(function (m) { return m.name + ' ' + m.badge; }).join(' · ') + ' — [API 상태 다시 체크]로 다시 조회할 수 있어요.' });
    }
    var lead;
    if (!lines.length) {
      lead = '지금은 제가 바로 처리할 일이 없어 보여요. '
        + '그래도 원하시면 아래 버튼으로 API 상태를 다시 확인하거나 문의·댓글을 정리할 수 있어요.';
    } else {
      lead = AI_EXEC_NOTE + '\n버튼을 누르면 어떤 작업인지 확인 모달이 뜨고, [확인 후 실행]을 눌러야 실제로 반영돼요.';
    }
    return { lead: lead, lines: lines };
  }
  function buildUndoResponse() {
    if (!State.undoStack.length) {
      return {
        lead: '아직 되돌릴 변경이 없어요. 지도·신호 탭에서 신호를 추가·수정·삭제하면 여기에 쌓여요.',
        actions: [{ label: '지도에서 신호 추가', act: 'addSignal' }, { label: '지도 탭 열기', act: 'goto:map' }]
      };
    }
    var lines = State.undoStack.slice().reverse().slice(0, 3).map(function (e, i) {
      return { dot: 'green', text: (i + 1) + '. ' + (UNDO_KIND[e.kind] || e.kind) + ' · ' + (e.label || e.signalId) + (e.changes && e.changes.length ? ' — ' + e.changes.join(', ') : '') + ' · ' + fmtRel(e.at) };
    });
    return {
      lead: '되돌릴 수 있는 변경이 ' + State.undoStack.length + '단계 있어요. AI는 직접 바꾸지 않아요 — 버튼을 누르면 [되돌리기 실행 확인] 모달이 뜨고, [확인 후 실행]을 눌러야 1단계가 적용돼요. 실행 결과는 변경 이력(누가·언제·이전 값)에 「되돌리기」로 기록돼요.',
      lines: lines,
      actions: [{ label: '되돌리기 제안 (' + State.undoStack.length + ')', act: 'doUndo' }, { label: '지도 탭 열기', act: 'goto:map' }, { label: '변경 이력 보기', act: 'goto:history' }]
    };
  }
  /* ── AI 쓰기 안전장치: 제안 → 관리자 확인 모달 → 실행 ──
     작업 도우미 AI는 어떤 상태도 직접 바꾸지 않습니다.
     쓰기가 필요한 동작은 반드시 이 확인 모달을 거쳐 [확인 후 실행]을 눌러야 적용됩니다. */
  function openConfirmModal(spec) {
    if (!spec) return;
    State.proposal = {
      kind: spec.kind || 'write',
      title: spec.title || '관리자 확인',
      desc: spec.desc || '',
      lines: spec.lines || [],
      confirmLabel: spec.confirmLabel || '확인 후 실행',
      requireCheck: spec.requireCheck || '',
      warn: !!spec.warn,
      run: typeof spec.run === 'function' ? spec.run : null
    };
    var badgeEl = $('confirmBadge');
    if (badgeEl) {
      badgeEl.textContent = spec.badge || '관리자 확인 필요 · AI 제안';
      badgeEl.classList.toggle('danger', !!spec.warn);
    }
    $('confirmTitle').textContent = State.proposal.title;
    $('confirmDesc').textContent = State.proposal.desc;
    var box = $('confirmDetails'); box.textContent = '';
    State.proposal.lines.forEach(function (ln) {
      box.appendChild(el('div', { class: 'confirm-line' }, [
        el('i', { class: 'pdot p-' + (ln.dot || 'amber') }),
        el('span', { class: 'confirm-line-t', text: ln.text })
      ]));
    });
    box.hidden = !State.proposal.lines.length;
    var noteEl = $('confirmNote');
    if (noteEl) noteEl.textContent = spec.note || DEFAULT_CONFIRM_NOTE;
    var cw = $('confirmCheckWrap'), cc = $('confirmCheck'), cl = $('confirmCheckLabel');
    var needCheck = !!spec.requireCheck;
    if (cw && cc) {
      cw.hidden = !needCheck;
      cc.checked = false;
      cc.onchange = function () { var ok = $('confirmOkBtn'); if (ok) ok.disabled = needCheck && !cc.checked; };
      if (cl) cl.textContent = spec.requireCheck || '확인했습니다';
    }
    var okBtn = $('confirmOkBtn');
    okBtn.textContent = State.proposal.confirmLabel;
    okBtn.disabled = needCheck;
    $('confirmModal').hidden = false;
    $('confirmBackdrop').hidden = false;
    document.body.classList.add('confirm-open');
    try { $('confirmCancelBtn').focus({ preventScroll: true }); } catch (e) {}
  }
  function closeConfirmModal() {
    State.proposal = null;
    var m = $('confirmModal'); if (m) m.hidden = true;
    var b = $('confirmBackdrop'); if (b) b.hidden = true;
    var cw = $('confirmCheckWrap'), cc = $('confirmCheck');
    if (cw) cw.hidden = true;
    if (cc) { cc.checked = false; cc.onchange = null; }
    var ok = $('confirmOkBtn'); if (ok) ok.disabled = false;
    var noteEl = $('confirmNote'); if (noteEl) noteEl.textContent = DEFAULT_CONFIRM_NOTE;
    var badgeEl = $('confirmBadge'); if (badgeEl) badgeEl.classList.remove('danger');
    document.body.classList.remove('confirm-open');
  }
  function onConfirmOk() {
    var p = State.proposal;
    if (!p) return;
    var cw = $('confirmCheckWrap'), cc = $('confirmCheck');
    if (p.requireCheck && cw && !cw.hidden && cc && !cc.checked) return;
    closeConfirmModal();
    if (p.run) p.run();
  }
  function onConfirmCancel() {
    var p = State.proposal;
    closeConfirmModal();
    if (p && p.kind === 'undo') {
      toast('취소했어요 · 되돌리기를 실행하지 않았어요 (상태 변화 없음)', 'info');
      pushAIBot({ lead: '제안을 취소했어요. 아무것도 바뀌지 않았어요. 실행하려면 다시 「되돌리기 제안」을 눌러 확인 모달에서 [확인 후 실행]을 눌러 주세요.' });
    }
  }
  function proposeAIUndo() {
    if (State.mode === 'gate') return;
    if (!State.undoStack.length) {
      toast('되돌릴 변경이 없어요', 'info');
      pushAIBot({ lead: '아직 되돌릴 변경이 없어요. 지도·신호 탭에서 신호를 추가·수정·삭제하면 여기에 쌓여요.', actions: [{ label: '지도 탭 열기', act: 'goto:map' }] });
      return;
    }
    var e = State.undoStack[State.undoStack.length - 1];
    var detailLines = [
      { dot: 'amber', text: '대상 · ' + (UNDO_KIND[e.kind] || e.kind) + ' · ' + (e.label || e.signalId) + ' (' + e.signalId + ')' },
      { dot: 'blue', text: '내용 · ' + (e.changes && e.changes.length ? e.changes.join(', ') : (UNDO_KIND[e.kind] || e.kind)) }
    ];
    if (e.kind === 'delete' && e.before) detailLines.push({ dot: 'green', text: '되돌리면 · ' + signalSnapshotText(e.before) + ' 복구' });
    else if (e.kind === 'edit' && e.before) detailLines.push({ dot: 'green', text: '되돌리면(이전 값) · ' + signalSnapshotText(e.before) });
    else if (e.kind === 'add') detailLines.push({ dot: 'green', text: '되돌리면 · 추가한 신호를 취소합니다' });
    var remaining = State.undoStack.length;
    openConfirmModal({
      kind: 'undo',
      title: '되돌리기 실행 확인 (AI 제안)',
      desc: '작업 도우미 AI가 되돌리기 ' + remaining + '단계 중 가장 최근 변경 1건을 되돌릴 것을 제안했어요. 아직 아무것도 바뀌지 않았어요. [확인 후 실행]을 누르면 적용되고, 변경 이력(누가·언제·이전 값)에 「되돌리기 · AI 제안 → 관리자 확인 실행」으로 기록됩니다.',
      lines: detailLines,
      confirmLabel: '확인 후 실행 (' + (UNDO_KIND[e.kind] || e.kind) + ')',
      run: function () {
        var ok = undoLast({ viaAI: true, confirmed: true, origin: 'AI 제안 → 관리자 확인 실행' });
        if (ok) {
          pushAIBot({
            lead: '관리자 확인 후 되돌리기를 실행했어요. 남은 되돌리기 ' + State.undoStack.length + '단계 · 변경 이력에 「되돌리기 · AI 제안 → 관리자 확인 실행」으로 기록했어요.',
            actions: [{ label: '지도 탭 열기', act: 'goto:map' }, { label: '변경 이력 보기', act: 'goto:history' }, { label: '최근 변경 되돌리기 안내', act: 'undo' }]
          });
        }
      }
    });
  }
  function runQuick(act, opts) {
    opts = opts || {};
    if (State.mode === 'gate') return;
    var labelMap = { summary: '미처리 요약', anomaly: '이상값 점검', draft: '답변 초안', undo: '최근 변경 되돌리기 안내' };
    if (labelMap[act] && !opts.noUserEcho) addAIMessage('user', labelMap[act]);
    AI.lastQuestion = '';
    if (act === 'summary') pushAIBot(buildSummaryResponse());
    else if (act === 'anomaly') pushAIBot(buildAnomalyResponse());
    else if (act === 'draft') pushAIBot(buildDraftResponse());
    else if (act === 'undo') pushAIBot(buildUndoResponse());
  }
  function pushLocalBot(spec, opts) {
    if (opts && opts.badge) { spec.badge = opts.badge; spec.badgeKind = opts.badgeKind || ''; }
    pushAIBot(spec);
  }
  function buildSignalLocationResponse(lookups, q) {
    var lines = [], found = 0;
    var qs = String(q || '');
    var typeAsk = /보행자?\s*신호|보행\s*신호등|보행등|자동차|차량\s*신호|차량\s*전용|차량등|신호\s*유형|신호\s*종류|무슨\s*신호|어떤\s*신호|보행자야/.test(qs);
    var fromRecent = false, firstFound = null;
    lookups.forEach(function (x) {
      if (x && x.resolvedFrom === 'recent') fromRecent = true;
      if (x && x.found) {
        found++;
        if (!firstFound) firstFound = x;
        lines.push({ dot: 'green', text: x.id + ' · ' + x.kind + ' · ' + x.location });
        if (x.signalTypeLabel) {
          lines.push({ dot: 'blue', text: '신호 유형 · ' + x.signalTypeLabel + (x.pedSignalLabel ? ' · 보행신호등 ' + x.pedSignalLabel : '') + (x.isVehicleOnly ? ' · 차량 전용' : '') });
        }
        if (x.source) {
          lines.push({ dot: 'blue', text: '출처 · ' + x.source + (x.baseDate ? ' · 기준일 ' + x.baseDate : '') + (x.coordNote ? ' · 좌표: ' + x.coordNote : '') });
        }
        lines.push({ dot: 'blue', text: '공유 링크 · ' + x.shareUrl });
      } else if (x) {
        lines.push({ dot: 'amber', text: x.id + ' · 위치를 확인하지 못했어요 · ' + (x.reason || '공개 데이터 없음') });
      }
    });
    var lead;
    if (found) {
      if (typeAsk && firstFound) {
        lead = firstFound.id + ' — ' + firstFound.signalTypeLabel + '.\n\n' +
          (fromRecent ? ('직전 대화에서 언급한 신호 ID(' + firstFound.id + ')를 기준으로 초록불 지도 공개 데이터에서 확인했어요.')
            : ('질문에 나온 신호 ID ' + lookups.length + '개 중 ' + found + '개의 정보를 초록불 지도 공개 데이터에서 확인했어요.'));
      } else {
        lead = (fromRecent ? '직전 대화에서 언급한 ' : '질문에 나온 ') +
          '신호 ID ' + lookups.length + '개 중 ' + found + '개의 위치를 초록불 지도 공개 데이터에서 찾았어요.';
      }
    } else {
      lead = '질문에 나온 신호 ID의 위치를 공개 데이터에서 찾지 못했어요.';
    }
    return { lead: lead, lines: lines, locations: aiFoundLocations(lookups) };
  }
  /* ── 작업 도우미 AI · 신호 위치 미니 지도 카드 ─────────────────────────────
     · 질문에 나온 신호 ID 의 lookup 이 found=true 이고 lat/lng 가 유효하면
       답변 텍스트(.ai-lead.ai-md) 바로 아래에 위치 카드를 최대 3장 그린다.
       Workers AI 답변과 로컬 규칙 폴백 답변 모두 pushAIBot(spec.locations) 로 같은 카드를 쓴다.
     · 카카오맵 SDK 가 준비되면 168px 미니 지도(level 4)와 핀을 붙이고,
       키 없음·오프라인·차단·오류면 좌표 미리보기(오프라인 그리드)로 조용히 폴백한다.
     · 살아 있는 카카오 미니 지도는 최대 AI_MINI_MAP_MAX(3)개만 유지하고 오래된 것은
       접어서 [지도 다시 보기] 버튼으로 바꾼다(지도 인스턴스 누수 방지).
     · 카드의 [콘솔 지도에서 보기]는 지도·신호 탭으로 이동해 (lat,lng) level 3 으로 맞추고
       작업 공간에 없는 신호면 임시 포커스 핀 + 위치 정보 카드를 보여 준다.
     · [초록불 지도로 열기 ↗]는 target=_blank rel="noopener noreferrer" 안전 링크. */
  var AI_MAP_CARDS_MAX = 3;
  var AI_MINI_MAP_MAX = 3;
  var AI_MINI_MAPS = [];
  function aiValidCoords(x) {
    if (!x) return false;
    var la = Number(x.lat), ln = Number(x.lng);
    if (!isFinite(la) || !isFinite(ln)) return false;
    if (la < -90 || la > 90 || ln < -180 || ln > 180) return false;
    if (la === 0 && ln === 0) return false;
    return true;
  }
  function aiFoundLocations(lookups) {
    var out = [];
    (Array.isArray(lookups) ? lookups : []).forEach(function (x) {
      if (x && x.found === true && aiValidCoords(x)) out.push(x);
    });
    return out;
  }
  function aiFmtCoord(n) {
    var v = Number(n);
    if (!isFinite(v)) return '';
    var s = v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }
  function aiShareLink(x) {
    return SIGNAL_SHARE_URL + encodeURIComponent(String((x && x.id) || ''));
  }
  function aiMetaText(x) {
    var parts = [];
    if (x.region) parts.push(String(x.region));
    if (x.jibun) parts.push(String(x.jibun) + ' 부근');
    if (x.road) parts.push('도로명 ' + String(x.road));
    return parts.join(' · ') || String(x.location || x.id || '');
  }
  function aiMiniMapFallback(inst) {
    var host = inst && inst.host; if (!host) return;
    var x = inst.lookup || {};
    host.textContent = '';
    host.classList.remove('is-live', 'is-closed');
    host.classList.add('is-offline');
    host.dataset.mapState = 'offline';
    host.appendChild(el('div', { class: 'aimap-offline', attrs: { 'aria-hidden': 'true' } }, [
      el('span', { class: 'aimap-pin' }, [el('span', { class: 'omap-pin' }, [el('i')])])
    ]));
    host.appendChild(el('span', { class: 'aimap-tag', text: '좌표 미리보기 · 카카오맵 연결 대기' }));
    host.appendChild(el('span', { class: 'aimap-coord mono', text: aiFmtCoord(x.lat) + ', ' + aiFmtCoord(x.lng) }));
  }
  function aiMiniMapRelease(inst) {
    if (!inst || !inst.live) return;
    try { if (inst.overlay && inst.overlay.setMap) inst.overlay.setMap(null); } catch (e) {}
    try { if (inst.map && inst.map.setMap) inst.map.setMap(null); } catch (e) {}
    inst.overlay = null; inst.map = null; inst.live = false;
    var host = inst.host; if (!host) return;
    host.textContent = '';
    host.classList.remove('is-live', 'is-offline');
    host.classList.add('is-closed');
    host.dataset.mapState = 'closed';
    host.appendChild(el('div', { class: 'aimap-closed' }, [
      el('span', { class: 'aimap-closed-t', text: '지도 미리보기 접힘 · ' + inst.id }),
      el('button', { class: 'ai-loc-reopen', type: 'button', text: '지도 다시 보기', on: { click: function () { aiMiniMapRemount(inst); } } })
    ]));
  }
  function aiMiniMapDestroy(inst) {
    if (!inst) return;
    try { if (inst.overlay && inst.overlay.setMap) inst.overlay.setMap(null); } catch (e) {}
    try { if (inst.map && inst.map.setMap) inst.map.setMap(null); } catch (e) {}
    inst.overlay = null; inst.map = null; inst.live = false;
    var idx = AI_MINI_MAPS.indexOf(inst); if (idx >= 0) AI_MINI_MAPS.splice(idx, 1);
  }
  function aiMiniMapCleanupNode(node) {
    if (!node || !node.querySelectorAll) return;
    var hosts = node.querySelectorAll('.ai-loc-map');
    for (var i = 0; i < hosts.length; i++) {
      for (var j = AI_MINI_MAPS.length - 1; j >= 0; j--) if (AI_MINI_MAPS[j].host === hosts[i]) aiMiniMapDestroy(AI_MINI_MAPS[j]);
    }
  }
  function aiMiniMapMount(inst) {
    if (!inst || inst.live || !inst.host) return;
    if (!document.body.contains(inst.host)) return;
    var km = window.kakao && window.kakao.maps;
    if (!km || !km.Map || !km.LatLng) { aiMiniMapFallback(inst); return; }
    var liveOthers = AI_MINI_MAPS.filter(function (o) { return o !== inst && o.live; });
    while (liveOthers.length >= AI_MINI_MAP_MAX) aiMiniMapRelease(liveOthers.shift());
    var host = inst.host;
    host.textContent = '';
    host.classList.remove('is-offline', 'is-closed');
    try {
      var pos = new km.LatLng(Number(inst.lookup.lat), Number(inst.lookup.lng));
      var map = new km.Map(host, { center: pos, level: 4, draggable: true, scrollwheel: false });
      var node = el('div', { class: 'ai-mini-pin' }, [
        el('span', { class: 'ai-mini-pin-label', text: inst.id }),
        el('span', { class: 'omap-pin' }, [el('i')])
      ]);
      var ov = null;
      if (typeof km.CustomOverlay === 'function') ov = new km.CustomOverlay({ map: map, position: pos, content: node, xAnchor: 0.5, yAnchor: 1, clickable: false, zIndex: 5 });
      else if (typeof km.Marker === 'function') ov = new km.Marker({ map: map, position: pos });
      inst.map = map; inst.overlay = ov; inst.live = true;
      host.classList.add('is-live');
      host.dataset.mapState = 'live';
      var idx = AI_MINI_MAPS.indexOf(inst);
      if (idx >= 0 && idx !== AI_MINI_MAPS.length - 1) { AI_MINI_MAPS.splice(idx, 1); AI_MINI_MAPS.push(inst); }
    } catch (e) {
      inst.live = false; inst.map = null; inst.overlay = null;
      aiMiniMapFallback(inst);
    }
  }
  function aiMiniMapActivate(inst) {
    if (!inst || inst.live) return;
    if (kakaoSdkReady()) { aiMiniMapMount(inst); return; }
    ensureKakaoSdk(function (ok) {
      if (!inst.host || !document.body.contains(inst.host) || inst.live) return;
      if (ok && kakaoSdkReady()) aiMiniMapMount(inst); else aiMiniMapFallback(inst);
    });
  }
  function aiMiniMapRemount(inst) {
    if (!inst || inst.live) return;
    var idx = AI_MINI_MAPS.indexOf(inst); if (idx >= 0) AI_MINI_MAPS.splice(idx, 1);
    AI_MINI_MAPS.push(inst);
    if (kakaoSdkReady()) { aiMiniMapMount(inst); return; }
    ensureKakaoSdk(function (ok) {
      if (!inst.host || !document.body.contains(inst.host) || inst.live) return;
      if (ok && kakaoSdkReady()) aiMiniMapMount(inst); else aiMiniMapFallback(inst);
    });
  }
  function buildAILocationCard(x) {
    var id = String(x.id || '');
    var card = el('div', { class: 'ai-loc-card', dataset: { sig: id } });
    var host = el('div', { class: 'ai-loc-map', dataset: { sig: id, mapState: 'offline' }, attrs: { 'aria-label': id + ' 위치 미니 지도' } });
    card.appendChild(host);
    var inst = { id: id, lookup: x, host: host, card: card, map: null, overlay: null, live: false };
    AI_MINI_MAPS.push(inst);
    aiMiniMapFallback(inst);
    var body = el('div', { class: 'ai-loc-body' });
    body.appendChild(el('div', { class: 'ai-loc-top' }, [
      el('button', {
        class: 'ai-loc-idbtn', type: 'button', attrs: { 'aria-label': id + ' 신호 ID 복사', title: '신호 ID 복사' },
        on: { click: function () { copyText(id, '신호 ID가 복사됐어요 · ' + id); } }
      }, [
        el('span', { class: 'ai-loc-id mono', text: id }),
        el('span', { class: 'ai-loc-copyico', attrs: { 'aria-hidden': 'true' }, html: IC.copy })
      ]),
      x.kind ? el('span', { class: 'ai-loc-kind', text: String(x.kind) }) : null
    ]));
    body.appendChild(el('div', { class: 'ai-loc-where', text: aiMetaText(x) }));
    body.appendChild(el('div', { class: 'ai-loc-coord', text: aiFmtCoord(x.lat) + ', ' + aiFmtCoord(x.lng) }));
    var mapBtn = el('button', { class: 'ai-loc-btn', type: 'button', text: '콘솔 지도에서 보기', on: { click: function () { focusSignalLookupOnConsoleMap(x); } } });
    var share = el('a', { class: 'ai-loc-btn ghost', text: '초록불 지도로 열기 ↗', attrs: { target: '_blank', rel: 'noopener noreferrer', 'aria-label': id + ' 초록불 지도로 열기(새 탭)' } });
    share.href = aiShareLink(x);
    body.appendChild(el('div', { class: 'ai-loc-actions' }, [mapBtn, share]));
    card.appendChild(body);
    return { card: card, inst: inst };
  }
  function answerAIFree(q, opts, lookups) {
    AI.lastQuestion = String(q || '');
    if (lookups && lookups.length) { pushLocalBot(buildSignalLocationResponse(lookups, q), opts); return; }
    if (isTrustRuleQuestion(q)) { pushLocalBot(buildTrustResponse(q), opts); return; }
    if (isSolveRequest(q) && !/되돌|undo|이력/i.test(q)) { pushLocalBot(buildSolveResponse(), opts); return; }
    if (/(API|api|Worker|워커|헬스|health|연동\s*(?:지연|오류|상태)|실시간\s*공공|모니터)/.test(q)) { pushLocalBot(buildAPILocalResponse(), opts); return; }
    if (/요약|브리핑|뭐부터|우선|할일|처리/.test(q)) { pushLocalBot(buildSummaryResponse(), opts); return; }
    if (/이상|점검|범위|비정상/.test(q)) { pushLocalBot(buildAnomalyResponse(), opts); return; }
    if (/답변|초안|회신|문의.*답/.test(q)) { pushLocalBot(buildDraftResponse(), opts); return; }
    if (/되돌|undo|복구|취소|이력/i.test(q)) { pushLocalBot(buildUndoResponse(), opts); return; }
    /* 신호 ID 없이 보행자/차량 유형만 물으면 — ID를 알려 주면 공개 데이터로 바로 판단한다고 안내 */
    if (/보행자?\s*신호|보행\s*신호등|보행등|자동차|차량\s*신호|차량등|신호\s*유형|신호\s*종류|무슨\s*신호|어떤\s*신호/.test(q)) {
      pushLocalBot({
        lead: '어느 신호인지 알려 주시면 공개 데이터 기준 신호 유형(보행자 신호등·차량 신호등)을 바로 확인해 드릴게요.',
        lines: [
          { dot: 'blue', text: '신호 ID(예: sg-52113-caa378)를 함께 적거나, 방금 대화에서 신호 ID를 언급한 뒤 「이 신호는 보행자 신호등이야?」처럼 이어서 물어보세요.' },
          { dot: 'blue', text: '신호 유형은 공개 데이터의 flags(보행신호등·차량신호등 비트)와 차량·보행 신호등 수(vehicleSignalCount·pedestrianSignalCount)로 판단해요.' }
        ],
        actions: [{ label: '지도 탭 열기', act: 'goto:map' }]
      }, opts);
      return;
    }
    if (/신호|지도|추가|수정|마커/.test(q)) {
      pushLocalBot({
        lead: '지도·신호 탭에서 신호등을 추가·수정·삭제(소프트 삭제)하고 1탭으로 되돌릴 수 있어요.',
        lines: [
          { dot: 'green', text: '[＋ 신호등 추가]를 누르면 지도를 클릭해 위치를 잡거나 좌표·이름·타입·시간을 직접 입력해 마커를 바로 만들 수 있어요.' },
          { dot: 'blue', text: '목록에서 신호를 고르면 오른쪽 편집 카드에서 초록·점멸·빨강·잠금 여부·이름을 바꿔 [수정 저장]하면 돼요.' },
          { dot: 'amber', text: '삭제는 소프트 삭제(deletedAt 표시·숨김)라 「삭제된 신호 · 복구 대기」의 [복구] 버튼이나 [↶ 되돌리기]로 되살릴 수 있어요. 공유 보정은 「최근 보정」 탭의 [삭제]로 원본 기본값으로 되돌릴 수 있어요(확인 모달 · 감사 로그).' }
        ],
        actions: [{ label: '지도 탭 열기', act: 'goto:map' }, { label: '신호등 추가', act: 'addSignal' }]
      }, opts);
      return;
    }
    pushLocalBot({
      lead: '무슨 일을 도와드릴까요? 아래 빠른 칩을 누르거나 "미처리 요약", "이상값 점검", "답변 초안", "되돌리기"처럼 말해 주세요.',
      actions: [{ label: '미처리 요약', act: 'summary' }, { label: '이상값 점검', act: 'anomaly' }, { label: '답변 초안', act: 'draft' }, { label: '최근 변경 되돌리기 안내', act: 'undo' }]
    }, opts);
  }
  function maybeCloseAINarrow() { if (window.innerWidth < 1220) closeAI(true); }
  /* ── AI 실행 버튼 핸들러 — 모두 "버튼 클릭 → 확인 모달 → [확인 후 실행]"을 거쳐 기존 관리자 함수로 실행 ── */
  function proposeAITicketStatus(ticketNo, next) {
    if (State.mode === 'gate') return;
    var t = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
    if (!t) { toast('대상 문의를 찾을 수 없어요 · ' + ticketNo, 'warn'); return; }
    if (t.status === next) { toast('이미 [' + (STATUS_LABEL[next] || next) + '] 상태예요', 'info'); return; }
    openConfirmModal({
      kind: 'ai-ticket-status',
      title: '문의 상태 변경 확인 (AI 제안)',
      desc: '작업 도우미 AI가 「' + ticketNo + '」 문의 상태를 [' + (STATUS_LABEL[next] || next) + '](으)로 바꿀 것을 제안했어요. 아직 바뀌지 않았어요. [확인 후 실행]을 누르면 적용돼요.',
      lines: [
        { dot: 'amber', text: '대상 · ' + ticketNo + ' · ' + (t.ticket_type || '문의') + ' · ' + (t.region || '지역 미지정') },
        { dot: 'blue', text: '변경 · 상태 [' + (STATUS_LABEL[t.status] || t.status) + '] → [' + (STATUS_LABEL[next] || next) + ']' }
      ],
      confirmLabel: '확인 후 실행 (' + (STATUS_LABEL[next] || next) + ')',
      run: function () {
        Promise.resolve(onTicketStatusChange(ticketNo, next, null)).then(function () {
          var nt = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
          if (nt && nt.status === next) {
            pushAIBot({ skipAutoActions: true, lead: '문의 ' + ticketNo + ' 상태를 [' + (STATUS_LABEL[next] || next) + '](으)로 바꿨어요.', actions: [{ label: '문의 카드 보기', act: 'showTicket:' + ticketNo }, { label: '문의·제보 탭 열기', act: 'goto:tickets' }] });
          } else {
            pushAIBot({ skipAutoActions: true, lead: '상태를 바꾸지 못했어요. 문의 카드에서 다시 확인해 주세요.' });
          }
        });
      }
    });
  }
  function proposeAICommentMod(commentId, action) {
    if (State.mode === 'gate') return;
    var c = State.comments.find(function (x) { return String(x.comment_id) === String(commentId); });
    if (!c) { toast('대상 댓글을 찾을 수 없어요 · #' + commentId, 'warn'); return; }
    var actionLabel = action === 'restore' ? '공개 복구' : action === 'remove' ? '숨김 유지' : '숨김 처리';
    var nextLabel = action === 'restore' ? '공개(visible)' : action === 'remove' ? '숨김 확정(removed)' : '검토 대기(hidden_pending_review)';
    var expect = action === 'restore' ? 'visible' : action === 'remove' ? 'removed' : 'hidden_pending_review';
    openConfirmModal({
      kind: 'ai-comment-mod',
      title: '댓글 ' + actionLabel + ' 확인 (AI 제안)',
      desc: '작업 도우미 AI가 댓글 #' + commentId + ' (' + (c.author_nick || '이웃') + ')을(를) [' + actionLabel + '] 할 것을 제안했어요. 아직 바뀌지 않았어요. [확인 후 실행]을 누르면 적용돼요.',
      lines: [
        { dot: 'amber', text: '대상 · 댓글 #' + commentId + ' · ' + (c.author_nick || '이웃') + ' · 현재 ' + (MOD_LABEL[c.moderation_status] || c.moderation_status) },
        { dot: 'blue', text: '내용 · ' + truncate(String(c.body || '').replace(/\s+/g, ' '), 70) },
        { dot: 'green', text: '변경 · [' + (MOD_LABEL[c.moderation_status] || c.moderation_status) + '] → [' + nextLabel + ']' }
      ],
      confirmLabel: '확인 후 실행 (' + actionLabel + ')',
      run: function () {
        Promise.resolve(moderateComment(commentId, action)).then(function () {
          var nc = State.comments.find(function (x) { return String(x.comment_id) === String(commentId); });
          if (nc && nc.moderation_status === expect) {
            pushAIBot({ skipAutoActions: true, lead: '댓글 #' + commentId + '을(를) [' + actionLabel + '] 했어요.', actions: [{ label: '댓글·신고 탭 열기', act: 'goto:comments' }] });
          } else {
            pushAIBot({ skipAutoActions: true, lead: '댓글 #' + commentId + '을(를) [' + actionLabel + '] 하지 못했어요. 댓글·신고 탭에서 다시 확인해 주세요.' });
          }
        });
      }
    });
  }
  /* AI [신뢰 회원으로 변경] — 클릭해야만 확인 모달이 뜨고, [확인 후 실행]을 눌러야 admin_set_trust_level RPC 가 호출됩니다. */
  function proposeAITrustLevel(uid, level) {
    if (State.mode === 'gate') return;
    if (!canEditTrust()) { toast('최고관리자(admin)만 신뢰 등급을 변경할 수 있어요.', 'warn'); return; }
    var u = findUser(uid);
    if (!u) { toast('대상 회원을 찾을 수 없어요 · ' + shortUid(uid), 'warn'); return; }
    var lv = normalizeTrustLevel(level);
    var prev = normalizeTrustLevel(u.trust_level);
    if (prev === lv) { toast('이미 [' + trustLabel(lv) + '] 등급이에요', 'info'); return; }
    var actionLabel = lv === 'caution' ? '주의로 변경' : lv === 'normal' ? '일반으로 변경' : '신뢰 회원으로 변경';
    openConfirmModal({
      kind: 'ai-trust-level',
      badge: '관리자 확인 필요 · AI 제안',
      title: '신뢰 등급 변경 확인 (AI 제안)',
      desc: '작업 도우미 AI가 「' + (u.nickname || '회원') + '」 회원의 신뢰 등급을 [' + trustLabel(prev) + '] → [' + trustLabel(lv) + '](으)로 바꿀 것을 제안했어요. 아직 바뀌지 않았어요. [확인 후 실행]을 누르면 적용돼요.',
      lines: [
        { dot: 'amber', text: '대상 · ' + (u.nickname || '회원') + ' · ' + (u.email || '이메일 정보 없음') + ' · 추천 ' + fmtNum(u.endorsement_count) + ' · 초대 ' + fmtNum(u.invite_count) },
        { dot: 'blue', text: '변경 · [' + trustLabel(prev) + '] → [' + trustLabel(lv) + ']' },
        { dot: 'green', text: '저장 · admin_set_trust_level RPC · 회원 탭 배지와 최근 보정 카드에 바로 반영' }
      ],
      confirmLabel: '확인 후 실행 (' + actionLabel + ')',
      run: function () {
        Promise.resolve(saveTrustLevel(u.user_id, lv, u.trust_note || '')).then(function (r) {
          var nu = findUser(uid);
          if (r && r.ok && nu && normalizeTrustLevel(nu.trust_level) === lv) {
            pushAIBot({ skipAutoActions: true, lead: '「' + (nu.nickname || '회원') + '」 회원을 [' + trustLabel(lv) + '] 등급으로 변경했어요.', actions: [{ label: '회원 탭 열기', act: 'goto:users' }] });
          } else {
            var why = (r && r.error) || '권한 또는 네트워크 오류';
            pushAIBot({ skipAutoActions: true, lead: '신뢰 등급을 변경하지 못했어요 · ' + why + '\n회원 탭에서 다시 확인해 주세요.', actions: [{ label: '회원 탭 열기', act: 'goto:users' }] });
          }
        });
      }
    });
  }
  function proposeAISendDraft(ticketNo) {
    if (State.mode === 'gate') return;
    var t = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
    if (!t) { toast('대상 문의를 찾을 수 없어요 · ' + ticketNo, 'warn'); return; }
    var draft = (AI.lastDraft && AI.lastDraftTicket === ticketNo) ? AI.lastDraft : makeDraft(t);
    draft = String(draft || '').trim();
    if (!draft) { toast('보낼 답장 초안이 비어 있어요', 'warn'); return; }
    if (draft.length > REPLY_MAX) draft = draft.slice(0, REPLY_MAX);
    var preview = truncate(draft.replace(/\s+/g, ' '), 120);
    openConfirmModal({
      kind: 'ai-ticket-reply',
      title: '답장 초안 전송 확인 (AI 제안)',
      desc: '작업 도우미 AI가 만든 답장 초안을 「' + ticketNo + '」 문의에 운영팀 답장으로 저장할 것을 제안했어요. 아직 저장되지 않았어요. [확인 후 전송]을 누르면 사용자의 「내 문의」에 답장이 표시돼요.',
      lines: [
        { dot: 'amber', text: '대상 · ' + ticketNo + ' · ' + (t.ticket_type || '문의') + ' · ' + (t.region || '지역 미지정') },
        { dot: 'blue', text: '초안 · ' + preview + (draft.length > 120 ? ' (총 ' + draft.length + '자)' : '') }
      ],
      confirmLabel: '확인 후 전송',
      run: function () {
        var r = replyUi(ticketNo);
        r.text = draft; r.editing = true; r.error = ''; r.busy = false;
        Promise.resolve(sendTicketReply(ticketNo, false)).then(function () {
          var nt = State.tickets.find(function (x) { return x.ticket_no === ticketNo; });
          if (nt && String(nt.admin_reply || '') === draft) {
            pushAIBot({ skipAutoActions: true, lead: '답장을 보냈어요 · 「' + ticketNo + '」 사용자가 「내 문의」에서 확인할 수 있어요.', actions: [{ label: '문의 카드 보기', act: 'showTicket:' + ticketNo }, { label: '문의·제보 탭 열기', act: 'goto:tickets' }] });
          } else {
            var err = replyUi(ticketNo).error || '권한 또는 네트워크 오류';
            pushAIBot({ skipAutoActions: true, lead: '답장을 보내지 못했어요 · ' + err + '\n문의 카드의 답장 입력칸에서 내용을 확인한 뒤 다시 시도해 주세요.', actions: [{ label: '문의 카드 보기', act: 'showTicket:' + ticketNo }] });
          }
        });
      }
    });
  }
  function waitApiIdle(ms) {
    var start = Date.now();
    return new Promise(function (resolve) {
      (function poll() {
        if (!State.api.busy || Date.now() - start >= ms) { resolve(); return; }
        setTimeout(poll, 120);
      })();
    });
  }
  function buildAPIStatusResponse() {
    var models = ['health', 'ulsan', 'seoul'].map(apiRowModel);
    var okN = models.filter(function (m) { return m.state === 'ok'; }).length;
    var badN = models.filter(function (m) { return m.state === 'err' || m.state === 'warn'; }).length;
    var lead = '실시간 API 상태를 다시 확인했어요. ' + (badN ? ((okN ? okN + '개 정상 · ' : '') + badN + '개 확인 필요') : '3개 모두 정상') + '.';
    var lines = models.map(function (m) {
      return {
        dot: m.state === 'ok' ? 'green' : m.state === 'warn' ? 'amber' : m.state === 'err' ? 'red' : 'blue',
        text: m.name + ' · ' + m.badge + ' · ' + m.http + (m.ms != null ? ' · ' + m.ms + 'ms' : '') + (m.sub ? ' — ' + m.sub : '')
      };
    });
    return {
      lead: lead, lines: lines, skipAutoActions: true,
      actions: [{ label: 'API 상태 다시 체크', act: 'apiRecheck', kind: 'run' }, { label: '통계·잠금 탭 열기', act: 'goto:stats', kind: 'go' }]
    };
  }
  async function runAIAPICheck() {
    if (State.mode === 'gate') return;
    if (State.mode !== 'live') {
      pushAIBot({ skipAutoActions: true, lead: '데모 미리보기에서는 실시간 API 모니터를 조회하지 않아요. 로그인한 운영 콘솔에서 [API 상태 다시 체크]를 누르면 실제 상태를 확인해 드려요.', actions: [{ label: '통계·잠금 탭 열기', act: 'goto:stats' }] });
      return;
    }
    toast('실시간 API 상태를 다시 확인하고 있어요…', 'info');
    await waitApiIdle(9000);
    if (State.mode !== 'live') return;
    try { await apiRefresh(true, { silent: true }); } catch (e) {}
    pushAIBot(buildAPIStatusResponse());
  }
  function runAIAction(act) {
    if (!act) return;
    if (act.indexOf('goto:') === 0) {
      var tab = act.slice(5);
      if (tab === 'history') {
        switchTab('map');
        State.historyOpen = true; $('historyLog').hidden = false;
        $('historyBtn').setAttribute('aria-expanded', 'true');
        renderMapPanel();
        try { $('historyLog').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
      } else if (TABS[tab]) switchTab(tab);
      maybeCloseAINarrow();
      return;
    }
    if (act.indexOf('showTicket:') === 0) {
      var no = act.slice(10);
      State.selectedTicketNo = no; State.filterType = 'all'; State.filterStatus = 'all'; State.tab = 'tickets'; State.unseen.tickets = 0;
      renderAll(); maybeCloseAINarrow();
      toast('문의 카드로 이동했어요 · ' + no, 'info');
      return;
    }
    if (act.indexOf('draftFor:') === 0) { State.selectedTicketNo = act.slice(9); AI.lastQuestion = ''; pushAIBot(buildDraftResponse()); return; }
    if (act === 'draftOldest') {
      var p = pendingTicketsSorted();
      State.selectedTicketNo = p.length ? p[0].ticket_no : null;
      AI.lastQuestion = '';
      pushAIBot(buildDraftResponse());
      return;
    }
    if (act.indexOf('ticketStatus:') === 0) {
      var tp = act.split(':');
      proposeAITicketStatus(tp[1], tp[2]);
      return;
    }
    if (act.indexOf('commentMod:') === 0) {
      var cp = act.split(':');
      proposeAICommentMod(cp[1], cp[2]);
      return;
    }
    if (act.indexOf('sendDraft:') === 0) { proposeAISendDraft(act.slice(10)); return; }
    if (act.indexOf('trustLevel:') === 0) { var tl = act.split(':'); proposeAITrustLevel(tl[1], tl[2]); return; }
    if (act === 'apiRecheck') { runAIAPICheck(); return; }
    switch (act) {
      case 'summary': case 'anomaly': case 'draft': case 'undo': runQuick(act); break;
      case 'copyDraft':
        if (AI.lastDraft) copyText(AI.lastDraft, '답변 초안이 복사됐어요');
        else toast('복사할 답변 초안이 없어요. 먼저 「답변 초안」을 눌러 주세요.', 'warn');
        break;
      case 'doUndo':
        /* AI는 직접 되돌리지 않습니다 — 확인 모달을 띄우는 제안만 합니다. */
        proposeAIUndo();
        break;
      case 'addSignal':
        switchTab('map'); maybeCloseAINarrow();
        if (State.tab === 'map') openAddForm();
        break;
      default: break;
    }
  }
  function openAI() {
    if (State.mode === 'gate') return;
    AI.open = true;
    document.body.classList.add('ai-open');
    $('aiDrawer').classList.add('open');
    $('aiDrawer').setAttribute('aria-hidden', 'false');
    $('aiBackdrop').hidden = window.innerWidth >= 1220;
    if (!AI.greeted) { AI.greeted = true; AI.lastQuestion = ''; pushAIBot(buildAIGreeting()); }
    updateAI();
  }
  function closeAI(silent) {
    AI.open = false;
    document.body.classList.remove('ai-open');
    var d = $('aiDrawer'); if (d) { d.classList.remove('open'); d.setAttribute('aria-hidden', 'true'); }
    var bd = $('aiBackdrop'); if (bd) bd.hidden = true;
    if (!silent) { try { var f = $('aiFab'); if (f) f.focus({ preventScroll: true }); } catch (e) {} }
  }
  async function handleAIAsk(q) {
    /* 로그인(live) 상태면 Workers AI(POST /api/ai/admin)로 진짜 AI 답변을 받는다. 데모·게이트는 로컬 규칙. */
    if (State.mode === 'live' && State.sb) { sendAIQuestion(q); return; }
    var lookups = [];
    try { lookups = await lookupSignalsForQuestion(q); } catch (e) { lookups = []; }
    answerAIFree(q, null, lookups);
  }
  function onAIFormSubmit(e) {
    if (e && e.preventDefault) e.preventDefault();
    var q = $('aiInput').value.trim();
    if (!q) return;
    $('aiInput').value = '';
    addAIMessage('user', truncate(q, 200));
    handleAIAsk(q);
  }


  /* ══════════════════════════ ⑧ 회원 관리 (최고관리자 전용 · 활동 내역 · 실시간) ══════════════════════════
     · 회원 목록은 Supabase RPC admin_list_users(), 활동 상세는 admin_user_activity(p_user_id) 로 읽습니다.
       두 함수 모두 DB 에서 is_admin() 을 검사하는 security definer RPC (supabase/admin_users.sql).
     · 부관리자(moderator)는 현장 안내문만 보고 RPC 를 호출하지 않습니다.
     · SQL 미실행(PGRST202 / 42883 / 404)이면 "admin_users.sql 적용 대기 중" 배너만 띄우고
       깨지지 않습니다.
     · 실시간: signal_edits · signal_comments · support_tickets 이벤트로 통계와 열린 상세 내역을
       즉시 갱신하고, user_profiles INSERT(신규 가입)는 목록을 다시 읽습니다.
       회원 탭이 열려 있는 동안 30초마다 자동 재조회합니다. */
  function canViewUsers() { return State.mode === 'demo' || (State.mode === 'live' && State.role === 'admin'); }
  function tsOf(iso) { var t = new Date(iso).getTime(); return isFinite(t) ? t : 0; }
  function shortUid(uid) {
    var s = String(uid || '');
    if (!s) return '—';
    if (s.indexOf('demo-') === 0) return s;
    return s.length > 13 ? (s.slice(0, 8) + '…' + s.slice(-4)) : s;
  }
  function fmtDay(iso) {
    var d = new Date(iso); if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate());
  }
  function findUser(uid) {
    var id = String(uid || '');
    if (!id) return null;
    for (var i = 0; i < State.users.list.length; i++) if (State.users.list[i].user_id === id) return State.users.list[i];
    return null;
  }
  function isUsersPendingError(res) {
    var err = res && res.error ? res.error : res;
    if (!err) return false;
    var c = String(err.code || '');
    var m = String(err.message || '');
    var st = Number((res && res.status) || err.status || 0);
    if (c === 'PGRST202' || c === '42883' || c === '404' || st === 404) return true;
    return /admin_list_users|admin_user_activity|could not find the function|function .* does not exist/i.test(m);
  }

  /* ── 회원 신뢰 등급 (community_phase2.sql) ────────────────────────────────
     · user_profiles 의 trust_level · trust_note · trust_updated_at · referred_by 와
       trust_endorsements.target_user_id 를 최고관리자만 읽어 State.trustMap 에 모읍니다.
     · admin_list_users 가 trust_level·endorsement_count·invite_count 를 함께 돌려주면 그 값도 삽니다.
     · SQL 미적용(42703·PGRST202·42883·42501 등)이면 조용히 trustPending 만 켜고 회원 탭은 그대로 동작합니다. */
  function canEditTrust() { return State.mode === 'demo' || (State.mode === 'live' && State.role === 'admin'); }
  function trustLevelForUid(uid) {
    var id = String(uid || '');
    if (!id) return 'normal';
    var m = State.trustMap && State.trustMap[id];
    if (m) return normalizeTrustLevel(m.trust_level);
    var u = findUser(id);
    return u ? normalizeTrustLevel(u.trust_level) : 'normal';
  }
  function renderTrustDependent() {
    if (State.tab === 'users') { renderUsers(); if (State.users.detailOpen) renderUserDrawer(); }
    if (State.tab === 'edits') renderEdits();
  }
  function applyTrustMetaToUsers() {
    (State.users.list || []).forEach(function (u) {
      var m = State.trustMap ? State.trustMap[String(u.user_id)] : null;
      if (!m) return;
      if (m.trust_level != null) u.trust_level = normalizeTrustLevel(m.trust_level);
      if (m.trust_note != null) u.trust_note = String(m.trust_note).slice(0, TRUST_NOTE_MAX);
      if (m.trust_updated_at != null) u.trust_updated_at = String(m.trust_updated_at || '');
      if (m.invite_count != null) u.invite_count = Math.max(0, Number(m.invite_count) || 0);
      if (m.endorsement_count != null) u.endorsement_count = Math.max(0, Number(m.endorsement_count) || 0);
    });
  }
  async function loadTrustMeta(silent) {
    var U = State.users;
    if (State.mode !== 'live' || !State.sb || State.role !== 'admin') return;
    if (U.trustLoading) return;
    U.trustLoading = true;
    var p1 = null, p2 = null;
    try { p1 = await State.sb.from('user_profiles').select('user_id,trust_level,trust_note,trust_updated_at,referred_by').limit(2000); }
    catch (e) { p1 = { error: e }; }
    try { p2 = await State.sb.from('trust_endorsements').select('target_user_id').limit(5000); }
    catch (e) { p2 = { error: e }; }
    U.trustLoading = false;
    if (State.mode !== 'live' || !State.sb || State.role !== 'admin') return;
    if (p1 && p1.error) {
      if (isExpiredError(p1.error)) { handleSessionExpired(); return; }
      U.trustLoaded = true;
      if (isTrustSqlError(p1.error)) {
        U.trustPending = true;
        State.trustMap = {};
        applyTrustMetaToUsers();
        renderTrustDependent();
      }
      return;
    }
    var map = {}, invCount = {}, endCount = {};
    var rows = Array.isArray(p1 && p1.data) ? p1.data : [];
    rows.forEach(function (r) {
      var uid = String((r && r.user_id) || '');
      if (!uid) return;
      map[uid] = {
        trust_level: normalizeTrustLevel(r.trust_level),
        trust_note: r.trust_note ? String(r.trust_note).slice(0, TRUST_NOTE_MAX) : '',
        trust_updated_at: r.trust_updated_at ? String(r.trust_updated_at) : '',
        endorsement_count: null,
        invite_count: 0
      };
      if (r.referred_by) { var ref = String(r.referred_by); invCount[ref] = (invCount[ref] || 0) + 1; }
    });
    Object.keys(map).forEach(function (uid) { map[uid].invite_count = invCount[uid] || 0; });
    if (p2 && !p2.error && Array.isArray(p2.data)) {
      p2.data.forEach(function (r) {
        var t = String((r && r.target_user_id) || '');
        if (t) endCount[t] = (endCount[t] || 0) + 1;
      });
      Object.keys(map).forEach(function (uid) { map[uid].endorsement_count = endCount[uid] || 0; });
    }
    State.trustMap = map;
    U.trustLoaded = true;
    U.trustPending = false;
    applyTrustMetaToUsers();
    renderTrustDependent();
  }
  function applyTrustChange(uid, lv, note, iso) {
    var id = String(uid || '');
    if (!id) return;
    var lvl = normalizeTrustLevel(lv);
    var nt = String(note == null ? '' : note).trim().slice(0, TRUST_NOTE_MAX);
    if (!State.trustMap) State.trustMap = {};
    var m = State.trustMap[id] || (State.trustMap[id] = { trust_level: 'normal', trust_note: '', trust_updated_at: '', endorsement_count: null, invite_count: 0 });
    m.trust_level = lvl; m.trust_note = nt; m.trust_updated_at = iso || new Date().toISOString();
    var u = findUser(id);
    if (u) { u.trust_level = lvl; u.trust_note = nt; u.trust_updated_at = m.trust_updated_at; }
    var te = State.trustEdit;
    if (te && te.uid === id) { te.level = lvl; te.note = nt; te.dirty = false; }
    if (State.tab === 'users') { renderUsers(); if (State.users.detailOpen) renderUserDrawer(); }
    if (State.tab === 'edits') renderEdits();
  }
  /* 확인 모달의 [등급 저장] 뒤에만 호출됩니다. 데모는 즉시 반영, 실서버는 admin_set_trust_level RPC. */
  async function saveTrustLevel(uid, level, note) {
    var id = String(uid || '');
    var lv = normalizeTrustLevel(level);
    var nt = String(note == null ? '' : note).trim().slice(0, TRUST_NOTE_MAX);
    var te = State.trustEdit;
    var mine = (te && te.uid === id) ? te : null;
    if (!id) return { ok: false, error: '대상 회원을 찾을 수 없어요', pending: false };
    if (!canEditTrust()) {
      var only = '최고관리자(admin)만 신뢰 등급을 변경할 수 있어요.';
      if (mine) mine.error = only;
      toast(only, 'warn');
      return { ok: false, error: only, pending: false };
    }
    if (State.mode === 'demo') {
      if (mine) { mine.busy = false; mine.error = ''; mine.msg = ''; }
      applyTrustChange(id, lv, nt, new Date().toISOString());
      if (mine) { mine.error = ''; mine.msg = '등급을 저장했어요 · ' + trustLabel(lv) + ' · 데모(서버 미전송)'; }
      var du = findUser(id);
      toast('신뢰 등급을 저장했어요 · ' + ((du && du.nickname) || '회원') + ' → ' + trustLabel(lv) + ' · 데모(서버 미전송)', 'ok');
      if (State.tab === 'users') { renderUsers(); if (State.users.detailOpen) renderUserDrawer(); }
      return { ok: true, error: '', pending: false };
    }
    if (State.mode !== 'live' || !State.sb) return { ok: false, error: '연결되지 않았어요', pending: false };
    if (mine) { mine.busy = true; mine.error = ''; mine.msg = ''; }
    renderTrustDependent();
    var res = null;
    try { res = await State.sb.rpc('admin_set_trust_level', { p_user_id: id, p_level: lv, p_note: nt || null }); }
    catch (e) { res = { error: e }; }
    if (mine) mine.busy = false;
    var err = res && res.error;
    if (err) {
      if (isExpiredError(err)) { handleSessionExpired(); return { ok: false, error: '세션이 만료됐어요', pending: false }; }
      var sqlPending = isTrustSqlError(err);
      var msg = sqlPending ? TRUST_SQL_MSG : ('신뢰 등급을 저장하지 못했어요 · ' + (err.message || err.code || '오류'));
      if (sqlPending) {
        State.users.trustPending = true;
        if (mine) { mine.error = TRUST_SQL_MSG; mine.msg = ''; }
        toast(TRUST_SQL_MSG, 'warn');
      } else {
        if (mine) { mine.error = msg; mine.msg = ''; }
        toast(msg, 'err');
      }
      renderTrustDependent();
      return { ok: false, error: msg, pending: sqlPending };
    }
    applyTrustChange(id, lv, nt, new Date().toISOString());
    if (mine) { mine.error = ''; mine.msg = '등급을 저장했어요 · ' + trustLabel(lv); }
    var u = findUser(id);
    toast('신뢰 등급을 저장했어요 · ' + ((u && u.nickname) || '회원') + ' → ' + trustLabel(lv), 'ok');
    renderTrustDependent();
    return { ok: true, error: '', pending: false };
  }
  function proposeTrustLevelSave(u, level, note) {
    if (State.mode === 'gate' || !u) return;
    if (!canEditTrust()) { toast('최고관리자(admin)만 신뢰 등급을 변경할 수 있어요.', 'warn'); return; }
    var lv = normalizeTrustLevel(level);
    var prev = normalizeTrustLevel(u.trust_level);
    var nt = String(note == null ? '' : note).trim();
    var te = State.trustEdit;
    if (nt.length > TRUST_NOTE_MAX) {
      if (te) { te.error = '메모는 ' + TRUST_NOTE_MAX + '자 이하로 적어 주세요.'; te.msg = ''; }
      renderTrustDependent();
      return;
    }
    if (lv === prev && nt === String(u.trust_note || '')) {
      if (te) { te.error = ''; te.msg = '이미 같은 등급이에요 · ' + trustLabel(lv); }
      renderTrustDependent();
      return;
    }
    openConfirmModal({
      kind: 'trust-level',
      badge: '관리자 확인 필요 · 신뢰 등급',
      title: '신뢰 등급 변경 확인',
      desc: '「' + (u.nickname || '회원') + '」 회원의 신뢰 등급을 [' + trustLabel(prev) + '] → [' + trustLabel(lv) + '](으)로 바꿉니다. 아직 바뀌지 않았어요. [등급 저장]을 누르면 적용되고 회원 탭과 최근 보정 배지에 바로 반영됩니다.',
      lines: [
        { dot: 'amber', text: '대상 · ' + (u.nickname || '회원') + ' · ' + (u.email || '이메일 정보 없음') },
        { dot: 'blue', text: '변경 · [' + trustLabel(prev) + '] → [' + trustLabel(lv) + ']' },
        { dot: 'green', text: '메모 · ' + (nt || '없음') }
      ],
      confirmLabel: '등급 저장',
      run: function () { saveTrustLevel(u.user_id, lv, nt); }
    });
  }
  function onTrustSaveClick() {
    var U = State.users;
    var u = findUser(U.selectedId);
    if (!u) return;
    var te = State.trustEdit;
    if (te && te.busy) return;
    proposeTrustLevelSave(u, te ? te.level : u.trust_level, te ? te.note : u.trust_note);
  }

  async function loadUsersData(silent) {
    var U = State.users;
    if (State.mode === 'demo') { renderUsers(); return; }
    if (State.mode !== 'live' || !State.sb) return;
    if (!canViewUsers()) {
      U.list = []; U.loaded = true; U.loading = false; U.error = ''; U.pending = false;
      if (State.tab === 'users') renderUsers();
      renderNav();
      return;
    }
    if (U.loading) return;
    U.loading = true;
    if (!silent && State.tab === 'users') renderUsers();
    var res;
    try { res = await State.sb.rpc('admin_list_users'); }
    catch (e) { res = { error: e }; }
    U.loading = false;
    if (res && res.error) {
      if (isExpiredError(res.error)) { handleSessionExpired(); return; }
      var ec = String(res.error.code || '');
      var em = String(res.error.message || '');
      if (isUsersPendingError(res)) { U.pending = true; U.error = ''; U.list = []; }
      else if (ec === '42501' || /ADMIN_ONLY/i.test(em)) { U.pending = false; U.list = []; U.error = USERS_ONLY_MSG; }
      else { U.pending = false; U.error = '회원 목록을 불러오지 못했어요 · ' + (em || ec || '오류'); }
      U.loaded = true;
      if (State.tab === 'users') renderUsers();
      renderNav();
      return;
    }
    U.pending = false; U.error = '';
    U.list = (Array.isArray(res && res.data) ? res.data : []).map(normalizeUser).filter(function (u) { return !!u.user_id; });
    applyTrustMetaToUsers();
    U.loaded = true; U.lastAt = Date.now();
    if (State.tab === 'users') renderUsers();
    renderNav();
    if (State.role === 'admin') loadTrustMeta(true);
  }

  async function loadUserActivity(uid, silent) {
    var U = State.users;
    if (!uid || State.mode !== 'live' || !State.sb || !canViewUsers()) return;
    if (!silent) { U.detailLoading = true; U.detail = null; U.detailError = ''; U.detailPending = false; renderUserDrawer(); }
    var res;
    try { res = await State.sb.rpc('admin_user_activity', { p_user_id: uid }); }
    catch (e) { res = { error: e }; }
    if (State.users.selectedId !== uid) return;
    U.detailLoading = false;
    if (res && res.error) {
      if (isExpiredError(res.error)) { handleSessionExpired(); return; }
      var ec = String(res.error.code || '');
      var em = String(res.error.message || '');
      if (isUsersPendingError(res)) { U.detailPending = true; U.detailError = ''; }
      else if (ec === '42501' || /ADMIN_ONLY/i.test(em)) { U.detailError = USERS_ONLY_MSG; }
      else { U.detailError = '활동 내역을 불러오지 못했어요 · ' + (em || ec || '오류'); }
      if (U.detailOpen) renderUserDrawer();
      return;
    }
    U.detailPending = false; U.detailError = '';
    U.detail = normalizeUserActivity(res && res.data ? res.data : null);
    if (U.detailOpen) renderUserDrawer();
  }

  function openUserDetail(uid) {
    var U = State.users;
    if (!uid || !canViewUsers()) return;
    U.selectedId = String(uid);
    U.detailOpen = true;
    U.detailTab = 'all';
    U.detail = null; U.detailError = ''; U.detailPending = false; U.detailLoading = true;
    var pu0 = findUser(uid);
    State.trustEdit = { uid: String(uid), level: normalizeTrustLevel(pu0 ? pu0.trust_level : 'normal'), note: pu0 ? (pu0.trust_note || '') : '', busy: false, dirty: false, error: '', msg: '' };
    renderUsers();
    renderUserDrawer();
    if (State.mode === 'demo') {
      U.detail = demoUserActivity(uid);
      U.detailLoading = false;
      renderUserDrawer();
      return;
    }
    loadUserActivity(String(uid), false);
  }

  function closeUserDrawer() {
    var U = State.users;
    U.detailOpen = false; U.selectedId = null; U.detail = null; U.detailError = ''; U.detailPending = false; U.detailLoading = false;
    var d = $('userDrawer'); if (d) { d.classList.remove('open'); d.setAttribute('aria-hidden', 'true'); }
    var bd = $('userDrawerBackdrop'); if (bd) bd.hidden = true;
    document.body.classList.remove('user-drawer-open');
    if (State.tab === 'users' && (State.mode === 'demo' || State.mode === 'live')) renderUsers();
  }

  function stopUsersWatch() {
    var U = State.users;
    if (U.pollTimer) { clearInterval(U.pollTimer); U.pollTimer = null; }
    if (U.reloadTimer) { clearTimeout(U.reloadTimer); U.reloadTimer = null; }
  }
  function startUsersWatch() {
    stopUsersWatch();
    if (State.mode !== 'live' || State.tab !== 'users' || !canViewUsers()) return;
    State.users.pollTimer = setInterval(function () {
      if (State.mode !== 'live' || State.tab !== 'users' || !canViewUsers()) return;
      if (document.visibilityState === 'hidden') return;
      loadUsersData(true);
      if (State.users.detailOpen && State.users.selectedId) loadUserActivity(State.users.selectedId, true);
    }, USERS_POLL_MS);
  }
  function usersOnVisibility() {
    if (State.mode !== 'live' || State.tab !== 'users' || !canViewUsers()) return;
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - (State.users.lastAt || 0) >= USERS_POLL_MS) loadUsersData(true);
    if (State.users.detailOpen && State.users.selectedId) loadUserActivity(State.users.selectedId, true);
  }
  function scheduleUsersReload(delay) {
    var U = State.users;
    if (U.reloadTimer) clearTimeout(U.reloadTimer);
    U.reloadTimer = setTimeout(function () {
      U.reloadTimer = null;
      if (State.mode !== 'live' || !canViewUsers()) return;
      loadUsersData(true);
      if (U.detailOpen && U.selectedId) loadUserActivity(U.selectedId, true);
    }, delay == null ? 700 : delay);
  }

  /* 실시간 이벤트 → 회원 탭 통계와 열린 상세 내역에 즉시 반영 */
  function applyRealtimeToUsers(table, ev, row, old) {
    if (!canViewUsers()) return;
    var U = State.users;
    if (table === 'user_profiles') {
      if (ev === 'INSERT') {
        var pn = row && row.nickname ? String(row.nickname) : '새 회원';
        toast('실시간 수신 · 새 회원 가입 · ' + pn, 'info');
        scheduleUsersReload(700);
      }
      return;
    }
    var uid = '', kind = '';
    if (table === 'signal_edits' && ev === 'INSERT') {
      uid = row && row.editor_id ? String(row.editor_id) : '';
      kind = 'edit';
    } else if (table === 'signal_comments' && ev === 'INSERT') {
      uid = row && row.author_id ? String(row.author_id) : '';
      kind = 'comment';
    } else if (table === 'support_tickets' && ev === 'INSERT') {
      uid = row && row.user_id ? String(row.user_id) : '';
      kind = 'ticket';
    } else if (table === 'support_tickets' && ev === 'UPDATE') {
      uid = String((row && row.user_id) || (old && old.user_id) || '');
      if (uid && U.detailOpen && U.detail && String(U.selectedId) === uid) {
        var nt = normalizeTicket(row);
        var tarr = U.detail.tickets || [];
        for (var i = 0; i < tarr.length; i++) if (tarr[i].ticket_no === nt.ticket_no) { tarr[i] = nt; break; }
        if (State.tab === 'users') renderUserDrawer();
      }
      return;
    } else if (table === 'support_tickets' && ev === 'DELETE') {
      /* 사용자가 본인 문의를 삭제하면 열린 회원 상세의 문의 타임라인과 문의 수에서도 빼 줍니다. */
      var dno = String((old && old.ticket_no) || (row && row.ticket_no) || '');
      uid = String((old && old.user_id) || (row && row.user_id) || '');
      if (uid && U.detailOpen && U.detail && String(U.selectedId) === uid && dno) {
        U.detail.tickets = (U.detail.tickets || []).filter(function (tk) { return tk.ticket_no !== dno; });
        if (State.tab === 'users') renderUserDrawer();
      }
      if (uid) {
        var du = findUser(uid);
        if (du) du.ticket_count = Math.max(0, (du.ticket_count || 0) - 1);
        if (State.tab === 'users') renderUsers();
      }
      return;
    } else if (table === 'signal_comments' && ev === 'UPDATE') {
      uid = String((row && row.author_id) || (old && old.author_id) || '');
      if (uid && U.detailOpen && U.detail && String(U.selectedId) === uid) {
        var nc = normalizeComment(row);
        var carr = U.detail.comments || [];
        for (var j = 0; j < carr.length; j++) if (String(carr[j].comment_id) === String(nc.comment_id)) { carr[j] = nc; break; }
        if (State.tab === 'users') renderUserDrawer();
      }
      return;
    } else {
      return;
    }
    if (!uid) return;
    var u = findUser(uid);
    if (!u) { scheduleUsersReload(700); return; }
    if (kind === 'edit') u.edit_count = Math.max(0, (u.edit_count || 0) + 1);
    else if (kind === 'comment') u.comment_count = Math.max(0, (u.comment_count || 0) + 1);
    else if (kind === 'ticket') u.ticket_count = Math.max(0, (u.ticket_count || 0) + 1);
    if (U.detailOpen && U.detail && String(U.selectedId) === uid) {
      if (kind === 'edit') {
        var ne = normalizeEdit(row);
        var earr = U.detail.edits || (U.detail.edits = []);
        if (!earr.some(function (x) { return String(x.edit_id) === String(ne.edit_id); })) earr.unshift(ne);
      } else if (kind === 'comment') {
        var ncc = normalizeComment(row);
        var c2 = U.detail.comments || (U.detail.comments = []);
        if (!c2.some(function (x) { return String(x.comment_id) === String(ncc.comment_id); })) c2.unshift(ncc);
      } else if (kind === 'ticket') {
        var ntk = normalizeTicket(row);
        var t2 = U.detail.tickets || (U.detail.tickets = []);
        if (!t2.some(function (x) { return x.ticket_no === ntk.ticket_no; })) t2.unshift(ntk);
      }
      if (State.tab === 'users') renderUserDrawer();
    }
    if (State.tab === 'users') renderUsers();
  }

  function rolePill(role) {
    var r = (role === 'admin' || role === 'moderator') ? role : 'user';
    return el('span', { class: 'role-pill role-' + r, text: USER_ROLE_LABEL[r] || '일반' });
  }

  function visibleUsers() {
    var U = State.users;
    var q = String(U.query || '').trim().toLowerCase();
    var arr = (U.list || []).filter(function (u) {
      if (!q) return true;
      return (String(u.email) + ' ' + String(u.nickname) + ' ' + String(u.user_id)).toLowerCase().indexOf(q) >= 0;
    });
    arr.sort(function (a, b) {
      if (U.sort === 'recent_signin') {
        var d = tsOf(b.last_sign_in_at) - tsOf(a.last_sign_in_at);
        if (d !== 0) return d;
        return tsOf(b.created_at) - tsOf(a.created_at);
      }
      if (U.sort === 'most_active') {
        var aa = (a.edit_count || 0) + (a.comment_count || 0) + (a.ticket_count || 0);
        var bb = (b.edit_count || 0) + (b.comment_count || 0) + (b.ticket_count || 0);
        if (bb !== aa) return bb - aa;
        return tsOf(b.created_at) - tsOf(a.created_at);
      }
      return tsOf(b.created_at) - tsOf(a.created_at);
    });
    return arr;
  }

  function buildUserCard(u) {
    var uid = u.user_id;
    var counts = el('div', { class: 'uc-counts' }, [
      el('span', { class: 'uc-count' }, [el('span', { text: '수정' }), el('b', { class: 'mono', text: fmtNum(u.edit_count) })]),
      el('span', { class: 'uc-count' }, [el('span', { text: '댓글' }), el('b', { class: 'mono', text: fmtNum(u.comment_count) })]),
      el('span', { class: 'uc-count' }, [el('span', { text: '문의' }), el('b', { class: 'mono', text: fmtNum(u.ticket_count) })])
    ]);
    return el('button', {
      class: 'user-card role-' + u.role + (State.users.selectedId === uid ? ' on' : ''), type: 'button',
      dataset: { uid: uid },
      attrs: { 'aria-label': (u.nickname || '회원') + ' · ' + (u.email || '') + ' 활동 보기' },
      on: { click: function () { openUserDetail(uid); } }
    }, [
      el('span', { class: 'uc-avatar role-' + u.role, attrs: { 'aria-hidden': 'true' }, text: firstChar(u.nickname || u.email) }),
      el('div', { class: 'uc-main' }, [
        el('div', { class: 'uc-top' }, [
          el('b', { class: 'uc-nick', text: u.nickname || '이웃' }),
          rolePill(u.role),
          trustBadgeEl(u.trust_level, { cls: 'uc-trust' }),
          isPromotionCandidate(u) ? trustPromoteBadgeEl('uc-promote') : null,
          el('span', { class: 'uc-email mono', text: u.email || '이메일 정보 없음' })
        ]),
        el('div', { class: 'uc-meta' }, [
          el('span', { text: '가입 ' + fmtDay(u.created_at) }),
          el('span', { text: '최근 접속 ' + (u.last_sign_in_at ? fmtRel(u.last_sign_in_at) : '기록 없음') }),
          el('span', { class: 'mono uc-trustcounts', text: '추천 ' + fmtNum(u.endorsement_count) + ' · 초대 ' + fmtNum(u.invite_count) }),
          el('span', { class: 'mono uc-uid', text: 'UID ' + shortUid(uid) })
        ])
      ]),
      counts
    ]);
  }

  function renderUsers() {
    var listEl = $('userList'); if (!listEl) return;
    var can = canViewUsers();
    var ro = $('usersReadonly');
    if (ro) { ro.hidden = can; if (!can) ro.textContent = USERS_ONLY_MSG; }
    var tb = $('usersToolbar'); if (tb) tb.hidden = !can;
    var statsEl = $('userStats'); var statusEl = $('usersStatus'); var pend = $('usersPending');
    listEl.textContent = '';
    if (statsEl) statsEl.textContent = '';
    if (statusEl) statusEl.textContent = '';
    if (!can) {
      if (pend) pend.hidden = true;
      var tp0 = $('usersTrustPending'); if (tp0) tp0.hidden = true;
      listEl.appendChild(el('div', { class: 'empty', text: '최고관리자만 열람할 수 있습니다.' }));
      return;
    }
    var U = State.users;
    if (pend) {
      pend.hidden = !U.pending;
      if (U.pending) pend.textContent = USERS_PENDING_MSG;
    }
    var tp = $('usersTrustPending');
    if (tp) {
      tp.hidden = !U.trustPending;
      if (U.trustPending) tp.textContent = TRUST_SQL_MSG;
    }
    var all = U.list || [];
    var nAdmin = 0, nMod = 0, nUser = 0, nNew = 0, nTrusted = 0, nCaution = 0, nPromo = 0;
    var now = Date.now();
    all.forEach(function (u) {
      if (u.role === 'admin') nAdmin++; else if (u.role === 'moderator') nMod++; else nUser++;
      var t = tsOf(u.created_at);
      if (t && now - t >= 0 && now - t < 86400000) nNew++;
      if (normalizeTrustLevel(u.trust_level) === 'trusted') nTrusted++;
      else if (normalizeTrustLevel(u.trust_level) === 'caution') nCaution++;
      if (isPromotionCandidate(u)) nPromo++;
    });
    if (statsEl) {
      [['전체', all.length], ['최고관리자', nAdmin], ['부관리자', nMod], ['일반', nUser], ['24시간 내 가입', nNew], ['✓ 신뢰 회원', nTrusted], ['주의', nCaution], ['승급 후보', nPromo]].forEach(function (it) {
        statsEl.appendChild(el('span', { class: 'us-chip' }, [el('span', { class: 'us-chip-l', text: it[0] }), el('b', { class: 'mono', text: fmtNum(it[1]) })]));
      });
    }
    if (statusEl) {
      var bits = [];
      if (State.mode === 'demo') bits.push('데모 미리보기 · 정적 샘플');
      else {
        if (U.lastAt) bits.push('마지막 갱신 ' + fmtAbs(U.lastAt));
        bits.push('30초마다 자동 갱신');
        if (State.rt.status === 'connected') bits.push('실시간 연결됨');
      }
      bits.push('정렬 ' + (USER_SORT_LABEL[U.sort] || U.sort));
      statusEl.textContent = bits.join(' · ');
    }
    if (U.error) { listEl.appendChild(el('div', { class: 'empty', text: U.error })); return; }
    if (U.pending) { listEl.appendChild(el('div', { class: 'empty', text: 'admin_users.sql 을 실행하면 여기에 가입한 회원이 이메일·닉네임과 함께 표시돼요.' })); return; }
    if (U.loading && !all.length) { listEl.appendChild(el('div', { class: 'empty', text: '회원 목록을 불러오는 중이에요…' })); return; }
    if (!all.length) { listEl.appendChild(el('div', { class: 'empty', text: '아직 가입한 회원이 없어요.' })); return; }
    var items = visibleUsers();
    if (!items.length) { listEl.appendChild(el('div', { class: 'empty', text: '검색과 일치하는 회원이 없어요. 이메일·닉네임·UID 를 바꿔 검색해 보세요.' })); return; }
    items.forEach(function (u) { listEl.appendChild(buildUserCard(u)); });
  }

  function userTimelineItems(det) {
    var items = [];
    (det.edits || []).forEach(function (e) { items.push({ kind: 'edit', at: e.created_at, data: e }); });
    (det.comments || []).forEach(function (c) { items.push({ kind: 'comment', at: c.created_at, data: c }); });
    (det.tickets || []).forEach(function (t) { items.push({ kind: 'ticket', at: t.created_at, data: t }); });
    items.sort(function (a, b) { return tsOf(b.at) - tsOf(a.at); });
    return items;
  }

  function buildUserActivityItem(it) {
    var d = it.data || {};
    if (it.kind === 'edit') {
      return el('div', { class: 'ud-item' }, [
        el('div', { class: 'ud-item-top' }, [
          el('span', { class: 'ud-kind kind-edit', text: '수정' }),
          el('span', { class: 'ud-time', text: fmtRel(d.created_at) }),
          d.signal_id ? el('button', { class: 'ud-sig mono', type: 'button', dataset: { sig: d.signal_id }, attrs: { title: '신호 ID 복사' }, text: d.signal_id }) : null
        ]),
        el('p', { class: 'ud-item-body', text: '초록 ' + d.green_sec + '초 · 점멸 ' + d.warn_sec + '초 · 빨강 ' + d.red_sec + '초' + (d.phase === 'red' ? ' · 빨강 시작' : '') }),
        d.note ? el('p', { class: 'ud-item-note', text: d.note }) : null
      ]);
    }
    if (it.kind === 'comment') {
      var mod = MOD_LABEL[d.moderation_status] || d.moderation_status || '공개';
      var modCls = d.moderation_status === 'hidden_pending_review' ? 'mod-pending' : (d.moderation_status === 'removed' ? 'mod-removed' : 'mod-visible');
      return el('div', { class: 'ud-item' }, [
        el('div', { class: 'ud-item-top' }, [
          el('span', { class: 'ud-kind kind-comment', text: '댓글' }),
          el('span', { class: 'mod-pill ' + modCls, text: mod }),
          el('span', { class: 'ud-time', text: fmtRel(d.created_at) }),
          d.signal_id ? el('button', { class: 'ud-sig mono', type: 'button', dataset: { sig: d.signal_id }, attrs: { title: '신호 ID 복사' }, text: d.signal_id }) : null
        ]),
        el('p', { class: 'ud-item-body', text: d.body || '' }),
        d.report_count ? el('p', { class: 'ud-item-note', text: '신고 ' + d.report_count + '건' }) : null
      ]);
    }
    return el('div', { class: 'ud-item' }, [
      el('div', { class: 'ud-item-top' }, [
        el('span', { class: 'ud-kind kind-ticket', text: '문의' }),
        el('span', { class: 'ud-ticket mono', text: d.ticket_no || '' }),
        el('span', { class: 'ud-time', text: fmtRel(d.created_at) }),
        d.signal_id ? el('button', { class: 'ud-sig mono', type: 'button', dataset: { sig: d.signal_id }, attrs: { title: '신호 ID 복사' }, text: d.signal_id }) : null
      ]),
      el('p', { class: 'ud-item-body', text: (d.ticket_type ? '[' + d.ticket_type + '] ' : '') + (d.description || '') }),
      el('p', { class: 'ud-item-note', text: '상태 ' + (STATUS_LABEL[d.status] || d.status || '—') + (d.region ? ' · ' + d.region : '') }),
      ticketHasReply(d) ? el('p', { class: 'ud-item-note ud-reply-line' }, [
        el('span', { class: 'ud-reply-badge', text: '운영팀 답장' }),
        el('span', { class: 'ud-reply-text', text: truncate(String(d.admin_reply).replace(/\s+/g, ' '), 80) })
      ]) : null
    ]);
  }

  function renderUserTrust(u) {
    var box = $('udTrust'); if (!box) return;
    box.textContent = '';
    if (!u) return;
    var uid = String(u.user_id || '');
    var lv = normalizeTrustLevel(u.trust_level);
    var te = State.trustEdit;
    if (!te || te.uid !== uid) {
      te = State.trustEdit = { uid: uid, level: lv, note: u.trust_note || '', busy: false, dirty: false, error: '', msg: '' };
    } else if (!te.dirty) {
      te.level = lv;
      te.note = u.trust_note || '';
    }
    box.appendChild(el('div', { class: 'ud-trust-top' }, [
      el('span', { class: 'ud-trust-k', text: '신뢰 등급' }),
      trustBadgeEl(lv, { cls: 'ud-trust-badge' }),
      isPromotionCandidate(u) ? trustPromoteBadgeEl('ud-trust-promote') : null,
      el('span', { class: 'ud-trust-counts mono', text: '추천 ' + fmtNum(u.endorsement_count) + ' · 초대 ' + fmtNum(u.invite_count) })
    ]));
    if (!canEditTrust()) {
      if (u.trust_note) box.appendChild(el('p', { class: 'ud-trust-note', text: '메모 · ' + u.trust_note }));
      box.appendChild(el('p', { class: 'ud-trust-ro', text: '읽기 전용 · 최고관리자(admin)만 신뢰 등급을 변경할 수 있어요.' }));
      return;
    }
    if (State.users.trustPending && te.error !== TRUST_SQL_MSG) {
      box.appendChild(el('p', { class: 'trust-msg err ud-trust-pending', id: 'udTrustPending', attrs: { role: 'note' }, text: TRUST_SQL_MSG }));
    }
    var seg = el('div', { class: 'trust-seg', attrs: { role: 'group', 'aria-label': '신뢰 등급 선택' } });
    [['normal', TRUST_LEVEL_LABEL.normal], ['trusted', TRUST_LEVEL_LABEL.trusted], ['caution', TRUST_LEVEL_LABEL.caution]].forEach(function (it) {
      var segBtn = el('button', {
        class: 'trust-seg-btn trust-' + it[0] + (te.level === it[0] ? ' on' : ''), type: 'button',
        dataset: { trustLevel: it[0] }, attrs: { 'aria-pressed': te.level === it[0] ? 'true' : 'false' },
        text: it[1],
        on: { click: function () { te.level = it[0]; te.dirty = true; te.error = ''; te.msg = ''; renderUserTrust(u); } }
      });
      segBtn.disabled = !!te.busy;
      seg.appendChild(segBtn);
    });
    box.appendChild(seg);
    var noteInput = el('input', {
      class: 'trust-note-input', type: 'text', id: 'udTrustNote', maxlength: TRUST_NOTE_MAX,
      placeholder: '선택 메모 (최대 ' + TRUST_NOTE_MAX + '자)',
      attrs: { autocomplete: 'off', 'aria-label': '신뢰 등급 메모 (최대 ' + TRUST_NOTE_MAX + '자)' }
    });
    noteInput.value = te.note || '';
    noteInput.addEventListener('input', function () {
      te.note = String(noteInput.value || '').slice(0, TRUST_NOTE_MAX);
      te.dirty = true; te.error = ''; te.msg = '';
      var c = $('udTrustNoteCount'); if (c) c.textContent = te.note.length + ' / ' + TRUST_NOTE_MAX;
    });
    box.appendChild(el('div', { class: 'trust-note-row' }, [
      noteInput,
      el('span', { class: 'trust-note-count mono', id: 'udTrustNoteCount', text: String((te.note || '').length) + ' / ' + TRUST_NOTE_MAX })
    ]));
    if (te.error || te.msg) {
      box.appendChild(el('p', {
        class: 'trust-msg' + (te.error ? ' err' : ' ok'), id: 'udTrustMsg',
        attrs: { role: te.error ? 'alert' : 'status' }, text: te.error || te.msg
      }));
    }
    box.appendChild(el('div', { class: 'trust-actions' }, [
      (function () {
        var saveBtn = el('button', {
          class: 'btn primary sm trust-save', id: 'udTrustSave', type: 'button',
          text: te.busy ? '저장 중…' : '등급 저장',
          on: { click: onTrustSaveClick }
        });
        saveBtn.disabled = !!te.busy;
        return saveBtn;
      })(),
      el('span', { class: 'trust-hint', text: '저장 전 확인 모달 · 최고관리자 전용' })
    ]));
  }

  /* ── 운영 권한 패널 (#udAdminRole) — 신뢰 등급 패널과 별도 · 메인 책임자 보호 ── */
  function adminRoleBadgeEl(role, isOwner) {
    if (isOwner) return el('span', { class: 'role-pill adm-owner', text: '👑 메인 책임자' });
    var r = (role === 'admin' || role === 'moderator') ? role : 'user';
    return el('span', { class: 'role-pill role-' + r, text: USER_ROLE_LABEL[r] || '일반' });
  }
  function renderUserAdminRole(u) {
    var box = $('udAdminRole'); if (!box) return;
    box.textContent = '';
    if (!u) return;
    var uid = String(u.user_id || '');
    var role = (u.role === 'admin' || u.role === 'moderator') ? u.role : 'user';
    var owner = role === 'admin' && ownerRowOf(uid);
    var self = isSelfUid(uid);
    box.appendChild(el('div', { class: 'ud-trust-top' }, [
      el('span', { class: 'ud-trust-k', text: '운영 권한' }),
      adminRoleBadgeEl(role, owner),
      (self && owner) ? el('span', { class: 'tm-badge tm-owner', text: '본인 · 최고관리자' }) : null
    ]));
    if (owner) {
      box.appendChild(el('p', { class: 'ud-trust-ro ud-role-protect', text: OWNER_PROTECTED_MSG }));
      return;
    }
    if (!canManageTeam()) {
      box.appendChild(el('p', { class: 'ud-trust-ro', text: '읽기 전용 · 최고관리자(admin)만 운영 권한을 변경할 수 있어요.' }));
      return;
    }
    if (self) {
      box.appendChild(el('p', { class: 'ud-trust-ro', text: '본인 권한은 스스로 바꿀 수 없어요 · 본인 · 최고관리자 · ' + OWNER_ONLY_MSG }));
      return;
    }
    if (role === 'admin' && !isOwnerSelf()) {
      box.appendChild(el('p', { class: 'ud-trust-ro', text: OWNER_ONLY_MSG }));
      return;
    }
    if (State.team.ownerPending) {
      box.appendChild(el('p', { class: 'trust-msg err ud-role-pending', text: ADMIN_ROLE_SQL_MSG }));
      return;
    }
    var ownerSelf = isOwnerSelf();
    var opts = ownerSelf ? [['user', '일반'], ['moderator', '부관리자'], ['admin', '최고관리자']] : [['user', '일반'], ['moderator', '부관리자']];
    var seg = el('div', { class: 'trust-seg role-seg', attrs: { role: 'group', 'aria-label': '운영 권한 선택' } });
    opts.forEach(function (it) {
      var active = role === it[0];
      var btn = el('button', {
        class: 'trust-seg-btn role-' + it[0] + (active ? ' on' : ''), type: 'button',
        dataset: { adminRole: it[0] }, attrs: { 'aria-pressed': active ? 'true' : 'false' },
        text: it[1],
        on: { click: function () {
          if (active) return;
          var next = it[0] === 'user' ? 'none' : it[0];
          proposeModeratorRole(uid, next, 'drawer');
        } }
      });
      btn.disabled = !!State.team.roleBusy;
      seg.appendChild(btn);
    });
    box.appendChild(seg);
    box.appendChild(el('p', { class: 'ud-trust-ro', text: ownerSelf ? '변경 시 확인 모달 · 최고관리자 격상은 경고 + 체크박스 2단계 확인' : ('부관리자 임명·해제만 가능 · ' + OWNER_ONLY_MSG) }));
    if (State.team.roleMsg) {
      box.appendChild(el('p', { class: 'trust-msg err ud-role-msg', id: 'udRoleMsg', attrs: { role: 'alert' }, text: State.team.roleMsg }));
    }
  }

  function renderUserDrawer() {
    var d = $('userDrawer'), bd = $('userDrawerBackdrop');
    if (!d) return;
    var U = State.users;
    var open = !!U.detailOpen;
    d.classList.toggle('open', open);
    d.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (bd) bd.hidden = !open;
    document.body.classList.toggle('user-drawer-open', open);
    if (!open) return;
    var u = findUser(U.selectedId) || { user_id: U.selectedId || '', nickname: '회원', email: '', role: 'user', edit_count: 0, comment_count: 0, ticket_count: 0, created_at: '', last_sign_in_at: '' };
    $('udName').textContent = u.nickname || '회원';
    $('udEmail').textContent = u.email || '';
    $('udAvatar').textContent = firstChar(u.nickname || u.email || '회');
    var meta = $('udMeta'); meta.textContent = '';
    meta.appendChild(rolePill(u.role));
    meta.appendChild(el('button', {
      class: 'ud-copy mono', type: 'button', text: 'UID ' + shortUid(u.user_id) + ' · 복사',
      attrs: { 'aria-label': '회원 UID 복사', title: u.user_id },
      on: { click: function () { copyText(u.user_id, '회원 UID를 복사했어요 · ' + u.user_id); } }
    }));
    meta.appendChild(el('span', { class: 'ud-metaitem', text: '가입 ' + fmtDay(u.created_at) }));
    meta.appendChild(el('span', { class: 'ud-metaitem', text: '최근 접속 ' + (u.last_sign_in_at ? fmtRel(u.last_sign_in_at) : '기록 없음') }));
    meta.appendChild(el('span', { class: 'ud-metaitem', text: '수정 ' + fmtNum(u.edit_count) + ' · 댓글 ' + fmtNum(u.comment_count) + ' · 문의 ' + fmtNum(u.ticket_count) }));
    renderUserTrust(u);
    renderUserAdminRole(u);
    Array.prototype.forEach.call(document.querySelectorAll('#udTabs .ud-tab'), function (b) {
      var on = b.getAttribute('data-ud') === U.detailTab;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    var body = $('udBody'); body.textContent = '';
    if (U.detailError) { body.appendChild(el('div', { class: 'empty sm', text: U.detailError })); return; }
    if (U.detailPending) { body.appendChild(el('div', { class: 'empty sm', text: 'admin_users.sql 적용 대기 중 — 활동 상세 RPC(admin_user_activity)가 아직 없어요.' })); return; }
    if (U.detailLoading && !U.detail) { body.appendChild(el('div', { class: 'empty sm', text: '활동 내역을 불러오는 중이에요…' })); return; }
    var det = U.detail;
    if (!det) { body.appendChild(el('div', { class: 'empty sm', text: '표시할 활동 내역이 없어요.' })); return; }
    var items = userTimelineItems(det);
    var shown = U.detailTab === 'all' ? items : items.filter(function (it) { return it.kind === U.detailTab; });
    body.appendChild(el('div', { class: 'ud-sum' }, [
      el('span', { text: '수정한 신호 ' + fmtNum((det.edits || []).length) }),
      el('span', { text: '남긴 댓글 ' + fmtNum((det.comments || []).length) }),
      el('span', { text: '보낸 문의 ' + fmtNum((det.tickets || []).length) }),
      el('span', { class: 'mono', text: '최신순' })
    ]));
    if (!shown.length) {
      var emptyMsg = U.detailTab === 'all' ? '이 회원이 남긴 활동이 아직 없어요.' : ('해당 활동이 없어요 · ' + ({ edit: '수정한 신호', comment: '남긴 댓글', ticket: '보낸 문의' }[U.detailTab] || ''));
      body.appendChild(el('div', { class: 'empty sm', text: emptyMsg }));
      return;
    }
    var wrap = el('div', { class: 'ud-list' });
    shown.forEach(function (it) { wrap.appendChild(buildUserActivityItem(it)); });
    body.appendChild(wrap);
  }

  /* ══════════════════════════ ⑥ 운영진 관리 (최고관리자 전용) ══════════════════════════
     · 초대 명단(moderator_invites)은 DB RLS 로 is_admin() 만 읽기/추가/삭제할 수 있습니다.
     · 부관리자(moderator)는 이 탭에서 읽기 안내만 보고, 초대·해제 버튼은 숨깁니다.
     · 운영진 명단(signal_moderators)의 전체 조회·부관리자 삭제도 DB 에서 is_admin() 로 강제됩니다.
     · 최고관리자(role='admin')는 UI 와 DB(RLS: role <> 'admin') 양쪽에서 해제할 수 없습니다. */
  function showTeamMsg(text) {
    var m = $('teamMsg'); if (!m) return;
    if (!text) { m.hidden = true; m.textContent = ''; return; }
    m.hidden = false; m.textContent = text;
  }
  function shortId(id) {
    var s = String(id || '');
    if (!s) return '—';
    if (s.indexOf('demo') === 0) return '데모 관리자';
    return s.length > 13 ? (s.slice(0, 8) + '…' + s.slice(-4)) : s;
  }
  function canManageTeam() { return State.mode === 'demo' || (State.mode === 'live' && State.role === 'admin'); }
  function canEditRegions() { return State.mode === 'demo' || (State.mode === 'live' && (State.role === 'admin' || State.role === 'moderator')); }
  /* ── 메인 책임자(is_owner) 판정 · 보호 헬퍼 ── */
  function isOwnerRow(m) { return !!(m && m.role === 'admin' && m.is_owner === true); }
  function isSelfUid(uid) {
    var s = String(uid || '');
    if (!s) return false;
    if (State.mode === 'demo') return s === 'demo-u-admin';
    return !!(State.user && String(State.user.id) === s);
  }
  function isOwnerSelf() {
    if (State.mode === 'demo') return true;
    if (State.mode !== 'live' || !State.user) return false;
    if (State.isOwner === true) return true;
    var self = (State.team.moderators || []).find(function (x) { return String(x.user_id) === String(State.user.id); });
    return isOwnerRow(self);
  }
  function ownerRowOf(uid) {
    var s = String(uid || '');
    var m = (State.team.moderators || []).find(function (x) { return String(x.user_id) === s; });
    return isOwnerRow(m);
  }
  /* 최고관리자 격상·강등 버튼: 메인 책임자에게만 활성화 (SQL 미적용 ownerPending 이면 비활성) */
  function canPromoteRoles() { return canManageTeam() && isOwnerSelf() && !State.team.ownerPending; }

  function buildDemoTeamAndRegions() {
    var now = Date.now();
    State.team.invites = [
      { email: 'helper@example.com', role: 'moderator', invited_by: 'demo-admin', note: '주말 댓글·신고 검토', created_at: new Date(now - 46 * 60000).toISOString() },
      { email: 'night-shift@example.com', role: 'moderator', invited_by: 'demo-admin', note: null, created_at: new Date(now - 190 * 60000).toISOString() }
    ];
    State.team.moderators = [
      { user_id: 'demo-u-admin', role: 'admin', is_owner: true, note: '메인 책임자 · 대표 계정', created_at: new Date(now - 9 * 86400000).toISOString() },
      { user_id: 'demo-u-mod', role: 'moderator', is_owner: false, note: '주말 댓글·신고 검토', created_at: new Date(now - 2 * 86400000).toISOString() }
    ];
    State.team.loaded = true; State.team.loading = false; State.team.error = ''; State.team.inviteError = ''; State.team.busy = false;
    State.team.ownerPending = false; State.team.roleBusy = false; State.team.roleMsg = '';
    State.regions.codes = FEATURED_DEFAULT.slice();
    State.regions.saved = FEATURED_DEFAULT.slice();
    State.regions.dirty = false; State.regions.loaded = true; State.regions.loading = false;
    State.regions.error = ''; State.regions.msg = ''; State.regions.busy = false; State.regions.query = '';
    State.regions.updatedAt = new Date(now - 12 * 60000).toISOString(); State.regions.updatedBy = 'demo-admin';
    if ($('tiEmail')) $('tiEmail').value = '';
    if ($('tiNote')) $('tiNote').value = '';
    if ($('regSearch')) $('regSearch').value = '';
    showTeamMsg(''); showRegionMsg('');
  }

  /* ── 회원 탭 데모 샘플 (실서버 미연결 · XSS 이스케이프 검증용 항목 포함) ── */
  function buildDemoUsers() {
    var now = Date.now();
    function ago(min) { return new Date(now - min * 60000).toISOString(); }
    function day(d) { return new Date(now - d * 86400000).toISOString(); }
    /* 데모 활동 행에 작성자 uuid 연결 (실서버 컬럼과 동일한 이름: editor_id · author_id · user_id) */
    var nickToUid = {
      '송천동주민': 'demo-u-106', '전주신호러버': 'demo-u-108', '유성구러버': 'demo-u-104',
      '동작구산책': 'demo-u-105', '테스트계정': 'demo-u-102', '밤산책': 'demo-u-109', '서울워커': 'demo-u-110'
    };
    State.edits.forEach(function (e) { if (!e.editor_id) e.editor_id = nickToUid[e.editor_nick] || ''; });
    var tnoToUid = { A7K2: 'demo-u-106', B3QX: 'demo-u-104', C9MD: 'demo-u-105', D2RF: 'demo-u-101', E8TN: 'demo-u-102', F4WP: 'demo-u-106', G6HC: 'demo-u-105', H5ZJ: 'demo-u-110', J7VB: 'demo-u-103' };
    State.tickets.forEach(function (t) { if (!t.user_id) t.user_id = tnoToUid[String(t.ticket_no || '').split('-').pop()] || ''; });
    var raw = [
      { user_id: 'demo-u-admin', email: 'admin@example.com', nickname: '운영자', created_at: day(21), last_sign_in_at: ago(3), role: 'admin', trust_level: 'normal', endorsement_count: 0, invite_count: 0 },
      { user_id: 'demo-u-mod', email: 'helper@example.com', nickname: '주말도우미', created_at: day(12), last_sign_in_at: ago(140), role: 'moderator', trust_level: 'normal', endorsement_count: 0, invite_count: 0 },
      { user_id: 'demo-u-106', email: 'songcheon@example.com', nickname: '송천동주민', created_at: day(9), last_sign_in_at: ago(22), role: 'user', trust_level: 'trusted', trust_note: '교차 측정 5회 일치 · 추천 5명', endorsement_count: 5, invite_count: 2 },
      { user_id: 'demo-u-104', email: 'yuseong@example.com', nickname: '유성구러버', created_at: day(6), last_sign_in_at: ago(65), role: 'user', trust_level: 'normal', endorsement_count: 4, invite_count: 0 },
      { user_id: 'demo-u-105', email: 'dongjak@example.com', nickname: '동작구산책', created_at: day(4), last_sign_in_at: ago(260), role: 'user', trust_level: 'normal', endorsement_count: 3, invite_count: 1 },
      { user_id: 'demo-u-108', email: 'jeonju.pen@example.com', nickname: '전주신호러버', created_at: day(3), last_sign_in_at: ago(520), role: 'user', trust_level: 'normal', endorsement_count: 2, invite_count: 0 },
      { user_id: 'demo-u-102', email: 'test@example.com', nickname: '테스트계정', created_at: day(2), last_sign_in_at: ago(900), role: 'user', trust_level: 'caution', trust_note: '상식 범위 밖 보정 반복', endorsement_count: 0, invite_count: 0 },
      { user_id: 'demo-u-103', email: 'xss+user@example.com', nickname: '<img src=x onerror="window.__xssUser=1">', created_at: ago(180), last_sign_in_at: ago(95), role: 'user', trust_level: 'normal', endorsement_count: 0, invite_count: 0 },
      { user_id: 'demo-u-109', email: 'nightwalk@example.com', nickname: '밤산책', created_at: ago(40), last_sign_in_at: '', role: 'user', trust_level: 'normal', endorsement_count: 0, invite_count: 0 },
      { user_id: 'demo-u-110', email: 'seoul.worker@example.com', nickname: '서울워커', created_at: ago(18), last_sign_in_at: ago(12), role: 'user', trust_level: 'normal', endorsement_count: 0, invite_count: 0 },
      { user_id: 'demo-u-101', email: 'jeonjudukjin@example.com', nickname: '전주덕진주민', created_at: ago(9), last_sign_in_at: ago(7), role: 'user', trust_level: 'normal', endorsement_count: 0, invite_count: 0 }
    ];
    State.users.list = raw.map(function (u) {
      var uid = u.user_id;
      return normalizeUser({
        user_id: uid, email: u.email, nickname: u.nickname, created_at: u.created_at, last_sign_in_at: u.last_sign_in_at, role: u.role,
        trust_level: u.trust_level, trust_note: u.trust_note || '', endorsement_count: u.endorsement_count || 0, invite_count: u.invite_count || 0,
        edit_count: State.edits.filter(function (e) { return e.editor_id === uid; }).length,
        comment_count: State.comments.filter(function (c) { return c.author_id === uid; }).length,
        ticket_count: State.tickets.filter(function (t) { return t.user_id === uid; }).length
      });
    });
    /* 데모 신뢰 지도 — 최근 보정 카드의 작성자 배지가 같은 trustMap 을 봅니다. */
    State.trustMap = {};
    State.users.list.forEach(function (u) {
      State.trustMap[u.user_id] = {
        trust_level: u.trust_level, trust_note: u.trust_note || '', trust_updated_at: '',
        endorsement_count: u.endorsement_count || 0, invite_count: u.invite_count || 0
      };
    });
    State.users.loaded = true; State.users.loading = false; State.users.error = ''; State.users.pending = false;
    State.users.trustPending = false; State.users.trustLoaded = true; State.users.trustLoading = false;
    State.trustEdit = { uid: '', level: 'normal', note: '', busy: false, dirty: false, error: '', msg: '' };
    State.users.lastAt = Date.now(); State.users.query = ''; State.users.sort = 'recent_join';
    State.users.selectedId = null; State.users.detail = null; State.users.detailOpen = false;
    State.users.detailLoading = false; State.users.detailError = ''; State.users.detailPending = false; State.users.detailTab = 'all';
    if ($('userSearch')) $('userSearch').value = '';
    if ($('userSort')) $('userSort').value = 'recent_join';
  }
  function demoUserActivity(uid) {
    var id = String(uid || '');
    return normalizeUserActivity({
      user_id: id, found: true,
      edits: State.edits.filter(function (e) { return String(e.editor_id) === id; }),
      comments: State.comments.filter(function (c) { return String(c.author_id) === id; }),
      tickets: State.tickets.filter(function (t) { return String(t.user_id) === id; })
    });
  }

  /* 운영진 명단 — is_owner 열 포함 조회. admin_promote_superadmin.sql 미적용(42703 등)이면
     is_owner 없이 다시 조회하고 ownerPending = true 로 표시합니다(앱은 그대로 동작). */
  async function fetchModeratorsWithOwner() {
    var res = null;
    try { res = await State.sb.from('signal_moderators').select('user_id,role,note,is_owner,created_at').order('created_at', { ascending: true }); }
    catch (e) { res = { error: e }; }
    if (res && res.error) {
      var c = String(res.error.code || ''), m = String(res.error.message || '');
      if (c === '42703' || c === 'PGRST204' || /is_owner/i.test(m)) {
        var res2 = null;
        try { res2 = await State.sb.from('signal_moderators').select('user_id,role,note,created_at').order('created_at', { ascending: true }); }
        catch (e2) { res2 = { error: e2 }; }
        if (res2 && !res2.error && Array.isArray(res2.data)) res2.data.forEach(function (r) { r.is_owner = false; });
        return { res: res2, ownerPending: true };
      }
    }
    return { res: res, ownerPending: false };
  }

  async function loadTeamData(silent) {
    if (State.mode === 'demo') { renderTeam(); return; }
    if (State.mode !== 'live' || !State.sb) return;
    if (State.team.loading) return;
    if (!canManageTeam()) {
      /* 부관리자: 초대 명단은 RLS 로 막혀 있어 요청하지 않고, 본인 행만 조회합니다. */
      State.team.invites = []; State.team.inviteError = ''; State.team.error = '';
      State.team.loading = true;
      try {
        var mine = await State.sb.from('signal_moderators').select('user_id,role,note,created_at').eq('user_id', State.user ? State.user.id : '').limit(1);
        if (mine && !mine.error && Array.isArray(mine.data)) State.team.moderators = mine.data;
      } catch (e0) { /* 본인 행 조회 실패는 치명적이지 않음 */ }
      State.team.loading = false; State.team.loaded = true;
      if (State.tab === 'team') renderTeam();
      renderNav();
      return;
    }
    State.team.loading = true;
    if (!silent) { State.team.error = ''; if (State.tab === 'team') renderTeam(); }
    try {
      var res = await Promise.all([
        fetchModeratorsWithOwner(),
        State.sb.from('moderator_invites').select('email,role,invited_by,note,created_at').order('created_at', { ascending: false })
      ]);
      if (isExpiredError(res)) { State.team.loading = false; handleSessionExpired(); return; }
      var listOut = res[0] || {};
      var listRes = listOut.res;
      if (listRes && listRes.error) {
        var te = listRes.error;
        State.team.error = '운영진 명단을 불러오지 못했어요 · ' + (te.message || te.code || '오류');
        State.team.ownerPending = false;
      } else {
        State.team.moderators = (listRes && Array.isArray(listRes.data)) ? listRes.data : [];
        State.team.ownerPending = !!listOut.ownerPending;
        State.team.error = '';
        if (State.mode === 'live' && State.user) {
          var selfRow = State.team.moderators.find(function (x) { return String(x.user_id) === String(State.user.id); });
          if (selfRow) State.isOwner = isOwnerRow(selfRow);
        }
      }
      if (res[1] && res[1].error) {
        var ie = res[1].error;
        var ic = String(ie.code || '');
        State.team.inviteError = (ic === 'PGRST205' || /could not find the table/i.test(ie.message || ''))
          ? '초대 명단 테이블(moderator_invites)이 아직 없어요 · supabase/admin_team_and_regions.sql 을 실행하면 초대 기능이 켜져요.'
          : ('초대 명단을 불러오지 못했어요 · ' + (ie.message || ic || '오류'));
        State.team.invites = [];
      } else {
        State.team.invites = (res[1] && Array.isArray(res[1].data)) ? res[1].data : [];
        State.team.inviteError = '';
      }
    } catch (e) {
      if (isExpiredError(e)) { State.team.loading = false; handleSessionExpired(); return; }
      State.team.error = '운영진 정보를 불러오지 못했어요 · ' + (e && e.message ? e.message : '네트워크 오류');
    }
    State.team.loading = false; State.team.loaded = true;
    if (State.tab === 'team') renderTeam();
    renderNav();
  }

  function renderTeam() {
    var staffList = $('staffList'), inviteList = $('inviteList');
    if (!staffList || !inviteList) return;
    var manage = canManageTeam();
    var ro = $('teamReadonly');
    if (ro) {
      ro.hidden = manage;
      if (!manage) ro.textContent = '지금은 ' + (ROLE_LABEL[State.role] || State.role || '관리자') + ' 권한이에요 · 운영진 초대·해제와 초대 명단은 최고관리자(admin)만 볼 수 있고 바꿀 수 있어요.';
    }
    var card = $('teamInviteCard');
    if (card) card.hidden = !manage;

    /* 대기 중인 초대 */
    inviteList.textContent = '';
    var inv = State.team.invites || [];
    $('inviteCount').textContent = fmtNum(inv.length) + '명';
    if (State.team.inviteError) {
      inviteList.appendChild(el('div', { class: 'empty sm', text: State.team.inviteError }));
    } else if (!manage) {
      inviteList.appendChild(el('div', { class: 'empty sm', text: '초대 명단은 최고관리자만 볼 수 있어요.' }));
    } else if (State.team.loading && !inv.length) {
      inviteList.appendChild(el('div', { class: 'empty sm', text: '초대 명단을 불러오는 중이에요…' }));
    } else if (!inv.length) {
      inviteList.appendChild(el('div', { class: 'empty sm', text: '대기 중인 초대가 없어요. 이메일을 입력해 부관리자를 초대해 보세요.' }));
    } else {
      inv.forEach(function (i) {
        var email = String(i.email || '');
        var meta = [];
        if (i.note) meta.push(String(i.note));
        if (i.created_at) meta.push(fmtRel(i.created_at));
        var kids = [
          el('div', { class: 'tm-main' }, [
            el('b', { class: 'tm-email', text: email, attrs: { title: email } }),
            el('span', { class: 'tm-meta', text: meta.join(' · ') })
          ])
        ];
        if (manage) {
          kids.push(el('button', {
            class: 'btn danger-ghost sm tm-btn', type: 'button', text: '삭제',
            dataset: { inviteDel: email }, attrs: { 'aria-label': email + ' 초대 삭제' }
          }));
        }
        inviteList.appendChild(el('div', { class: 'team-row', dataset: { invite: email } }, kids));
      });
    }

    /* 현재 운영진 */
    staffList.textContent = '';
    var mods = State.team.moderators || [];
    $('staffCount').textContent = fmtNum(mods.length) + '명';
    var rmsg = $('teamRoleMsg');
    if (rmsg) {
      if (State.team.roleMsg) { rmsg.hidden = false; rmsg.textContent = State.team.roleMsg; }
      else if (manage && State.team.ownerPending) { rmsg.hidden = false; rmsg.textContent = ADMIN_ROLE_SQL_MSG; }
      else { rmsg.hidden = true; rmsg.textContent = ''; }
    }
    if (State.team.error) {
      staffList.appendChild(el('div', { class: 'empty sm', text: State.team.error }));
    } else if (State.team.loading && !mods.length) {
      staffList.appendChild(el('div', { class: 'empty sm', text: '운영진 명단을 불러오는 중이에요…' }));
    } else if (!mods.length) {
      staffList.appendChild(el('div', { class: 'empty sm', text: '표시할 운영진이 없어요.' }));
    } else {
      mods.forEach(function (m) {
        var uid = String(m.user_id || '');
        var role = String(m.role || 'moderator');
        var isAdminRow = role === 'admin';
        var isOwner = isAdminRow && m.is_owner === true;
        var isSelf = isSelfUid(uid);
        var ownerSelf = isOwnerSelf();
        var meta = [];
        if (m.note) meta.push(String(m.note));
        if (uid) meta.push('UID ' + shortId(uid));
        if (m.created_at) meta.push(fmtRel(m.created_at));
        var title = isOwner ? '👑 메인 책임자' : (isAdminRow ? '👑 최고관리자' : '부관리자');
        if (isSelf) title += ' · 나';
        var badge = null;
        if (isOwner) badge = el('span', { class: 'tm-badge tm-owner', text: isSelf ? '본인 · 최고관리자' : '보호 계정' });
        else if (isAdminRow && isSelf) badge = el('span', { class: 'tm-badge tm-self', text: '본인 · 최고관리자' });
        var protectNote = null;
        if (manage && isOwner && !isSelf) protectNote = el('span', { class: 'tm-protect', text: OWNER_PROTECTED_MSG });
        else if (manage && isAdminRow && !isOwner && !ownerSelf) protectNote = el('span', { class: 'tm-protect', text: OWNER_ONLY_MSG });
        var kids = [
          el('div', { class: 'tm-main' }, [
            el('b', { class: 'tm-email', text: title }),
            el('span', { class: 'tm-meta', text: meta.join(' · ') }),
            badge,
            protectNote
          ])
        ];
        var acts = [];
        if (manage && !isAdminRow) {
          acts.push(el('button', {
            class: 'btn danger-ghost sm tm-btn', type: 'button', text: '부관리자 해제',
            dataset: { modDel: uid }, attrs: { 'aria-label': shortId(uid) + ' 부관리자 해제' }
          }));
          if (canPromoteRoles()) {
            acts.push(el('button', {
              class: 'btn primary sm tm-btn tm-promote', type: 'button', text: '최고관리자로 격상',
              dataset: { modPromote: uid }, attrs: { 'aria-label': shortId(uid) + ' 최고관리자로 격상' }
            }));
          }
        } else if (manage && isAdminRow && !isOwner && !isSelf && ownerSelf) {
          acts.push(el('button', {
            class: 'btn ghost sm tm-btn', type: 'button', text: '부관리자로 변경',
            dataset: { modDemote: uid }, attrs: { 'aria-label': shortId(uid) + ' 부관리자로 변경' }
          }));
          acts.push(el('button', {
            class: 'btn danger-ghost sm tm-btn', type: 'button', text: '권한 해제',
            dataset: { modRevoke: uid }, attrs: { 'aria-label': shortId(uid) + ' 운영 권한 해제' }
          }));
        }
        if (acts.length) kids.push(el('div', { class: 'tm-act' }, acts));
        staffList.appendChild(el('div', { class: 'team-row' + (isAdminRow ? ' is-admin' : '') + (isOwner ? ' is-owner' : ''), dataset: { staff: uid } }, kids));
      });
    }
  }

  async function onTeamInvite() {
    if (State.team.busy) return;
    var emailEl = $('tiEmail'), noteEl = $('tiNote');
    if (!emailEl) return;
    var email = String(emailEl.value || '').trim().toLowerCase();
    var note = String(noteEl ? noteEl.value : '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) { showTeamMsg('이메일 주소를 확인해 주세요.'); return; }
    if (note.length > 120) { showTeamMsg('메모는 120자 이하로 적어 주세요.'); return; }
    if (!canManageTeam()) { showTeamMsg('최고관리자(admin)만 부관리자를 초대할 수 있어요.'); return; }
    if ((State.team.invites || []).some(function (i) { return String(i.email || '').toLowerCase() === email; })) {
      showTeamMsg('이미 초대된 이메일이에요.'); return;
    }
    State.team.busy = true;
    if (State.mode === 'demo') {
      State.team.invites.unshift({ email: email, role: 'moderator', invited_by: 'demo-admin', note: note || null, created_at: new Date().toISOString() });
      State.team.busy = false;
      emailEl.value = ''; if (noteEl) noteEl.value = '';
      showTeamMsg('');
      toast('부관리자를 초대했어요 · ' + email + ' · 데모(서버 미전송)', 'ok');
      renderAll();
      return;
    }
    var res;
    try {
      res = await State.sb.from('moderator_invites')
        .insert({ email: email, role: 'moderator', invited_by: State.user ? State.user.id : null, note: note || null })
        .select('email,role,invited_by,note,created_at');
    } catch (e) { res = { error: e }; }
    State.team.busy = false;
    if (!res || res.error) {
      if (isExpiredError(res && res.error)) { handleSessionExpired(); return; }
      var em = (res && res.error && (res.error.message || '')) || '';
      var c = (res && res.error && res.error.code) || '';
      if (c === 'PGRST205' || /could not find the table/i.test(em)) showTeamMsg('초대 명단 테이블(moderator_invites)이 아직 없어요 · supabase/admin_team_and_regions.sql 을 먼저 실행해 주세요.');
      else if (c === '23505' || /duplicate key/i.test(em)) showTeamMsg('이미 초대된 이메일이에요.');
      else if (c === '42501' || /row-level security|permission denied/i.test(em)) showTeamMsg('초대 권한이 없어요 · 최고관리자(admin) 계정으로만 초대할 수 있어요.');
      else showTeamMsg('초대하지 못했어요 · ' + (em || '권한 또는 네트워크 오류'));
      return;
    }
    var row = (res.data && res.data[0]) ? res.data[0] : { email: email, role: 'moderator', invited_by: State.user ? State.user.id : null, note: note || null, created_at: new Date().toISOString() };
    State.team.invites = (State.team.invites || []).filter(function (i) { return String(i.email || '').toLowerCase() !== email; });
    State.team.invites.unshift(row);
    emailEl.value = ''; if (noteEl) noteEl.value = '';
    showTeamMsg('');
    toast('부관리자 초대를 추가했어요 · ' + email, 'ok');
    renderAll();
  }

  async function onTeamInviteDelete(email) {
    if (!email || State.team.busy) return;
    if (!canManageTeam()) { toast('최고관리자만 초대를 삭제할 수 있어요.', 'warn'); return; }
    if (State.mode === 'demo') {
      State.team.invites = (State.team.invites || []).filter(function (i) { return String(i.email) !== String(email); });
      toast('초대를 삭제했어요 · ' + email + ' · 데모(서버 미전송)', 'ok');
      renderAll();
      return;
    }
    State.team.busy = true;
    var res;
    try { res = await State.sb.from('moderator_invites').delete().eq('email', email).select('email'); }
    catch (e) { res = { error: e }; }
    State.team.busy = false;
    if (!res || res.error) {
      if (isExpiredError(res && res.error)) { handleSessionExpired(); return; }
      toast('초대를 삭제하지 못했어요 · ' + ((res && res.error && res.error.message) || '권한 또는 네트워크 오류'), 'err');
      return;
    }
    if (!res.data || !res.data.length) toast('삭제할 초대를 찾지 못했어요. 이미 지워졌을 수 있어요.', 'warn');
    State.team.invites = (State.team.invites || []).filter(function (i) { return String(i.email) !== String(email); });
    toast('초대를 삭제했어요 · ' + email, 'ok');
    renderAll();
  }

  async function onModeratorRemove(uid) {
    if (!uid || State.team.busy) return;
    var m = (State.team.moderators || []).find(function (x) { return String(x.user_id) === String(uid); });
    if (!m) return;
    if (m.role === 'admin') { toast('최고관리자(admin)는 해제할 수 없어요.', 'warn'); return; }
    if (State.user && State.user.id === uid) { toast('본인 권한은 해제할 수 없어요.', 'warn'); return; }
    if (!canManageTeam()) { toast('최고관리자만 부관리자를 해제할 수 있어요.', 'warn'); return; }
    if (State.mode === 'demo') {
      State.team.moderators = (State.team.moderators || []).filter(function (x) { return String(x.user_id) !== String(uid); });
      toast('부관리자 권한을 해제했어요 · ' + shortId(uid) + ' · 데모(서버 미전송)', 'ok');
      renderAll();
      return;
    }
    State.team.busy = true;
    var res;
    try { res = await State.sb.from('signal_moderators').delete().eq('user_id', uid).select('user_id'); }
    catch (e) { res = { error: e }; }
    State.team.busy = false;
    if (!res || res.error) {
      if (isExpiredError(res && res.error)) { handleSessionExpired(); return; }
      toast('권한을 해제하지 못했어요 · ' + ((res && res.error && res.error.message) || '권한 또는 네트워크 오류'), 'err');
      return;
    }
    if (!res.data || !res.data.length) {
      toast('해제되지 않았어요 · 최고관리자는 DB에서 막혀 있어요.', 'warn');
      loadTeamData(true);
      return;
    }
    State.team.moderators = (State.team.moderators || []).filter(function (x) { return String(x.user_id) !== String(uid); });
    toast('부관리자 권한을 해제했어요 · ' + shortId(uid), 'ok');
    renderAll();
  }

  /* ── 운영 권한 변경 (admin / moderator / none) — 확인 모달을 거쳐 admin_set_moderator_role RPC ──
     · 최고관리자 격상과 최고관리자 강등·해제는 메인 책임자(is_owner)만 가능합니다.
     · 메인 책임자 행은 누구도 변경할 수 없습니다(UI 숨김 + DB OWNER_PROTECTED).
     · 최고관리자 격상은 경고 문구 + 확인 체크박스를 체크해야 [최고관리자로 격상] 버튼이 켜집니다. */
  function roleNameOf(r) {
    if (r === 'admin') return '최고관리자';
    if (r === 'moderator') return '부관리자';
    return '일반';
  }
  function isRoleRpcMissing(err) {
    if (!err) return false;
    var c = String(err.code || ''), m = String(err.message || '');
    return c === 'PGRST202' || c === '42883' || c === '404' || Number(err.status) === 404
      || /Could not find the function|admin_set_moderator_role/i.test(m);
  }
  function roleMsgForError(err) {
    var c = String((err && err.code) || ''), m = String((err && err.message) || '');
    if (isRoleRpcMissing(err)) return ADMIN_ROLE_SQL_MSG;
    if (/OWNER_PROTECTED/.test(m)) return OWNER_PROTECTED_MSG;
    if (/OWNER_ONLY/.test(m)) return OWNER_ONLY_MSG;
    if (/CANNOT_DEMOTE_SELF/.test(m)) return '본인 권한은 스스로 낮출 수 없어요.';
    if (/LAST_ADMIN/.test(m)) return '마지막 최고관리자는 변경할 수 없어요.';
    if (/ADMIN_ONLY/.test(m)) return '최고관리자(admin)만 운영 권한을 변경할 수 있어요.';
    if (c === '42501' || /row-level security|permission denied/i.test(m)) return '운영 권한을 변경할 권한이 없어요 · ' + (m || c);
    return '운영 권한을 변경하지 못했어요 · ' + (m || c || '오류');
  }
  function roleCtxOf(uid) {
    var id = String(uid || '');
    var u = findUser(id);
    var m = (State.team.moderators || []).find(function (x) { return String(x.user_id) === id; });
    var role = (m && (m.role === 'admin' || m.role === 'moderator')) ? m.role
      : ((u && (u.role === 'admin' || u.role === 'moderator')) ? u.role : 'user');
    return {
      uid: id, role: role, owner: role === 'admin' && ownerRowOf(id),
      nickname: (u && u.nickname) || shortId(id), email: (u && u.email) || ''
    };
  }
  function proposeModeratorRole(uid, apiRole, source) {
    if (!uid || State.team.roleBusy) return;
    if (!canManageTeam()) { toast('최고관리자(admin)만 운영 권한을 변경할 수 있어요.', 'warn'); return; }
    var next = String(apiRole || '');
    if (next !== 'admin' && next !== 'moderator' && next !== 'none') return;
    var cx = roleCtxOf(uid);
    if (cx.owner) { toast(OWNER_PROTECTED_MSG, 'warn'); return; }
    var curApi = cx.role === 'admin' ? 'admin' : (cx.role === 'moderator' ? 'moderator' : 'none');
    if (next === curApi) return;
    if (isSelfUid(uid) && next !== 'admin') { toast('본인 권한은 스스로 낮출 수 없어요.', 'warn'); return; }
    if (!isOwnerSelf() && (next === 'admin' || curApi === 'admin')) { toast(OWNER_ONLY_MSG, 'warn'); return; }
    if (cx.role === 'admin' && !isOwnerSelf()) { toast(OWNER_ONLY_MSG, 'warn'); return; }
    State.team.roleMsg = '';
    var isPromote = next === 'admin';
    var curLabel = roleNameOf(curApi), nextLabel = roleNameOf(next);
    var lines = [
      { dot: 'amber', text: '대상 · ' + cx.nickname + (cx.email ? ' · ' + cx.email : ' · UID ' + shortId(uid)) },
      { dot: 'blue', text: '변경 · [' + curLabel + '] → [' + nextLabel + ']' }
    ];
    if (isPromote) lines.push({ dot: 'amber', text: '부여되는 권한 · 모든 회원 정보, 댓글·문의, 운영진 초대·해제, 다른 회원 격상' });
    else if (curApi === 'admin' && next === 'moderator') lines.push({ dot: 'amber', text: '최고관리자 권한을 회수하고 부관리자 권한만 남겨요' });
    else if (next === 'none') lines.push({ dot: 'amber', text: '운영 권한을 모두 해제하고 일반 회원으로 돌려요' });
    openConfirmModal({
      kind: 'moderator-role',
      badge: isPromote ? '위험 확인 · 최고관리자 격상' : '관리자 확인 필요 · 운영 권한',
      title: isPromote ? '최고관리자 격상 확인' : '운영 권한 변경 확인',
      desc: isPromote
        ? SUPERADMIN_WARN + ' 「' + cx.nickname + '」 님을 [' + curLabel + '] → [최고관리자]로 격상합니다. 아직 바뀌지 않았어요. 아래 확인 항목을 체크하고 [최고관리자로 격상]을 눌러야 적용돼요.'
        : '「' + cx.nickname + '」 님의 운영 권한을 [' + curLabel + '] → [' + nextLabel + '](으)로 바꿉니다. 아직 바뀌지 않았어요. [' + (next === 'moderator' ? '부관리자로 변경' : '권한 해제') + ']를 누르면 적용되고 운영진 목록과 회원 카드에 바로 반영돼요.',
      lines: lines,
      note: isPromote
        ? '최고관리자 격상은 즉시 모든 운영 권한을 부여해요. 메인 책임자만 격상·강등할 수 있고, 메인 책임자 계정은 보호돼요.'
        : '운영 권한 변경은 즉시 적용돼요. 메인 책임자 계정은 보호되어 변경할 수 없어요.',
      requireCheck: isPromote ? ('위 내용을 확인했고, 「' + cx.nickname + '」 님에게 최고관리자 권한을 부여합니다') : '',
      confirmLabel: isPromote ? '최고관리자로 격상' : (next === 'moderator' ? '부관리자로 변경' : '권한 해제'),
      warn: isPromote,
      run: function () { saveModeratorRole(uid, next); }
    });
  }
  function applyModeratorRoleLocal(uid, apiRole) {
    var id = String(uid || '');
    if (!id) return;
    var teamRole = apiRole === 'none' ? null : apiRole;
    var list = State.team.moderators || (State.team.moderators = []);
    var row = null;
    for (var i = 0; i < list.length; i++) if (String(list[i].user_id) === id) { row = list[i]; break; }
    if (!teamRole) {
      State.team.moderators = list.filter(function (x) { return String(x.user_id) !== id; });
    } else if (row) {
      row.role = teamRole;
    } else {
      State.team.moderators.push({ user_id: id, role: teamRole, is_owner: false, note: null, created_at: new Date().toISOString() });
    }
    var u = findUser(id);
    if (u) u.role = teamRole || 'user';
    if (State.mode === 'live' && State.user && String(State.user.id) === id && teamRole) State.role = teamRole;
  }
  function renderRoleDependent() {
    if (State.tab === 'team') renderTeam();
    if (State.tab === 'users') { renderUsers(); if (State.users.detailOpen) renderUserDrawer(); }
    renderNav();
  }
  async function saveModeratorRole(uid, apiRole) {
    var id = String(uid || '');
    var next = String(apiRole || '');
    if (!id || State.team.roleBusy) return;
    if (!canManageTeam()) { toast('최고관리자(admin)만 운영 권한을 변경할 수 있어요.', 'warn'); return; }
    var cx = roleCtxOf(id);
    if (cx.owner) { toast(OWNER_PROTECTED_MSG, 'warn'); return; }
    if (isSelfUid(id) && next !== 'admin') { toast('본인 권한은 스스로 낮출 수 없어요.', 'warn'); return; }
    if (!isOwnerSelf() && (next === 'admin' || cx.role === 'admin')) { toast(OWNER_ONLY_MSG, 'warn'); return; }
    State.team.roleMsg = '';
    function doneMsg() {
      return next === 'admin' ? ('최고관리자로 격상했어요 · ' + cx.nickname)
        : (next === 'moderator' ? ('부관리자로 변경했어요 · ' + cx.nickname) : ('운영 권한을 해제했어요 · ' + cx.nickname));
    }
    if (State.mode === 'demo') {
      applyModeratorRoleLocal(id, next);
      toast(doneMsg() + ' · 데모(서버 미전송)', 'ok');
      renderRoleDependent();
      return;
    }
    if (State.mode !== 'live' || !State.sb) return;
    State.team.roleBusy = true;
    renderRoleDependent();
    var res = null;
    try { res = await State.sb.rpc('admin_set_moderator_role', { p_user_id: id, p_role: next, p_note: null }); }
    catch (e) { res = { error: e }; }
    State.team.roleBusy = false;
    var err = res && res.error;
    if (err) {
      if (isExpiredError(err)) { handleSessionExpired(); return; }
      var msg = roleMsgForError(err);
      State.team.roleMsg = msg;
      toast(msg, isRoleRpcMissing(err) ? 'warn' : 'err');
      renderRoleDependent();
      return;
    }
    applyModeratorRoleLocal(id, next);
    toast(doneMsg(), 'ok');
    renderRoleDependent();
  }

  /* ══════════════════════════ ⑦ 주요 지역 관리 ══════════════════════════
     · 값은 Supabase site_settings(key = 'featured_regions') 에 저장됩니다.
       읽기 = 누구나, 쓰기 = is_moderator() (DB RLS).
     · 일반 사이트(kr-signal)는 이 값을 실시간 구독해 상단 지역 칩·전국 현황 바로가기를 바꿉니다.
     · SQL 미실행/미연결(데모)이면 기본 5개 도시로 두고, 데모에서는 로컬 미리보기만 합니다. */
  function showRegionMsg(text) {
    var m = $('regMsg'); if (!m) return;
    if (!text) { m.hidden = true; m.textContent = ''; return; }
    m.hidden = false; m.textContent = text;
  }
  function sanitizeRegionCodes(arr) {
    if (!Array.isArray(arr)) return [];
    var out = [], seen = {};
    for (var i = 0; i < arr.length; i++) {
      var c = String(arr[i] == null ? '' : arr[i]).trim();
      if (!/^\d{5}$/.test(c) || seen[c]) continue;
      seen[c] = 1; out.push(c);
      if (out.length >= FEATURED_MAX) break;
    }
    return out;
  }
  function regionCatalog() {
    var idx = State.index;
    if (!idx || !Array.isArray(idx.regions)) return [];
    return idx.regions.filter(function (r) { return r && /^\d{5}$/.test(String(r.code || '')); });
  }
  function regionDisplayName(code) {
    var list = regionCatalog();
    for (var i = 0; i < list.length; i++) if (String(list[i].code) === String(code)) return String(list[i].label || ((list[i].sido || '') + ' ' + (list[i].sigungu || '')).trim() || code);
    return code + ' (지역 정보 없음)';
  }
  function regionTotalOf(code) {
    var list = regionCatalog();
    for (var i = 0; i < list.length; i++) if (String(list[i].code) === String(code)) return Number(list[i].total) || 0;
    return null;
  }

  async function loadRegionsData(silent) {
    if (!State.index && !State.indexError) loadCoverage();
    if (State.mode === 'demo') { renderRegions(); return; }
    if (State.mode !== 'live' || !State.sb) return;
    if (State.regions.loading) return;
    State.regions.loading = true;
    if (!silent) { State.regions.error = ''; if (State.tab === 'regions') renderRegions(); }
    var res;
    try { res = await State.sb.from('site_settings').select('key,value,updated_at,updated_by').eq('key', SITE_SETTINGS_KEY).limit(1); }
    catch (e) { res = { error: e }; }
    State.regions.loading = false;
    if (res && res.error) {
      if (isExpiredError(res.error)) { handleSessionExpired(); return; }
      var c = String(res.error.code || '');
      var m = String(res.error.message || '');
      State.regions.loaded = true;
      State.regions.error = (c === 'PGRST205' || /could not find the table/i.test(m))
        ? 'site_settings 테이블이 아직 없어요 · supabase/admin_team_and_regions.sql 을 실행하면 서버 저장과 실시간 반영이 켜져요. 지금은 기본 5개 도시로 동작해요.'
        : ('주요 지역 설정을 불러오지 못했어요 · ' + (m || c || '오류'));
      if (State.tab === 'regions') renderRegions();
      renderNav();
      return;
    }
    var row = res && Array.isArray(res.data) ? res.data[0] : null;
    State.regions.loaded = true; State.regions.error = '';
    if (row && row.value !== undefined && row.value !== null) {
      var codes = sanitizeRegionCodes(row.value);
      if (codes.length) {
        State.regions.codes = codes.slice(); State.regions.saved = codes.slice(); State.regions.dirty = false;
      }
      State.regions.updatedAt = row.updated_at ? String(row.updated_at) : '';
      State.regions.updatedBy = row.updated_by ? String(row.updated_by) : '';
    }
    if (State.tab === 'regions') renderRegions();
    renderNav();
  }

  function renderRegions() {
    var listEl = $('regList'); if (!listEl) return;
    var codes = State.regions.codes || [];
    var canEdit = canEditRegions();
    $('regCount').textContent = fmtNum(codes.length) + '곳';
    listEl.textContent = '';
    if (!codes.length) {
      listEl.appendChild(el('div', { class: 'empty sm', text: '주요 지역이 비어 있어요. 오른쪽에서 지역을 추가해 주세요.' }));
    } else {
      codes.forEach(function (code, idx) {
        var nm = regionDisplayName(code);
        var tot = regionTotalOf(code);
        var rowKids = [
          el('span', { class: 'reg-order', text: String(idx + 1) }),
          el('div', { class: 'reg-info' }, [
            el('b', { class: 'reg-name', text: nm }),
            el('span', { class: 'reg-meta', text: String(code) + (tot != null ? ' · ' + fmtNum(tot) + '곳' : '') })
          ])
        ];
        if (canEdit) {
          rowKids.push(el('div', { class: 'reg-ctrl' }, [
            el('button', { class: 'reg-ibtn', type: 'button', text: '↑', dataset: { regAct: 'up', code: code }, attrs: { 'aria-label': nm + ' 위로 이동', title: '위로 이동' }, disabled: idx === 0 }),
            el('button', { class: 'reg-ibtn', type: 'button', text: '↓', dataset: { regAct: 'down', code: code }, attrs: { 'aria-label': nm + ' 아래로 이동', title: '아래로 이동' }, disabled: idx === codes.length - 1 }),
            el('button', { class: 'reg-ibtn danger', type: 'button', text: '✕', dataset: { regAct: 'del', code: code }, attrs: { 'aria-label': nm + ' 삭제', title: '삭제' } })
          ]));
        }
        listEl.appendChild(el('div', { class: 'reg-row' + (canEdit ? '' : ' ro'), dataset: { reg: code } }, rowKids));
      });
    }
    var status = $('regStatus');
    if (status) {
      var bits = [];
      if (State.mode === 'demo') bits.push('데모 미리보기 · 저장해도 서버에 전송되지 않아요');
      else if (State.regions.error) bits.push(State.regions.error);
      else if (State.regions.updatedAt) bits.push('마지막 저장 ' + fmtRel(State.regions.updatedAt) + (State.regions.updatedBy ? ' · ' + shortId(State.regions.updatedBy) : ''));
      else if (State.regions.loaded) bits.push('아직 저장된 값이 없어 기본 5개 도시로 동작 중이에요');
      if (State.regions.dirty) bits.push('저장 전 변경이 있어요');
      status.textContent = bits.join(' · ');
    }
    var saveBtn = $('regSaveBtn'), resetBtn = $('regResetBtn');
    if (saveBtn) {
      saveBtn.disabled = !canEdit || State.regions.busy || !State.regions.dirty || !codes.length;
      saveBtn.textContent = State.regions.busy ? '저장 중…' : '저장 · 사이트에 반영';
      saveBtn.hidden = !canEdit;
    }
    if (resetBtn) { resetBtn.disabled = !canEdit || State.regions.busy || !State.regions.dirty; resetBtn.hidden = !canEdit; }
    renderRegionSearch();
  }

  function renderRegionSearch() {
    var box = $('regSearchList'); if (!box) return;
    var canEdit = canEditRegions();
    var q = String(State.regions.query || '').trim().toLowerCase().replace(/\s+/g, '');
    var codes = State.regions.codes || [];
    var all = regionCatalog();
    var hits = all.filter(function (r) {
      if (codes.indexOf(String(r.code)) >= 0) return false;
      if (!q) return true;
      var hay = (String(r.label || '') + ' ' + String(r.sido || '') + ' ' + String(r.sigungu || '') + ' ' + String(r.code)).toLowerCase().replace(/\s+/g, '');
      return hay.indexOf(q) >= 0;
    });
    if (!q) hits.sort(function (a, b) { return (Number(b.total) || 0) - (Number(a.total) || 0); });
    var shown = hits.slice(0, 8);
    box.textContent = '';
    var sub = $('regSearchSub');
    if (sub) sub.textContent = q ? ('검색 결과 ' + fmtNum(hits.length) + '곳') : ('전국 ' + fmtNum(all.length) + '개 시군구 · 많은 곳 순');
    if (!all.length) { box.appendChild(el('div', { class: 'empty sm', text: '지역 목록(data/index.json)을 불러오는 중이에요…' })); return; }
    if (!shown.length) { box.appendChild(el('div', { class: 'empty sm', text: q ? '검색 결과가 없어요. 다른 이름이나 코드로 찾아보세요.' : '추가할 수 있는 지역이 없어요.' })); return; }
    shown.forEach(function (r) {
      var code = String(r.code);
      var nm = String(r.label || code);
      var kids = [
        el('div', { class: 'reg-info' }, [
          el('b', { class: 'reg-name', text: nm }),
          el('span', { class: 'reg-meta', text: code + ' · ' + fmtNum(Number(r.total) || 0) + '곳' })
        ])
      ];
      if (canEdit) {
        var full = codes.length >= FEATURED_MAX;
        kids.push(el('button', {
          class: 'btn soft sm reg-add', type: 'button', text: full ? '가득 참' : '＋ 추가',
          dataset: { regAdd: code }, attrs: { 'aria-label': nm + ' 주요 지역에 추가' }, disabled: full
        }));
      }
      box.appendChild(el('div', { class: 'reg-result' }, kids));
    });
  }

  function setRegionsDirty() {
    State.regions.dirty = (State.regions.codes || []).join(',') !== (State.regions.saved || []).join(',');
  }
  function onRegionAdd(code) {
    code = String(code || '');
    if (!/^\d{5}$/.test(code)) return;
    if (!canEditRegions()) { toast('관리자만 주요 지역을 바꿀 수 있어요.', 'warn'); return; }
    if ((State.regions.codes || []).indexOf(code) >= 0) { toast('이미 주요 지역에 있어요 · ' + regionDisplayName(code), 'warn'); return; }
    if ((State.regions.codes || []).length >= FEATURED_MAX) { toast('주요 지역은 최대 ' + FEATURED_MAX + '곳까지 넣을 수 있어요.', 'warn'); return; }
    State.regions.codes.push(code);
    State.regions.query = ''; if ($('regSearch')) $('regSearch').value = '';
    setRegionsDirty();
    showRegionMsg('');
    toast('주요 지역에 추가했어요 · ' + regionDisplayName(code) + ' (저장을 눌러 반영)', 'info');
    renderAll();
  }
  function onRegionRowAction(act, code) {
    if (!canEditRegions()) return;
    code = String(code || '');
    var arr = State.regions.codes || [];
    var i = arr.indexOf(code);
    if (i < 0) return;
    if (act === 'up' && i > 0) { var t = arr[i - 1]; arr[i - 1] = arr[i]; arr[i] = t; }
    else if (act === 'down' && i < arr.length - 1) { var t2 = arr[i + 1]; arr[i + 1] = arr[i]; arr[i] = t2; }
    else if (act === 'del') {
      if (arr.length <= 1) { toast('주요 지역은 1곳 이상 남겨야 해요.', 'warn'); return; }
      arr.splice(i, 1);
    } else return;
    setRegionsDirty();
    showRegionMsg('');
    renderAll();
  }
  function onRegionsReset() {
    if (!canEditRegions()) return;
    State.regions.codes = (State.regions.saved && State.regions.saved.length ? State.regions.saved : FEATURED_DEFAULT).slice();
    State.regions.query = ''; if ($('regSearch')) $('regSearch').value = '';
    setRegionsDirty();
    showRegionMsg('');
    toast('저장된 주요 지역으로 되돌렸어요.', 'info');
    renderAll();
  }
  async function onRegionsSave() {
    if (State.regions.busy || !canEditRegions()) return;
    var codes = sanitizeRegionCodes(State.regions.codes);
    if (!codes.length) { showRegionMsg('주요 지역을 1곳 이상 남겨 주세요.'); return; }
    if (State.mode === 'demo') {
      State.regions.codes = codes.slice(); State.regions.saved = codes.slice(); State.regions.dirty = false;
      State.regions.updatedAt = new Date().toISOString(); State.regions.updatedBy = 'demo-admin';
      showRegionMsg('');
      toast('주요 지역을 저장했어요 · 데모 미리보기(서버 미전송)', 'ok');
      renderAll();
      return;
    }
    if (State.mode !== 'live' || !State.sb) return;
    State.regions.busy = true; renderRegions();
    var res;
    try {
      res = await State.sb.from('site_settings')
        .upsert({ key: SITE_SETTINGS_KEY, value: codes, updated_by: State.user ? State.user.id : null }, { onConflict: 'key' })
        .select('key,value,updated_at,updated_by');
    } catch (e) { res = { error: e }; }
    State.regions.busy = false;
    if (!res || res.error) {
      if (isExpiredError(res && res.error)) { handleSessionExpired(); return; }
      var m = String((res && res.error && res.error.message) || '');
      var c = String((res && res.error && res.error.code) || '');
      if (c === 'PGRST205' || /could not find the table/i.test(m)) showRegionMsg('site_settings 테이블이 아직 없어요 · supabase/admin_team_and_regions.sql 을 실행한 뒤 저장해 주세요.');
      else if (c === '42501' || /row-level security|permission denied/i.test(m)) showRegionMsg('저장 권한이 없어요 · 관리자(moderator) 계정으로만 저장할 수 있어요.');
      else if (c === '23514' || /featured_regions/.test(m)) showRegionMsg('저장 값이 올바르지 않아요 · 5자리 지역 코드를 1~12개 넣어 주세요. (' + m + ')');
      else showRegionMsg('저장하지 못했어요 · ' + (m || '권한 또는 네트워크 오류'));
      renderRegions();
      return;
    }
    var row = (res.data && res.data[0]) ? res.data[0] : null;
    State.regions.codes = codes.slice(); State.regions.saved = codes.slice(); State.regions.dirty = false;
    if (row) { State.regions.updatedAt = row.updated_at ? String(row.updated_at) : new Date().toISOString(); State.regions.updatedBy = row.updated_by ? String(row.updated_by) : (State.user ? State.user.id : ''); }
    showRegionMsg('');
    toast('주요 지역을 저장했어요 · 일반 사이트에 실시간 반영됩니다', 'ok');
    renderAll();
  }

  /* ══════════════════════════ 실시간 공공 API 상태 모니터 (읽기 전용) ══════════════════════════ */
  function apiLoadCalls() {
    var a = State.api.calls;
    var today = ymdLocal(Date.now());
    if (a.day === today) return a;
    var out = { day: today, seoul: 0, ulsan: 0 };
    try {
      var raw = localStorage.getItem(API_STORE_KEY);
      if (raw) {
        var j = JSON.parse(raw);
        if (j && j.day === today) { out.seoul = Math.max(0, Number(j.seoul) || 0); out.ulsan = Math.max(0, Number(j.ulsan) || 0); }
      }
    } catch (e) { /* 저장소를 못 읽으면 이번 세션 기준으로만 셉니다 */ }
    State.api.calls = out;
    return out;
  }
  function apiSaveCalls() {
    try { localStorage.setItem(API_STORE_KEY, JSON.stringify(State.api.calls)); } catch (e) {}
  }
  function apiCountCall(kind) {
    var c = apiLoadCalls();
    c[kind] = (c[kind] || 0) + 1;
    apiSaveCalls();
  }
  function apiCapReached(kind, manual) {
    if (manual) return false;
    var c = apiLoadCalls();
    if (kind === 'seoul') return c.seoul >= API_SEOUL_AUTO_CAP;
    if (kind === 'ulsan') return c.ulsan >= API_ULSAN_AUTO_CAP;
    return false;
  }
  function apiHms(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '--:--:--';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function apiAgo(ms) {
    var s = Math.max(0, Math.round(Number(ms) / 1000) || 0);
    if (s < 60) return s + '초';
    var m = Math.floor(s / 60);
    if (m < 60) return m + '분 ' + (s % 60) + '초';
    return Math.floor(m / 60) + '시간 ' + (m % 60) + '분';
  }
  function apiFetchJson(path) {
    return new Promise(function (resolve) {
      var t0 = (window.performance && window.performance.now) ? window.performance.now() : Date.now();
      var ctrl = null;
      try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
      var timer = null, done = false;
      function nowMs() { return (window.performance && window.performance.now) ? window.performance.now() : Date.now(); }
      function finish(res) {
        if (done) return; done = true;
        if (timer) clearTimeout(timer);
        res.ms = Math.max(1, Math.round(nowMs() - t0));
        resolve(res);
      }
      timer = setTimeout(function () {
        try { if (ctrl) ctrl.abort(); } catch (e) {}
        finish({ ok: false, status: 0, json: null, error: 'timeout' });
      }, API_TIMEOUT_MS);
      try {
        fetch(API_BASE + path, {
          method: 'GET', cache: 'no-store', headers: { 'Accept': 'application/json' },
          signal: ctrl ? ctrl.signal : undefined
        }).then(function (r) {
          return r.text().then(function (txt) {
            var json = null;
            try { json = JSON.parse(txt); } catch (e) { json = null; }
            finish({ ok: !!r.ok && !!json && json.ok !== false, status: r.status, json: json });
          });
        }).catch(function (err) {
          finish({ ok: false, status: 0, json: null, error: (err && err.name === 'AbortError') ? 'timeout' : 'network' });
        });
      } catch (e) {
        finish({ ok: false, status: 0, json: null, error: 'network' });
      }
    });
  }
  function apiFindPed(json) {
    if (!json || !json.dirs) return null;
    var order = Array.isArray(json.directionOrder) ? json.directionOrder : Object.keys(json.dirs);
    for (var i = 0; i < order.length; i++) {
      var k = order[i];
      var cell = json.dirs[k];
      if (cell && cell.ped) {
        var st = String(cell.ped.state || '');
        var labels = json.stateLabels || {};
        var rem = cell.ped.remMs;
        return {
          dir: k,
          label: (json.directionLabels && json.directionLabels[k]) || k,
          state: st,
          stateLabel: labels[st] || st || '—',
          remMs: (rem == null || !isFinite(Number(rem))) ? null : Number(rem)
        };
      }
    }
    return null;
  }
  function apiPedText(json) {
    var p = apiFindPed(json);
    if (!p) return '보행신호 값 없음';
    if (p.remMs == null) return p.label + ' 보행 ' + p.stateLabel + ' · 남은 시간 없음';
    return p.label + ' 보행 ' + p.stateLabel + ' · ' + Math.max(0, Math.ceil(p.remMs / 1000)) + '초';
  }
  function apiKindSub(kind, j) {
    if (kind === 'health') {
      var us = j.ulsanKeyConfigured ? 'ON' : 'OFF', ss = j.seoulKeyConfigured ? 'ON' : 'OFF';
      var cfg = j.config || {};
      return '울산 키 ' + us + ' · 서울 키 ' + ss + (cfg.liveTtlSec != null ? ' · TTL ' + cfg.liveTtlSec + 's / 서울 ' + cfg.seoulLiveTtlSec + 's' : '');
    }
    if (kind === 'ulsan') {
      var act = j.activeCount != null ? j.activeCount : '—';
      var total = j.count != null ? ' (전체 ' + j.count + ')' : '';
      var reg = typeof j.regDt === 'string' && j.regDt.length >= 19 ? j.regDt.slice(11, 19) : (j.refreshedAt ? apiHms(j.refreshedAt) : '—');
      var age = j.ageMs != null ? ' · 수신 지연 ' + Math.max(0, Math.round(Number(j.ageMs) / 1000)) + '초' : '';
      return '활성 ' + act + '곳' + total + ' · 기준 ' + reg + age;
    }
    var t = j.trsmLocal && String(j.trsmLocal).length >= 19 ? String(j.trsmLocal).slice(11, 19) : '—';
    return API_SEOUL_LABEL + ' · ' + apiPedText(j) + ' · 기준 ' + t;
  }
  function apiRowModel(kind) {
    var api = State.api;
    var r = api.data[kind] || null;
    var j = r ? (r.json || (r.last && r.last.json)) : null;
    var name = kind === 'health' ? 'Worker 서버' : kind === 'ulsan' ? '울산 차량신호' : '서울 보행신호 샘플';
    var path = kind === 'health' ? '/health' : kind === 'ulsan' ? '/api/live/ulsan' : ('/api/live/seoul?itstId=' + API_SEOUL_ITST);
    var out = { kind: kind, name: name, path: path, state: 'idle', badge: '대기', sub: '', http: 'HTTP —', ms: null, since: 0, note: '' };
    if (!r) {
      if (api.pending) { out.state = 'loading'; out.badge = '확인 중'; out.sub = '공공 API 프록시에 상태를 요청하고 있어요…'; }
      else out.sub = '아직 확인하지 않았어요';
      return out;
    }
    out.ms = r.ms != null ? r.ms : null;
    out.since = r.at || 0;
    out.http = r.status ? ('HTTP ' + r.status) : 'HTTP —';
    if (api.skip && api.skip[kind]) out.note = ' · 일일 자동 조회 한도 도달(수동 새로고침 가능)';
    if (!r.ok || !j || j.ok === false) {
      out.state = 'err';
      out.badge = (r.status === 401 || r.status === 403) ? '인증 오류' : '장애';
      var why = r.error === 'timeout' ? '시간 초과(' + Math.round(API_TIMEOUT_MS / 1000) + '초)' : (r.status ? 'HTTP ' + r.status + ' 요청 실패' : '네트워크 오류');
      var lastJ = (r.last && r.last.json) ? r.last.json : null;
      out.sub = why + (lastJ ? ' · 마지막 정상 값: ' + apiKindSub(kind, lastJ) : '');
      return out;
    }
    out.sub = apiKindSub(kind, j);
    if (kind === 'health') {
      if (!j.ulsanKeyConfigured && !j.seoulKeyConfigured) { out.state = 'warn'; out.badge = '키 미설정'; }
      else if (r.ms > 1500) { out.state = 'warn'; out.badge = '지연'; }
      else { out.state = 'ok'; out.badge = '정상'; }
    } else if (kind === 'ulsan') {
      if (j.stale) { out.state = 'warn'; out.badge = '연동 지연'; }
      else { out.state = 'ok'; out.badge = '정상'; }
    } else {
      if (j.stale) { out.state = 'warn'; out.badge = '연동 지연'; }
      else { out.state = 'ok'; out.badge = '실시간 보행신호'; }
    }
    return out;
  }
  function buildApiRow(kind) {
    var m = apiRowModel(kind);
    var ageKids = m.since ? [el('span', { class: 'ops-age', text: apiAgo(Date.now() - m.since) + ' 전', dataset: { since: String(m.since) } })] : [el('span', { class: 'ops-age', text: '—' })];
    return el('div', { class: 'ops-row', dataset: { kind: kind, state: m.state } }, [
      el('span', { class: 'ops-dot', attrs: { 'aria-hidden': 'true' } }),
      el('div', { class: 'ops-main' }, [
        el('div', { class: 'ops-line1' }, [
          el('b', { class: 'ops-name', text: m.name }),
          el('span', { class: 'ops-badge', text: m.badge }),
          el('code', { class: 'ops-path', text: m.path })
        ]),
        el('div', { class: 'ops-sub', text: m.sub + (m.note || '') })
      ]),
      el('div', { class: 'ops-metrics' }, [
        el('span', { class: 'ops-http', text: m.http }),
        el('span', { class: 'ops-ms', text: m.ms != null ? (fmtNum(m.ms) + ' ms') : '— ms' }),
        ageKids[0]
      ])
    ]);
  }
  function appendApiLog(at, state, text) {
    State.api.log.push({ at: at, state: state, text: text });
    while (State.api.log.length > API_LOG_MAX) State.api.log.shift();
  }
  function apiLogLine(kind, path, r) {
    var j = r.json;
    var code = r.status ? String(r.status) : 'ERR';
    var ms = r.ms != null ? (' (' + r.ms + 'ms)') : '';
    var state = (r.ok && j && j.ok !== false) ? 'ok' : 'err';
    var tail = '';
    if (state === 'ok') {
      if (kind === 'health') tail = ' · ulsan:' + (j.ulsanKeyConfigured ? 'on' : 'off') + ' seoul:' + (j.seoulKeyConfigured ? 'on' : 'off');
      else if (kind === 'ulsan') { tail = ' · ' + (j.activeCount != null ? j.activeCount : '?') + ' active' + (j.stale ? ' · stale' : ''); if (j.stale) state = 'warn'; }
      else if (kind === 'seoul') { tail = ' · ' + apiPedText(j).replace(/ · /g, ' ') + (j.stale ? ' · stale' : ''); if (j.stale) state = 'warn'; }
    } else if (r.error) {
      tail = ' · ' + (r.error === 'timeout' ? 'timeout' : r.error === 'network' ? 'network error' : r.error);
    }
    return { state: state, text: apiHms(r.at || Date.now()) + ' GET ' + path + ' → ' + code + ms + tail };
  }
  function updateApiAges() {
    var api = State.api;
    var now = Date.now();
    Array.prototype.forEach.call(document.querySelectorAll('#apiStatusPanel [data-since]'), function (n) {
      var t = Number(n.getAttribute('data-since')) || 0;
      n.textContent = t ? (apiAgo(now - t) + ' 전') : '—';
    });
    var up = $('apiUpdatedAt');
    if (up) up.textContent = api.lastAt ? ('마지막 갱신 ' + apiHms(api.lastAt) + ' · ' + apiAgo(now - api.lastAt) + ' 전') : '갱신 —';
    var nx = $('apiNextIn');
    if (nx) {
      if (State.mode !== 'live' || !api.running) nx.textContent = '';
      else if (document.visibilityState === 'hidden') nx.textContent = '숨김 · 자동 갱신 중지';
      else if (api.nextAt) nx.textContent = '다음 자동 갱신 ' + Math.max(0, Math.ceil((api.nextAt - now) / 1000)) + '초 후';
      else nx.textContent = '';
    }
  }
  function renderApiPanel() {
    var panel = $('apiStatusPanel'); if (!panel) return;
    if (State.mode !== 'live') { panel.hidden = true; return; }
    panel.hidden = false;
    var api = State.api;
    var rows = $('apiRows');
    if (rows) {
      rows.textContent = '';
      ['health', 'ulsan', 'seoul'].forEach(function (kind) { rows.appendChild(buildApiRow(kind)); });
    }
    var states = ['health', 'ulsan', 'seoul'].map(function (k) { return apiRowModel(k).state; });
    var overall = 'ok';
    if (states.indexOf('loading') >= 0) overall = 'loading';
    if (states.indexOf('warn') >= 0) overall = 'warn';
    if (api.skip && (api.skip.seoul || api.skip.ulsan)) overall = 'warn';
    if (states.indexOf('err') >= 0) overall = 'err';
    if (!api.lastAt && api.busy) overall = 'loading';
    var dot = $('apiOverallDot'); if (dot) dot.setAttribute('data-state', overall);
    var log = $('apiLog');
    if (log) {
      log.textContent = '';
      if (!api.log.length) {
        log.appendChild(el('li', { class: 'ops-log-line idle', text: '헬스 체크 기록을 기다리고 있어요…' }));
      } else {
        api.log.forEach(function (entry) {
          log.appendChild(el('li', { class: 'ops-log-line ' + (entry.state || 'ok'), text: entry.text }));
        });
      }
    }
    var btn = $('apiRefreshBtn');
    if (btn) { btn.disabled = !!api.busy; btn.textContent = api.busy ? '확인 중…' : '↻ 새로고침'; }
    updateApiAges();
  }
  async function apiRefresh(manual, opts) {
    opts = opts || {};
    if (State.mode !== 'live') return;
    var api = State.api;
    if (api.busy) return;
    api.busy = true;
    api.pending = true;
    api.skip = { ulsan: false, seoul: false };
    var gen = api.gen;
    renderApiPanel();
    var targets = [
      { kind: 'health', path: '/health' },
      { kind: 'ulsan', path: '/api/live/ulsan' },
      { kind: 'seoul', path: '/api/live/seoul?itstId=' + API_SEOUL_ITST }
    ];
    var jobs = targets.map(function (t) {
      if (t.kind !== 'health') {
        if (apiCapReached(t.kind, manual)) { api.skip[t.kind] = true; return Promise.resolve({ skipped: true }); }
        apiCountCall(t.kind);
      }
      return apiFetchJson(t.path);
    });
    var results = await Promise.all(jobs);
    if (State.mode !== 'live' || api.gen !== gen) { api.busy = false; api.pending = false; return; }
    var at = Date.now();
    var anyErr = false, anyWarn = false;
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i], r = results[i];
      if (r && r.skipped) {
        appendApiLog(at, 'skip', apiHms(at) + ' GET ' + t.path + ' → skip · 일일 자동 조회 한도 ' + (t.kind === 'seoul' ? API_SEOUL_AUTO_CAP : API_ULSAN_AUTO_CAP));
        anyWarn = true;
        continue;
      }
      r.at = at;
      var prev = api.data[t.kind];
      if (!r.ok || !r.json || r.json.ok === false) {
        r.last = (prev && prev.ok) ? prev : (prev && prev.last ? prev.last : null);
      }
      api.data[t.kind] = r;
      var lg = apiLogLine(t.kind, t.path, r);
      if (lg.state === 'err') anyErr = true;
      if (lg.state === 'warn') anyWarn = true;
      appendApiLog(at, lg.state, lg.text);
    }
    api.lastAt = at;
    api.pending = false;
    api.busy = false;
    apiSchedule(API_AUTO_MS);
    renderApiPanel();
    if (manual && !opts.silent) {
      if (anyErr) toast('실시간 API 상태 확인 중 일부가 실패했어요', 'warn');
      else if (anyWarn) toast('실시간 API 상태를 확인했어요 · 일부 지연', 'info');
      else toast('실시간 API 상태를 확인했어요', 'ok');
    }
  }
  function apiClearTimers() {
    var api = State.api;
    if (api.timer) { clearTimeout(api.timer); api.timer = null; }
    if (api.ticker) { clearInterval(api.ticker); api.ticker = null; }
  }
  function apiSchedule(delayMs) {
    var api = State.api;
    if (api.timer) { clearTimeout(api.timer); api.timer = null; }
    if (State.mode !== 'live' || !api.running || document.visibilityState === 'hidden') { api.nextAt = 0; return; }
    var wait = Math.max(1000, typeof delayMs === 'number' ? delayMs : API_AUTO_MS);
    api.nextAt = Date.now() + wait;
    api.timer = setTimeout(function () {
      api.timer = null;
      if (State.mode !== 'live' || !api.running || document.visibilityState === 'hidden') { api.nextAt = 0; return; }
      apiRefresh(false);
    }, wait);
  }
  function apiStartTicker() {
    var api = State.api;
    if (api.ticker) clearInterval(api.ticker);
    api.ticker = setInterval(function () {
      if (State.mode !== 'live' || !api.running || document.visibilityState === 'hidden') return;
      updateApiAges();
    }, 1000);
  }
  function startApiMonitor() {
    var api = State.api;
    api.running = true;
    api.gen = (api.gen || 0) + 1;
    api.log = [];
    apiLoadCalls();
    apiStartTicker();
    apiRefresh(false);
  }
  function stopApiMonitor() {
    var api = State.api;
    api.running = false;
    api.gen = (api.gen || 0) + 1;
    api.busy = false;
    api.pending = false;
    api.nextAt = 0;
    apiClearTimers();
    var panel = $('apiStatusPanel');
    if (panel) panel.hidden = true;
  }
  function apiOnVisibility() {
    var api = State.api;
    if (State.mode !== 'live' || !api.running) return;
    if (document.visibilityState === 'hidden') {
      apiClearTimers(); api.nextAt = 0; updateApiAges();
    } else {
      apiStartTicker();
      var since = api.lastAt ? (Date.now() - api.lastAt) : Infinity;
      if (since >= API_AUTO_MS) apiRefresh(false);
      else apiSchedule(API_AUTO_MS - since);
      updateApiAges();
    }
  }

  /* ══════════════════════════ 새로고침 · 시뮬레이션 ══════════════════════════ */
  async function onRefresh() {
    if (State.mode === 'demo') { renderAll(); toast('데모 화면을 새로 고쳤어요', 'info'); return; }
    if (State.mode !== 'live') return;
    if (!State.index || State.indexError) loadCoverage();
    await loadLiveData(false);
    if (State.tab === 'team') loadTeamData(true);
    if (State.tab === 'regions') loadRegionsData(true);
    if (State.tab === 'users') { loadUsersData(true); if (State.users.detailOpen && State.users.selectedId) loadUserActivity(State.users.selectedId, true); }
    apiRefresh(true, { silent: true });
    if (!State.loadError) toast('최신 데이터를 다시 불러왔어요', 'ok');
    if (!State.channel) subscribeRealtime();
  }
  var SIM_TICKETS = [
    { type: '시간 오차', desc: '방금 지나가는데 초록이 18초 정도였어요. 앱에는 30초로 나와요.', signal_id: 'cw-28185-2f7b1c', region: '인천광역시 미추홀구' },
    { type: '신호 위치·누락', desc: '신설된 횡단보도가 지도에 아직 없어요. 편의점 건너편이에요.', signal_id: '', region: '대구광역시 수성구' },
    { type: '댓글·악용 신고', desc: '같은 계정이 같은 교차로에 똑같은 글을 반복해서 올려요.', signal_id: 'c-6435', region: '전북특별자치도 전주시 덕진구' },
    { type: 'API 잠금 신호 오류', desc: '실시간 연동 신호가 계속 「연동 지연」으로 표시돼요.', signal_id: 'api-ulsan-demo-1', region: '울산광역시 남구' },
    { type: '기능 건의', desc: '지도에서 내가 즐겨찾기한 신호만 모아 보는 기능이 있으면 좋겠어요.', signal_id: '', region: '충청남도 천안시' }
  ];
  function simulateIncomingTicket() {
    if (State.mode !== 'demo' || !DEMO_ALLOWED) return;
    var tpl = SIM_TICKETS[State.simSeq % SIM_TICKETS.length];
    State.simSeq++;
    var now = new Date();
    var no = '';
    var guard = 0;
    do { no = 'KR-' + ymdLocal(now) + '-' + randCode(4); guard++; } while (State.tickets.some(function (x) { return x.ticket_no === no; }) && guard < 20);
    var t = normalizeTicket({
      ticket_no: no, ticket_type: tpl.type, description: tpl.desc,
      signal_id: tpl.signal_id || null, region: tpl.region, status: 'open', created_at: now.toISOString()
    });
    ingestTicket(t, 'sim');
  }

  /* ══════════════════════════ 이벤트 바인딩 · 부팅 ══════════════════════════ */
  function bindEvents() {
    $('gateForm').addEventListener('submit', onGateSubmit);
    $('demoEnterBtn').addEventListener('click', function () { enterDemo(); });
    $('gateLogoutBtn').addEventListener('click', onDeniedLogout);
    $('cfgApply').addEventListener('click', onCfgApply);
    $('cfgReset').addEventListener('click', onCfgReset);

    Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (btn) {
      btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-tab')); });
    });
    $('refreshBtn').addEventListener('click', onRefresh);
    $('apiRefreshBtn').addEventListener('click', function () { apiRefresh(true); });
    $('simBtn').addEventListener('click', simulateIncomingTicket);
    $('signOutBtn').addEventListener('click', onLogoutClick);
    $('exitBtnM').addEventListener('click', onLogoutClick);

    $('ticketList').addEventListener('change', function (e) {
      var s = e.target && e.target.closest ? e.target.closest('select.status-select') : null;
      if (!s) return;
      onTicketStatusChange(s.getAttribute('data-ticket'), s.value, s);
    });

    $('zoomInBtn').addEventListener('click', function () { MapView.zoom(1); });
    $('zoomOutBtn').addEventListener('click', function () { MapView.zoom(-1); });
    $('mapHomeBtn').addEventListener('click', function () {
      State.mapFocus = null;
      MapView.zoomIdx = 3;
      if (MapView.mode === 'kakao' && MapView.kMap) { try { MapView.kMap.setLevel(7); } catch (e) {} }
      MapView.setCenter(MapView.homeCenter.lat, MapView.homeCenter.lng);
      renderMapPanel();
      MapView.render();
    });
    if ($('mapFocusCloseBtn')) $('mapFocusCloseBtn').addEventListener('click', onMapFocusClose);
    $('addSignalBtn').addEventListener('click', openAddForm);
    $('undoBtn').addEventListener('click', function () { undoLast({ origin: '지도 도구 모음' }); });
    $('historyBtn').addEventListener('click', toggleHistory);
    $('sigSaveBtn').addEventListener('click', onSigSaveClick);
    $('sigDeleteBtn').addEventListener('click', onSigDeleteClick);
    $('sigCancelBtn').addEventListener('click', cancelAddForm);

    /* 운영진 관리 · 주요 지역 관리 */
    $('tiAddBtn').addEventListener('click', onTeamInvite);
    $('tiEmail').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); onTeamInvite(); } });
    $('tiNote').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); onTeamInvite(); } });
    $('inviteList').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-invite-del]') : null;
      if (b) onTeamInviteDelete(b.getAttribute('data-invite-del'));
    });
    $('staffList').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!b) return;
      if (b.hasAttribute('data-mod-del')) { onModeratorRemove(b.getAttribute('data-mod-del')); return; }
      if (b.hasAttribute('data-mod-promote')) { proposeModeratorRole(b.getAttribute('data-mod-promote'), 'admin', 'team'); return; }
      if (b.hasAttribute('data-mod-demote')) { proposeModeratorRole(b.getAttribute('data-mod-demote'), 'moderator', 'team'); return; }
      if (b.hasAttribute('data-mod-revoke')) { proposeModeratorRole(b.getAttribute('data-mod-revoke'), 'none', 'team'); return; }
    });
    $('regList').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-reg-act]') : null;
      if (!b) return;
      onRegionRowAction(b.getAttribute('data-reg-act'), b.getAttribute('data-code'));
    });
    $('regSearchList').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-reg-add]') : null;
      if (b) onRegionAdd(b.getAttribute('data-reg-add'));
    });
    $('regSearch').addEventListener('input', function () { State.regions.query = $('regSearch').value; renderRegionSearch(); });
    $('regSaveBtn').addEventListener('click', onRegionsSave);
    $('regResetBtn').addEventListener('click', function () { onRegionsReset(); });

    /* 회원 관리 (목록 · 검색 · 정렬 · 상세 서랍) */
    $('userSearch').addEventListener('input', function () { State.users.query = $('userSearch').value; renderUsers(); });
    $('userSort').addEventListener('change', function () { State.users.sort = $('userSort').value; renderUsers(); });
    $('usersRefreshBtn').addEventListener('click', function () {
      if (State.mode === 'demo') { renderUsers(); toast('데모 화면을 새로 고쳤어요', 'info'); return; }
      if (!canViewUsers()) { toast('최고관리자만 열람할 수 있습니다.', 'warn'); return; }
      loadUsersData(false);
      if (State.users.detailOpen && State.users.selectedId) loadUserActivity(State.users.selectedId, true);
      toast('회원 목록을 다시 불러왔어요', 'ok');
    });
    $('userList').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-uid]') : null;
      if (b) openUserDetail(b.getAttribute('data-uid'));
    });
    $('udCloseBtn').addEventListener('click', closeUserDrawer);
    $('userDrawerBackdrop').addEventListener('click', closeUserDrawer);
    $('udTabs').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-ud]') : null;
      if (!b) return;
      State.users.detailTab = b.getAttribute('data-ud') || 'all';
      renderUserDrawer();
    });
    $('udBody').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-sig]') : null;
      if (!b) return;
      var sig = b.getAttribute('data-sig') || '';
      if (sig) copyText(sig, '신호 ID를 복사했어요 · ' + sig);
    });

    /* AI 쓰기 확인 모달 */
    $('confirmOkBtn').addEventListener('click', onConfirmOk);
    $('confirmCancelBtn').addEventListener('click', onConfirmCancel);
    $('confirmCloseBtn').addEventListener('click', onConfirmCancel);
    $('confirmBackdrop').addEventListener('click', onConfirmCancel);

    $('aiFab').addEventListener('click', openAI);
    $('aiSideBtn').addEventListener('click', openAI);
    $('aiCloseBtn').addEventListener('click', function () { closeAI(); });
    $('aiBackdrop').addEventListener('click', function () { closeAI(); });
    Array.prototype.forEach.call(document.querySelectorAll('.ai-chip[data-act]'), function (b) {
      b.addEventListener('click', function () { runQuick(b.getAttribute('data-act')); });
    });
    $('aiForm').addEventListener('submit', onAIFormSubmit);

    window.addEventListener('resize', function () {
      if (AI.open) $('aiBackdrop').hidden = window.innerWidth >= 1220;
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && State.proposal) { onConfirmCancel(); return; }
      if (e.key === 'Escape' && State.users.detailOpen) { closeUserDrawer(); return; }
      if (e.key === 'Escape' && AI.open) closeAI();
    });
    document.addEventListener('visibilitychange', function () {
      if (State.mode !== 'live') return;
      if (document.visibilityState === 'visible') checkSessionAlive();
      apiOnVisibility();
      usersOnVisibility();
    });
    window.addEventListener('hashchange', function () {
      if (location.hash === '#demo' && DEMO_ALLOWED && State.mode === 'gate') enterDemo();
    });
  }

  /* 초록이 마스코트 이미지(src 비어 있는 img 에 data URI 주입) — 버튼·사이드바·헤더 */
  function initChorokiAssets() {
    ['aiFabAva', 'aiSideAva', 'aiHeadAva', 'upCardAva'].forEach(function (id) {
      var im = $(id); if (im && !im.getAttribute('src')) { try { im.src = CHOROKI_AVA; } catch (e) {} }
    });
  }

  async function restoreSession() {
    if (location.hash === '#demo') {
      if (DEMO_ALLOWED) { enterDemo(); return; }
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    }
    showGate({ checking: true, checkingText: '로그인 상태와 관리자 권한을 확인하고 있어요…' });
    try {
      var res = await State.sb.auth.getSession();
      var session = res && res.data ? res.data.session : null;
      if (session && session.user) { await verifyModerator(session.user); }
      else showGate();
    } catch (e) {
      showGate({ message: '세션을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.', info: false });
    }
  }

  function boot() {
    bindEvents();
    initChorokiAssets();
    updateDemoVisibility();
    if (!initSupabase()) {
      showGate({ message: 'Supabase 공개 설정을 불러오지 못했어요. 아래 "연결 대상"에서 공개 URL·publishable 키를 확인해 주세요.', info: false });
      return;
    }
    restoreSession();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 테스트·디버그용 최소 노출 (읽기 전용 아님 — 상태 확인용) */
  window.__krAdmin = {
    state: State,
    ai: AI,
    map: MapView,
    flags: { ENABLE_DEMO_PREVIEW: ENABLE_DEMO_PREVIEW, DEMO_ALLOWED: DEMO_ALLOWED, IS_LOCAL_HOST: IS_LOCAL_HOST },
    api: {
      state: State.api,
      refresh: function (manual) { return apiRefresh(!!manual); },
      base: API_BASE,
      autoMs: API_AUTO_MS,
      seoulItst: API_SEOUL_ITST,
      seoulCap: API_SEOUL_AUTO_CAP,
      ulsanCap: API_ULSAN_AUTO_CAP
    }
  };
})();
