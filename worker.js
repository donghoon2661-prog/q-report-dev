/**
 * Kossan OQC — HMM Track & Trace 수집 Worker  (rev.6)
 * [auto-deploy via GitHub Actions v3]
 *
 * GET  /data              KV의 최신 수집분. 없으면 lastrun과 함께 404.
 * GET  /lookup?bkg=       새 부킹번호 즉시 조회 + 추적 목록 자동 등록
 * GET  /bookings          추적 목록 조회
 * POST /bookings          목록 교체 (X-Refresh-Key)
 * POST /collect           일정 수집 (X-Refresh-Key)
 * POST /collect?maps=1    지도 좌표만 보충 (X-Refresh-Key)
 * GET  /po                PO/컨테이너 매핑 조회 (공개)
 * POST /po                PO 매핑 저장 (X-Refresh-Key)
 * GET  /advice            QUALITY 항목별 advice (공개: 승인된 영어만, 키 있으면 전체)
 * POST /advice            draft / approve / reject / delete (X-Refresh-Key)
 * GET  /pcloud?code=[&folder=] pCloud 공개 폴더 프록시 (CORS 우회, 하위 폴더 이름으로 탐색)
 * GET  /history[?bkg=]     스케줄 변경 이력
 * GET  /alertstate         마지막 통지 상태
 * POST /notify-test        알림 메일 테스트 발송 (X-Refresh-Key)
 * GET  /weekly-test         위클리 이메일 테스트 발송 (X-Refresh-Key)
 * GET  /raw?bkg=          원본 응답 진단 (&full=1 → 평문 전체)
 * GET  /debug             접속 진단 (예산·lastrun 포함)
 *
 * rev.20 (DEV 실험) — 520은 세션이 아니라 요청마다 독립적으로 걸린다(약 19%).
 *   sessionLog 6,176건 분석: 같은 세션에서 직전 조회 성공 후 17.9%, 실패 후 19.0%로 차이가 없다.
 *   rev.7의 "세션이 좌우한다"는 가정과 달리, 새 세션을 여는 것은 세션 페이지 요청만 더 쓸 뿐이다.
 *   · 일정 수집: 세션 페이지를 열릴 때까지 재시도하고, 부킹마다 같은 세션에서 요청 단위로 재시도
 *   · 실행 요약(부킹 수·성공 수·요청 수)을 KV retryExp에 누적해 MAIN과 비교한다
 *   · 지도 수집(collectMaps)과 /lookup은 이번 실험에서 바꾸지 않는다
 * rev.19 — Workers Paid 플랜 전환에 맞춰 요청 예산 상향(40→200), MAX_PER_RUN 8→30.
 *   collectSchedule은 애초에 커서 분할(pickSlice)을 쓰지 않고 매번 전체 목록을 처리하고
 *   있었는데(죽은 코드였음), 무료 플랜 한도(50개)를 넘길까 봐 만든 값이라 유료 전환 후에는
 *   불필요해져 죽은 코드를 지우고 값만 올렸다. 부킹이 늘어도 예산 한 번에 다 처리 가능.
 * rev.18 — pCloud showpublink 은 folderid 를 줘도 최상위 metadata 를 돌려주고
 *   하위 폴더 내용을 contents 안에 중첩해 담는다. 트리를 재귀로 훑도록 수정.
 * rev.17 — 사진 링크를 로트가 아니라 부킹 단위로 저장한다.
 *   pCloud 상위 폴더 1개 안에 컨테이너별 하위 폴더(FNG-0310-07-12 …)가 들어 있고,
 *   그 이름이 PO 순번(FNG031007 Container 12)과 1:1로 대응한다.
 * rev.16 — pCloud 폴더 목록 프록시(/pcloud). 브라우저에서 api.pcloud.com 을 직접
 *   호출하면 CORS로 막히므로 워커가 대신 받아 CORS 헤더를 붙여 전달한다.
 *   (썸네일은 <img> 로 직접 불러오므로 프록시 대상이 아니다)
 * rev.15 — 로트별 사진 링크(pCloud 공개 링크) 저장. /po 에 photos 맵을 함께 둔다.
 * rev.14 — 지연·롤오버 이메일 알림 (Resend HTTP API).
 *   같은 상태를 반복 통지하지 않도록 KV에 통지 이력을 두고, 등급이 올라가거나
 *   지연일이 더 나빠졌을 때만 보낸다.
 *   필요한 설정: secret RESEND_KEY / var ALERT_TO / (선택) ALERT_FROM
 * rev.13 — /lookup 성공 시 결과를 KV의 shipments에도 즉시 반영한다.
 *   그동안은 목록에만 등록되어 다음 Cron 전까지 화면에서 사라져 혼란을 줬다.
 * rev.12 — 선적 전(pre-shipment) 부킹 대응. 이벤트가 하나도 없는 부킹은 HMM이
 *   Shipment History/Current Location/Vessel Movement 대신
 *   Booking Information + Estimated Movement 만 담은 짧은 응답(약 5KB)을 준다.
 *   이 형식을 별도 파서로 처리해 스케줄 추적 대상에 포함시킨다.
 * rev.11 — 롤오버 감지와 스케줄 변경 이력.
 *   목적: 잦은 롤오버로 인한 지연을 조기에 알아채고 선사에 즉시 컴플레인하기 위함.
 *   · rollover: 본선 예정 출항이 지났는데 그 본선의 선적/출항 이벤트가 없으면 미선적으로 본다
 *   · history: 본선/항차/T-S 출항/ETB가 바뀔 때마다 KV에 누적 (소급 불가, 이후분부터 축적)
 *   · alert: 원 스케줄(/po의 eta) 대비 지연일 — 3일까지는 안전, 초과분은 경보
 * rev.10 — /po에 원 스케줄 ETA(eta)를 함께 저장. 응답을 {po,eta} 형태로 바꾸되
 *   구버전 클라이언트를 위해 부킹 키도 최상위에 유지한다.
 * rev.9 — 지도 좌표 강제 재조회. 컨테이너가 같으면 무한히 승계되어 항구명이
 *   P1..Pn 폴백으로 굳고 기항 스케줄 변경도 반영되지 않던 문제를 고친다.
 *   · MAP_TTL_H 경과분과 항구명이 없는 건은 승계하지 않고 다시 받는다
 * rev.8 — PO/컨테이너 매핑을 KV에 저장(/po). 브라우저 localStorage에만 있던 것을
 *   서버로 옮겨 기기에 상관없이 보이고 캐시 삭제에도 유실되지 않게 한다.
 * rev.7 — 520은 재시도 횟수가 아니라 '세션(엣지)'이 좌우한다는 것을 확인.
 *   같은 세션으로 6번 두드려도 실패하지만 새 세션을 열면 성공한다.
 *   · 건별 재시도 2회로 축소, 대신 세션을 최대 5회까지 새로 발급하며 실패분만 재시도
 *   · 부킹 수가 MAX_PER_RUN을 넘으면 커서로 나눠 여러 실행에 분산 (확장 대응)
 *   · 갱신이 뜸한 건은 건너뛰어 예산을 이동 중인 화물에 집중
 * rev.6 — Cloudflare Workers의 "한 실행당 subrequest 50개" 한도에 걸린 것을 확인.
 *   재시도를 늘리는 접근이 한도 안에서 성립하지 않았으므로 구조를 바꿨다.
 *   · 요청 예산(BUDGET)을 두고 남은 수에 따라 재시도 횟수를 동적으로 조절
 *   · 일정 수집과 지도 수집을 별도 실행으로 분리 (Cron 2종)
 *   · namesRaw 뒤에 붙는 쓰레기값('MM')을 잘라 실제 항구명 사용
 * rev.5 — 지도 재시도 3→6, 지도 전용 패스, mapOk, stale 오판 수정
 * rev.4 — 실패 건 2차 재시도(새 세션), 직전 값 carryover(staleItem), eventStamp
 * rev.3 — 실제 응답 구조 확인 후 파서 전면 교체
 *   · 'provided by HMM'은 서버 렌더링 HTML에 없음 → Current Location 사용
 *   · 일정은 Arrival(ETB) 표 대신 정규화된 Vessel Movement 블록에서 추출
 */

const BOOKINGS = [
  "KULM68088700",   // CONTI CONQUEST 0036E, PS3
  "KULM75953600",   // HYUNDAI PLUTO   0047E, PS3
  "KULM40326600",   // HANS SCHULTE    0001E, PS5
  "KULM85176300",   // HMM JAKARTA     0145E, PS5
  "KULM72444200",   // YM MODERATION   0084E, PS5
  "KULM92606700"    // HYUNDAI TOKYO   0164E, PS5
];

const BASE = "https://www.hmm21.com";
const PAGE = BASE + "/e-service/general/trackNTrace/TrackNTrace.do";
const API  = BASE + "/e-service/general/trackNTrace/selectTrackNTrace.do";
const MAP_URL = BASE + "/e-service/general/trackNTrace/trackMap.do";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";

/* 검증된 헤더 조합 — Accept-Language만 있으면 520 */
const PAGE_HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
  "Upgrade-Insecure-Requests": "1"
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 한 실행에서 처리할 최대 부킹 수 (collectMaps 배치 크기 상한으로만 쓰임) */
const MAX_PER_RUN = 30;
/* 원 스케줄 대비 지연일 임계값.
   WATCH_D 미만은 정상, WATCH_D 이상은 주의, ALERT_D 이상은 경보. */
const DELAY_WATCH_D = 3;    // 3일 이상 지연 → notice 메일
const DELAY_ALERT_D = 7;    // 7일 이상 지연 → alert 메일
/* 본선 예정 출항 후 이 시간이 지나도록 선적 이벤트가 없으면 미선적으로 판정 */
const ROLLOVER_GRACE_H = 12;
/* 지도 좌표 유효기간(시간). 지나면 컨테이너가 같아도 다시 받는다. */
const MAP_TTL_H = 24;
/* 세션 발급 최대 횟수 (실패분 재시도용)
   520은 세션(엣지)이 좌우하므로 재시도보다 새 세션이 훨씬 효율적 */
const MAX_SESSIONS = 8;
/* 건별 재시도 — 같은 세션에서 재시도는 효과 없음, 새 세션으로 넘기는 게 낫다 */
const TRIES_PER_ITEM = 1;

/* rev.20 일정 수집 재시도 — 520은 요청마다 독립이므로 세션을 버리지 않고 요청 단위로 재시도 */
const SESSION_PAGE_TRIES = 15;          // 세션 페이지 재시도 상한
const QUERY_TRIES = 12;                 // 부킹당 같은 세션에서 재시도 상한
const SCHED_SESSIONS = 3;               // 세션이 중간에 죽는 경우 대비 세션 상한
const TRY_GAP_MS = 2500;                // 재시도 간격 (+0~1.5초 랜덤)
const SCHED_TIME_LIMIT_MS = 8 * 60000;  // 한 실행 상한 (cron 벽시계 한도 15분보다 여유 있게)

/* ---------- 요청 예산 ----------
   Workers Paid 플랜은 한 실행당 외부 요청 상한이 무료 플랜(50개)보다 훨씬 넉넉하다.
   200에서 시작해 남은 수를 보고 재시도 횟수를 줄인다. 예산을 다 쓰면 조용히 실패시켜
   뒤쪽 부킹이 요청조차 못 보내는 상황을 막는다. */
function newBudget(n = 200) { return { left: n, used: 0 }; }

async function hmmFetch(budget, url, init, label, maxTries = 6) {
  let last;
  for (let i = 0; i < maxTries; i++) {
    if (budget.left <= 0) throw new Error(label + ": Request budget exhausted (Workers limit)");
    budget.left--; budget.used++;
    try {
      const r = await fetch(url, init);
      if (r.ok) { budget.lastCfRay = r.headers.get("cf-ray") || null; return r; }
      last = new Error(`${new Date(Date.now()+9*3600000).toISOString().slice(11,19)} ${label} response ${r.status} (cf-ray ${r.headers.get("cf-ray") || "-"}, attempt ${i + 1})`);
      if (r.status < 500 && r.status !== 429) throw last;
    } catch (e) {
      last = e;
    }
    if (i < maxTries - 1) await sleep(2500 + i * 2500 + Math.random() * 1500);
  }
  throw last;
}

/* ---------- 세션 ---------- */
async function openSession(budget) {
  const r = await hmmFetch(budget, PAGE, { headers: PAGE_HEADERS }, "세션 페이지", 1);
  const html = await r.text();

  const csrf = (html.match(/name="_csrf"\s+content="([^"]+)"/) ||
                html.match(/content="([^"]+)"\s+name="_csrf"/) || [])[1];
  if (!csrf) throw new Error("No CSRF token (len " + html.length + ")");

  const raw = typeof r.headers.getSetCookie === "function"
    ? r.headers.getSetCookie()
    : (r.headers.get("set-cookie") || "").split(/,(?=\s*[A-Za-z0-9_-]+=)/);
  const cookie = raw.map(c => c.split(";")[0].trim()).filter(Boolean).join("; ");
  if (!cookie) throw new Error("No session cookie");

  return { csrf, cookie };
}

/* ---------- 부킹 조회 ---------- */
async function queryBooking(budget, session, bkg, tries) {
  const r = await hmmFetch(budget, API, {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Accept": "*/*",
      "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
      "Content-Type": "application/json;charset=UTF-8",
      "X-CSRF-TOKEN": session.csrf,
      "X-Requested-With": "XMLHttpRequest",
      "Cookie": session.cookie,
      "Referer": PAGE,
      "Origin": BASE
    },
    body: JSON.stringify({ type: "bkg", listBl: [], listCntr: [], listBkg: [bkg], listPo: [] })
  }, bkg, tries);
  const html = await r.text();
  if (html.length < 1200) throw new Error(bkg + ": No lookup result — please check the booking number (" + html.length + "B)");
  return html;
}

/* ---------- 파싱 ---------- */
const strip = h => h
  .replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<[^>]*>/g, "\n")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/[ \t]+/g, " ")
  .replace(/\n\s*\n+/g, "\n")
  .trim();

const iso = s => s ? s.trim().replace(" ", "T") : null;
const DT_RE = /\d{4}-\d\d-\d\d \d\d:\d\d/;

function section(t, start, end) {
  const i = t.search(new RegExp(start, "i"));
  if (i < 0) return null;
  const s = t.slice(i);
  if (!end) return s;
  const j = s.slice(start.length).search(new RegExp(end, "i"));
  return j > 0 ? s.slice(0, start.length + j) : s;
}

/* Vessel Movement: 6줄 1구간 (선박+항차 / 서비스 / POL / ETD / POD / ETA) */
const LEG_RE = /([A-Z][A-Z0-9 .\-]{2,28}\s\d{3,4}[NESW])\n([A-Z0-9]{2,5})\n([^\n]+)\n(\d{4}-\d\d-\d\d \d\d:\d\d)\n([^\n]+)\n(\d{4}-\d\d-\d\d \d\d:\d\d)/g;


/* Estimated Movement: 선적 전 부킹의 예정 구간
   (선박+항차 / 출발지 / 출발일시 / 도착지 / 도착일시) 5줄 반복 — 서비스 코드가 없다 */
const PRELEG_RE = /([A-Z][A-Z0-9 .\-]{2,28}\s\d{3,4}[NESW])\n([^\n]+)\n(\d{4}-\d\d-\d\d \d\d:\d\d)\n([^\n]+)\n(\d{4}-\d\d-\d\d \d\d:\d\d)/g;

/* 본선 미배정 판정: HMM이 피더 구간(PKG -> T/S 항)만 보여줄 때
   마지막 구간의 POD가 환적 허브이거나, 알려진 최종 목적지와 다르면 경로가 미완성이다. */
const TS_HUBS = ["SINGAPORE", "TANJUNG PELEPAS"];
const portKey = s => String(s || "").toUpperCase().split(",")[0].trim();
function isRouteIncomplete(legs, dest) {
  if (!legs || !legs.length) return false;
  const lastPod = portKey(legs[legs.length - 1].pod);
  if (TS_HUBS.includes(lastPod)) return true;
  if (dest && portKey(dest) !== lastPod) return true;
  return false;
}

function parsePreBooking(t, bkg) {
  const em = section(t, "Estimated Movement", "Go Back|Top\\n|© 2023");
  if (!em) return null;
  PRELEG_RE.lastIndex = 0;
  const legs = [...em.matchAll(PRELEG_RE)].map(m => ({
    vessel: m[1].replace(/\s+\d{3,4}[NESW]$/, "").replace(/\s+/g, " ").trim(),
    voyage: (m[1].match(/(\d{3,4}[NESW])$/) || [])[1] || null,
    svc: null,
    pol: m[2].trim(), etd: iso(m[3]),
    pod: m[4].trim(), eta: iso(m[5])
  }));
  if (!legs.length) return null;

  /* CNTR Type / Size / Qty 는 "DC4H:14" 형태이고 여러 규격이 나열될 수 있다.
     느슨한 정규식은 "12:00" 같은 시각까지 잡으므로 라벨 뒤 구간에서만 찾는다. */
  const bi = section(t, "Booking Info", "Estimated Movement") || "";
  const qseg = (bi.match(/Qty\n([\s\S]{0,120}?)\n(?:Place of|Booking Shipper|$)/i) || [])[1] || bi;
  const qAll = [...qseg.matchAll(/\b([A-Z]{2}[A-Z0-9]{1,4}):(\d+)\b/g)];
  const qty = qAll.length ? [null, qAll.map(m => m[1]).join(","),
                             String(qAll.reduce((a, m) => a + (+m[2] || 0), 0))] : [];
  const mother = legs[legs.length - 1];
  const feeder = legs.length > 1 ? legs[0] : null;
  const incomplete = isRouteIncomplete(legs, null);

  return {
    booking: bkg,
    preShipment: true,                     // 아직 이벤트가 없는 단계
    vessel: mother.vessel, voyage: mother.voyage, svc: null,
    feeder: feeder ? feeder.vessel + " " + (feeder.voyage || "") : null,
    feederSvc: null,
    origin: legs[0].pol, pol: legs[0].pol,
    ts: incomplete ? mother.pod : (feeder ? feeder.pod : null),
    pod: mother.pod, dest: mother.pod,
    polDep: legs[0].etd,
    tsArr: incomplete ? mother.eta : (feeder ? feeder.eta : null),
    tsDep: feeder ? mother.etd : null,
    eta: incomplete ? null : mother.eta,
    destEta: null,
    status: "Booked — not yet shipped",
    statusLoc: legs[0].pol,
    stamp: null, eventStamp: null,
    lastEvent: null,
    last: "Booked — no movement yet",
    legsIncomplete: incomplete,
    legs, events: [],
    containers: [], cntrQty: qty[2] ? +qty[2] : null, container: null,
    cntrType: qty[1] || null
  };
}

function parseBooking(html, bkg) {
  const t = strip(html);

  /* 검증 1 — 부킹번호 에코 (이전 결과 잔류 방지) */
  const echoes = [...new Set(t.match(/\bKULM\d{8}\b/g) || [])];
  if (!echoes.includes(bkg))
    throw new Error(bkg + ": Booking number missing from response (echo " + (echoes.join(",") || "none") + ")");
  if (echoes.length > 1)
    throw new Error(bkg + ": Different booking number mixed in " + echoes.join(","));

  /* 검증 2 — Current Location.
     없으면 선적 전 부킹(Estimated Movement만 존재)일 수 있으므로 그쪽 파서로 넘긴다. */
  const cl = section(t, "Current Location", "Blue :|The Status Description|Vessel Movement");
  const cm = cl && cl.match(/Status Description\n([^\n]+)\n(\d{4}-\d\d-\d\d \d\d:\d\d)\n([^\n]+)/);
  if (!cm) {
    const pre = parsePreBooking(t, bkg);
    if (pre) return pre;
    throw new Error(bkg + ": No schedule info — booking may have just been registered, or no result found");
  }
  const current = { loc: cm[1].trim(), at: iso(cm[2]), status: cm[3].trim() };

  /* 구간 */
  const vm = section(t, "Vessel Movement", "If your T/S|Customs Status|Estimated Date");
  LEG_RE.lastIndex = 0;
  const legs = vm ? [...vm.matchAll(LEG_RE)].map(m => ({
    vessel: m[1].replace(/\s+\d{3,4}[NESW]$/, "").replace(/\s+/g, " ").trim(),
    voyage: (m[1].match(/(\d{3,4}[NESW])$/) || [])[1] || null,
    svc:    m[2],
    pol:    m[3].trim(), etd: iso(m[4]),
    pod:    m[5].trim(), eta: iso(m[6])
  })) : [];
  if (!legs.length) throw new Error(bkg + ": Vessel Movement parsing failed");

  const mother = legs[legs.length - 1];
  const feeder = legs.length > 1 ? legs[0] : null;

  /* Shipment Schedule */
  const sch = section(t, "Shipment Schedule", "Container Information|The arrival date");
  const schArr = sch
    ? ((sch.match(/Arrival\(ETB\)\n([\s\S]*?)\n(?:Departure|[A-Za-z])/) || [])[1] || "")
        .split("\n").filter(s => DT_RE.test(s))
    : [];
  const locs = sch ? ((sch.match(/Location\n([\s\S]*?)\nTerminal/) || [])[1] || "").split("\n").filter(Boolean) : [];
  const terms = sch ? ((sch.match(/Terminal\n([\s\S]*?)\nVessel/) || [])[1] || "").split("\n").filter(Boolean) : [];
  const destEta = schArr.length ? iso(schArr[schArr.length - 1]) : null;
  const incomplete = isRouteIncomplete(legs, locs[locs.length - 1] || null);

  /* 이벤트 — 나중에 delayHistory 구간별 분해(T/S 드웰링 등)에 쓰이므로 넉넉히 보존 */
  const hb = section(t, "Hide Previous Moves|Shipment History", "Excel|Rail ETD");
  const events = hb ? [...hb.matchAll(/(\d{4}-\d\d-\d\d)\n(\d\d:\d\d)\n([^\n]+)\n([^\n]+)\n([^\n]+)/g)]
    .slice(0, 30).map(m => ({ at: m[1] + "T" + m[2], loc: m[3].trim(), status: m[4].trim(), mode: m[5].trim() })) : [];

  const containers = [...new Set(html.match(/\b[A-Z]{4}\d{7}\b/g) || [])];

  /* Shipment Progress 섹션 — 이 섹션에는 actual 값만 표시됨.
     파란색(예정)이면 아예 안 뜨고, 빨간색(실제 발생)이면 날짜가 찍힌다.
     따라서 여기서 파싱한 날짜는 무조건 actual. */
  let spDep = null, spArr = null;
  try {
    const sp = section(t, "Shipment Progress", "Shipment History");
    if (sp) {
      const depM = sp.match(/Departure at Origin\s*\n\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/);
      const arrM = sp.match(/Arrival at Destination\s*\n\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/);
      if (depM) spDep = iso(depM[1]);
      if (arrM) spArr = iso(arrM[1]);
    }
  } catch(_) {}

  return {
    booking: bkg,
    vessel: mother.vessel, voyage: mother.voyage, svc: mother.svc,
    feeder: feeder ? feeder.vessel + " " + (feeder.voyage || "") : null,
    feederSvc: feeder ? feeder.svc : null,

    origin: locs[0] || null,
    pol:  feeder ? feeder.pol : mother.pol,
    ts:   feeder ? feeder.pod : (incomplete ? mother.pod : null),
    pod:  mother.pod,
    dest: locs[locs.length - 1] || null,
    terminals: terms.length ? terms : null,

    polDep: feeder ? feeder.etd : mother.etd,
    tsArr: feeder || incomplete ? (() => {
      /* HMM Actual 기준: Feeder Discharged at T/S Port 이벤트 날짜 우선,
         없으면 Vessel Movement의 계획값 — 피더는 feeder.eta,
         본선 미배정 경로는 환적항 도착 예정일(mother.eta) fallback */
      const dischEv = events.find(e => {
        const st = (e.status || "").toUpperCase();
        return st.includes("DISCHARGED") && st.includes("T/S");
      });
      if (dischEv) return dischEv.at.slice(0, 10) + "T" + dischEv.at.slice(11, 16);
      return incomplete ? mother.eta : feeder.eta;
    })() : null,
    tsDep:  feeder ? mother.etd : null,
    eta:    incomplete ? null : mother.eta,
    destEta: incomplete ? null : destEta,

    /* Current Location은 Shipment History보다 며칠 뒤처지는 경우가 있어
       갱신 판별에는 최신 이벤트 시각(eventStamp)을 쓴다 */
    status: current.status,
    statusLoc: current.loc,
    stamp: current.at,
    eventStamp: events.length ? events[0].at : current.at,
    lastEvent: events.length ? events[0].status + " @ " + events[0].loc : null,
    last: (events.length
            ? events[0].status + " @ " + events[0].loc + " (" + events[0].at.replace("T", " ") + ")"
            : current.status + " @ " + current.loc + " (" + current.at.replace("T", " ") + ")"),

    legsIncomplete: incomplete,
    legs, events,
    containers: containers.slice(0, 20),
    cntrQty: containers.length,
    container: containers[0] || null,
    spDep, spArr  /* Shipment Progress 섹션에서 파싱한 출발/도착 시각 */
  };
}

/* ---------- 이벤트 기반 actual 플래그 계산 ----------
   각 날짜 필드가 실제 HMM 이벤트로 확인됐는지 여부를 boolean으로 반환.
   시간이 지났다는 이유만으로 actual 처리하지 않는다. */
/* POD 하역 완료 판정 — 스케줄 수집 종료 기준
   etaActual(BERTHING/ARRIVAL 포함)과 달리 DISCHARG+POD 이벤트가 실제로 있을 때만 true */
function hasPodDischarged(s) {
  const pod = String(s.pod || "").toUpperCase().trim();
  if (!pod) return false;
  return (s.events || []).some(e => {
    const status = String(e.status || "").toUpperCase();
    const loc    = String(e.loc    || "").toUpperCase().trim();
    return status.includes("DISCHARG") && loc === pod;
  });
}

/* ---------- 사후 추적 (하역 이후) 판정 ----------
   하역(Vessel Discharged at POD) 이후에도 반출(Import Truck Gate Out)과
   공컨 반납(Import Empty Container Returned)까지 계속 수집하기 위한 기준.
   parseBooking이 이미 해당 이벤트를 파싱하고 있어 파서 수정은 불필요하다.
   hasPodDischarged()는 기존 의미(etaActual/delay/지도)를 그대로 유지한다. */
const POST_ARRIVAL_MAX_D = 14;   /* 반납 이벤트가 끝내 안 올라올 때의 안전장치 */
const DELETE_GRACE_D     = 3;    /* 완료 확정 후 bookings 유지 기간 (기존 3일 유예 그대로) */
/* DEV 전용 — 화면 작업(v1.2.0 반출·반납 표시) 예시로 쓰려고 자동 삭제에서 제외하는 부킹과 만료일.
   완료된 부킹은 HMM을 다시 조회하지 않고 이전 값만 승계하므로 요청 부담은 없다.
   만료일이 지나면 원래 규칙대로 다음 수집 때 목록에서 빠진다. MAIN에는 반영하지 않는다. */
const KEEP_UNTIL = {
  "KULM72444200": "2026-10-31T15:00:00Z"   /* 2026-11-01 00:00 KST — 하역·반출·반납이 모두 잡힌 첫 예시 */
};

/* POD에서 발생한 특정 이벤트의 시각 문자열 반환 (없으면 null) */
function podEventAt(s, kw) {
  const pod = String(s.pod || "").toUpperCase().trim();
  if (!pod) return null;
  const hit = (s.events || []).find(e => {
    const status = String(e.status || "").toUpperCase();
    const loc    = String(e.loc    || "").toUpperCase().trim();
    return status.includes(kw) && loc === pod;
  });
  return hit ? hit.at : null;
}

const podDischargedAt = s => podEventAt(s, "DISCHARG");
/* 공컨 반납은 도착항이 아닌 근처 반납장에서 나기도 한다(LA 도착 → LONG BEACH 반납, 2026-12-14 확인).
   "IMPORT EMPTY CONTAINER RETURNED"는 도착지 쪽 반납이라 장소와 상관없이 반납으로 본다. */
function emptyReturnedAt(s) {
  const imp = (s.events || []).find(e => String(e.status || "").toUpperCase().includes("IMPORT EMPTY CONTAINER RETURNED"));
  return imp ? imp.at : podEventAt(s, "EMPTY CONTAINER RETURNED");
}

/* 기존 delayCompletedAt 정규화와 동일한 방식 */
function evMs(at) {
  if (!at) return NaN;
  const norm = at.length <= 10 ? at + "T00:00:00Z"
             : at.replace(" ", "T") + (at.includes("Z") ? "" : "Z");
  return Date.parse(norm);
}

/* 스케줄 수집 종료 기준 — 공컨 반납 확인 또는 하역 후 14일 경과 */
function isFullyCompleted(s) {
  if (emptyReturnedAt(s)) return true;
  const d = evMs(podDischargedAt(s));
  return Number.isFinite(d) && (Date.now() - d) >= POST_ARRIVAL_MAX_D * 86400000;
}

/* bookings 삭제 예정 시각(ms). 하역 이벤트가 없으면 NaN → 삭제 대상 아님
     반납 있음: 반납 + 3일
     반납 없음: 하역 + 14일 + 3일 */
function deleteDueMs(s) {
  const r = evMs(emptyReturnedAt(s));
  if (Number.isFinite(r)) return r + DELETE_GRACE_D * 86400000;
  const d = evMs(podDischargedAt(s));
  if (Number.isFinite(d)) return d + (POST_ARRIVAL_MAX_D + DELETE_GRACE_D) * 86400000;
  return NaN;
}

function computeActualFlags(item) {
  const evs = (item.events || []).map(e => (e.status || "").toUpperCase());
  const hasEv = (...kw) => evs.some(st => kw.every(k => st.includes(k)));

  /* 폴백: events 파싱 실패 시 Current Location status 필드로 보완 */
  const cur = (item.status || "").toUpperCase();
  const hasCur = (...kw) => kw.every(k => cur.includes(k));

  /* 래칫(ratchet): 한 번 actual로 확인된 플래그는 520 에러·carried 등 어떤 상황에서도
     다시 false로 롤백하지 않는다. 기존 true를 OR로 보존. */
  /* events에서 특정 이벤트의 at 날짜 추출 헬퍼 */
  const getEvAt = (...kw) => {
    const ev = (item.events || []).find(e => kw.every(k => (e.status || "").toUpperCase().includes(k)));
    return ev ? ev.at.slice(0, 16) : null;
  };

  return {
    polDepActual:    !!item.polDepActual || hasEv("DEPARTURE", "POL") || hasEv("FEEDER LOADING", "POL") || hasEv("FEEDER DEPARTURE"),
    tsArrActual:     !!item.tsArrActual  || hasEv("DISCHARGED", "T/S"),  /* HMM Actual 기준: Feeder/Vessel Discharged at T/S Port 모두 인정 (KME 등 모선 환적 포함) */
    tsDepActual:     !!item.tsDepActual  || hasEv("DEPARTURE", "T/S"),
    etaActual:       !!item.etaActual    || hasEv("DISCHARG", "POD")
                                         || hasCur("DISCHARG", "POD"),
    /* HMM 화면 표시용 — Vessel Berthing at POD 기준 (기존 etaActual 완료 판정과 분리) */
    podBerthingActual: !!item.podBerthingActual || hasEv("BERTHING", "POD") || hasEv("VESSEL BERTHING", "POD"),
    /* Actual 날짜값 추출 — TRANSIT 계산 및 delayHistory 저장용 */
    /* polDepActualDate: polDep와 동일한 Feeder/직항 분기 기준 사용
       Feeder 구간 → Feeder Loading at POL
       직항 구간   → Vessel Departure from POL */
    polDepActualDate: item.polDepActualDate || (item.feeder
      ? getEvAt("FEEDER LOADING", "POL")
      : getEvAt("VESSEL DEPARTURE", "POL")) || null,
    podBerthingAt:    item.podBerthingAt    || getEvAt("BERTHING", "POD") || getEvAt("VESSEL BERTHING", "POD") || null,
  };
}

/* ---------- 지도 좌표 ---------- */
async function fetchMap(budget, session, blNo, cntrNo, tries) {
  const r = await hmmFetch(budget,
    `${MAP_URL}?blNo=${encodeURIComponent(blNo)}&cntrNo=${encodeURIComponent(cntrNo)}`, {
    headers: {
      "User-Agent": UA,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
      "Cookie": session.cookie,
      "Referer": PAGE
    }
  }, "지도(" + blNo + ")", tries);
  const m = await r.text();

  const seg = (n, k) => { const i = m.indexOf(n); return i < 0 ? null : m.slice(i, i + (k || 1600)); };
  const rp = seg("routePoints =");
  const route = rp
    ? [...rp.matchAll(/\[\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*\]/g)].map(x => [+x[1], +x[2]])
    : null;
  const rawNames = [...((seg("routePointsName =", 800) || "").matchAll(/"([^"]{2,40})"/g))].map(x => x[1]);
  const idx   = +(((seg("currentRouteIndex =", 60) || "").match(/=\s*(-?\d+)/) || [])[1]);
  const ratio = +(((seg("currentRouteRatio =", 60) || "").match(/=\s*(-?[\d.]+)/) || [])[1]);

  if (!route || route.length < 2 || !Number.isFinite(idx) || !Number.isFinite(ratio))
    throw new Error("Map parsing failed (points " + (route ? route.length : 0) + ")");

  /* routePointsName은 좌표 개수만큼만 유효하고 뒤에 'MM' 같은 값이 붙는다 */
  const names = rawNames.length >= route.length
    ? rawNames.slice(0, route.length)
    : route.map((_, i) => "P" + (i + 1));

  return { route, names, namedPorts: rawNames.length >= route.length,
           idx, ratio, mapAt: new Date().toISOString().slice(0, 16).replace("T", " ") + "Z" };
}

/* 이전 지도 좌표를 그대로 써도 되는지 — 다음 경우엔 다시 받는다.
   (1) 받은 지 MAP_TTL_H 시간이 지났다  (2) 항구명을 못 받아 P1..Pn 폴백 상태다 */
function mapFresh(old) {
  if (!old || !old.route) return false;
  if (old.namedPorts === false) return false;
  if (!Array.isArray(old.names) || old.names.some(n => /^P\d+$/.test(n))) return false;
  const t = Date.parse(String(old.mapAt || "").replace(" ", "T").replace("Z", "") + "Z");
  if (!Number.isFinite(t)) return false;
  return (Date.now() - t) < MAP_TTL_H * 3600000;
}

/* ═══════════════════════════════════════════════════════════════════
   MARITIME ROUTING — carrier-independent
   입력: rawRoute [[lat,lng], ...]  (HMM routePoints 또는 타 선사 동일 형식)
   출력: dense route [[lat,lng], ...] — unwrap 적용, 날짜변경선 연속 경도
   선사별 "rawRoute를 얻는 방법"은 각 수집 함수(fetchMap 등)에서 담당.
   이 함수군은 rawRoute를 받아 공통 처리만 한다.
   ═══════════════════════════════════════════════════════════════════ */

/* haversine 거리 (km) — p1,p2=[lng,lat] (GeoJSON 표준) */
function marnetHaversine(p1, p2) {
  const R = 6371;
  const la1 = Math.PI / 180 * p1[1], lo1 = Math.PI / 180 * p1[0];
  const la2 = Math.PI / 180 * p2[1], lo2 = Math.PI / 180 * p2[0];
  const a = Math.sin((la2-la1)/2)**2 + Math.cos(la1)*Math.cos(la2)*Math.sin((lo2-lo1)/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

/* 경도를 [-180, 180] 범위로 정규화 (HMM normalizeLng 동일) */
function marnetNormLng(lng) {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/* compact KV 포맷 → adjacency list 재구성
   compact: { nodes:[[lng,lat],...], edges:[[i1,i2,dist],...] }
   반환: { nodes: { id: {lng,lat,adj:[{to,dist}]} } }
*/
function buildMarnetAdjList(compact) {
  const nodes = {};
  for (const [lng, lat] of compact.nodes) {
    const id = lng.toFixed(4) + "," + lat.toFixed(4);
    nodes[id] = { lng, lat, adj: [] };
  }
  const nodeKeys = Object.keys(nodes);
  for (const [i1, i2, dist] of compact.edges) {
    const id1 = nodeKeys[i1], id2 = nodeKeys[i2];
    if (id1 && id2) {
      nodes[id1].adj.push({ to: id2, dist });
      nodes[id2].adj.push({ to: id1, dist });
    }
  }
  return { nodes };
}

/* 가장 가까운 marnet 노드 반환 (HMM findNearestNode 동일)
   latlon=[lat,lng] (routePoints 형식) */
function marnetNearestNode(graph, latlon) {
  const nlng = marnetNormLng(latlon[1]);
  const nlat = latlon[0];
  let bestId = null, bestD = Infinity;
  for (const [id, n] of Object.entries(graph.nodes)) {
    const d = marnetHaversine([nlng, nlat], [n.lng, n.lat]);
    if (d < bestD) { bestD = d; bestId = id; }
  }
  return bestId;
}

/* Priority-Queue Dijkstra (HMM dijkstra와 동일 로직, min-heap 구현) */
function marnetDijkstra(graph, startId, endId) {
  if (startId === endId) return [startId];
  const nodes = graph.nodes;
  const dist = { [startId]: 0 };
  const prev = {};
  /* 간단한 min-heap: [dist, id] 쌍 배열 */
  const heap = [[0, startId]];
  const visited = new Set();
  while (heap.length) {
    heap.sort((a, b) => a[0] - b[0]);          // 소규모(6129 node)에서 충분
    const [d, u] = heap.shift();
    if (visited.has(u)) continue;
    visited.add(u);
    if (u === endId) break;
    for (const { to, dist: w } of nodes[u].adj) {
      const nd = d + w;
      if (dist[to] === undefined || nd < dist[to]) {
        dist[to] = nd; prev[to] = u;
        heap.push([nd, to]);
      }
    }
  }
  if (!prev[endId]) return null;
  const path = []; let cur = endId;
  while (cur) { path.unshift(cur); cur = prev[cur]; }
  return path;
}

/* 한 구간 [start, end] maritime 경로 계산 (HMM getSeaSegment 동일)
   start/end = [lat,lng] */
function marnetSegment(graph, start, end) {
  const sId = marnetNearestNode(graph, start);
  const eId = marnetNearestNode(graph, end);
  if (!sId || !eId) return [start, end];
  const path = marnetDijkstra(graph, sId, eId);
  if (!path) return [start, end];
  const seg = [start];
  for (const id of path) {
    const n = graph.nodes[id];
    seg.push([n.lat, n.lng]);
  }
  seg.push(end);
  return seg;
}

/* unwrapCoords — 이전 좌표 기준 경도 연속 보정 (HMM unwrapCoords 동일)
   coords=[[lat,lng],...], startRefLng=이전 구간 마지막 경도(null이면 첫 점 기준) */
function marnetUnwrap(coords, startRefLng) {
  if (!coords || coords.length === 0) return [];
  const out = [];
  let cur = startRefLng !== null && startRefLng !== undefined
    ? startRefLng : marnetNormLng(coords[0][1]);
  let sl = coords[0][1];
  while (sl - cur > 180)  sl -= 360;
  while (sl - cur < -180) sl += 360;
  cur = sl;
  out.push([Math.max(-90, Math.min(90, coords[0][0])), cur]);
  for (let i = 1; i < coords.length; i++) {
    let lng = coords[i][1];
    while (lng - cur > 180)  lng -= 360;
    while (lng - cur < -180) lng += 360;
    cur = lng;
    out.push([Math.max(-90, Math.min(90, coords[i][0])), cur]);
  }
  return out;
}

/* densify — 구간마다 segments-1개 중간점 선형 보간 (HMM densifyCoords 동일) */
function marnetDensify(coords, segments) {
  const s = segments || 5;
  const out = [];
  for (let i = 0; i < coords.length - 1; i++) {
    out.push(coords[i]);
    for (let j = 1; j < s; j++) {
      const f = j / s;
      out.push([coords[i][0]*(1-f)+coords[i+1][0]*f,
                coords[i][1]*(1-f)+coords[i+1][1]*f]);
    }
  }
  out.push(coords[coords.length - 1]);
  return out;
}

/* Chaikin smooth 2회 (HMM chaikinSmooth 동일) */
function marnetSmooth(coords) {
  if (coords.length < 3) return coords;
  let cur = coords;
  for (let it = 0; it < 2; it++) {
    const nxt = [cur[0]];
    for (let j = 0; j < cur.length - 1; j++) {
      const p0 = cur[j], p1 = cur[j+1];
      nxt.push([0.75*p0[0]+0.25*p1[0], 0.75*p0[1]+0.25*p1[1]]);
      nxt.push([0.25*p0[0]+0.75*p1[0], 0.25*p0[1]+0.75*p1[1]]);
    }
    nxt.push(cur[cur.length - 1]);
    cur = nxt;
  }
  return cur;
}

/* ── 공통 진입점 ─────────────────────────────────────────────────────
   computeMaritimeRoute(graph, rawRoute)
     graph    : buildMarnetAdjList()로 구성된 marnet 그래프
     rawRoute : [[lat,lng], ...] — 기항지 좌표 (선사 무관)
   반환: dense maritime route [[lat,lng], ...] — unwrap 완료 (연속 경도)
         계산 실패 시 rawRoute 그대로 반환
   ─────────────────────────────────────────────────────────────────── */
function computeMaritimeRoute(graph, rawRoute) {
  if (!graph || !Array.isArray(rawRoute) || rawRoute.length < 2) return { route: rawRoute, segBounds: null };
  try {
    const full = [];
    /* segBounds[i] = full[] 배열 내 rawRoute[i]→rawRoute[i+1] 구간의 시작 인덱스
       segBounds[rawRoute.length-1] = 마지막 구간의 마지막 유효 인덱스 */
    const segBounds = [];
    let lastLng = null;
    for (let i = 0; i < rawRoute.length - 1; i++) {
      /* 이 구간이 full[]에 push되기 직전의 인덱스가 구간 시작 */
      segBounds.push(full.length);
      const seg = marnetSegment(graph, rawRoute[i], rawRoute[i+1]);
      let unwrapped = marnetUnwrap(seg, lastLng);
      if (unwrapped.length > 2) {
        unwrapped = marnetDensify(unwrapped, 5);
        unwrapped = marnetSmooth(unwrapped);
      }
      /* 첫 구간 이후: 이전 구간 마지막 점과 중복되는 첫 점 제거 */
      if (full.length > 0) unwrapped = unwrapped.slice(1);
      full.push(...unwrapped);
      lastLng = full.length ? full[full.length - 1][1] : lastLng;
    }
    /* 마지막 구간의 마지막 유효 인덱스 */
    segBounds.push(full.length > 0 ? full.length - 1 : 0);
    if (full.length >= 2) return { route: full, segBounds };
    return { route: rawRoute, segBounds: null };
  } catch (e) {
    console.error("[computeMaritimeRoute] failed", String(e));
    return { route: rawRoute, segBounds: null };
  }
}

/* /collect-marnet 전용: marnet.geojson → compact graph → KV 저장 */
async function collectMarnet(env) {
  const MARNET_URL =
    "https://www.hmm21.com/js/e-service/general/trackNTrace/marnet_densified.geojson?v=1.02";
  const r = await fetch(MARNET_URL, {
    headers: {
      "User-Agent": UA,
      "Referer": "https://www.hmm21.com/e-service/general/trackNTrace/trackMap.do"
    }
  });
  if (!r.ok) throw new Error("marnet fetch failed: " + r.status);
  const geojson = await r.json();

  /* geojson → compact { nodes:[[lng,lat],...], edges:[[i1,i2,dist],...] } */
  const nodeIndex = {};
  const nodes = [];
  const edges = [];
  for (const feat of geojson.features) {
    const coords = feat.geometry.coordinates;
    for (let i = 0; i < coords.length - 1; i++) {
      const p1 = coords[i], p2 = coords[i+1];
      const k1 = p1[0].toFixed(4) + "," + p1[1].toFixed(4);
      const k2 = p2[0].toFixed(4) + "," + p2[1].toFixed(4);
      if (!(k1 in nodeIndex)) { nodeIndex[k1] = nodes.length; nodes.push([p1[0], p1[1]]); }
      if (!(k2 in nodeIndex)) { nodeIndex[k2] = nodes.length; nodes.push([p2[0], p2[1]]); }
      const dist = Math.round(marnetHaversine(p1, p2) * 100) / 100;
      edges.push([nodeIndex[k1], nodeIndex[k2], dist]);
    }
  }
  const compact = { nodes, edges, fetchedAt: new Date().toISOString().slice(0,16)+"Z", version: "1.02" };
  const payload = JSON.stringify(compact);
  await env.OQC.put("marnet:graph", payload);
  return { nodes: nodes.length, edges: edges.length, bytes: payload.length };
}




/* ---------- 롤오버 / 지연 판정 ---------- */
const dayMs = 86400000;
const tsOf = v => { const t = Date.parse(String(v || "").replace(" ", "T") + "Z"); return Number.isFinite(t) ? t : null; };

/* 본선 예정 출항이 지났는데 그 본선의 선적·출항 이벤트가 없으면 미선적(롤오버)으로 본다.
   HMM은 롤오버를 별도로 알려주지 않으므로 이벤트 부재로 역산하는 수밖에 없다. */
function detectRollover(item) {
  if (item.preShipment) return null;      // 아직 선적 전이면 판정 대상이 아니다
  const legs = item.legs || [];
  if (!legs.length) return null;
  const mother = legs[legs.length - 1];
  const etd = tsOf(mother.etd);
  if (!etd) return null;

  const now = Date.now();
  const overdueH = (now - etd) / 3600000;
  const evs = item.events || [];
  const name = (mother.vessel || "").toUpperCase();

  /* 이벤트의 mode에 본선명이 들어가면 그 배에 실린 것 */
  const loaded = evs.some(e => {
    const m = (e.mode || "").toUpperCase(), st = (e.status || "").toUpperCase();
    return name && m.includes(name) && (st.includes("LOADING") || st.includes("DEPARTURE"));
  });
  if (loaded) return { rollover: false, loaded: true };
  if (overdueH < ROLLOVER_GRACE_H) return { rollover: false, loaded: false };

  return {
    rollover: true, loaded: false,
    overdueDays: Math.floor(overdueH / 24),
    vessel: mother.vessel, voyage: mother.voyage, plannedEtd: mother.etd
  };
}

/* 원 스케줄(/po의 eta, YYYY-MM-DD) 대비 지연일 */
function delayVsPlan(item, planEta) {
  if (!planEta || !item.eta) return null;
  const plan = Date.parse(planEta + "T00:00:00Z");
  const real = Date.parse(item.eta.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(plan) || !Number.isFinite(real)) return null;
  return Math.round((real - plan) / dayMs);
}

/* 경보 등급: ok(계획 이내) / watch(1~3일) / alert(3일 초과 또는 롤오버) */
function alertLevel(delay, ro) {
  if (ro && ro.rollover) return "alert";      // 롤오버는 일수와 무관하게 경보
  if (delay === null) return null;
  if (delay >= DELAY_ALERT_D) return "alert";
  if (delay >= DELAY_WATCH_D) return "watch";
  return "ok";
}

/* ---------- /lookup + collectSchedule 공통 normalize ----------
   delay/alert/rollover/actualFlags 판정을 한 곳에서 처리 */
async function normalizeOne(env, item) {
  const bkg = item.booking;
  const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ") + "Z";
  item.checkedAt = item.checkedAt || nowStr;
  item.scheduleCheckedAt = item.scheduleCheckedAt || nowStr;

  /* actual 플래그 */
  Object.assign(item, computeActualFlags(item));

  /* planEta / delayDays / alert */
  try {
    const poetaMap = JSON.parse((await env.OQC.get("poeta")) || "{}") || {};
    const dv = delayVsPlan(item, poetaMap[bkg]);
    if (dv !== null) { item.planEta = poetaMap[bkg]; item.delayDays = dv; }
    const ro = detectRollover(item);
    if (ro) { item.rollover = !!ro.rollover; if (ro.rollover) item.rolloverDays = ro.overdueDays; }
    const lvl = alertLevel(dv, ro);
    if (lvl) item.alert = lvl;
  } catch (e) { console.error("[normalizeOne] delay/alert failed", bkg, String(e)); }

  /* delayHistory 스냅샷 */
  if (item.etaActual && !item.delaySnapshotDone) {
    try {
      let planEta = {}, hist = {};
      try { planEta = JSON.parse((await env.OQC.get("poeta")) || "{}") || {}; } catch (_) {}
      try { hist    = JSON.parse((await env.OQC.get("history")) || "{}") || {}; } catch (_) {}
      const snap = await recordDelaySnapshot(env, item, planEta, hist);
      if (snap && snap.done) {
        item.delaySnapshotDone = true;
        item.delayCompletedAt = snap.completedAt || null;
      }
    } catch (e) { console.error("[normalizeOne] delaySnapshot failed", bkg, String(e)); }
  }

  return item;
}

/* ---------- POD 하역완료 감지 + delayHistory 백데이터 수집 ----------
   목적: 완료된 부킹의 계획 대비 실제 지연일을 월별로 영구 누적 (통계용 원자재).
   지금은 저장만 한다 — 집계/화면은 차후 별도 작업.
   완료 판정: events[]에 "DISCHARGED"+"POD"가 동시에 들어간 status가 뜨는 순간.
   중복 저장 방지: shipments 저장분에 delaySnapshotDone 마커를 남겨 재수집 시 재저장 안 함. */
function findPodDischargeEvent(item) {
  const evs = item.events || [];
  return evs.find(e => {
    const st = (e.status || "").toUpperCase();
    return st.includes("DISCHARG") && st.includes("POD");
  }) || null;
}

function monthOf(dateStr) {
  if (!dateStr) return null;
  const m = String(dateStr).match(/^(\d{4}-\d{2})/);
  return m ? m[1] : null;
}

/* 실제 시각(YYYY-MM-DD 또는 YYYY-MM-DDTHH:MM) 두 개의 일수 차이. 반올림. */
function daysBetween(actualStr, planStr) {
  if (!actualStr || !planStr) return null;
  const norm = s => s.length <= 10 ? s + "T00:00:00Z" : s.replace(" ", "T") + (s.includes("Z") ? "" : "Z");
  const a = Date.parse(norm(actualStr));
  const p = Date.parse(norm(planStr));
  if (!Number.isFinite(a) || !Number.isFinite(p)) return null;
  return Math.round((a - p) / dayMs);
}

/* 구간별 지연 분해. plan(log[0] 첫 추적 시점 스냅샷) vs 실제(item 현재값 + POD 하역 실제일).
   각 구간이 "직전 구간 대비 추가로 늘어난 일수"가 되도록 누적 방식으로 계산하고,
   합계가 총 지연(actualEta - planEta)과 정확히 일치하도록 마지막 구간(해상구간)에서 잔차를 흡수한다. */
function buildLegBreakdown(item, firstLog, actualEta, totalDelay) {
  if (!firstLog) return null;   // 추적 시작 시점 스냅샷이 없으면 분해 불가

  const legs = [];
  let cum = 0;   // 누적 지연(일)

  const add = (label, actualVal, planVal, dwellNote) => {
    if (!actualVal || !planVal) { legs.push({ label, days: null, note: dwellNote || null }); return; }
    const total = daysBetween(actualVal, planVal);
    if (total === null) { legs.push({ label, days: null, note: dwellNote || null }); return; }
    const delta = total - cum;   // 이 구간에서 "새로" 늘어난 부분만
    cum = total;
    legs.push({ label, days: delta, note: dwellNote || null });
  };

  add("PKG ETD", item.polDep, firstLog.polDep);
  add("T/S Arrival ETA", item.tsArr, firstLog.tsArr);

  /* T/S 드웰링 — 실제 대기(T/S ETA~ETD)와 계획 대기 비교 (구간 자체가 아니라 참고용 note) */
  let dwellNote = null;
  if (item.tsArr && item.tsDep && firstLog.tsArr && firstLog.tsDep) {
    const actualDwell = daysBetween(item.tsDep, item.tsArr);
    const planDwell = daysBetween(firstLog.tsDep, firstLog.tsArr);
    if (actualDwell !== null && planDwell !== null) dwellNote = `${actualDwell}d vs ${planDwell}d plan`;
  }
  add("T/S Departure ETD", item.tsDep, firstLog.tsDep, dwellNote);

  /* 마지막 구간(POD 도착) — 잔차를 흡수해 합계를 총 지연과 정확히 맞춘다 */
  const lastDelta = totalDelay - cum;
  legs.push({ label: "POD Arrival (incl. ocean leg)", days: lastDelta, note: null });

  return legs;
}

/* 완료된 부킹 하나의 스냅샷을 delayHistory:{planMonth} KV에 append.
   기존 값을 절대 덮어쓰지 않고 항상 배열에 추가만 한다 (이력 보존). */
async function recordDelaySnapshot(env, item, planEtaMap, histMap) {
  if (item.delaySnapshotDone) return { done: false };             // 이미 저장됨
  const planEta = planEtaMap[item.booking];
  if (!planEta) return { done: false };                            // planEta 필수 — 없으면 수집 대상 아님

  const discEvt = findPodDischargeEvent(item);
  if (!discEvt) return { done: false };                             // 아직 하역 안 됨

  const actualEta = discEvt.at.slice(0, 10);
  const plan = Date.parse(planEta + "T00:00:00Z");
  const real = Date.parse(actualEta + "T00:00:00Z");
  if (!Number.isFinite(plan) || !Number.isFinite(real)) return { done: false };
  const delayDays = Math.round((real - plan) / dayMs);

  const planMonth = monthOf(planEta);
  const polDepMonth = monthOf(item.polDep);
  if (!planMonth) return { done: false };

  const firstLog = (histMap && histMap[item.booking] && histMap[item.booking][0]) || null;
  const legBreakdown = buildLegBreakdown(item, firstLog, actualEta, delayDays);

  const key = "delayHistory:" + planMonth;
  let arr = [];
  try { arr = JSON.parse((await env.OQC.get(key)) || "[]") || []; } catch (_) { arr = []; }

  /* 동일 booking 중복 방지 (재실행/경합 대비 이중 체크) */
  const dup = arr.find(r => r.booking === item.booking);
  if (dup) return { done: true, completedAt: dup.completedAt };

  arr.push({
    booking: item.booking,
    pol: item.pol || null,
    pod: item.pod || null,
    vessel: item.vessel || null,
    voyage: item.voyage || null,
    svc: item.svc || null,
    feederSvc: item.feederSvc || null,
    ts: item.ts || null,
    planEta,
    actualEta,
    delayDays,
    rollover: !!item.rollover,
    polDep: item.polDep || null,
    /* HMM Actual 기준 날짜 — TRANSIT 계산용 */
    polDepActualDate: item.polDepActualDate || null,
    podBerthingAt:    item.podBerthingAt    || null,
    podBerthingActual: !!item.podBerthingActual,
    planMonth,
    polDepMonth,
    completedAt: discEvt.at,
    legBreakdown
  });

  await env.OQC.put(key, JSON.stringify(arr));
  return { done: true, completedAt: discEvt.at };
}

/* 본선/항차/T-S 출항/ETB 변경을 이력에 누적. 변경이 있으면 그 목록을 반환 */
function diffSchedule(prev, next) {
  if (!prev) return null;
  const f = [
    ["vessel", "Vessel"], ["voyage", "Voyage"],
    ["feeder", "Feeder"],
    ["polDep", "PKG ETD"],
    ["tsArr", "T/S ETA"], ["tsDep", "T/S ETD"], ["eta", "POD ETB"], ["destEta", "DEST ETA"]
  ];
  const ch = [];
  for (const [k, label] of f) {
    if (prev[k] && next[k] && prev[k] !== next[k]) ch.push({ field: k, label, from: prev[k], to: next[k] });
  }
  return ch.length ? ch : null;
}


/* ---------- Weekly 이메일 ----------
   매주 일요일 LA 19:00 발송.
   이번 주(일~토) + 다음 주(월~일) ETA 부킹을 2주 달력 + 선박 카드로 정리해서 발송.
   필터: etaActual=false, spDep 있음(BOOKED 제외) */

/* LA 시간 오프셋 (PDT: -7, PST: -8) */
function laOffset(date) {
  const jan = new Date(date.getFullYear(), 0, 1);
  const jul = new Date(date.getFullYear(), 6, 1);
  const stdOff = Math.max(jan.getTimezoneOffset(), jul.getTimezoneOffset());
  return date.getTimezoneOffset() < stdOff ? -7 : -8;
}

function toLA(date) {
  const off = laOffset(date);
  return new Date(date.getTime() + off * 3600000);
}

function laDateStr(date) {
  const d = toLA(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

/* 이번 주 일요일~토요일, 다음 주 월요일~일요일 범위 계산 */
function weekRange(now) {
  const la = toLA(now);
  const dow = la.getUTCDay(); // 0=일
  // 이번 주 일요일 00:00 LA
  const thisSun = new Date(Date.UTC(la.getUTCFullYear(), la.getUTCMonth(), la.getUTCDate() - dow));
  // 이번 주 토요일
  const thisSat = new Date(thisSun.getTime() + 6 * 86400000);
  // 다음 주 월요일
  const nextMon = new Date(thisSun.getTime() + 7 * 86400000);
  // 다음 주 일요일
  const nextSun = new Date(thisSun.getTime() + 13 * 86400000);

  const fmt = d => {
    const m = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()];
    return `${m} ${d.getUTCDate()}`;
  };
  return {
    week1: { start: thisSun, end: thisSat },
    week2: { start: nextMon, end: nextSun },
    label: `Week of ${fmt(thisSun)} – ${fmt(nextSun)}, ${nextSun.getUTCFullYear()}`
  };
}

/* 날짜 문자열 비교용 */
function dateStr(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

/* 미국 공휴일 (LA 기준) — holidays.js와 동일 */
const US_HOLIDAYS_WEEKLY = {
  "2026-01-01": "New Year's Day",
  "2026-01-19": "MLK Day",
  "2026-02-16": "Presidents' Day",
  "2026-05-25": "Memorial Day",
  "2026-06-19": "Juneteenth",
  "2026-07-04": "Independence Day",
  "2026-09-07": "Labor Day",
  "2026-11-26": "Thanksgiving",
  "2026-11-27": "Day after Thanksgiving",
  "2026-12-25": "Christmas Day",
  "2027-01-01": "New Year's Day",
  "2027-01-18": "MLK Day",
  "2027-02-15": "Presidents' Day",
  "2027-05-31": "Memorial Day",
  "2027-06-19": "Juneteenth",
  "2027-07-04": "Independence Day",
  "2027-09-06": "Labor Day",
  "2027-11-25": "Thanksgiving",
  "2027-11-26": "Day after Thanksgiving",
  "2027-12-25": "Christmas Day",
};

/* ETA 날짜 추출 (destEta 우선, 없으면 eta) */
function getEtaDate(s) {
  const raw = s.destEta || s.eta;
  if (!raw) return null;
  return new Date(raw.length === 10 ? raw + "T00:00:00Z" : raw);
}

/* 날짜가 범위 안에 있는지 */
function inRange(d, start, end) {
  const ds = dateStr(d), ss = dateStr(start), es = dateStr(end);
  return ds >= ss && ds <= es;
}

/* 요일명 */
const DOW_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MON_SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function fmtEta(d) {
  const la = toLA(d);
  return `${MON_SHORT[la.getUTCMonth()]} ${la.getUTCDate()} (${DOW_SHORT[la.getUTCDay()]})`;
}

/* HTML 생성 */
function buildWeeklyHtml(shipments, now, isTest = false) {
  const range = weekRange(now);
  const { week1, week2, label } = range;

  /* 2주 범위 부킹 필터 */
  const eligible = shipments.filter(s =>
    !s.etaActual && s.spDep && !s.staleItem
  );
  const week1Ships = eligible.filter(s => {
    const d = getEtaDate(s); return d && inRange(d, week1.start, week1.end);
  }).sort((a,b) => (getEtaDate(a)||0) - (getEtaDate(b)||0));

  const week2Ships = eligible.filter(s => {
    const d = getEtaDate(s); return d && inRange(d, week2.start, week2.end);
  }).sort((a,b) => (getEtaDate(a)||0) - (getEtaDate(b)||0));

  /* 공휴일 추출 (2주 범위) */
  const hols = {};
  for (let i = 0; i <= 13; i++) {
    const d = new Date(week1.start.getTime() + i * 86400000);
    const ds = dateStr(d);
    if (US_HOLIDAYS_WEEKLY[ds]) hols[ds] = US_HOLIDAYS_WEEKLY[ds];
  }

  /* 달력 셀 생성 — 완전 인라인 스타일 */
  function calCell(d, isWeek2) {
    const ds = dateStr(d);
    const dn = d.getUTCDate();
    const isSun = d.getUTCDay() === 0;
    const hol = US_HOLIDAYS_WEEKLY[ds];
    const isHoliday = !!hol;

    const chips = [...week1Ships, ...week2Ships].filter(s => {
      const ed = getEtaDate(s);
      return ed && dateStr(ed) === ds;
    });

    const borderTop = isWeek2 ? 'border-top:2px solid #E5E7EB;' : '';
    const chipHtml = chips.map(s => {
      const delay = typeof s.delayDays === 'number' && s.delayDays > 0;
      const bg = delay ? '#FEF2F2' : '#DCFCE7';
      const col = delay ? '#DC2626' : '#15803D';
      const vesName = (s.vessel || '').replace('HMM ','').split(' ')[0];
      const suffix = delay ? ` +${s.delayDays}d` : '';
      return `<div style="padding:2px 5px;border-radius:3px;font-size:9px;font-weight:bold;line-height:1.4;background:${bg};color:${col};margin-bottom:2px;overflow:hidden">${esc(vesName)}${suffix}</div>`;
    }).join('');

    const dnColor = (isSun || isHoliday) ? '#DC2626' : '#374151';
    return `<td width="14%" style="width:14%;vertical-align:top;padding:6px 5px;border-right:1px solid #E5E7EB;${borderTop}">
      <div style="font-size:12px;font-weight:bold;color:${dnColor};margin-bottom:2px">${dn}</div>
      ${hol ? `<div style="font-size:9px;color:#9CA3AF;line-height:1.3;margin-bottom:2px">&#127482;&#127480; ${esc(hol)}</div>` : ''}
      ${chipHtml}
    </td>`;
  }

  function calRow(startDate, isWeek2) {
    let cells = '';
    for (let i = 0; i < 7; i++) {
      cells += calCell(new Date(startDate.getTime() + i * 86400000), isWeek2);
    }
    return `<tr>${cells}</tr>`;
  }
  const calRows = calRow(week1.start, false) + calRow(week2.start, true);

  /* 선박 카드 — 완전 인라인 스타일 */
  function shipCard(s) {
    const eta = getEtaDate(s);
    const delay = typeof s.delayDays === 'number' && s.delayDays > 0;
    const svc = s.svc || '';
    const badgeBg = svc === 'PS5' ? '#F0FDF4' : '#EFF6FF';
    const badgeCol = svc === 'PS5' ? '#166534' : '#1D4ED8';
    const statusBg = delay ? '#FEF2F2' : '#F0FDF4';
    const statusCol = delay ? '#DC2626' : '#16A34A';
    const statusTxt = delay ? `+${s.delayDays}d delay` : 'On time';
    const polDep = s.polDep ? s.polDep.slice(5,7)+'/'+s.polDep.slice(8,10) : '-';

    return `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border:1px solid #E5E7EB;border-radius:8px;margin-bottom:10px">
      <tr>
        <td style="padding:14px 16px">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;margin-bottom:10px">
            <tr>
              <td style="vertical-align:top">
                <span style="font-size:15px;font-weight:bold;color:#111">${esc(s.vessel||'')}</span>
                ${svc ? `<span style="display:inline-block;font-size:10px;padding:1px 7px;border-radius:3px;margin-left:6px;vertical-align:middle;background:${badgeBg};color:${badgeCol}">${esc(svc)}</span>` : ''}
              </td>
              <td style="vertical-align:top;text-align:right">
                <div style="font-size:13px;font-weight:bold;color:#059669">${eta ? fmtEta(eta) : '-'}</div>
                <div style="display:inline-block;font-size:11px;padding:2px 8px;border-radius:4px;background:${statusBg};color:${statusCol};margin-top:4px">${statusTxt}</div>
              </td>
            </tr>
          </table>
          <div style="font-size:12px;color:#6B7280">
            &#128230; ${esc(s.booking||'')} &nbsp;&nbsp; &#128674; ${esc(s.voyage||'')} &nbsp;&nbsp; ETD ${polDep}
          </div>
        </td>
      </tr>
    </table>`;
  }

  /* 공휴일 섹션 */
  const holEntries = Object.entries(hols);
  const holSection = holEntries.length ? `
    <div style="font-size:11px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;text-transform:uppercase;margin-bottom:12px">US HOLIDAYS THIS WEEK</div>
    ${holEntries.map(([ds, name]) => {
      const d = new Date(ds + 'T00:00:00Z');
      const dow = DOW_SHORT[d.getUTCDay()];
      const mon = MON_SHORT[d.getUTCMonth()];
      return `<div style="font-size:13px;color:#374151;margin-bottom:5px">&#127482;&#127480; ${mon} ${d.getUTCDate()} (${dow}) &mdash; ${esc(name)}</div>`;
    }).join('')}
    <div style="height:1px;background:#F3F4F6;margin:20px 0"></div>` : '';

  /* 이번 주 선박 섹션 */
  const week1Label = week1Ships.length
    ? `<div style="font-size:11px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;text-transform:uppercase;margin-bottom:12px">ETA THIS WEEK &mdash; ${week1Ships.length} VESSEL${week1Ships.length>1?'S':''}</div>
       ${week1Ships.map(shipCard).join('')}`
    : `<div style="font-size:11px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;text-transform:uppercase;margin-bottom:12px">ETA THIS WEEK</div>
       <p style="font-size:13px;color:#9CA3AF;margin-bottom:16px">No arrivals scheduled this week.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Weekly Shipment Schedule</title>
</head>
<body style="margin:0;padding:32px 16px;background:#F3F4F6;font-family:Arial,Helvetica,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" border="0" align="center" style="width:100%;max-width:600px;margin:0 auto;border-radius:12px;overflow:hidden;background:#ffffff">
  <!-- 헤더 -->
  <tr>
    <td style="background:#07141C;padding:24px 32px">
      <div style="font-family:monospace;font-size:13px;color:#3FD0A6;letter-spacing:1px">INTELLIGENCE TEAM NOTICE</div>
      <div style="font-size:24px;font-weight:bold;color:#ffffff;margin-top:6px">Weekly Shipment Schedule</div>
      <div style="font-size:12px;color:#8AA4B5;margin-top:4px">${esc(label)} &nbsp;&middot;&nbsp; Los Angeles time</div>
    </td>
  </tr>
  <!-- 바디 -->
  <tr>
    <td style="padding:28px 32px;background:#ffffff">
      ${isTest ? `<div style="background:#FEF9C3;border:1px solid #FDE047;border-radius:6px;padding:12px 16px;margin-bottom:20px;font-size:12px;color:#854D0E;line-height:1.6"><strong>[TEST EMAIL]</strong> This is a test email. Starting this week, the Weekly Shipment Report will be sent automatically every Sunday at 8:00 PM Los Angeles time.</div>` : ''}
      ${holSection}
      <div style="font-size:11px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;text-transform:uppercase;margin-bottom:12px">2-WEEK SCHEDULE <span style="font-size:9px;font-weight:normal;text-transform:none;letter-spacing:0">(For 4-week schedule, visit <a href="https://donghoon2661-prog.github.io/q-report/calendar-public.html" style="color:#0288D1;text-decoration:none" target="_blank">calendar-public.html</a>)</span></div>
      <table width="100%" cellpadding="0" cellspacing="0" border="1" style="width:100%;border-collapse:collapse;border:1px solid #E5E7EB;margin-bottom:24px;table-layout:fixed">
        <tr style="background:#F9FAFB">
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#DC2626;letter-spacing:1px;border:1px solid #E5E7EB">SUN</th>
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;border:1px solid #E5E7EB">MON</th>
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;border:1px solid #E5E7EB">TUE</th>
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;border:1px solid #E5E7EB">WED</th>
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;border:1px solid #E5E7EB">THU</th>
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;border:1px solid #E5E7EB">FRI</th>
          <th width="14%" style="width:14%;padding:7px 4px;text-align:center;font-size:10px;font-weight:bold;color:#9CA3AF;letter-spacing:1px;border:1px solid #E5E7EB">SAT</th>
        </tr>
        ${calRows}
      </table>
      ${week1Label}
    </td>
  </tr>
  <!-- 푸터 -->
  <tr>
    <td style="padding:16px 32px;background:#F9FAFB;border-top:1px solid #F3F4F6;font-size:11px;color:#9CA3AF;text-align:center;line-height:1.6">
      Intelligence Team Notice &nbsp;&middot;&nbsp; Auto-generated every Sunday 19:00 PST / 20:00 PDT &nbsp;&middot;&nbsp; Do not reply
    </td>
  </tr>
</table>
</body>
</html>`;
}


async function sendWeeklyEmail(env, isTest = false) {
  if (!env.RESEND_KEY || !env.ALERT_TO) return { skipped: "RESEND_KEY 또는 ALERT_TO 미설정" };

  const saved = await getSaved(env);
  if (!saved || !Array.isArray(saved.shipments)) return { skipped: "shipments 없음" };

  const now = new Date();
  const html = buildWeeklyHtml(saved.shipments, now, isTest);

  const la = toLA(now);
  const mon = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][la.getUTCMonth()];
  const subject = `Weekly Shipment Schedule — ${mon} ${la.getUTCDate()}, ${la.getUTCFullYear()}`;

  return await sendMail(env, subject, html, {
    to:  env.ALERT_TO,
    cc:  null,
    bcc: null
  });
}


/* ---------- 이메일 알림 ----------
   Cloudflare Workers는 자체 발송 기능이 없어 Resend HTTP API를 쓴다.
   설정: secret RESEND_KEY, var ALERT_TO(쉼표 구분 가능), var ALERT_FROM(선택) */
async function sendMail(env, subject, html, recipients = null) {
  const to = recipients?.to
    ? String(recipients.to).split(",").map(x => x.trim()).filter(Boolean)
    : String(env.ALERT_TO || "").split(",").map(x => x.trim()).filter(Boolean);
  if (!env.RESEND_KEY || !to.length) return { skipped: "RESEND_KEY 또는 ALERT_TO 미설정" };
  const from = env.ALERT_FROM || "Kossan OQC <onboarding@resend.dev>";
  const body = { from, to, subject, html };
  if (recipients?.cc) body.cc = String(recipients.cc).split(",").map(x => x.trim()).filter(Boolean);
  if (recipients?.bcc) body.bcc = String(recipients.bcc).split(",").map(x => x.trim()).filter(Boolean);
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": "Bearer " + env.RESEND_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!r.ok) return { error: "Mail send failed " + r.status + " " + (await r.text()).slice(0, 200) };
  return { ok: true };
}

const esc = v => String(v == null ? "" : v).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

/* 등급 순위 — 올라갈 때만 통지한다 */
const RANK = { ok: 0, watch: 1, alert: 2 };

/* 통지 대상 선별: 등급이 올라갔거나, 같은 등급이라도 지연이 더 커진 경우 */
function pickNotifications(shipments, state) {
  const out = [];
  for (const s of shipments) {
    if (s.staleItem) continue;
    const lvl = s.alert;
    if (!lvl || lvl === "ok") continue;
    const prev = state[s.booking] || {};
    const worse = RANK[lvl] > RANK[prev.level || "ok"];
    const deeper = lvl === prev.level && typeof s.delayDays === "number" &&
                   typeof prev.delayDays === "number" && s.delayDays > prev.delayDays;
    const newRoll = s.rollover && !prev.rollover;
    if (worse || deeper || newRoll) out.push(s);
  }
  return out;
}

function mailBody(list, updated) {
  const row = s => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd"><b>${esc(s.booking)}</b><br>
        <span style="color:#666;font-size:12px">${esc(s.vessel)} ${esc(s.voyage || "")}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd">${esc(s.planEta || "-")}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd">${esc((s.eta || "").slice(0, 10))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd;color:${s.alert === "alert" ? "#C8402F" : "#9A6B12"};font-weight:600">
        ${typeof s.delayDays === "number" ? (s.delayDays > 0 ? "+" + s.delayDays : s.delayDays) + "d" : "-"}
        ${s.rollover ? "<br><span style='font-size:12px'>ROLLOVER " + esc(s.rolloverDays || 0) + "d</span>" : ""}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd;font-size:12px;color:#555">
        ${esc(s.pol || "")} → ${esc(s.ts || "-")} → ${esc(s.pod || "")}<br>${esc(s.last || "")}</td>
    </tr>`;
  return `<div style="font-family:system-ui,sans-serif;color:#222">
    <h2 style="margin:0 0 4px">HMM Shipment Delay Alert</h2>
    <p style="margin:0 0 14px;color:#666;font-size:13px">Updated: ${esc(updated)} · Threshold: Notice ≥ ${DELAY_WATCH_D}d / Alert ≥ ${DELAY_ALERT_D}d</p>
    <table style="border-collapse:collapse;font-size:13px;width:100%">
      <tr style="background:#f2f5f7">
        <th style="padding:8px 10px;text-align:left">Booking / Vessel</th>
        <th style="padding:8px 10px;text-align:left">Original ETA</th>
        <th style="padding:8px 10px;text-align:left">Current ETB</th>
        <th style="padding:8px 10px;text-align:left">Variance</th>
        <th style="padding:8px 10px;text-align:left">Route / Latest Event</th>
      </tr>
      ${list.map(row).join("")}
    </table>
    <p style="margin:16px 0 0;font-size:12px;color:#888">Notifications are sent only when the alert level escalates or delay worsens. Repeated alerts for the same status are suppressed.</p>
  </div>`;
}

/* 수집 결과를 받아 필요한 경우에만 메일을 보낸다 */
async function notifyIfNeeded(env, payload) {
  let state = {};
  try { state = JSON.parse((await env.OQC.get("alertstate")) || "{}") || {}; } catch (_) {}

  const targets = pickNotifications(payload.shipments || [], state);
  /* 상태는 통지 여부와 무관하게 항상 갱신한다 (등급이 내려간 경우 포함) */
  for (const s of payload.shipments || []) {
    if (s.staleItem) continue;
    state[s.booking] = { level: s.alert || "ok", delayDays: s.delayDays ?? null,
                         rollover: !!s.rollover, at: payload.updated };
  }
  await env.OQC.put("alertstate", JSON.stringify(state));

  if (!targets.length) return { sent: 0 };
  const worst = targets.some(s => s.alert === "alert") ? "Alert" : "Notice";
  const subject = `[${worst}] HMM Shipment Delay — ${targets.length} booking(s): ${targets.map(s => s.booking).join(", ")}`;
  const res = await sendMail(env, subject, mailBody(targets, payload.updated));
  return { sent: res.ok ? targets.length : 0, bookings: targets.map(s => s.booking), ...res };
}

/* 도착 완료 메일 — etaActual이 처음 true가 된 부킹에 1회만 발송 */
function arrivalMailBody(list, updated) {
  const esc = v => String(v == null ? "" : v).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const delayStr = s => {
    if (typeof s.delayDays !== "number") return "-";
    if (s.delayDays === 0) return "<span style='color:#2E7D32;font-weight:600'>On time</span>";
    return `<span style='color:${s.delayDays > 0 ? "#C8402F" : "#2E7D32"};font-weight:600'>${s.delayDays > 0 ? "+" : ""}${s.delayDays}d</span>`;
  };
  const row = s => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd"><b>${esc(s.booking)}</b><br>
        <span style="color:#666;font-size:12px">${esc(s.vessel)} ${esc(s.voyage || "")}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd">${esc(s.planEta || "-")}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd">${esc((s.eta || "").slice(0, 10))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd">${delayStr(s)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #ddd;font-size:12px;color:#555">
        ${esc(s.pol || "")} → ${esc(s.ts || "-")} → ${esc(s.pod || "")}</td>
    </tr>`;
  return `<div style="font-family:system-ui,'Malgun Gothic',sans-serif;color:#222">
    <h2 style="margin:0 0 4px">✅ HMM Shipment Arrived</h2>
    <p style="margin:0 0 14px;color:#666;font-size:13px">Detected at ${esc(updated)}</p>
    <table style="border-collapse:collapse;font-size:13px;width:100%">
      <tr style="background:#f2f5f7">
        <th style="padding:8px 10px;text-align:left">Booking / Vessel</th>
        <th style="padding:8px 10px;text-align:left">Plan ETA</th>
        <th style="padding:8px 10px;text-align:left">Actual ETA</th>
        <th style="padding:8px 10px;text-align:left">Delay</th>
        <th style="padding:8px 10px;text-align:left">Route</th>
      </tr>
      ${list.map(row).join("")}
    </table>
    <p style="margin:16px 0 0;font-size:12px;color:#888">This notification is sent once per booking upon arrival confirmation.</p>
  </div>`;
}

async function notifyArrivalIfNeeded(env, payload) {
  const shipments = payload.shipments || [];
  const targets = shipments.filter(s => !s.staleItem && s.etaActual && !s.arrivalMailSent);
  if (!targets.length) return { sent: 0 };

  const subject = `[Arrived] HMM Shipment Arrived — ${targets.length} booking(s): ${targets.map(s => s.booking).join(", ")}`;
  /* 수신자는 weekly 리포트와 동일 (TO/CC/BCC) */
  const res = await sendMail(env, subject, arrivalMailBody(targets, payload.updated), {
    to:  env.ALERT_TO_WEEKLY,
    cc:  env.ALERT_CC_WEEKLY  || null,
    bcc: env.ALERT_BCC_WEEKLY || null
  });

  if (res.ok) {
    /* arrivalMailSent 플래그를 KV shipments에 반영 */
    try {
      const raw = await env.OQC.get("shipments");
      if (raw) {
        const saved = JSON.parse(raw);
        const sentSet = new Set(targets.map(s => s.booking));
        if (saved && saved.shipments) {
          saved.shipments.forEach(s => { if (sentSet.has(s.booking)) s.arrivalMailSent = true; });
          await env.OQC.put("shipments", JSON.stringify(saved));
        }
      }
    } catch (_) {}
  }

  return { sent: res.ok ? targets.length : 0, bookings: targets.map(s => s.booking), ...res };
}

/* ---------- 부킹 목록 ---------- */
async function getList(env) {
  try {
    const raw = await env.OQC.get("bookings");
    if (raw !== null) {
      const v = JSON.parse(raw);
      if (Array.isArray(v)) return v;
    }
  } catch (_) {}
  return BOOKINGS;
}
const getSaved = async env => {
  try { return JSON.parse((await env.OQC.get("shipments")) || "null"); } catch (_) { return null; }
};

/* ---------- bookings 기준 /data 조립 helper ---------- */
async function readJsonKV(env, key, fallback = null) {
  try {
    const raw = await env.OQC.get(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    console.error("[readJsonKV] parse failed", key, String(e));
    return fallback;
  }
}

async function assembleShipments(env) {
  const list = await getList(env);
  const saved = await getSaved(env);
  const savedMap = new Map(
    ((saved && Array.isArray(saved.shipments)) ? saved.shipments : [])
      .filter(s => s && s.booking)
      .map(s => [s.booking, s])
  );

  const shipments = await Promise.all(list.map(async bkg => {
    let schedule = null, map = null;
    try { schedule = await readJsonKV(env, "schedule:" + bkg, null); }
    catch (e) { console.error("[/data] schedule read failed", bkg, String(e)); }
    try { map = await readJsonKV(env, "map:" + bkg, null); }
    catch (e) { console.error("[/data] map read failed", bkg, String(e)); }

    const base = savedMap.get(bkg) || {};
    const merged = { ...base };
    if (schedule && typeof schedule === "object") Object.assign(merged, schedule);
    if (map && typeof map === "object") Object.assign(merged, map);
    if (!merged.booking) merged.booking = bkg;
    return merged;
  }));

  return { saved, shipments: shipments.filter(Boolean) };
}

/* ---------- 1단계: 일정 수집 (지도 제외) ----------
   rev.20: 520은 요청마다 독립이다. 세션 페이지는 열릴 때까지, 부킹은 같은 세션에서
   QUERY_TRIES회까지 재시도한다. 세션이 중간에 죽을 경우만 새 세션(최대 SCHED_SESSIONS)으로 넘긴다. */
async function collectSchedule(env, forceBkgs = null, sharedBudget = null) {
  const budget = sharedBudget || newBudget();
  const list = await getList(env);
  const prev = await getSaved(env);
  const prevMap = new Map((prev && prev.shipments || []).map(s => [s.booking, s]));
  const discharged = new Set(
    [...prevMap.values()].filter(isFullyCompleted).map(s => s.booking)
  );

  /* forceBkgs: stale 재시도 모드 — 지정 부킹만, cursor 이동 없음 */
  let slice, cursor, partial;
  if (forceBkgs) {
    slice = forceBkgs.filter(b => !discharged.has(b));
    cursor = null; partial = false;
  } else {
    // 크론 실행 시 전체 부킹 재수집
    slice = list; cursor = 0; partial = false;
  }

  const activeSlice = slice.filter(b => !discharged.has(b));
  const skippedDischarged = slice.filter(b => discharged.has(b));

  const out = new Map(), errors = [];
  let pending = [...activeSlice], sessionsUsed = 0;
  const errMap = new Map();
  const sessionLogs = [];

  const t0 = Date.now();
  const timeLeft = () => Date.now() - t0 < SCHED_TIME_LIMIT_MS;
  let pageTries = 0, queryReqs = 0;

  for (let round = 0; round < SCHED_SESSIONS && pending.length && timeLeft(); round++) {
    if (budget.left < 3) break;
    if (round) await sleep(5000);

    /* 세션 페이지: 열릴 때까지 재시도 */
    let session = null, sessErr = null, sessTries = 0;
    for (let i = 0; i < SESSION_PAGE_TRIES && budget.left >= 3 && timeLeft(); i++) {
      if (i) await sleep(TRY_GAP_MS + Math.random() * 1500);
      sessTries++; pageTries++;
      try { session = await openSession(budget); break; }
      catch (e) { sessErr = e; }
    }
    if (!session) {
      errors.push(`Session ${round + 1} failed after ${sessTries} page tries: ` + String(sessErr && sessErr.message || sessErr));
      continue;
    }
    sessionsUsed++;

    const stillFailing = [];
    for (const bkg of pending) {
      let done = false, lastMsg = null;
      for (let i = 0; i < QUERY_TRIES && budget.left >= 3 && timeLeft(); i++) {
        if (i) await sleep(TRY_GAP_MS + Math.random() * 1500);
        queryReqs++;
        try {
          const _html = await queryBooking(budget, session, bkg, 1);
          const _item = parseBooking(_html, bkg);
          const _loc = budget.lastCfRay ? (budget.lastCfRay.match(/-([A-Z]{3})\b/) || [])[1] || null : null;
          if (_loc) _item.successEdge = _loc;
          out.set(bkg, _item);
          sessionLogs.push({ ok: true, booking: bkg, attempt: i + 1, round: round + 1, loc: _loc });
          done = true;
          break;
        } catch (e) {
          lastMsg = String(e.message || e);
          const _code = (lastMsg.match(/response\s+(\d{3})/) || [])[1] || null;
          const _loc = (lastMsg.match(/-([A-Z]{3})\b/) || [])[1] || null;
          sessionLogs.push({ ok: false, booking: bkg, attempt: i + 1, round: round + 1, code: _code, loc: _loc });
          /* 520·429 같은 일시 오류만 재시도. 조회 결과 없음·파싱 오류는 반복해도 같다 */
          if (!/response\s+(5\d\d|429)/.test(lastMsg)) break;
        }
      }
      if (!done) {
        stillFailing.push(bkg);
        errMap.set(bkg, lastMsg || "not tried (budget/time)");
        if (lastMsg && (round === SCHED_SESSIONS - 1 || budget.left < 6 || !timeLeft()))
          errors.push(lastMsg);
      }
      await sleep(2000);
    }
    pending = stillFailing;
  }
  if (pending.length) errors.push("Unresolved: " + pending.join(", "));

  /* 세션 로그 저장 */
  if (sessionLogs.length) {
    appendSessionLog(env, sessionLogs.map(l => ({ ...l, tag: forceBkgs ? "retry" : "cron" }))).catch(() => {});
  }
  /* rev.20 실험 요약 — 부킹별 최종 성공률을 MAIN과 비교하기 위한 실행 단위 기록 */
  appendRetryExp(env, {
    tag: forceBkgs ? "retry" : "cron",
    n: activeSlice.length, ok: out.size,
    pageTries, queryReqs, sessions: sessionsUsed,
    sec: Math.round((Date.now() - t0) / 1000)
  }).catch(() => {});

  /* 이전 수집분 승계 — 지도 좌표, 이번에 안 돈 부킹, 실패 건, 완료 건 */
  /* prevMap은 위에서 이미 로드함 */
  const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ") + "Z";

  for (const [bkg, item] of out) {
    const old = prevMap.get(bkg);
    if (old && old.route && old.container === item.container && mapFresh(old)) {
      item.route = old.route; item.names = old.names; item.namedPorts = old.namedPorts;
      item.idx = old.idx; item.ratio = old.ratio; item.mapAt = old.mapAt;
    }
    item.checkedAt = nowStr;
    item.scheduleCheckedAt = nowStr;  // 스케줄 수집 전용 시각 (mapAt과 구분)
  }
  const carried = [];
  for (const bkg of pending) {                       // 조회 실패 → 직전 값 유지
    const old = prevMap.get(bkg);
    if (old) {
      /* schedule:{bkg} 개별 KV도 확인 — /lookup(REFRESH) 결과가 더 최신일 수 있음 */
      const indivRaw = await env.OQC.get("schedule:" + bkg).catch(() => null);
      const indiv = indivRaw ? (() => { try { return JSON.parse(indivRaw); } catch(_) { return null; } })() : null;
      const indivAt = indiv ? (indiv.scheduleCheckedAt || indiv.checkedAt || null) : null;
      const baseAt = old.scheduleCheckedAt || old.checkedAt || null;
      const useIndiv = indivAt && (!baseAt || indivAt > baseAt);
      const best = useIndiv ? { ...old, ...indiv } : old;
      const schedErr = errMap.get(bkg);
      const carriedItem = { ...best, ...(schedErr ? { staleItem: true } : { staleItem: false }), scheduleError: schedErr || null };
      /* 이전 이벤트 기반으로 actual 플래그 재계산 — status 폴백 덕분에 etaActual도 복원됨 */
      Object.assign(carriedItem, computeActualFlags(carriedItem));
      out.set(bkg, carriedItem);
      carried.push(bkg);
    }
  }
  /* 하역 완료로 조회 제외된 부킹 — 이전 값 그대로 승계 (staleItem 없음) */
  for (const bkg of skippedDischarged) {
    if (prevMap.has(bkg)) out.set(bkg, prevMap.get(bkg));
  }
  for (const bkg of list) {                          // 이번 실행 대상이 아닌 부킹
    if (!out.has(bkg) && prevMap.has(bkg)) out.set(bkg, prevMap.get(bkg));
  }
  if (!out.size) throw new Error("All failed: " + errors.join(" | "));

  /* ---- 롤오버 · 지연 판정 + 스케줄 변경 이력 ---- */
  let planEta = {}, hist = {};
  try { planEta = JSON.parse((await env.OQC.get("poeta")) || "{}") || {}; } catch (_) {}
  try { hist    = JSON.parse((await env.OQC.get("history")) || "{}") || {}; } catch (_) {}
  let histDirty = false;

  for (const [bkg, item] of out) {
    if (item.staleItem) continue;
    const prevSnap = prevMap.get(bkg);
    if (prevSnap && prevSnap.delaySnapshotDone) {
      item.delaySnapshotDone = true;             // 저장 완료 여부 승계
      item.delayCompletedAt = prevSnap.delayCompletedAt || null;  // 완료 시각도 같이 승계
    }
    if (prevSnap && prevSnap.arrivalMailSent) {
      item.arrivalMailSent = true;               // 도착 메일 발송 여부 승계 (ratchet)
    }
    const ro = detectRollover(item);
    if (ro) {
      item.rollover = !!ro.rollover;
      if (ro.rollover) {
        item.rolloverDays = ro.overdueDays;
        item.rolloverNote = `${ro.vessel} ${ro.voyage || ""} ETD ${ro.plannedEtd} 경과, 선적 이벤트 없음`;
      }
    }
    const dv = delayVsPlan(item, planEta[bkg]);
    if (dv !== null) { item.planEta = planEta[bkg]; item.delayDays = dv; }
    if (item.legsIncomplete) { delete item.delayDays; delete item.planEta; }
    const lvl = alertLevel(dv, ro);
    if (lvl) item.alert = lvl;

    /* 변경 이력 */
    const prevItem = prevMap.get(bkg);
    const ch = diffSchedule(prevItem, item);
    const log = hist[bkg] || (hist[bkg] = []);
    if (!log.length) {
      log.push({ at: nowStr, first: true, vessel: item.vessel, voyage: item.voyage,
                 polDep: item.polDep, tsArr: item.tsArr, tsDep: item.tsDep, eta: item.eta });
      histDirty = true;
    } else if (ch) {
      log.push({ at: nowStr, changes: ch });
      if (log.length > 40) log.splice(0, log.length - 40);
      histDirty = true;
      item.justChanged = ch;                     // 이번 수집에서 바뀐 항목
    }
    item.firstSeenEta    = log[0] && log[0].eta    ? log[0].eta    : null;
    item.firstSeenPolDep = log[0] && log[0].polDep ? log[0].polDep : null;
    item.etaChangeCount    = log.filter(e => Array.isArray(e.changes) && e.changes.some(c => c.field === 'eta' || c.field === 'destEta')).length;
    item.polDepChangeCount = log.filter(e => Array.isArray(e.changes) && e.changes.some(c => c.field === 'polDep')).length;

    /* 이벤트 기반 actual 플래그 — 시간 경과가 아닌 HMM 이벤트 존재 여부로 판단 */
    Object.assign(item, computeActualFlags(item));

    /* delayLog 적립 — 날짜별 delayDays 기록 (Resend 타이밍 분석용)
       - delayDays가 숫자인 경우만 기록 (null/undefined 제외, 0은 기록)
       - 진행 중: 매 Cron 해당 날짜에 기록
       - etaActual이 이번 Cron에서 처음 true가 된 날(justCompleted): 완료 당일 값 기록
       - 이미 이전 Cron에서 etaActual=true였던 부킹: 기록 안 함
       - race 방지: read-modify-write 없이 날짜별 독립 키로 단순 put */
    if (typeof item.delayDays === "number") {
      try {
        const justCompleted = item.etaActual && !(prevSnap && prevSnap.etaActual);
        if (!item.etaActual || justCompleted) {
          const kstToday = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
          await env.OQC.put(`delayLog:${bkg}:${kstToday}`, String(item.delayDays));
        }
      } catch (e) { console.error("[collectSchedule] delayLog put failed", bkg, String(e)); }
    }

    /* delayHistory 백데이터 수집 — POD 하역완료 감지 시 1회만 저장 */
    if (!item.delaySnapshotDone) {
      try {
        const res = await recordDelaySnapshot(env, item, planEta, hist);
        if (res && res.done) {
          item.delaySnapshotDone = true;
          item.delayCompletedAt = res.completedAt || null;
        }
      } catch (e) { /* 백데이터 수집 실패가 본 기능을 막지 않도록 무시 */ }
    }
  }
  if (histDirty) await env.OQC.put("history", JSON.stringify(hist));

  /* ---- 완료 확정 후 3일 유예 지난 부킹은 추적 목록에서 제거 (LIST/MAP 노출 종료) ----
     반납 확인 건은 반납+3일, 반납 미확인 건은 하역+14일+3일.
     delayHistory에는 이미 영구 저장돼 있으므로 데이터 손실 없음. */
  const expired = new Set();
  for (const [bkg, item] of out) {
    if (KEEP_UNTIL[bkg] && Date.now() < Date.parse(KEEP_UNTIL[bkg])) continue;
    const due = deleteDueMs(item);
    if (Number.isFinite(due) && Date.now() >= due) expired.add(bkg);
  }
  if (expired.size) {
    const trimmedList = list.filter(b => !expired.has(b));
    await env.OQC.put("bookings", JSON.stringify(trimmedList));
  }

  const shipments = list.map(b => out.get(b)).filter(Boolean).filter(s => !expired.has(s.booking));
  const fresh = slice.map(b => out.get(b)).filter(s => s && !s.staleItem);

  /* stale — 직전 수집이 6시간 이내면 판정하지 않는다 (수동 연속 실행 오판 방지) */
  let stale = false;
  if (prev && fresh.length) {
    const prevAt = Date.parse((prev.updated || "").replace(" ", "T").replace("Z", "") + "Z");
    const elapsedH = Number.isFinite(prevAt) ? (Date.now() - prevAt) / 3.6e6 : 99;
    if (elapsedH >= 6) {
      const key = s => s.map(x => x.booking + "|" + (x.eventStamp || x.stamp)).sort().join(",");
      const pf = (prev.shipments || []).filter(s => fresh.some(f => f.booking === s.booking));
      stale = pf.length === fresh.length && key(pf) === key(fresh);
    }
  }

  const payload = {
    updated: nowStr,
    source: "hmm21.com Track & Trace",
    tracked: list.length,
    requested: slice.length,
    ok: fresh.length,
    carried: carried,  // stale 부킹 목록
    missing: slice.filter(b => !out.has(b)),
    mapOk: shipments.filter(s => s.route).length,
    rollovers: shipments.filter(s => s.rollover).length,
    alerts: shipments.filter(s => s.alert === "alert").length,
    changed: shipments.filter(s => s.justChanged).map(s => s.booking),
    sessionsUsed,
    budgetUsed: budget.used,
    partial,                       // 부킹이 많아 이번 실행이 일부만 돌았는지
    cursor,
    stale,
    shipments,
    errors,
    budget
  };
  const MAP_KEYS = new Set(["route","names","mapAt","idx","ratio","namedPorts","mapError"]);
  /* schedule:{bkg} 먼저 저장 — 원본 KV 우선 */
  const scheduleResults = await Promise.allSettled(shipments.map(async s => {
    const schedData = Object.fromEntries(Object.entries(s).filter(([k]) => !MAP_KEYS.has(k)));
    await env.OQC.put("schedule:" + s.booking, JSON.stringify(schedData));
  }));
  scheduleResults.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error("[collectSchedule] schedule save failed", shipments[i].booking, String(r.reason));
      errors.push("schedule save " + shipments[i].booking + ": " + String(r.reason && (r.reason.message || r.reason)));
    }
  });

  /* shipments 캐시 저장 — schedule 저장 후 */
  await env.OQC.put("shipments", JSON.stringify(payload));
  return payload;
}


/* ---------- 2단계: 지도 좌표 보충 ----------
   일정 수집과 동일하게 세션 중심으로 실패분을 넘긴다.
   forceBkg: 특정 부킹번호 배열 → mapFresh 무시하고 강제 재조회 */
async function collectMaps(env, forceBkg = []) {
  /* assembled.shipments 기준 — bookings + schedule:{bkg} + map:{bkg} 조립 결과 사용
     collectMaps()는 shipments KV를 읽지도, 쓰지도 않는다.
     지도 수집 결과는 map:{bkg}에만 저장한다. */
  const assembled = await assembleShipments(env);
  const shipments = assembled.shipments;
  if (!shipments.length)
    throw new Error("No schedule data collected yet. Run /collect first.");

  const budget = newBudget();
  const errors = [];
  const forceSet = new Set(forceBkg.map(b => b.trim().toUpperCase()));
  const byBkg = new Map(shipments.map(s => [s.booking, s]));
  const MAP_FIELDS = new Set(["route","names","mapAt","idx","ratio","namedPorts"]);
  const MAP_FIELDS_SAVE = new Set(["route","rawRoute","names","mapAt","idx","ratio","namedPorts","mapError","segBounds"]);

  /* marnet graph 로드 — collectMaps 호출당 1회만 구성, 모든 부킹이 공유 */
  let maritimeGraph = null;
  try {
    const graphRaw = await env.OQC.get("marnet:graph");
    if (graphRaw) maritimeGraph = buildMarnetAdjList(JSON.parse(graphRaw));
  } catch (e) { console.error("[collectMaps] marnet graph load failed", String(e)); }

  /* 수집 대상: etaActual 아닌 것 중 강제 대상이거나 지도 미보유/만료된 것
     spDep(Gate In) 없는 부킹은 아직 출발 전이므로 지도 수집 제외 */
  let pending = shipments
    .filter(s => !s.etaActual && !!s.spDep && (forceSet.size ? forceSet.has(s.booking) : (!s.route || s.mapError || !mapFresh(s))))
    .map(s => s.booking)
    .slice(0, MAX_PER_RUN);
  if (!pending.length) return {
    mapNote: "보충할 지도 없음",
    mapOk: shipments.filter(s => s.route).length,
    mapErrors: [],
    sessionsUsedMaps: 0,
    budgetUsedMaps: 0
  };

  let sessionsUsed = 0;
  for (let round = 0; round < MAX_SESSIONS && pending.length; round++) {
    if (budget.left < pending.length * TRIES_PER_ITEM + 3) break;
    if (round) await sleep(5000);

    let session;
    try { session = await openSession(budget); sessionsUsed++; }
    catch (e) { errors.push(`Session ${round + 1} failed: ` + String(e.message || e)); continue; }

    const stillFailing = [];
    for (const bkg of pending) {
      const item = byBkg.get(bkg);
      if (!item || budget.left < 3) { stillFailing.push(bkg); continue; }
      try {
        /* 지도 결과만 item에 반영 — 스케줄/stale 필드는 건드리지 않는다 */
        const mapResult = await fetchMap(budget, session, bkg, item.container, TRIES_PER_ITEM);
        for (const key of MAP_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(mapResult, key)) {
            item[key] = mapResult[key];
          }
        }
        delete item.mapError;
        /* maritime routing: rawRoute 저장 후 dense route + segBounds 계산 */
        if (maritimeGraph && Array.isArray(item.route) && item.route.length >= 2) {
          item.rawRoute = item.route;  // HMM routePoints 원본 보존
          const denseResult = computeMaritimeRoute(maritimeGraph, item.rawRoute);
          if (denseResult.route && denseResult.route.length >= 2) {
            item.route = denseResult.route;
            if (denseResult.segBounds) item.segBounds = denseResult.segBounds;
          }
        }
      } catch (e) {
        stillFailing.push(bkg);
        /* 기존 route가 있으면 mapError 쓰지 않음 — ok 상태 유지 */
        if (!item.route) {
          item.mapError = String(e.message || e);
        }
        if (round === MAX_SESSIONS - 1) errors.push(String(e.message || e));
      }
      await sleep(2000);
    }
    pending = stillFailing;
  }

  /* map:{bkg}만 저장 — shipments KV는 절대 PUT하지 않는다 */
  const mapWriteTargets = shipments.filter(s => !s.etaActual && (s.route || s.mapError));
  const mapWriteResults = await Promise.allSettled(
    mapWriteTargets.map(async s => {
      const mapData = Object.fromEntries(
        Object.entries(s).filter(([k]) => MAP_FIELDS_SAVE.has(k) || k === "booking")
      );
      await env.OQC.put("map:" + s.booking, JSON.stringify(mapData));
    })
  );
  mapWriteResults.forEach((r, i) => {
    const bkg = mapWriteTargets[i]?.booking;
    if (r.status === "rejected") {
      console.error("[collectMaps] map save failed", bkg, String(r.reason));
      errors.push("map save " + (bkg||"?") + ": " + String(r.reason && (r.reason.message || r.reason)));
    }
  });

  return {
    mapOk: shipments.filter(s => s.route).length,
    mapErrors: errors,
    sessionsUsedMaps: sessionsUsed,
    budgetUsedMaps: budget.used,
    mapUpdated: new Date().toISOString().slice(0, 16).replace("T", " ") + "Z"
  };
}

/* ---------- 라우팅 ---------- */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, X-Refresh-Key, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};
const JH = { "Content-Type": "application/json; charset=utf-8", ...CORS };
const json = (o, s = 200) => new Response(JSON.stringify(o, null, 1), { status: s, headers: JH });
const auth = (req, env) => !!env.REFRESH_KEY && req.headers.get("X-Refresh-Key") === env.REFRESH_KEY;

/* ── 로그인 (2026-11-04) ─────────────────────────────────────────────
   예전에는 비밀번호를 app.js 에서만 확인해서 Worker 주소를 직접 치면 데이터가 그대로 나갔다.
   이제 비밀번호는 Worker secret PW_ADMIN·PW_KOSSAN·PW_ETA·PW_QC 에만 두고,
   POST /login {password} 가 맞으면 토큰을 준다. 토큰 = base64url({r:역할, exp}) + "." + HMAC-SHA256(SESSION_SECRET).
   데이터 경로는 전부 Authorization: Bearer <토큰> 또는 X-Refresh-Key 가 있어야 열린다(fetch 첫머리 참고).
   비밀번호 실패는 IP마다 15분에 10번까지(KV "loginfail:<ip>", TTL 15분). */
const ROLE_SECRETS = { admin: "PW_ADMIN", kossan: "PW_KOSSAN", eta: "PW_ETA", qc: "PW_QC" };
const SESSION_TTL_MS = 12 * 3600 * 1000;
const LOGIN_FAIL_MAX = 10, LOGIN_FAIL_TTL = 900;
const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (s) => b64url(enc.encode(s));
const unb64urlText = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)));
async function hmac(env, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
async function sameText(a, b) {
  /* 길이가 달라도 시간이 같게: 둘 다 SHA-256 으로 바꿔 비교 */
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(String(s)))));
  return crypto.subtle.timingSafeEqual(x, y);
}
async function makeToken(env, role) {
  const exp = Date.now() + SESSION_TTL_MS;
  const body = b64urlText(JSON.stringify({ r: role, exp }));
  return { token: body + "." + await hmac(env, body), role, exp };
}
/* 토큰이 맞으면 역할 이름, 아니면 null */
async function sessionRole(req, env) {
  if (!env.SESSION_SECRET) return null;
  const m = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(req.headers.get("Authorization") || "");
  if (!m) return null;
  if (!(await sameText(m[2], await hmac(env, m[1])))) return null;
  let p;
  try { p = JSON.parse(unb64urlText(m[1])); } catch (_) { return null; }
  if (!p || !ROLE_SECRETS[p.r] || !(p.exp > Date.now())) return null;
  return p.r;
}
async function handleLogin(req, env) {
  if (!env.SESSION_SECRET) return json({ error: "Login is not configured" }, 503);
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = "loginfail:" + ip;
  const fails = parseInt((await env.OQC.get(failKey)) || "0", 10) || 0;
  if (fails >= LOGIN_FAIL_MAX) return json({ error: "Too many attempts. Try again in 15 minutes." }, 429);
  let body;
  try { body = await req.json(); } catch (_) { return json({ error: "JSON parse failed" }, 400); }
  const pw = String((body && body.password) || "");
  let role = null;
  for (const [r, name] of Object.entries(ROLE_SECRETS)) {
    if (env[name] && pw && await sameText(pw, env[name])) { role = r; break; }
  }
  if (!role) {
    await env.OQC.put(failKey, String(fails + 1), { expirationTtl: LOGIN_FAIL_TTL });
    return json({ error: "Incorrect password." }, 401);
  }
  return json(await makeToken(env, role));
}

/* 공개 달력(calendar-public.html, 위클리 메일 링크)용: 달력에 그리는 칸만 내보낸다(PO·컨테이너·지도 없음) */
const CALENDAR_FIELDS = ["booking", "vessel", "voyage", "polDep", "eta", "destEta", "etaActual",
  "firstSeenEta", "firstSeenPolDep", "alert", "delayDays", "etaChangeCount", "polDepChangeCount"];

/* COA 사이트 JSON (2026-11-04): 예전 Pages data/coa/<파일> 을 KV "coa:json:<파일>" 로 옮겼다. index.json 포함. */
const COA_JSON_RE = /^[A-Za-z0-9_\-.]{3,90}\.json$/;

/* KV 백업 사본 (/backup?save=1 → /backups, /restore) */
const BACKUP_PREFIX = "backup:";
const BACKUP_KEEP_DAYS = 60;
const BKG_RE = /^[A-Z]{4}\d{8}$/;
const stampNow = () => new Date().toISOString();


/* ── 원자재 가격 수집 (SunSirs) ─────────────────────────────────────
   품목별 SunSirs 상품 번호. 번호는 SunSirs(영문)와 100ppi(중문)가 같다.
   - 니트릴 장갑 원료인 NBR 라텍스는 부타디엔·아크릴로니트릴 가격을 따라가므로 둘을 함께 모은다.
     (SunSirs의 nbr은 고체 합성고무 — 라텍스 가격의 참고용)
   - SunSirs 페이지의 단위 표기는 모두 "RMB/ton"으로 나오지만 원유는 실제로 USD/bbl이다.
     단위는 페이지 표기가 아니라 아래 unit을 기준으로 한다.
   - group: main(주원료) / upstream(원유·나프타) / chemical(배합 약품) / packaging(포장재)
   zwd_table_li 구조에서 최근 7일치 파싱 → KV raw_material_latest 저장 */
const RAW_ITEMS = {
  nbr:              { id: 893,  unit: 'CNY/t',   group: 'main' },
  butadiene:        { id: 886,  unit: 'CNY/t',   group: 'main' },
  acrylonitrile:    { id: 1324, unit: 'CNY/t',   group: 'main' },      /* SunSirs 표기 "Vinyl cyanide" */
  naphtha:          { id: 882,  unit: 'CNY/t',   group: 'upstream' },
  crude_wti:        { id: 1036, unit: 'USD/bbl', group: 'upstream' },
  crude_brent:      { id: 1127, unit: 'USD/bbl', group: 'upstream' },
  koh:              { id: 1475, unit: 'CNY/t',   group: 'chemical' },
  titanium_dioxide: { id: 645,  unit: 'CNY/t',   group: 'chemical' },
  corrugated_paper: { id: 1250, unit: 'CNY/t',   group: 'packaging' },
  white_cardboard:  { id: 1319, unit: 'CNY/t',   group: 'packaging' }
};
const sunsirsUrl = id => `https://www.sunsirs.com/m/page/commodity-price-detail/commodity-price-detail-${id}.html`;

async function collectRawMaterials(env) {
  const results = {};
  for (const [name, { id }] of Object.entries(RAW_ITEMS)) {
    const targetUrl = sunsirsUrl(id);
    try {
      const r = await fetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.5',
          'Referer': 'https://www.sunsirs.com/'
        }
      });
      const html = await r.text();
      // zwd_table_li에서 가격·날짜 파싱 (최근 7일)
      const rows = [];
      const liPattern = /<li class="zwd_table_li"><p>[^<]*<\/p><p>([\d.]+)<\/p><p>(\d{2}\/\d{2})<\/p><\/li>/g;
      let m;
      while ((m = liPattern.exec(html)) !== null) {
        rows.push({ price: parseFloat(m[1]), date: m[2] });
      }
      results[name] = { status: r.status, rows, latest: rows[0] || null };
    } catch(e) {
      results[name] = { error: e.message };
    }
  }
  const payload = { collected_at: new Date().toISOString(), data: results };
  await env.OQC.put('raw_material_latest', JSON.stringify(payload), { expirationTtl: 86400 * 3 });
  /* 누적 저장 실패가 latest 저장(Cowork용)에 영향 주지 않도록 분리 */
  try { payload.history = await mergeRawHistory(env, results); }
  catch (e) { payload.history = { error: e.message }; }
  return payload;
}

/* ── 원자재 가격 누적 (KV raw_material_history, TTL 없음) ──────────
   구조: { updated, source,
           units:{품목:원래 단위}, items:{품목:{"YYYY-MM-DD":원래 가격}},     ← 수집 원본 (삭제 없음)
           groups:{품목:묶음},
           fx:{"YYYY-MM-DD": 1 CNY당 USD},                                   ← ECB 기준환율(영업일)
           usdUnits:{품목:"USD/t"|"USD/bbl"}, usd:{품목:{"YYYY-MM-DD":USD 가격}} } ← 원본+환율로 매번 다시 계산
   - 매일 받은 최근 7일치를 기존 기록에 병합 (덮어쓰기 아님, 삭제 없음)
   - 수집이 며칠 빠져도 다음 수집의 7일치로 빈 날이 자동 보충
   - SunSirs 날짜는 MM/DD만 오므로 중국 기준 오늘 날짜로 연도를 추정
   - 단위 통일: 원래 통화 값은 그대로 두고, 그날(주말·휴일은 직전 영업일) 환율로 USD 값을 함께 둔다.
     KOSSAN 판매가가 USD라 비교 기준을 USD로 맞춘다. 원유는 원래 USD/bbl이라 그대로. */
const RAW_HISTORY_KEY = 'raw_material_history';
const RAW_UNITS = Object.fromEntries(Object.entries(RAW_ITEMS).map(([k, v]) => [k, v.unit]));
const RAW_GROUPS = Object.fromEntries(Object.entries(RAW_ITEMS).map(([k, v]) => [k, v.group]));
/* 예전 표기 'Yuan/mt' → 'CNY/t' (같은 뜻) */
const normUnit = u => (u === 'Yuan/mt' ? 'CNY/t' : u);

/* 환율 보충 — 가장 이른 CNY 가격 날짜(7일 여유)부터 오늘까지 비어 있는 구간만 받아 h.fx에 병합.
   1순위 frankfurter(ECB, 기간 조회), 실패 시 open.er-api(오늘 값 하나). */
async function ensureFx(h) {
  if (!h.fx) h.fx = {};
  const cnyDates = Object.entries(h.items)
    .filter(([k]) => normUnit(h.units[k] || RAW_UNITS[k] || '').startsWith('CNY'))
    .flatMap(([, v]) => Object.keys(v)).sort();
  if (!cnyDates.length) return { skipped: 'no CNY prices' };
  const today = new Date().toISOString().slice(0, 10);
  const back7 = d => new Date(Date.parse(d + 'T00:00:00Z') - 7 * 86400000).toISOString().slice(0, 10);
  const have = Object.keys(h.fx).sort();
  const from = have.length && have[0] <= back7(cnyDates[0]) ? have[have.length - 1] : back7(cnyDates[0]);
  try {
    const r = await fetch(`https://api.frankfurter.dev/v1/${from}..${today}?from=CNY&to=USD`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    let n = 0;
    for (const [d, v] of Object.entries(j.rates || {})) if (v && Number.isFinite(v.USD)) { h.fx[d] = v.USD; n++; }
    return { source: 'frankfurter(ECB)', from, added: n };
  } catch (e) {
    try {
      const r = await fetch('https://open.er-api.com/v6/latest/CNY');
      const j = await r.json();
      const usd = j && j.rates && j.rates.USD;
      if (!Number.isFinite(usd)) throw new Error('no USD rate');
      const d = new Date((j.time_last_update_unix || Date.now() / 1000) * 1000).toISOString().slice(0, 10);
      if (h.fx[d] === undefined) h.fx[d] = usd;
      return { source: 'open.er-api (fallback)', date: d, primaryError: e.message };
    } catch (e2) { return { error: e.message + ' / ' + e2.message }; }
  }
}

/* USD 값 다시 계산 — 원본(items)과 환율(fx)에서 매번 새로 만든다 (저장된 usd에 의존하지 않음) */
function rebuildUsd(h) {
  const fxDates = Object.keys(h.fx || {}).sort();
  const rateOn = d => {                                      /* d 당일 또는 직전 영업일 환율 (7일 이내) */
    let lo = 0, hi = fxDates.length - 1, hit = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (fxDates[m] <= d) { hit = m; lo = m + 1; } else hi = m - 1; }
    if (hit < 0) return null;
    const gap = (Date.parse(d) - Date.parse(fxDates[hit])) / 86400000;
    return gap <= 7 ? h.fx[fxDates[hit]] : null;
  };
  h.usd = {}; h.usdUnits = {};
  for (const [name, days] of Object.entries(h.items)) {
    const unit = normUnit(h.units[name] || RAW_UNITS[name] || '');
    const out = {};
    if (unit.startsWith('USD')) {
      Object.assign(out, days); h.usdUnits[name] = unit;
    } else if (unit.startsWith('CNY')) {
      for (const [d, p] of Object.entries(days)) { const r = rateOn(d); if (r) out[d] = Math.round(p * r * 100) / 100; }
      h.usdUnits[name] = unit.replace('CNY', 'USD');
    } else continue;
    h.usd[name] = out;
  }
}

function rawDateToIso(mmdd, now = new Date()) {
  const m = /^(\d{2})\/(\d{2})$/.exec(mmdd || "");
  if (!m) return null;
  const cn = new Date(now.getTime() + 8 * 3600000);           // UTC+8
  let y = cn.getUTCFullYear();
  const mk = (yy) => `${yy}-${m[1]}-${m[2]}`;
  /* 오늘보다 미래 날짜면 작년 데이터 (예: 1월 초에 받은 12/30) */
  if (mk(y) > cn.toISOString().slice(0, 10)) y -= 1;
  return mk(y);
}

/* strict=true(쓰기 경로): 읽기·파싱 실패 시 예외 → 기존 누적 데이터를 빈 값으로 덮어쓰지 않음
   키가 아예 없을 때(null)만 빈 구조로 시작 */
async function readRawHistory(env, strict = false) {
  const empty = () => ({ source: 'sunsirs', units: {}, items: {} });
  let raw;
  try { raw = await env.OQC.get(RAW_HISTORY_KEY); }
  catch (e) { if (strict) throw new Error('history read failed: ' + e.message); return empty(); }
  if (raw === null) return empty();
  let h;
  try { h = JSON.parse(raw); }
  catch (e) { if (strict) throw new Error('history parse failed — 덮어쓰기 중단'); return empty(); }
  if (!h || typeof h !== 'object' || !h.items) {
    if (strict) throw new Error('history 구조 이상 — 덮어쓰기 중단');
    return empty();
  }
  if (!h.units) h.units = {};
  return h;
}

async function mergeRawHistory(env, results) {
  const h = await readRawHistory(env, true);
  let added = 0, changed = 0;
  for (const k of Object.keys(h.units)) h.units[k] = normUnit(h.units[k]);
  for (const [name, res] of Object.entries(results || {})) {
    if (!res || !Array.isArray(res.rows)) continue;          // 수집 실패 품목은 건너뜀
    const item = h.items[name] || (h.items[name] = {});
    if (RAW_UNITS[name]) h.units[name] = RAW_UNITS[name];
    for (const r of res.rows) {
      const d = rawDateToIso(r.date);
      if (!d || !Number.isFinite(r.price) || r.price <= 0) continue;
      if (item[d] === undefined) added++;
      else if (item[d] !== r.price) changed++;
      item[d] = r.price;
    }
  }
  h.groups = { ...(h.groups || {}), ...RAW_GROUPS };
  /* 환율 보충과 USD 계산은 실패해도 원본 저장을 막지 않는다 */
  let fx;
  try { fx = await ensureFx(h); rebuildUsd(h); } catch (e) { fx = { error: e.message }; }
  h.updated = new Date().toISOString();
  await env.OQC.put(RAW_HISTORY_KEY, JSON.stringify(h));
  const days = Object.fromEntries(Object.entries(h.items).map(([k, v]) => [k, Object.keys(v).length]));
  return { added, changed, days, fx };
}

/* ── 원자재 외부 시계열 병합 (/raw-material-import) ─────────────────
   유안타증권 Chemical Weekly 엑셀(NB라텍스 월간, 부타디엔·AN·천연고무 주간 등)처럼
   Worker가 직접 받기 어려운 자료를 이 PC의 예약 작업이 읽어 보낸다.
   body: { source, items: { 이름: { unit:"USD/t", group, freq:"monthly"|"weekly", label,
                                     points:{ "YYYY-MM-DD": 가격 } } } }
   - USD 단위만 받는다 (환율 계산 없이 그대로 비교 가능)
   - SunSirs 일간 품목 이름과 겹치면 거부 (일간 원본을 섞지 않음)
   - 이미 있는 날짜는 덮어쓰지 않는다. 값이 다르면 conflicts로 알려만 준다.
   - 검사를 모두 통과한 뒤에만 저장한다. */
const IMPORT_NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;
async function importRawSeries(env, body) {
  if (!body || typeof body.items !== 'object' || !body.items) return { error: 'items required' };
  for (const [name, it] of Object.entries(body.items)) {
    if (!IMPORT_NAME_RE.test(name)) return { error: 'bad item name: ' + name };
    if (RAW_ITEMS[name]) return { error: name + ' is a daily SunSirs item — not importable' };
    if (!it || !/^USD\//.test(it.unit || '')) return { error: name + ': unit must be USD/...' };
    if (!it.points || typeof it.points !== 'object') return { error: name + ': points required' };
  }
  const h = await readRawHistory(env, true);
  h.freqs = h.freqs || {}; h.sources = h.sources || {}; h.labels = h.labels || {}; h.groups = h.groups || {};
  const report = {};
  for (const [name, it] of Object.entries(body.items)) {
    const item = h.items[name] || (h.items[name] = {});
    let added = 0, same = 0; const conflicts = [];
    for (const [d, p] of Object.entries(it.points)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || typeof p !== 'number' || !Number.isFinite(p) || p <= 0) continue;
      if (item[d] === undefined) { item[d] = p; added++; }
      else if (item[d] === p) same++;
      else conflicts.push(d);
    }
    h.units[name] = it.unit;
    if (it.group) h.groups[name] = String(it.group).slice(0, 20);
    if (it.freq) h.freqs[name] = String(it.freq).slice(0, 20);
    if (it.label) h.labels[name] = String(it.label).slice(0, 100);
    if (body.source) h.sources[name] = String(body.source).slice(0, 200);
    const ds = Object.keys(item).sort();
    report[name] = { added, same, conflicts: conflicts.length, conflictDates: conflicts.slice(0, 10),
                     days: ds.length, first: ds[0] || null, last: ds[ds.length - 1] || null };
  }
  try { rebuildUsd(h); } catch (_) {}
  h.updated = new Date().toISOString();
  await env.OQC.put(RAW_HISTORY_KEY, JSON.stringify(h));
  return { ok: true, items: report };
}

/* ── AIS 선박 위치 수집 (AISStream) ──────────────────────────────────
   WebSocket을 1~2분 열어 MMSI 필터로 받은 마지막 위치·정적 정보를 KV ais:latest 하나에 저장한다.
   값이 바뀐 때만 ais:latest를 쓰고, 실행 요약은 ais:stats에 따로 남긴다(측정용). HMM 수집과 완전히 분리.
   필드명 주의: PositionReport는 MetaData.Latitude, ShipStaticData는 MetaData.latitude. */
const AIS_VESSELS = [
  { mmsi: "636093094", imo: 9293820, name: "CONTI CRYSTAL" }   // 포트클랑 → 시드니 (항차 V.641S)
];
const AIS_URL = "https://stream.aisstream.io/v0/stream";
const AIS_PKL = { lat: 3.0, lon: 101.35 };   // 포트클랑 대략 좌표(거리 계산용)
const AIS_STATS_MAX = 400;                   // 15분 간격 약 4일치

function aisDistNm(lat, lon, to) {
  const R = 3440.065, r = Math.PI / 180;
  const dLat = (to.lat - lat) * r, dLon = (to.lon - lon) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat * r) * Math.cos(to.lat * r) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

async function aisText(data) {
  if (typeof data === "string") return data;
  if (data && typeof data.text === "function") return await data.text();
  return new TextDecoder().decode(data);
}

/* 저장된 선적(ais:plans)에서 추적할 선박 목록을 만든다(순수 함수).
   유효한 mmsi(9자리)별로 하나, 먼저 나온 값 우선. 유효한 mmsi 가 하나도 없으면 defaults 를 그대로 돌려준다(기존 동작). */
const AIS_MAX_VESSELS = 20;   // 최대 추적 선박 수(초과분은 무시)

function aisVesselsFromPlans(store, defaults) {
  const plans = (store && store.plans) || {};
  const seen = new Set();
  const vessels = [];
  for (const plan of Object.values(plans)) {
    const mmsi = plan && typeof plan === "object" ? String(plan.mmsi ?? "") : "";
    if (!/^\d{9}$/.test(mmsi) || seen.has(mmsi)) continue;
    seen.add(mmsi);
    const imoRaw = plan.imo;
    const v = { mmsi };
    if (imoRaw !== undefined && imoRaw !== null && String(imoRaw).trim() !== "" && Number.isFinite(Number(imoRaw))) v.imo = Number(imoRaw);
    v.name = String(plan.vessel ?? "").trim() || mmsi;
    vessels.push(v);
    if (vessels.length >= AIS_MAX_VESSELS) break;
  }
  return vessels.length ? vessels : (defaults || AIS_VESSELS);
}

async function pollAIS(env, secs = 90) {
  const t0 = Date.now();
  const stats = { at: stampNow(), secs, msgs: 0, pos: 0, stat: 0, ms: 0, error: null };
  const got = {};
  /* 저장된 선적(ais:plans)에서 추적 선박 목록을 만든다. 유효한 mmsi 가 없으면 기본값(AIS_VESSELS) 사용. */
  let vessels = AIS_VESSELS, vesselsDropped = 0;
  try {
    const pstore = await readJsonKV(env, "ais:plans", null) || { plans: {} };
    vessels = aisVesselsFromPlans(pstore, AIS_VESSELS);
    const mset = new Set();
    for (const p of Object.values(pstore.plans || {})) {
      const m = p && typeof p === "object" ? String(p.mmsi ?? "") : "";
      if (/^\d{9}$/.test(m)) mset.add(m);
    }
    vesselsDropped = Math.max(0, mset.size - vessels.length);
  } catch (_) {}
  stats.vessels = vessels.length;
  stats.vesselsDropped = vesselsDropped;
  let ws = null;

  if (!env.AISSTREAM_KEY) {
    stats.error = "AISSTREAM_KEY missing";
  } else {
    try {
      const resp = await fetch(AIS_URL, { headers: { Upgrade: "websocket" } });
      ws = resp.webSocket;
      if (!ws) throw new Error("websocket upgrade failed (status " + resp.status + ")");
      ws.accept();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, secs * 1000);
        const end = () => { clearTimeout(timer); resolve(); };
        ws.addEventListener("close", ev => { stats.closed = ev.code; end(); });
        ws.addEventListener("error", () => { stats.error = "websocket error"; end(); });
        ws.addEventListener("message", async ev => {
          try {
            const m = JSON.parse(await aisText(ev.data));
            if (m.error) { stats.error = String(m.error).slice(0, 120); return end(); }
            stats.msgs++;
            const md = m.MetaData || {};
            const mmsi = String(md.MMSI ?? "");
            if (!vessels.some(v => v.mmsi === mmsi)) return;
            const body = (m.Message || {})[m.MessageType] || {};
            const slot = got[mmsi] || (got[mmsi] = {});
            if (m.MessageType === "PositionReport") {
              stats.pos++;
              slot.pos = {
                lat: body.Latitude ?? md.Latitude ?? md.latitude,
                lon: body.Longitude ?? md.Longitude ?? md.longitude,
                sog: body.Sog, cog: body.Cog, heading: body.TrueHeading, nav: body.NavigationalStatus,
                at: md.time_utc || stampNow()
              };
            } else if (m.MessageType === "ShipStaticData") {
              stats.stat++;
              const e = body.Eta || null;
              slot.stat = {
                name: String(body.Name || md.ShipName || "").trim(),
                imo: body.ImoNumber,
                destination: String(body.Destination || "").trim(),
                eta: e ? { month: e.Month, day: e.Day, hour: e.Hour, minute: e.Minute } : null,
                draught: body.MaximumStaticDraught,
                at: md.time_utc || stampNow()
              };
            }
          } catch (_) { /* 깨진 메시지는 무시 */ }
        });
        ws.send(JSON.stringify({
          APIKey: env.AISSTREAM_KEY,
          BoundingBoxes: [[[-90, -180], [90, 180]]],
          FiltersShipMMSI: vessels.map(v => v.mmsi),
          FilterMessageTypes: ["PositionReport", "ShipStaticData"]
        }));
      });
    } catch (e) {
      stats.error = String(e.message || e).slice(0, 160);
    } finally {
      try { ws && ws.close(1000, "done"); } catch (_) {}
    }
  }

  /* 값이 바뀐 때만 ais:latest 저장 */
  try {
    if (Object.keys(got).length) {
      const prev = await readJsonKV(env, "ais:latest", null) || { vessels: {} };
      let changed = false;
      for (const [mmsi, g] of Object.entries(got)) {
        const meta = vessels.find(v => v.mmsi === mmsi);
        const cur = prev.vessels[mmsi] || { mmsi, imo: meta.imo, name: meta.name };
        if (g.pos && (!cur.pos || cur.pos.at !== g.pos.at)) {
          cur.pos = g.pos;
          cur.lastSeen = g.pos.at;
          if (typeof g.pos.lat === "number" && typeof g.pos.lon === "number") {
            cur.distPklNm = aisDistNm(g.pos.lat, g.pos.lon, AIS_PKL);
          }
          changed = true;
        }
        if (g.stat && JSON.stringify({ ...cur.stat, at: 0 }) !== JSON.stringify({ ...g.stat, at: 0 })) {
          cur.stat = g.stat; changed = true;
        }
        prev.vessels[mmsi] = cur;
      }
      if (changed) {
        prev.updated_at = stampNow();
        await env.OQC.put("ais:latest", JSON.stringify(prev));
      }
      stats.changed = changed;
    }
  } catch (e) {
    stats.error = stats.error || ("kv: " + String(e.message || e).slice(0, 120));
  }

  /* 측정용 실행 기록 (최근 AIS_STATS_MAX회) */
  stats.ms = Date.now() - t0;
  /* Traqo 연동(3차): 같은 크론 실행에서 선적 동기화를 마치고 같은 stats 기록에 요약을 남긴다.
     실행 기록(ais:stats) 저장 직전에 실행해 /ais-stats 의 마지막 기록에도 보이게 하고,
     어떤 예외가 나도 통계 기록·AIS 수집 결과 저장을 막지 않는다. ms 는 AIS 수집 시간만 재도록 위에서 계산됨. */
  try { stats.traqo = await syncTraqo(env); } catch (e) { stats.traqo = { error: "sync failed" }; }
  try {
    const s = await readJsonKV(env, "ais:stats", null) || { runs: [] };
    s.runs.push(stats);
    if (s.runs.length > AIS_STATS_MAX) s.runs = s.runs.slice(-AIS_STATS_MAX);
    await env.OQC.put("ais:stats", JSON.stringify(s));
  } catch (_) {}
  return stats;
}

/* ── 선사 일정 수동 입력 (KV ais:plans) ───────────────────────────────
   AIS에는 부킹·선사 일정이 없어서, 선사 사이트에서 확인한 계획 일정을 MBL별로 사람이 입력한다.
   plans[mbl] = { mbl, container, booking, vessel, voyage, imo, mmsi, pol, pod, etd, etb, eta, podTerminal, source, note, po, scheduleFrom, cntrQty, traqo, updated_at } */
const AIS_PLAN_FIELDS = ["container", "booking", "carrier", "vessel", "voyage", "imo", "mmsi", "pol", "pod", "etd", "etb", "eta", "planEtd", "planEta", "podTerminal", "source", "note"];

/* scheduleFrom 으로 연결된 선적의 일정을 따라온 선적에 채워 넣는다(순수 함수, 입력을 바꾸지 않는다).
   대상에 값이 있는 필드만 덮어쓰고, 대상이 사라졌거나 형식이 잘못된 참조(고아)는 조용히 무시한다. */
const AIS_INHERIT_FIELDS = ["etd", "etb", "eta", "podTerminal", "source"];

function resolvePlans(store) {
  const plans = (store && store.plans) || {};
  const out = { ...(store && typeof store === "object" ? store : {}), plans: {} };
  for (const [mbl, plan] of Object.entries(plans)) {
    out.plans[mbl] = (plan && typeof plan === "object") ? { ...plan } : plan;
  }
  for (const cur of Object.values(out.plans)) {
    if (!cur || typeof cur !== "object") continue;   // 형식이 잘못된 항목은 무시
    const sf = cur.scheduleFrom;
    if (typeof sf !== "string" || !sf) continue;
    const target = plans[sf];
    if (!target || typeof target !== "object") continue;
    cur.scheduleInherited = true;
    cur.scheduleFromBooking = target.booking || sf;
    for (const f of AIS_INHERIT_FIELDS) {
      if (target[f]) cur[f] = target[f];
    }
  }
  return out;
}

function parsePoInput(raw) {
  /* po 입력 규칙(saveAisPlan/addAisPlan 공유): 문자열 배열 또는 줄바꿈/쉼표 문자열 → 항목 trim·대문자화·
     중복 제거·최대 20개. 형식 오류나 21개 초과면 { error }, 정상이면 { po: ["AU-…"] }. */
  const items = Array.isArray(raw) ? raw.map(x => String(x ?? "")) : String(raw ?? "").split(/[\r\n,]+/);
  const pos = [];
  for (const item of items) {
    const p = item.trim().toUpperCase();
    if (!p) continue;
    if (!/^(AU-\d{6,12}|KR-\d{3}-\d{4}-\d{3})$/.test(p)) return { error: "po must look like AU-1924661260 or KR-859-1650-798 (bad: " + p + ")" };
    if (!pos.includes(p)) pos.push(p);
  }
  if (pos.length > 20) return { error: "po must be 20 items or fewer (got: " + pos.length + ")" };
  return { po: pos };
}

async function saveAisPlan(env, body) {
  const mbl = String(body && body.mbl || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{6,24}$/.test(mbl)) return { error: "mbl required (6-24 letters/digits)" };
  const store = await readJsonKV(env, "ais:plans", null) || { plans: {} };
  if (body.delete === true) {
    /* 삭제 보호: 다른 선적이 이 선적의 일정을 따라오면 삭제하지 않는다 */
    const followers = Object.keys(store.plans || {})
      .filter(k => k !== mbl && store.plans[k] && store.plans[k].scheduleFrom === mbl).sort();
    if (followers.length) return { error: "followed by: " + followers.join(", ") };
    const had = !!store.plans[mbl];
    delete store.plans[mbl];
    await env.OQC.put("ais:plans", JSON.stringify(store));
    return { ok: true, deleted: had, mbl };
  }
  const isNew = !store.plans[mbl];
  const cur = store.plans[mbl] || { mbl };
  for (const f of AIS_PLAN_FIELDS) {
    if (body[f] === undefined) continue;
    const v = String(body[f] ?? "").trim().slice(0, 120);
    if ((f === "etd" || f === "eta" || f === "etb" || f === "planEtd" || f === "planEta") && v && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(v)) return { error: f + " must be YYYY-MM-DD or YYYY-MM-DDTHH:MM" };
    if ((f === "imo" || f === "mmsi") && v && !/^\d{7,9}$/.test(v)) return { error: f + " must be digits" };
    if (f === "booking") {
      const b = v.toUpperCase();
      /* 선사마다 형식이 달라(ANL CDB0585621, Sinokor SNKO1602…, KMTC MY00702506, Hapag 32605378) 글자·숫자만 본다 */
      if (b && !/^[A-Z0-9]{6,24}$/.test(b)) return { error: "booking must be 6-24 letters/digits (e.g. CDB0585621)" };
      cur[f] = b;
      continue;
    }
    cur[f] = v;
  }
  /* po: 규칙은 parsePoInput(saveAisPlan/addAisPlan 공유). 빈 배열/빈 문자열을 보내면 PO 를 비운다. */
  if (body.po !== undefined) {
    const pr = parsePoInput(body.po);
    if (pr.error) return pr;
    cur.po = pr.po;
  }
  /* cntrQty: 컨테이너 대수. 숫자 또는 숫자 문자열, 1~99 의 정수로 저장(저장 형태는 숫자).
     빈 문자열/null 을 보내면 값을 지우고, 미전송(undefined)이면 기존 값 유지. po/scheduleFrom 처럼 별도 블록으로 처리. */
  if (body.cntrQty !== undefined) {
    if (body.cntrQty === null || body.cntrQty === "") {
      delete cur.cntrQty;
    } else {
      const n = (typeof body.cntrQty === "number" || typeof body.cntrQty === "string") ? Number(body.cntrQty) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 99) return { error: "cntrQty must be a whole number from 1 to 99" };
      cur.cntrQty = n;
    }
  }
  /* arrived: 이미 도착한 해외 선적(도착 완료 표로 간다). coa: 원본을 여는 COA 시트 이름 목록. */
  if (body.arrived !== undefined) cur.arrived = body.arrived === true;
  if (body.coa !== undefined) {
    const sheets = (Array.isArray(body.coa) ? body.coa : String(body.coa ?? "").split(","))
      .map(x => String(x ?? "").trim()).filter(Boolean);
    if (sheets.length > 20 || sheets.some(x => !/^[A-Za-z0-9_\-]{3,80}$/.test(x))) return { error: "coa must be sheet names" };
    cur.coa = sheets;
  }
  /* traqo: Traqo 연동 opt-in 스위치(선적별, 기본 꺼짐). 3차 지시서.
     true/false, 문자열 "true"/"false"/"1"/"0"/"yes"/"no" 를 받아 boolean 으로 저장한다.
     빈 문자열/null 은 false. 그 외 값은 오류. 미전송(undefined)이면 기존 값 유지. */
  if (body.traqo !== undefined) {
    const v = body.traqo;
    const s = typeof v === "string" ? v.trim().toLowerCase() : null;
    if (v === true || s === "true" || s === "1" || s === "yes") cur.traqo = true;
    else if (v === false || v === null || v === "" || s === "false" || s === "0" || s === "no") cur.traqo = false;
    else return { error: "traqo must be true or false" };
  }
  /* scheduleFrom: 이 선적의 일정을 다른 선적에서 따라온다. 빈 문자열이면 해제. 한 단계만 허용. */
  if (body.scheduleFrom !== undefined) {
    const sf = String(body.scheduleFrom ?? "").trim().toUpperCase();
    if (sf) {
      if (sf === mbl) return { error: "scheduleFrom cannot point to itself" };
      const target = (store.plans || {})[sf];
      if (!target) return { error: "scheduleFrom target not found: " + sf };
      if (target.scheduleFrom) return { error: "scheduleFrom target already follows another shipment" };
      const followedBy = Object.keys(store.plans || {})
        .filter(k => k !== mbl && store.plans[k] && store.plans[k].scheduleFrom === mbl);
      if (followedBy.length) return { error: "this shipment is followed by others" };
    }
    cur.scheduleFrom = sf;
  }
  /* booking 자동 채움: 신규 생성 시 한해, mbl 이 ANNU+부킹 형태(예: ANNUCDB0585621)면 뒤쪽을 booking 으로 채운다 */
  if (isNew && !cur.booking && /^ANNU[A-Z]{3}\d{7}$/.test(mbl)) cur.booking = mbl.slice(4);
  cur.updated_at = stampNow();
  store.plans[mbl] = cur;
  await env.OQC.put("ais:plans", JSON.stringify(store));
  return { ok: true, plan: cur };
}

/* ── Traqo 연동 (컨테이너 추적 무료 API, 호주 선적 전용, 3차 지시서) ──
   traqo:true 로 opt-in 한 선적만 조회한다(새 선적 1건 조회마다 월 무료 슬롯 1개 소모).
   일정·컨테이너·이벤트·선박 위치를 정규화 형태로 KV ais:traqo 에 저장한다.
   조회가 실패해도 마지막 성공 데이터는 남기고 오류 정보만 덮어쓴다. */
const TRAQO_URL = "https://traqocontainer.com/api/v1";
const TRAQO_HRS_OK = 12;        // 조회 성공 후 재조회 간격(시간)
const TRAQO_HRS_ERR = 6;        // 오류 후 재조회 간격(402/404/기타 구분 아래 함수)
const TRAQO_HRS_LATE = 24;      // 402(무료 슬롯 초과)/404 후 재조회 간격
const TRAQO_POS_MINS = 30;      // 선박 위치 재조회 최소 간격(분)
const TRAQO_POS_MAX_CALLS = 20; // 한 번 실행에서 선박 위치 조회 최대 횟수
const TRAQO_TIMEOUT_MS = 15000; // 모든 Traqo fetch 의 시간제한(AbortController)

/* 재조회 시각: 성공 → +12시간, 402/404 → +24시간, 그 외(429 포함) → +6시간 */
function traqoNextDue(nowMs, status) {
  const hrs = status === "ok" ? TRAQO_HRS_OK : (status === 402 || status === 404 ? TRAQO_HRS_LATE : TRAQO_HRS_ERR);
  return new Date(nowMs + hrs * 3600000).toISOString();
}

/* API 날짜 문자열("YYYY-MM-DD HH:MM:SS", UTC; 날짜만 있는 형태도 허용) → ISO UTC 문자열("2026-10-12T05:00:00Z").
   이미 ISO 형태여도 같은 경로로 정규화한다. 해석이 불가한 값은 null. */
function traqoIso(v) {
  const s = String(v ?? "").trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/.exec(s);
  if (!m) return null;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
  if (isNaN(dt.getTime())) return null;
  /* 넘친 날짜(2월 30일 등)는 원래 값으로 되돌아오는지 확인해 거부 */
  if (dt.getUTCFullYear() !== +m[1] || dt.getUTCMonth() !== +m[2] - 1 || dt.getUTCDate() !== +m[3]) return null;
  return dt.toISOString().replace(".000Z", "Z");
}

function traqoMs(v) {   // ISO 문자열 → epoch ms, 해석 불가면 null
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? t : null;
}

/* 문자열 정리: trim 후 빈 값이면 null, 아니면 그 문자열 */
function traqoText(v) {
  const s = String(v ?? "").trim();
  return s ? s : null;
}

function traqoInt(v) {   // 정수(숫자 또는 숫자 문자열) → Number, 아니면 null
  const n = typeof v === "number" ? v : (String(v ?? "").trim() === "" ? NaN : Number(v));
  return Number.isInteger(n) ? n : null;
}

function traqoNum(v) {   // 숫자(숫자 또는 숫자 문자열) → Number, 아니면 null
  const n = typeof v === "number" ? v : (String(v ?? "").trim() === "" ? NaN : Number(v));
  return Number.isFinite(n) ? n : null;
}

/* Normalized 의 기본 모양(값 없음). 키 순서는 UI 계약과 같다. */
function blankTraqo() {
  return {
    enabled: true, status: "ok", error: null, syncedAt: null, nextDueAt: null, reference: null,
    etdUtc: null, atdUtc: null, etaUtc: null, ataUtc: null, cntrQty: null,
    containers: [], vessel: null, events: []
  };
}

/* Traqo 원본 BL 응답의 data 부분을 UI 계약 형태(Normalized)로 바꾼다(순수 함수, 원본을 바꾸지 않는다).
   - etdUtc/atdUtc: voyage_plan_table 의 leg:"pol" 항목에서. 항목에 값이 있는 필드를 각각 채운다
     (정상 데이터에서 is_actual=1 이면 atd 가, 아니면 etd 가 들어 있으므로 "값이 있을 때 채움"이 규칙과 같다).
   - etaUtc/ataUtc: leg:"pod" 항목에서 채우고, pod 항목에 없는 eta/ata 는 최상위 eta/ata 로 대체.
   - events: events_table 을 날짜 오름차순으로. event_type "EQUIPMENT" → equipment, 그 외 transport.
   - 형식이 이상한 항목/필드는 null 또는 빈 배열로 두고, 없는 것은 만들지 않는다. */
function normalizeTraqo(data) {
  const d = data && typeof data === "object" ? data : {};
  const rec = blankTraqo();
  const ref = traqoText(d.reference_number);
  if (ref) rec.reference = ref;
  const nq = d.number_of_containers;
  const nqInt = typeof nq === "number" ? (Number.isInteger(nq) && nq >= 0 ? nq : null) : traqoInt(nq);
  if (nqInt !== null && nqInt >= 0) rec.cntrQty = nqInt;
  rec.containers = (Array.isArray(d.containers_table) ? d.containers_table : [])
    .filter(c => c && typeof c === "object" && traqoText(c.container_number))
    .map(c => ({ number: traqoText(c.container_number), type: traqoText(c.size_type) }));
  const vt = (Array.isArray(d.vessels_table) ? d.vessels_table : []).filter(v => v && typeof v === "object");
  const vsel = vt.find(v => v.is_current) || vt.find(v => traqoText(v.vessel)) || null;
  if (vsel) rec.vessel = { name: traqoText(vsel.vessel), imo: traqoInt(vsel.imo), mmsi: traqoText(vsel.mmsi) };
  const legs = (Array.isArray(d.voyage_plan_table) ? d.voyage_plan_table : []).filter(l => l && typeof l === "object");
  const pol = legs.find(l => String(l.leg ?? "").trim().toUpperCase() === "POL");
  const pod = legs.find(l => String(l.leg ?? "").trim().toUpperCase() === "POD");
  if (pol) { rec.etdUtc = traqoIso(pol.etd); rec.atdUtc = traqoIso(pol.atd); }
  if (pod) { rec.etaUtc = traqoIso(pod.eta); rec.ataUtc = traqoIso(pod.ata); }
  if (!rec.etaUtc) rec.etaUtc = traqoIso(d.eta);
  if (!rec.ataUtc) rec.ataUtc = traqoIso(d.ata);
  rec.events = (Array.isArray(d.events_table) ? d.events_table : [])
    .filter(e => e && typeof e === "object")
    .map(e => ({
      kind: String(e.event_type ?? "").trim().toUpperCase() === "EQUIPMENT" ? "equipment" : "transport",
      code: traqoText(e.event_code),
      description: traqoText(e.description),
      date: traqoIso(e.date),
      isActual: !!(e.is_actual ?? false),
      locode: traqoText(e.locode),
      location: traqoText(e.location),
      container: traqoText(e.container_number)
    }))
    .sort((a, b) => {
      /* 날짜 오름차순. 날짜가 없거나 해석 불가한 항목은 맨 뒤로. */
      const ta = a.date === null ? Infinity : Date.parse(a.date);
      const tb = b.date === null ? Infinity : Date.parse(b.date);
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
  return rec;
}

/* Go 스타일 저장 문자열("YYYY-MM-DD HH:MM:SS[.나머지] +0000 UTC") → epoch ms, 해석 불가면 null */
function goAtMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))? ([+-]\d{2}):?(\d{2})? UTC$/.exec(String(s ?? ""));
  if (!m) return null;
  const frac = m[7] ? Math.round(Number("0." + m[7]) * 1000) : 0;
  const off = (m[8][0] === "-" ? -1 : 1) * ((+m[8].slice(1)) * 3600000 + Number(m[9] || "0") * 60000);
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], frac) - off;
  return Number.isFinite(t) ? t : null;
}

/* ISO UTC 문자열 → 저장된 pos.at 와 같은 형식의 문자열("YYYY-MM-DD HH:MM:SS +0000 UTC").
   Go 의 표기와 같게 밀리초는 0 이 아니면 뒤의 0 을 잘라 표기한다. 해석 불가면 null. */
function isoToGoAt(iso) {
  const t = traqoMs(iso);
  if (t === null) return null;
  const d = new Date(t);
  const z = n => String(n).padStart(2, "0");
  let out = d.getUTCFullYear() + "-" + z(d.getUTCMonth() + 1) + "-" + z(d.getUTCDate()) + " " +
    z(d.getUTCHours()) + ":" + z(d.getUTCMinutes()) + ":" + z(d.getUTCSeconds());
  if (d.getUTCMilliseconds()) out += "." + String(d.getUTCMilliseconds()).replace(/0+$/, "");
  return out + " +0000 UTC";
}

/* /ais 응답용: 저장된 ais:latest 와 Traqo 선박 위치를 합친 새 객체를 돌려준다(입력은 바꾸지 않는다).
   - Traqo 위치가 더 최근이면 그 선박의 pos 를 같은 형식으로 변환해 채우고 source:"traqo"
     (timestamp ISO → at 문자열, speed→sog, course_over_ground→cog, true_heading→heading).
   - AIS 값이 더 최근이거나 같으면 저장된 pos 를 그대로 두고 source:"aisstream" 만 응답용 복사본에 붙인다.
   - latest 에 없는 선박은 Traqo 위치만으로 새 항목을 만들고, latest 가 없으면 { vessels, updated_at } 형태로 만든다.
   - Traqo 위치가 유효하지 않거나(lat/lon 숫자 아님, at 해석 불가) 하나도 없으면 저장값을 그대로 내려준다.
     저장된 ais:latest 를 바꾸지 않는다. */
function mergeVesselPositions(latest, traqoVessels) {
  const tv = (traqoVessels && typeof traqoVessels === "object") ? traqoVessels : {};
  const src = (latest && typeof latest === "object") ? latest : null;
  const srcV = (src && src.vessels && typeof src.vessels === "object") ? src.vessels : {};
  const outV = {};
  const mmsiSet = new Set(Object.keys(srcV).concat(Object.keys(tv)));
  for (const mmsi of mmsiSet) {
    const l = (srcV[mmsi] && typeof srcV[mmsi] === "object") ? srcV[mmsi] : null;
    const t = (tv[mmsi] && typeof tv[mmsi] === "object") ? tv[mmsi] : null;
    const tGoAt = t ? isoToGoAt(t.at) : null;
    const tValid = !!(t && typeof t.lat === "number" && typeof t.lon === "number" && tGoAt);
    if (!l && !tValid) continue;   // 어느 쪽 자료도 없는 mmsi 는 만들지 않는다
    if (!tValid) {
      /* AIS 값만 있음: 응답용 복사본에 source:"aisstream" 을 붙인다 */
      const keep = Object.assign({}, l);
      if (keep.pos && typeof keep.pos === "object") keep.pos = Object.assign({}, keep.pos, { source: "aisstream" });
      outV[mmsi] = keep;
      continue;
    }
    const curPos = l && l.pos && typeof l.pos === "object" ? l.pos : null;
    const curMs = curPos ? goAtMs(curPos.at) : null;
    /* Traqo 가 더 최근일 때만 바꾼다(같으면 AIS 유지) */
    if (!curMs || (traqoMs(t.at) !== null && traqoMs(t.at) > curMs)) {
      const pos = { lat: t.lat, lon: t.lon, sog: t.sog, cog: t.cog, heading: t.heading, nav: t.nav, at: tGoAt, source: "traqo" };
      const entry = Object.assign({}, l || { mmsi });
      entry.mmsi = mmsi;
      entry.pos = pos;
      entry.lastSeen = pos.at;
      entry.distPklNm = aisDistNm(pos.lat, pos.lon, AIS_PKL);
      outV[mmsi] = entry;
    } else {
      const entry = Object.assign({}, l);
      if (curPos) entry.pos = Object.assign({}, curPos, { source: "aisstream" });
      outV[mmsi] = entry;
    }
  }
  if (!src && !Object.keys(outV).length) return null;   // 변화 없음
  const out = Object.assign({}, src || {});
  out.vessels = outV;
  if (!src) out.updated_at = stampNow();   // latest 가 없어 새로 만든 snapshot 의 시각
  return out;
}

/* BL 조회 응답 상태 → 짧은 영문 오류 문구(null 이면 성공) */
function traqoErrorOf(status, body) {
  if (status === 402) return "shipment limit reached";
  if (status === 404) return "not found";
  if (status === 429) return "rate limited";
  if (status >= 200 && status < 300) {
    /* 200 인데 본문/ data 가 비어 있으면 성공으로 볼 수 없다 */
    return body && typeof body === "object" && body.data && typeof body.data === "object" ? null : "not found";
  }
  return "HTTP " + status;
}

/* Traqo fetch: 15초 시간제한(AbortController). 키는 Authorization 헤더로만 보낸다(URL 에 넣지 않음).
   성공 여부와 관계없이 { status, body } 를 돌려준다( JSON 해석 실패 시 body null). */
async function traqoFetchJson(url, key) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TRAQO_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { headers: { Authorization: "Bearer " + key }, signal: ac.signal });
    let body = null;
    try { body = await resp.json(); } catch (_) {}
    return { status: resp.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/* Traqo 동기화(pollAIS 끝, POST /traqo-sync 에서 호출).
   ais:plans 중 traqo === true 이고 부킹 번호를 알 수 있는 선적을 조회해서 ais:traqo 에 저장한다.
   - 부킹 번호: plan.booking 이 우선, 없으면 mbl 이 ANNU+영문3+숫자7 형태일 때 뒤쪽 10자.
   - 갱신 주기: nextDueAt 이 지났을 때만 조회(처음이면 즉시). opts.force = true 이면 주기를 무시한다
     (단, 마지막 조회가 429 로 끝난 상태면 다시 때리지 않는다).
   - 선박 위치: 유효 imo(7자리)+mmsi(9자리) 쌍 별로 30분 이상 지나면 /vessel/track 조회.
     한 번 실행에 최대 20회, 429 를 받으면 즉시 중단.
   - 요약: { checked, synced, errors, positions } — 숫자만. 부킹 번호·MMSI·키는 담지 않는다. */
async function syncTraqo(env, opts) {
  if (!env || !env.TRAQO_API_KEY) return { skipped: "no key" };
  const force = !!(opts && opts.force);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const planStore = (await readJsonKV(env, "ais:plans", null)) || { plans: {} };
  const prev = (await readJsonKV(env, "ais:traqo", null)) || {};
  const prevShip = (prev && typeof prev === "object" && prev.shipments && typeof prev.shipments === "object") ? prev.shipments : {};
  const prevPos = (prev && typeof prev === "object" && prev.vessels && typeof prev.vessels === "object") ? prev.vessels : {};
  const shipments = Object.assign({}, prevShip);
  const vessels = Object.assign({}, prevPos);
  const sum = { checked: 0, synced: 0, errors: 0, positions: 0 };

  const bookingOf = plan => {
    const b = traqoText(plan && plan.booking);
    if (b) return b;
    const mb = String((plan && plan.mbl) ?? "").trim().toUpperCase();
    return /^ANNU[A-Z]{3}\d{7}$/.test(mb) ? mb.slice(4) : null;
  };

  /* 위치 조회 후보(고유 mmsi 쌍): 선적 자체의 imo/mmsi 먼저, 이번에 조회한 BL 의 vessels_table 이 다음 */
  const posPairs = [];
  const posSeen = new Set();
  const addPair = (imo, mmsi) => {
    const i = String(imo ?? "").trim(), m = String(mmsi ?? "").trim();
    if (!/^\d{7}$/.test(i) || !/^\d{9}$/.test(m) || posSeen.has(m)) return;
    posSeen.add(m);
    posPairs.push([i, m]);
  };

  const targets = [];
  for (const [key, plan] of Object.entries(planStore.plans || {})) {
    if (!plan || plan.traqo !== true) continue;
    const bkg = bookingOf(plan);
    if (!bkg) continue;
    targets.push({ key, plan, bkg });
    addPair(plan.imo, plan.mmsi);
  }

  let stopAll = false;   // 429 를 받으면 즉시 중단(남은 선적·위치 조회 모두 스킵)

  /* 1단계: 선적(부킹) 조회 */
  for (const t of targets) {
    if (stopAll) break;
    const prevRec = (prevShip[t.key] && typeof prevShip[t.key] === "object") ? prevShip[t.key] : null;
    const nextDueMs = prevRec && prevRec.nextDueAt ? traqoMs(prevRec.nextDueAt) : null;
    /* 429 로 끝난 상태에서 유효기간이 남아 있으면 force 로도 다시 조회하지 않는다 */
    const pending429 = !!(prevRec && prevRec.status === "error" && prevRec.error === "rate limited" &&
      nextDueMs !== null && nextDueMs > nowMs);
    if (pending429) continue;
    /* 갱신 주기: nextDueAt 이 지났거나 처음일 때만(force 이면 무시) */
    if (!force && nextDueMs !== null && nextDueMs > nowMs) continue;
    sum.checked++;
    let res = null, status = 0, err = null;
    try {
      res = await traqoFetchJson(TRAQO_URL + "/bl/" + encodeURIComponent(t.bkg) +
        (String((t.plan.carrier ?? "")).trim().toUpperCase() === "ANL" ? "?sealine=ANNU" : ""), env.TRAQO_API_KEY);
      status = res.status;
      err = status === 429 ? "rate limited" : traqoErrorOf(status, res.body);
    } catch (_) {
      err = "network error";   // 시간초단(abort)·네트워크 오류 포함
    }
    if (!err) {
      const rec = normalizeTraqo(res.body.data);
      rec.syncedAt = nowIso;
      rec.nextDueAt = traqoNextDue(nowMs, "ok");
      shipments[t.key] = rec;
      sum.synced++;
      const vt = Array.isArray(res.body.data.vessels_table) ? res.body.data.vessels_table : [];
      for (const v of vt) if (v && typeof v === "object") addPair(v.imo, v.mmsi);
    } else {
      /* 마지막 성공 데이터는 남기고(이전 레코드 유지) 오류 정보만 덮어쓴다 */
      const rec = Object.assign({}, blankTraqo(), prevShip[t.key] || null, {
        status: "error", error: err, syncedAt: nowIso, nextDueAt: traqoNextDue(nowMs, status)
      });
      shipments[t.key] = rec;
      sum.errors++;
    }
    if (status === 429) stopAll = true;
  }

  /* 2단계: 선박 위치(선적 조회 → 위치 조회 순서). 유효한 쌍만, 30분 간격, 최대 20회. */
  let posCalls = 0;
  for (const [imo, mmsi] of posPairs) {
    if (stopAll || posCalls >= TRAQO_POS_MAX_CALLS) break;
    const prevP = (vessels[mmsi] && typeof vessels[mmsi] === "object") ? vessels[mmsi] : null;
    const fetchedAtMs = prevP && prevP.fetchedAt ? traqoMs(prevP.fetchedAt) : null;
    /* 마지막 조회가 30분 이상 지났을 때만 */
    if (fetchedAtMs !== null && nowMs - fetchedAtMs < TRAQO_POS_MINS * 60000) continue;
    posCalls++;
    try {
      const res = await traqoFetchJson(TRAQO_URL + "/vessel/track?imo=" + imo + "&mmsi=" + mmsi, env.TRAQO_API_KEY);
      if (res.status === 429) { stopAll = true; break; }
      const d2 = res.body && typeof res.body === "object" ? res.body.data : null;
      if (res.status >= 200 && res.status < 300 && d2 && typeof d2 === "object") {
        vessels[mmsi] = {
          lat: traqoNum(d2.lat), lon: traqoNum(d2.lon),
          sog: traqoNum(d2.speed), cog: traqoNum(d2.course_over_ground),
          heading: traqoNum(d2.true_heading), nav: traqoNum(d2.navigation_status),
          at: traqoText(d2.timestamp), destination: traqoText(d2.destination_port), fetchedAt: nowIso
        };
        sum.positions++;
      }
    } catch (_) {
      /* 위치 조회 실패는 이전 위치를 그대로 두고 넘어간다 */
    }
  }

  /* 값이 바뀐 때만 저장(updated_at 은 비교에서 제외). 대상·위치가 아예 없으면 굳이 쓰지 않는다. */
  const stripU = x => JSON.stringify(x && typeof x === "object" ? Object.assign({}, x, { updated_at: undefined }) : x);
  const next = { updated_at: nowIso, shipments, vessels };
  const emptyNext = !Object.keys(shipments).length && !Object.keys(vessels).length;
  const emptyPrev = !Object.keys(prevShip).length && !Object.keys(prevPos).length;
  if (!(emptyNext && emptyPrev) && stripU(prev) !== stripU(next)) await env.OQC.put("ais:traqo", JSON.stringify(next));
  return sum;
}

/* ── 부킹 번호만으로 새 선적 만들기 (5차 지시서) ─────────────────────
   모드 1: 부킹 하나만 받아 Traqo BL 조회 1회(무료 슬롯 1개 소모, confirm 필수)로 plan 을 만든다.
   모드 2: followFrom 키의 기존 선적을 복사해 같은 배의 둘째 PO 선적을 만든다(Traqo 조회 없음). */

/* voyage_plan_table/이벤트에서 voyage 문자열 중 처음 나온 값을 찾는다(순수 함수, 없으면 "") */
function firstVoyageOf(data) {
  const lists = [];
  if (data && Array.isArray(data.voyage_plan_table)) lists.push(data.voyage_plan_table);
  if (data && Array.isArray(data.events_table)) lists.push(data.events_table);
  for (const list of lists) {
    for (const item of list) {
      const v = item && typeof item === "object" ? String(item.voyage ?? "").trim() : "";
      if (v) return v;
    }
  }
  return "";
}

/* ISO UTC → 고정 UTC 오프셋(분)의 YYYY-MM-DDTHH:MM. 해석 불가면 "". (포트클랑 UTC+8 고정용) */
function utcToOffsetStamp(iso, offsetMinutes) {
  const t = traqoMs(iso);
  if (t === null) return "";
  const d = new Date(t + offsetMinutes * 60000);
  const z = n => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + z(d.getUTCMonth() + 1) + "-" + z(d.getUTCDate()) +
    "T" + z(d.getUTCHours()) + ":" + z(d.getUTCMinutes());
}

/* ISO UTC → 지정 IANA 타임존(DST 반영)의 YYYY-MM-DDTHH:MM. 해석 불가면 "". (시드니 AEST/AEDT용) */
function utcToZoneStamp(iso, timeZone) {
  const t = traqoMs(iso);
  if (t === null) return "";
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const p = {};
  for (const { type, value } of f.formatToParts(new Date(t))) p[type] = value;
  return p.year + "-" + p.month + "-" + p.day + "T" + p.hour + ":" + p.minute;
}

/* voyage_plan_table 에서 leg:"pol"/"pod" 항목을 찾는다(순수 함수, 없으면 null) */
function traqoLeg(data, leg) {
  const legs = Array.isArray(data && data.voyage_plan_table) ? data.voyage_plan_table : [];
  return legs.find(l => l && typeof l === "object" && String(l.leg ?? "").trim().toUpperCase() === leg) || null;
}

/* 부킹 번호만으로 선적 만들기. 오류는 { error } 만 돌려주고(400 로 통일) 아무것도 저장하지 않는다.
   - 공통: booking 필수(^[A-Z]{3}\d{7}$), po 규칙(parsePoInput) 공유, 같은 키 선적이 있으면 오류(Traqo 호출 안 함).
   - 모드 1(followFrom 없음): confirm !== true 이면 "이 오류 안에서도" Traqo 를 부르지 않는다.
     조회 오류 순서: 402 → 404 → 429 → 그 외(정상 범위 밖) → 200 인데 data 없음.
     도착지가 시드니가 아니면 슬롯은 이미 소모됐지만 저장은 하지 않는다(다시 시도 가능).
   - 성공: plan(ais:plans)과 정규화 기록(ais:traqo.shipments[mbl], 위치 vessels 는 건드리지 않음)을 저장한다.
     plan 을 먼저 쓰고 traqo 저장이 실패하면 plan 을 지워서 남기지 않는다. */
async function addAisPlan(env, body) {
  const b = body && typeof body === "object" ? body : {};
  /* 공통 입력 검증 */
  const booking = String(b.booking ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}\d{7}$/.test(booking)) return { error: "booking must be 3 letters + 7 digits (e.g. CDB0585621)" };
  const mbl = "ANNU" + booking;
  let po = null;
  if (b.po !== undefined) {
    const pr = parsePoInput(b.po);
    if (pr.error) return pr;
    po = pr.po;
  }
  const store = await readJsonKV(env, "ais:plans", null) || { plans: {} };
  const plans = (store.plans && typeof store.plans === "object") ? store.plans : {};
  if (plans[mbl]) return { error: "shipment already exists: " + mbl };

  const followFrom = b.followFrom === undefined ? "" : String(b.followFrom ?? "").trim().toUpperCase();
  const target = followFrom ? plans[followFrom] : null;

  /* 모드 2: 같은 배 따라가기 — Traqo 를 절대 부르지 않는다(confirm 불필요) */
  if (followFrom) {
    if (!target || typeof target !== "object") return { error: "followFrom target not found: " + followFrom };
    if (target.scheduleFrom) return { error: "followFrom target already follows another shipment" };
    const cur = { mbl, booking, traqo: false };
    /* 일정은 resolvePlans 가 상속하지만 선박·항로 필드는 복사해서 표 필터(pod)와 선박 목록이 동작하게 한다 */
    for (const f of ["carrier", "vessel", "voyage", "imo", "mmsi", "pol", "pod", "etd", "eta", "etb"]) {
      if (target[f] !== undefined) cur[f] = target[f];
    }
    if (po !== null) cur.po = po;
    if (b.cntrQty !== undefined && b.cntrQty !== null && b.cntrQty !== "") {
      const n = (typeof b.cntrQty === "number" || typeof b.cntrQty === "string") ? Number(b.cntrQty) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 99) return { error: "cntrQty must be a whole number from 1 to 99" };
      cur.cntrQty = n;
    }
    cur.scheduleFrom = followFrom;
    cur.source = "follows " + followFrom;
    cur.updated_at = stampNow();
    store.plans[mbl] = cur;
    await env.OQC.put("ais:plans", JSON.stringify(store));
    return { ok: true, mbl, plan: Object.assign({}, cur) };
  }

  /* 모드 1: Traqo 로 만들기 */
  if (b.confirm !== true) return { error: "confirm required (uses 1 Traqo slot)" };
  if (!env || !env.TRAQO_API_KEY) return { error: "traqo key not configured" };
  let res = null;
  try {
    res = await traqoFetchJson(TRAQO_URL + "/bl/" + encodeURIComponent(booking) + "?sealine=ANNU", env.TRAQO_API_KEY);
  } catch (_) {
    return { error: "traqo unreachable" };   // 네트워크 오류·시간초과(abort) 포함
  }
  const status = res.status;
  const data = res.body && typeof res.body === "object" ? res.body.data : null;
  let err = null;
  if (status === 402) err = "traqo slot limit reached";
  else if (status === 404) err = "booking not found at Traqo";
  else if (status === 429) err = "traqo rate limited, try later";
  else if (!(status >= 200 && status < 300)) err = "traqo error (HTTP " + status + ")";
  else if (!data || typeof data !== "object") err = "booking not found at Traqo";
  if (err) return { error: err };

  /* 도착지 확인: pod 항목의 port/locode 에 SYDNEY 가 있거나 locode 가 AUSYD 면 시드니 */
  const podLeg = traqoLeg(data, "POD");
  if (!podLeg) return { error: "destination unknown" };
  const podPort = String(podLeg.port ?? "").trim();
  const podKeyP = podPort.toUpperCase();
  const podKeyL = String(podLeg.locode ?? "").trim().toUpperCase();
  if (!(podKeyP.includes("SYDNEY") || podKeyL.includes("SYDNEY") || podKeyL === "AUSYD")) {
    return { error: "destination is not Sydney (" + (podKeyP || podKeyL).slice(0, 40) + ")" };
  }

  const nowMsRaw = Date.parse(stampNow());
  const nowMs = Number.isFinite(nowMsRaw) ? nowMsRaw : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rec = normalizeTraqo(data);
  rec.syncedAt = nowIso;
  rec.nextDueAt = traqoNextDue(nowMs, "ok");
  rec.status = "ok";
  const polLeg = traqoLeg(data, "POL");
  const vs = rec.vessel && typeof rec.vessel === "object" ? rec.vessel : null;
  const cur = {
    mbl, booking,
    carrier: "ANL",
    vessel: vs && vs.name ? String(vs.name).toUpperCase() : "",
    voyage: firstVoyageOf(data),
    pol: polLeg && polLeg.port && String(polLeg.port).trim() ? String(polLeg.port).trim().toUpperCase() : "PORT KLANG",
    pod: podKeyP || "",
    etd: utcToOffsetStamp(rec.etdUtc ?? rec.atdUtc, 8 * 60),
    eta: utcToZoneStamp(rec.etaUtc ?? rec.ataUtc, "Australia/Sydney"),
    container: rec.containers.map(c => String(c.number ?? "")).join(", "),
    source: "traqo " + nowIso.slice(0, 10),
    traqo: true,
    updated_at: nowIso
  };
  if (vs && vs.imo !== null && /^\d{7}$/.test(String(vs.imo))) cur.imo = String(vs.imo);
  if (vs && vs.mmsi !== null && /^\d{9}$/.test(String(vs.mmsi))) cur.mmsi = String(vs.mmsi);
  if (Number.isInteger(rec.cntrQty) && rec.cntrQty >= 1 && rec.cntrQty <= 99) cur.cntrQty = rec.cntrQty;
  if (po !== null) cur.po = po;

  store.plans[mbl] = cur;
  const prev = await readJsonKV(env, "ais:traqo", null);
  const prevShip = (prev && typeof prev === "object" && prev.shipments && typeof prev.shipments === "object") ? prev.shipments : {};
  const prevVess = (prev && typeof prev === "object" && prev.vessels && typeof prev.vessels === "object") ? prev.vessels : {};
  const next = Object.assign({}, (prev && typeof prev === "object") ? prev : {}, {
    updated_at: nowIso,
    shipments: Object.assign({}, prevShip, { [mbl]: rec }),
    vessels: Object.assign({}, prevVess)   // 위치 정보는 이 함수에서 건드리지 않는다
  });
  try {
    await env.OQC.put("ais:plans", JSON.stringify(store));
    await env.OQC.put("ais:traqo", JSON.stringify(next));
  } catch (e) {
    /* plan 먼저 쓰고 traqo 저장이 실패하면 plan 도 지운다(남기지 않는다) */
    try { delete store.plans[mbl]; await env.OQC.put("ais:plans", JSON.stringify(store)); } catch (_) {}
    return { error: "tracking data save failed" };
  }
  return { ok: true, mbl, plan: Object.assign({}, cur), traqo: { events: rec.events.length, containers: rec.containers.length } };
}

/* /ais 응답용: Traqo 도착 예정(etaUtc)이 있으면 plan.eta 를 그 값(시드니 현지 YYYY-MM-DDTHH:MM)으로 바꾼다.
   저장값(ais:plans)은 바꾸지 않는다. 처음 등록할 때의 값은 etaPlan 으로 남긴다(값이 다를 때만).
   plan.traqo 는 자기 것이든 상속(inherited)이든 같은 etaUtc 필드를 쓴다. Traqo 가 없는 선적(수동 입력)은 그대로. */
function applyTraqoEta(plans) {
  for (const plan of Object.values(plans || {})) {
    if (!plan || typeof plan !== "object") continue;
    const tq = plan.traqo && typeof plan.traqo === "object" ? plan.traqo : null;
    const eta = tq ? utcToZoneStamp(tq.etaUtc, "Australia/Sydney") : "";
    if (!eta || eta === plan.eta) continue;
    plan.etaPlan = plan.eta ?? null;
    plan.eta = eta;
  }
  return plans;
}
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  /* ── 로그인·접근 차단 (2026-11-04) ── 열린 곳은 셋뿐: 로그인, 폰 tracker(자기 키), 공개 달력.
     나머지는 로그인 토큰이나 X-Refresh-Key 가 있어야 한다. 쓰기 경로의 X-Refresh-Key 검사는 그대로 남아 있다. */
  if (url.pathname === "/login" && req.method === "POST") return handleLogin(req, env);
  const openPath = (url.pathname === "/tracker" && req.method === "POST") ||
                   (url.pathname === "/public/calendar" && req.method === "GET");
  if (!openPath && !auth(req, env) && !(await sessionRole(req, env)))
    return json({ error: "Login required" }, 401);

  if (url.pathname === "/public/calendar" && req.method === "GET") {
    const assembled = await assembleShipments(env);
    const shipments = assembled.shipments.map(s => Object.fromEntries(CALENDAR_FIELDS.map(k => [k, s[k] ?? null])));
    return json({ updated: (assembled.saved && assembled.saved.updated) || null, shipments });
  }

  /* COA 사이트 JSON: GET /coa?file=index.json | <시트>.json */
  if (url.pathname === "/coa" && req.method === "GET") {
    const file = String(url.searchParams.get("file") || "");
    if (!COA_JSON_RE.test(file)) return json({ error: "bad file" }, 400);
    const v = await env.OQC.get("coa:json:" + file);
    if (v === null) return json({ error: "COA file not found" }, 404);
    return new Response(v, { headers: { ...JH, "Cache-Control": "private, no-store" } });
  }

  /* ── COA 원문 PDF (QUALITY 백데이터 창) ───────────────────────────
     GET /coa-pdf?sheet=<data/coa 파일 이름(확장자 제외)> → KV "coa:file:<sheet>" 의 PDF 만 내려준다.
     PDF 는 tools/coa 처리기가 미리 올린다. pCloud 폴더 링크(인보이스 등 다른 파일이 같이 있음)는 쓰지 않고,
     pCloud 다운로드 주소는 요청 IP 에 묶여(410) 워커에서 그때그때 받을 수 없다. KV 백업(/backup) 목록에는 넣지 않는다. */
  if (url.pathname === '/coa-pdf' && req.method === 'GET') {
    const sheet = String(url.searchParams.get('sheet') || '');
    if (!/^[A-Za-z0-9_\-]{3,80}$/.test(sheet)) return json({ error: "bad sheet" }, 400);
    const pdf = await env.OQC.get("coa:file:" + sheet, "arrayBuffer");
    if (!pdf) return json({ error: "COA PDF not registered" }, 404);
    return new Response(pdf, { status: 200, headers: {
      ...CORS, "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="' + sheet + '.pdf"',
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff" } });
  }

  // ── AIS 조회(읽기 전용) / 수동 수집(인증) ───────────────────────────
  if (url.pathname === '/ais') {
    const latest = await readJsonKV(env, "ais:latest", null);
    const stats = await readJsonKV(env, "ais:stats", null);
    const plans = await readJsonKV(env, "ais:plans", null);
    const traqo = await readJsonKV(env, "ais:traqo", null);   // Traqo 동기화 결과(정규화)
    const runs = (stats && stats.runs) || [];
    const resolved = resolvePlans(plans || { plans: {} });   // scheduleFrom 상속 반영
    const outPlans = (resolved && resolved.plans) || {};
    /* plan 별 Traqo 정규화 결과(ais:traqo.shipments 는 plan 키(mbl)로 저장되어 있으므로 그대로 붙인다).
       자기 Traqo 데이터가 있으면 그대로(3차). 없는 선적은 scheduleFrom 원본에 Traqo 데이터가 있을 때
       일정 4필드만 담은 traqo 를 만들어 상속한다(4차) — 컨테이너·이벤트·선박 등은 선적마다 다르므로 복사하지 않는다.
       원본 키가 없거나 원본에 데이터가 없으면 필드를 만들지 않고, 자기 참조·순환(원본이 이 선적을 다시 가리킴)은
       무시한다(한 단계만 복사하므로 무한 루프도 없다). */
    const tship = (traqo && traqo.shipments) || {};
    for (const [key, plan] of Object.entries(outPlans)) {
      if (!plan || typeof plan !== "object") continue;
      if (tship[key]) { plan.traqo = tship[key]; continue; }
      const sf = plan.scheduleFrom;
      if (typeof sf !== "string" || !sf || sf === key) continue;   // 원본 키 자체가 없거나 자기 참조
      if (!outPlans[sf] || typeof outPlans[sf] !== "object") continue;   // 원본 선적이 없으면 필드 없음
      const srcRec = tship[sf];
      if (!srcRec || typeof srcRec !== "object") continue;   // 원본에도 Traqo 데이터가 없으면 필드 없음
      if (outPlans[sf].scheduleFrom === key) continue;   // 순환(A→B→A) 무시
      plan.traqo = {
        inherited: true, from: sf,
        etdUtc: srcRec.etdUtc ?? null, atdUtc: srcRec.atdUtc ?? null,
        etaUtc: srcRec.etaUtc ?? null, ataUtc: srcRec.ataUtc ?? null
      };
    }
    /* 폰 tracker 컨테이너별 실제 이벤트(S5, ais:tracker)를 plan 의 컨테이너마다 붙인다.
       다른 선적 값은 물려주지 않는다(같은 배라도 Gate in·선적·출항은 컨테이너마다 다름). */
    const trk = await readJsonKV(env, "ais:tracker", null);
    const tcon = (trk && trk.containers) || {};
    for (const plan of Object.values(outPlans)) {
      if (!plan || typeof plan !== "object") continue;
      const cs = String(plan.container || "").split(",").map(x => x.trim().toUpperCase()).filter(Boolean);
      const got = {};
      for (const c of cs) if (tcon[c]) got[c] = tcon[c];
      if (Object.keys(got).length) plan.tracker = got;
    }
    applyTraqoEta(outPlans);   // Traqo 도착 예정이 바뀌었으면 표시용 eta 도 따라간다
    /* latest 는 저장값(ais:latest)을 바꾸지 않고 응답을 만들 때만 Traqo 위치와 합친다 */
    const mergedLatest = mergeVesselPositions(latest, (traqo && traqo.vessels) || null);
    return json({ source: "ais", latest: mergedLatest, plans: outPlans, lastRun: runs[runs.length - 1] || null, runCount: runs.length });
  }
  /* 폰 tracker 결과 올리기(S5). 헤더 X-Tracker-Key. body {containers:[{container, carrier, events[], syncedAt}]}
     컨테이너별로 덮어쓴다. 이벤트는 {date(UTC ISO), code, kind, description, locode, isActual} 만 남긴다. */
  if (url.pathname === '/tracker' && req.method === 'POST') {
    if (!env.TRACKER_KEY || req.headers.get("X-Tracker-Key") !== env.TRACKER_KEY) return json({ error: "Authentication failed" }, 401);
    let body;
    try { body = await req.json(); } catch (_) { return json({ error: "invalid json" }, 400); }
    const list = Array.isArray(body && body.containers) ? body.containers : null;
    if (!list || list.length > 200) return json({ error: "containers[] required (max 200)" }, 400);
    const store = await readJsonKV(env, "ais:tracker", null) || { containers: {} };
    let n = 0;
    for (const r of list) {
      const c = String((r && r.container) || "").trim().toUpperCase();
      if (!/^[A-Z]{4}\d{7}$/.test(c) || !Array.isArray(r.events)) continue;
      store.containers[c] = {
        carrier: String(r.carrier || "").slice(0, 20),
        syncedAt: String(r.syncedAt || new Date().toISOString()).slice(0, 30),
        events: r.events.slice(0, 100).map(e => ({
          date: String((e && e.date) || "").slice(0, 30), code: String((e && e.code) || "").slice(0, 8),
          kind: String((e && e.kind) || "").slice(0, 16), description: String((e && e.description) || "").slice(0, 80),
          locode: String((e && e.locode) || "").slice(0, 8), isActual: !!(e && e.isActual) }))
      };
      /* 폰 tracker 의 선박 위치(한국 노선 지도용). 숫자가 아니면 저장하지 않는다 */
      const a = r.ais;
      if (a && Number.isFinite(a.lat) && Number.isFinite(a.lon) && Math.abs(a.lat) <= 90 && Math.abs(a.lon) <= 180) {
        store.containers[c].ais = { lat: a.lat, lon: a.lon, at: String(a.at || "").slice(0, 30), precision: String(a.precision || "").slice(0, 20) };
      }
      n++;
    }
    store.updatedAt = new Date().toISOString();
    await env.OQC.put("ais:tracker", JSON.stringify(store));
    return json({ ok: true, saved: n });
  }
  /* 선사 일정 수동 입력 (ANL 등). MBL별로 upsert, {mbl, delete:true}면 삭제 */
  if (url.pathname === '/ais-plan' && req.method === 'POST') {
    if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
    let body;
    try { body = await req.json(); } catch (_) { return json({ error: "invalid json" }, 400); }
    const r = await saveAisPlan(env, body);
    return json(r, r.error ? 400 : 200);
  }
  /* 부킹 번호만으로 새 선적 만들기 (인증 필요). 모드 1 = Traqo 조회 1회(confirm 필수), 모드 2 = followFrom 복사 */
  if (url.pathname === '/ais-plan-add' && req.method === 'POST') {
    if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
    let body;
    try { body = await req.json(); } catch (_) { return json({ error: "invalid json" }, 400); }
    const r = await addAisPlan(env, body);
    return json(r, r.error ? 400 : 200);
  }
  if (url.pathname === '/ais-stats') {
    return json(await readJsonKV(env, "ais:stats", { runs: [] }));
  }
  if (url.pathname === '/collect-ais' && req.method === 'POST') {
    if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
    const secs = Math.min(Math.max(parseInt(url.searchParams.get('secs') || '60', 10) || 60, 5), 120);
    return json(await pollAIS(env, secs));
  }
  /* Traqo 수동 동기화(인증 필요). ?force=1 이면 갱신 주기를 무시(429 상태 제외) */
  if (url.pathname === '/traqo-sync' && req.method === 'POST') {
    if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
    const force = url.searchParams.get('force') === '1';
    return json(await syncTraqo(env, { force }));
  }
  // ── END AIS ──────────────────────────────────────────────────────

  // ── TEST: echemi 전체 원료 접근 테스트 (임시, DEV only) ──────────
  if (url.pathname === '/test-echemi') {
    const TARGETS = {
      butadiene:        'https://www.echemi.com/productsInformation/pid_Seven2409-13-butadiene.html',
      acrylonitrile:    'https://www.echemi.com/productsInformation/pid_Seven2451-acrylonitrile.html',
      propylene:        'https://www.echemi.com/productsInformation/pid_Seven1855-propylene.html',
      naphtha:          'https://www.echemi.com/productsInformation/pid_Rock27583-petroleumether.html',
      crude_oil:        'https://www.echemi.com/productsInformation/pd2106151004-crude-oil.html',
      benzene:          'https://www.echemi.com/productsInformation/pid_Seven2868-benzene.html',
      zinc_oxide:       'https://www.echemi.com/productsInformation/temppid160705012052-zinc-oxide.html',
      titanium_dioxide: 'https://www.echemi.com/productsInformation/pd20170214082533462-titanium-dioxide.html',
      koh:              'https://www.echemi.com/productsInformation/pd20150901020-potassium-hydroxide.html',
      calcium_chloride: 'https://www.echemi.com/productsInformation/pd20150901144-calcium-chloride-dihydrate.html'
    };
    const results = {};
    for (const [name, targetUrl] of Object.entries(TARGETS)) {
      try {
        const r = await fetch(targetUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.5',
            'Referer': 'https://www.echemi.com/'
          }
        });
        const html = await r.text();
        const priceMatch = html.match(/([\d,]+(?:\.\d+)?)\s*(?:USD\/ton|Yuan\/mt|\$\/bbl)/);
        const dateMatch  = html.match(/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4}/);
        results[name] = {
          status:     r.status,
          htmlLength: html.length,
          hasPrice:   priceMatch ? true : false,
          firstPrice: priceMatch ? priceMatch[1] : null,
          firstDate:  dateMatch  ? dateMatch[0]  : null,
          preview:    html.slice(0, 500)
        };
      } catch (e) {
        results[name] = { error: e.message };
      }
    }
    return new Response(JSON.stringify(results, null, 2), {
      headers: { 'Content-Type': 'application/json' }
    });
  }
  // ── END TEST echemi ───────────────────────────────────────────────

  // ── 원자재 수동 수집 트리거 (DEV 테스트용) ─────────────────────────
  if (url.pathname === '/collect-raw-materials') {
    try {
      const result = await collectRawMaterials(env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { 'Content-Type': 'application/json' }
      });
    } catch(e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500, headers: { 'Content-Type': 'application/json' }
      });
    }
  }
  // ── END collect-raw-materials ────────────────────────────────────

  // ── 원자재 최신 가격 조회 (Claude Cowork용) ──────────────────────
  if (url.pathname === '/raw-material-latest') {
    const raw = await env.OQC.get('raw_material_latest');
    if (!raw) {
      return new Response(JSON.stringify({ error: 'no data yet' }), {
        status: 404, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(raw, { headers: { 'Content-Type': 'application/json' } });
  }
  // ── END raw-material-latest ──────────────────────────────────────

  // ── 원자재 누적 가격 조회 (공개) ?from=YYYY-MM-DD&to=YYYY-MM-DD ──────
  if (url.pathname === '/raw-material-history') {
    const h = await readRawHistory(env);
    const from = url.searchParams.get('from') || '';
    const to   = url.searchParams.get('to')   || '9999';
    if (from || url.searchParams.get('to')) {
      const cut = obj => Object.fromEntries(Object.entries(obj).filter(([d]) => d >= from && d <= to));
      for (const k of Object.keys(h.items)) h.items[k] = cut(h.items[k]);
      for (const k of Object.keys(h.usd || {})) h.usd[k] = cut(h.usd[k]);
      if (h.fx) h.fx = cut(h.fx);
    }
    return new Response(JSON.stringify(h), { headers: JH });
  }
  // ── END raw-material-history ─────────────────────────────────────

  // ── 원자재 외부 시계열 가져오기 (X-Refresh-Key) ─────────────────────
  if (url.pathname === '/raw-material-import' && req.method === 'POST') {
    if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
    let body;
    try { body = await req.json(); } catch (_) { return json({ error: "invalid json" }, 400); }
    try {
      const r = await importRawSeries(env, body);
      return json(r, r.error ? 400 : 200);
    } catch (e) { return json({ error: String(e.message || e) }, 500); }
  }
  // ── END raw-material-import ──────────────────────────────────────

  // ── TEST: SunSirs 접근 테스트 (임시, DEV only) ──────────────────
  if (url.pathname === '/test-sunsirs') {
    const TARGETS = {
      nbr:              'https://www.sunsirs.com/m/page/commodity-price-detail/commodity-price-detail-893.html',
      white_cardboard:  'https://www.sunsirs.com/m/page/commodity-price-detail/commodity-price-detail-1319.html',
      corrugated_paper: 'https://www.sunsirs.com/m/page/commodity-price-detail/commodity-price-detail-1250.html'
    };
    const results = {};
    for (const [name, TARGET] of Object.entries(TARGETS)) {
      try {
        const r = await fetch(TARGET, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.5',
            'Referer': 'https://www.sunsirs.com/'
          }
        });
        const html = await r.text();
        const hasTable   = html.includes('zwd_table_li');
        const hasPrice   = /\d{4,6}\.\d{2}/.test(html);
        const dateMatch  = html.match(/\d{2}\/\d{2}/);
        const priceMatch = html.match(/(\d{4,6}\.\d{2})/);
        results[name] = {
          status:      r.status,
          htmlLength:  html.length,
          hasZwdTable: hasTable,
          hasPrice:    hasPrice,
          firstPrice:  priceMatch ? priceMatch[1] : null,
          firstDate:   dateMatch  ? dateMatch[1]  : null,
          preview:     html.slice(0, 300)
        };
      } catch(e) {
        results[name] = { error: e.message };
      }
    }
    return new Response(JSON.stringify(results, null, 2), {
      headers: { 'Content-Type': 'application/json' }
    });
  }
  // ── END TEST ─────────────────────────────────────────────────────

    if (url.pathname === "/data") {
      const assembled = await assembleShipments(env);
      const saved = assembled.saved;

      if (!saved && !assembled.shipments.length) {
        let lastrun = null;
        try { lastrun = await readJsonKV(env, "lastrun", null); } catch (_) {}
        return json({ error: "No data collected yet.", lastrun,
          hint: lastrun ? "check lastrun.error" : "Cron has not run yet." }, 404);
      }

      const data = {
        ...(saved || {}),
        shipments: assembled.shipments,
        tracked: assembled.shipments.length
      };
      return new Response(JSON.stringify(data), { headers: JH });
    }

    if (url.pathname === "/lookup") {
      const bkg = (url.searchParams.get("bkg") || "").trim().toUpperCase();
      if (!BKG_RE.test(bkg)) return json({ error: "Invalid booking number format (e.g. KULM68088700)" }, 400);
      try {
        const budget = newBudget();
let one = null, lastErr = null;
/* 세션 10번 × 조회 1번 — 다른 엣지를 만날 확률 최대화 */
for (let s = 0; s < 10 && !one; s++) {
  let session;
  try { session = await openSession(budget); } catch (e) { lastErr = String(e.message||e); continue; }
  try { const _h = await queryBooking(budget, session, bkg, 1); one = parseBooking(_h, bkg); if (budget.lastCfRay) one.successEdge = (budget.lastCfRay.match(/-([A-Z]{3})\b/) || [])[1] || null; } catch (e) { lastErr = String(e.message||e); continue; }
}
if (!one) return json({ error: "Failed to fetch booking after 10 session attempts", hint: lastErr }, 502);
        /* /lookup은 스케줄만 조회 — 맵 fetch 제거 (맵은 MAP REFRESH 버튼으로만) */

        const known = await getList(env);
        const isNew = !known.includes(bkg);

        /* 다음 Cron을 기다리지 않고 저장분에도 바로 반영한다 */
        const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ") + "Z";
        one.checkedAt = nowStr;
        one.scheduleCheckedAt = nowStr;
        /* collectSchedule과 동일한 normalize 경로로 처리 */
        one = await normalizeOne(env, one);
        try {
          /* schedule:{bkg}에 스케줄 필드만 저장 — 지도 필드 제외 */
          const _MAP_KEYS = new Set(["route","names","mapAt","idx","ratio","namedPorts","mapError"]);
          const schedOnly = Object.fromEntries(Object.entries(one).filter(([k]) => !_MAP_KEYS.has(k)));
          await env.OQC.put("schedule:" + bkg, JSON.stringify(schedOnly));
          one.savedToData = true;

          /* 스케줄 이력에도 첫 관측을 남긴다 */
          let hist = {};
          try { hist = JSON.parse((await env.OQC.get("history")) || "{}") || {}; } catch (_) {}
          if (!hist[bkg] || !hist[bkg].length) {
            hist[bkg] = [{ at: one.checkedAt, first: true, vessel: one.vessel, voyage: one.voyage,
                           polDep: one.polDep, tsArr: one.tsArr, tsDep: one.tsDep, eta: one.eta }];
            await env.OQC.put("history", JSON.stringify(hist));
          }

          /* schedule 저장 성공 후 bookings 목록에 등록 */
          if (isNew) {
            known.push(bkg);
            await env.OQC.put("bookings", JSON.stringify(known));
            one.added = true;
          }
        } catch (e) {
          console.error("[/lookup] schedule save failed", bkg, String(e.message || e));
          one.saveWarn = String(e.message || e);   // 조회 결과 자체는 살려서 반환
        }
        return json(one);
      } catch (e) {
        return json({ error: String(e.message || e), booking: bkg }, 502);
      }
    }

    if (url.pathname === "/bookings") {
      if (req.method === "GET") return json({ bookings: await getList(env) });
      if (req.method === "POST") {
        if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
        let body;
        try { body = await req.json(); } catch (_) { return json({ error: "JSON parse failed" }, 400); }
        const list = (body.bookings || []).map(b => String(b).trim().toUpperCase());
        const bad = list.filter(b => !BKG_RE.test(b));
        if (bad.length) return json({ error: "Format error: " + bad.join(",") }, 400);
        const uniq = [...new Set(list)];
        await env.OQC.put("bookings", JSON.stringify(uniq));
        return json({ bookings: uniq });
      }
    }

    /* --- QUALITY 항목별 advice (항목마다 날짜별로 쌓인다, 10-30 대장님 결정) ---
       KV "advice" = { seq, items: { <항목 id>: [ {n, ko, en, dko, den, lot, at, state:"pending"|"approved"|"rejected", decided} ] }, updated }
       ko/en = 쉬운 말 2~4문장(공개용), dko/den = 관리자만 보는 자세한 설명(공개 GET에는 절대 안 나감).
       GET 공개: 승인된 문장의 영어만(최근 것부터). GET + X-Refresh-Key: 전체(관리자 화면, full:true).
       POST (X-Refresh-Key):
         {action:"draft", items:{id:{ko,en,dko?,den?,lot?}}}  동기화 도구가 새 문장을 쌓음 → 관리자 승인 대기
         {action:"approve"|"reject", id, n}       관리자 ○/✕. ✕는 일반 계정에 안 보임
         {action:"delete", id, n}                 관리자 삭제
       새 문장이 승인 대기여도 이전에 승인한 문장은 그대로 보인다. */
    if (url.pathname === "/advice") {
      const ID_RE = /^[a-z_]{2,12}$/;
      const MAX = 2000, KEEP = 200;          // 문장 길이 한도, 항목당 보관 개수(넘으면 오래된 것부터 버림)
      let st = { seq: 0, items: {} };
      try { st = JSON.parse((await env.OQC.get("advice")) || "null") || st; } catch (_) {}
      st.items = st.items || {}; st.seq = st.seq || 0;
      if (req.method === "GET") {
        if (auth(req, env)) return json({ ...st, full: true });
        const pub = {};
        for (const [id, list] of Object.entries(st.items)) {
          const ok = (Array.isArray(list) ? list : []).filter(e => e.state === "approved")
            .map(e => ({ n: e.n, en: e.en, lot: e.lot || null, at: e.at })).reverse();
          if (ok.length) pub[id] = ok;
        }
        return json({ items: pub, updated: st.updated || null });
      }
      if (req.method === "POST") {
        if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
        let body;
        try { body = await req.json(); } catch (_) { return json({ error: "JSON parse failed" }, 400); }
        const now = new Date().toISOString();
        if (body.action === "draft") {
          const inItems = body.items;
          if (!inItems || typeof inItems !== "object") return json({ error: "items object is required" }, 400);
          const bad = Object.entries(inItems).filter(([id, v]) => {
            const ko = String((v && v.ko) || "").trim(), en = String((v && v.en) || "").trim();
            const long = ["dko", "den"].some(k => v && v[k] && String(v[k]).length > MAX * 2);
            return !ID_RE.test(id) || !ko || !en || ko.length > MAX || en.length > MAX || long;
          }).map(([id]) => id);
          if (bad.length) return json({ error: "Bad items: " + bad.join(",") }, 400);
          for (const [id, v] of Object.entries(inItems)) {
            const list = Array.isArray(st.items[id]) ? st.items[id] : [];
            list.push({ n: ++st.seq, ko: String(v.ko).trim(), en: String(v.en).trim(),
                        dko: v.dko ? String(v.dko).trim() : null, den: v.den ? String(v.den).trim() : null,
                        lot: v.lot ? String(v.lot).slice(0, 20) : null, at: now, state: "pending" });
            st.items[id] = list.slice(-KEEP);
          }
        } else if (["approve", "reject", "delete"].includes(body.action)) {
          const list = Array.isArray(st.items[body.id]) ? st.items[body.id] : [];
          const k = list.findIndex(e => e.n === Number(body.n));
          if (k < 0) return json({ error: "No advice " + body.id + " #" + body.n }, 404);
          if (body.action === "delete") list.splice(k, 1);
          else { list[k].state = body.action === "approve" ? "approved" : "rejected"; list[k].decided = now; }
          st.items[body.id] = list;
        } else {
          return json({ error: "action must be draft, approve, reject or delete" }, 400);
        }
        st.updated = now;
        await env.OQC.put("advice", JSON.stringify(st));
        return json({ ...st, full: true });
      }
      return json({ error: "Method not allowed" }, 405);
    }

    /* --- PO / 컨테이너 매핑 --- */
    if (url.pathname === "/po") {
      if (req.method === "GET") {
        let po = {}, eta = {}, photos = {};
        try { po     = JSON.parse((await env.OQC.get("pomap"))   || "{}") || {}; } catch (_) {}
        try { eta    = JSON.parse((await env.OQC.get("poeta"))   || "{}") || {}; } catch (_) {}
        try { photos = JSON.parse((await env.OQC.get("pophoto")) || "{}") || {}; } catch (_) {}
        /* 최상위에 부킹 키를 그대로 두어 구버전 클라이언트와 호환 */
        return json({ ...po, po, eta, photos });
      }
      if (req.method === "POST") {
        if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
        let body;
        try { body = await req.json(); } catch (_) { return json({ error: "JSON parse failed" }, 400); }
        const inPo  = body && body.po;
        const inEta = (body && body.eta) || {};
        if (!inPo || typeof inPo !== "object" || Array.isArray(inPo))
          return json({ error: "po object is required" }, 400);

        const inPhotos = (body && body.photos) || {};
        let po = {}, eta = {}, photos = {};
        if (body.mode !== "replace") {
          try { po     = JSON.parse((await env.OQC.get("pomap"))   || "{}") || {}; } catch (_) {}
          try { eta    = JSON.parse((await env.OQC.get("poeta"))   || "{}") || {}; } catch (_) {}
          try { photos = JSON.parse((await env.OQC.get("pophoto")) || "{}") || {}; } catch (_) {}
        }
        const bad = [];
        for (const k of Object.keys(inPo)) {
          const key = String(k).trim().toUpperCase();
          if (!BKG_RE.test(key)) { bad.push(key); continue; }
          const list = Array.isArray(inPo[k]) ? inPo[k].map(String).slice(0, 500) : null;
          /* 빈 배열은 "PO 없이 원 스케줄만 등록"하는 경우다 — 기존 PO와 eta를 지우지 않는다.
             실제 삭제는 mode:"replace"로 처리한다. */
          if (!list || !list.length) continue;
          po[key] = list;
        }
        for (const k of Object.keys(inEta)) {
          const key = String(k).trim().toUpperCase();
          if (!BKG_RE.test(key)) continue;
          const d = String(inEta[k]).trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(d)) eta[key] = d; else if (!d) delete eta[key];
        }
        /* 로트별 사진 링크: 로트코드 → pCloud 공개 코드 */
        for (const k of Object.keys(inPhotos)) {
          const lot = String(k).trim().toUpperCase();
          const code = String(inPhotos[k] || "").trim();
          if (!lot) continue;
          if (!code) { delete photos[lot]; continue; }
          if (/^[A-Za-z0-9_-]{10,80}$/.test(code)) photos[lot] = code;
        }

        if (bad.length) return json({ error: "Invalid booking number format: " + bad.join(",") }, 400);

        const size = JSON.stringify(po).length + JSON.stringify(eta).length + JSON.stringify(photos).length;
        if (size > 900000) return json({ error: "Mapping payload too large (" + size + "B)" }, 413);
        await env.OQC.put("pomap", JSON.stringify(po));
        await env.OQC.put("poeta", JSON.stringify(eta));
        await env.OQC.put("pophoto", JSON.stringify(photos));
        return json({ ok: true, bookings: Object.keys(po).length, bytes: size, po, eta, photos });
      }
    }

    /* --- 스케줄 변경 이력 --- */
    if (url.pathname === "/history") {
      const v = await env.OQC.get("history");
      const all = v ? JSON.parse(v) : {};
      const bkg = (url.searchParams.get("bkg") || "").trim().toUpperCase();
      return json(bkg ? { booking: bkg, log: all[bkg] || [] } : all);
    }

    /* --- 지연 백데이터 조회 (진단/확인용, 화면 미연동) --- */
    if (url.pathname === "/delayhistory") {
      const month = (url.searchParams.get("month") || "").trim();  // YYYY-MM
      if (month) {
        let arr = [];
        try { arr = JSON.parse((await env.OQC.get("delayHistory:" + month)) || "[]") || []; } catch (_) {}
        return json({ month, count: arr.length, records: arr });
      }
      /* 월 지정 없으면 존재하는 월 키 목록만 (list 비용 절약) */
      /* cursor pagination — 키가 많아져도 전체 목록 수집 */
      const allDHKeys = [];
      let dhCursor = undefined, dhComplete = false;
      while (!dhComplete) {
        const dhRes = await env.OQC.list({ prefix: "delayHistory:", ...(dhCursor ? { cursor: dhCursor } : {}) });
        allDHKeys.push(...dhRes.keys);
        if (dhRes.list_complete) { dhComplete = true; }
        else { dhCursor = dhRes.cursor; }
      }
      return json({ months: allDHKeys.map(k => k.name.replace("delayHistory:", "")) });
    }

    /* --- 지연 백데이터 수동 입력 (사이트 추적 이전에 진행됐던 과거 건 소급 등록용) ---
       POST body: { records: [{ booking, pol, pod, vessel, voyage, planEta, actualEta, rollover, polDep }, ...] }
       delayDays/planMonth/polDepMonth/completedAt은 서버가 자동 계산. 중복 booking은 skip. */
    if (url.pathname === "/delayhistory/manual" && req.method === "POST") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      let body;
      try { body = await req.json(); } catch (_) { return json({ error: "JSON parse failed" }, 400); }
      const records = Array.isArray(body.records) ? body.records : [];
      const results = [];
      for (const r of records) {
        const booking = String(r.booking || "").trim().toUpperCase();
        if (!booking || !r.planEta || !r.actualEta) {
          results.push({ booking, saved: false, reason: "필수값 누락(booking/planEta/actualEta)" });
          continue;
        }
        const plan = Date.parse(r.planEta + "T00:00:00Z");
        const real = Date.parse(r.actualEta + "T00:00:00Z");
        if (!Number.isFinite(plan) || !Number.isFinite(real)) {
          results.push({ booking, saved: false, reason: "날짜 형식 오류" });
          continue;
        }
        const delayDays = Math.round((real - plan) / dayMs);
        const planMonth = monthOf(r.planEta);
        const polDepMonth = monthOf(r.polDep);
        const key = "delayHistory:" + planMonth;
        let arr = [];
        try { arr = JSON.parse((await env.OQC.get(key)) || "[]") || []; } catch (_) { arr = []; }
        if (arr.some(x => x.booking === booking)) {
          results.push({ booking, saved: false, reason: "이미 존재" });
          continue;
        }
        arr.push({
          booking, pol: r.pol || null, pod: r.pod || null,
          vessel: r.vessel || null, voyage: r.voyage || null,
          planEta: r.planEta, actualEta: r.actualEta, delayDays,
          rollover: !!r.rollover, polDep: r.polDep || null,
          planMonth, polDepMonth,
          completedAt: r.actualEta + "T00:00", manual: true,
          legBreakdown: Array.isArray(r.legBreakdown) ? r.legBreakdown : null
        });
        await env.OQC.put(key, JSON.stringify(arr));
        results.push({ booking, saved: true, delayDays, planMonth });
      }
      return json({ results });
    }

    /* --- 알림 테스트 / 상태 확인 --- */
    if (url.pathname === "/notify-test") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const saved = await getSaved(env);
      const list = (saved && saved.shipments || []).filter(s => s.alert && s.alert !== "ok");
      const res = await sendMail(env, "[TEST] HMM 선적 지연 알림 테스트",
        mailBody(list.length ? list : (saved && saved.shipments || []).slice(0, 2),
                 (saved && saved.updated) || "-"));
      return json({ to: env.ALERT_TO || null, from: env.ALERT_FROM || "default",
                    candidates: list.map(s => s.booking), ...res });
    }
    if (url.pathname === "/map-debug") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const bkg = (url.searchParams.get("bkg") || "").trim().toUpperCase();
      if (!bkg) return json({ error: "bkg parameter required" }, 400);
      try {
        const budget = newBudget();
        const session = await openSession(budget);
        /* fetchMap과 동일한 방식으로 지도 페이지 fetch */
        const cntr = url.searchParams.get("cntr") || "";
        const mapUrl = MAP_URL + "?blNo=" + encodeURIComponent(bkg) + "&cntrNo=" + encodeURIComponent(cntr);
        const r2 = await hmmFetch(budget, mapUrl, {
          headers: {
            "User-Agent": UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
            "Cookie": session.cookie,
            "Referer": PAGE
          }
        }, "map-debug(" + bkg + ")", 3);
        const html = await r2.text();
        const idx = html.indexOf("routePoints");
        if (idx < 0) return json({ found: false, htmlLen: html.length, contextLength: 0, snippet: null });
        const start = Math.max(0, idx - 3000);
        const end = Math.min(html.length, idx + 5000);
        const snippet = html.slice(start, end);
        return json({ found: true, index: idx, htmlLen: html.length, contextLength: snippet.length, snippet });
      } catch(e) {
        return json({ error: String(e.message || e) }, 502);
      }
    }

    if (url.pathname === "/weekly-test") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const r = await sendWeeklyEmail(env, true);
      return json({ to: env.ALERT_TO_WEEKLY || env.ALERT_TO || null, ...r });
    }
    if (url.pathname === "/delaylog") {
      const bkg = url.searchParams.get("bkg");
      if (!bkg) return new Response(JSON.stringify({ error: "bkg required" }), { status: 400, headers: JH });
      const prefix = `delayLog:${bkg}:`;
      const logs = [];
      let cursor;
      do {
        const res = await env.OQC.list({ prefix, cursor, limit: 1000 });
        for (const key of res.keys) {
          const date = key.name.slice(prefix.length); // YYYY-MM-DD
          const val = await env.OQC.get(key.name);
          if (val !== null) logs.push({ date, delayDays: Number(val) });
        }
        cursor = res.list_complete ? undefined : res.cursor;
      } while (cursor);
      logs.sort((a, b) => a.date.localeCompare(b.date));
      return new Response(JSON.stringify({ booking: bkg, logs }), { headers: JH });
    }

    if (url.pathname === "/alertstate") {
      const v = await env.OQC.get("alertstate");
      return new Response(v || "{}", { headers: JH });
    }

    /* --- pCloud 공개 폴더 프록시 ---
       ?code=      공개 링크 코드
       ?folder=    하위 폴더 이름 (컨테이너 폴더). 없으면 최상위 목록
       showpublink 는 폴더 트리를 통째로 주므로 재귀로 찾는다. */
    if (url.pathname === "/pcloud") {
      const code = (url.searchParams.get("code") || "").trim();
      if (!/^[A-Za-z0-9_-]{10,80}$/.test(code)) return json({ error: "Invalid code format" }, 400);
      const want = (url.searchParams.get("folder") || "").trim().toUpperCase();
      try {
        const r = await fetch("https://api.pcloud.com/showpublink?code=" + encodeURIComponent(code),
          { headers: { "User-Agent": UA, "Accept": "application/json" } });
        if (!r.ok) return json({ error: "pCloud response " + r.status }, 502);
        const j = await r.json();
        if (j.result !== 0) return json({ error: "pCloud error " + j.result + " " + (j.error || "") }, 502);

        const root = j.metadata || {};
        /* 이름으로 폴더를 재귀 탐색 */
        const findFolder = (node, name) => {
          for (const c of (node.contents || [])) {
            if (!c.isfolder) continue;
            if (String(c.name).trim().toUpperCase() === name) return c;
            const deep = findFolder(c, name);
            if (deep) return deep;
          }
          return null;
        };

        const target = want ? findFolder(root, want) : root;
        if (!target) return json({ error: 'Folder "' + want + '" not found', folder: root.name || null }, 404);

        const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
        const kids = target.contents || [];
        const folders = kids.filter(f => f.isfolder)
          .map(f => ({ folderid: f.folderid, name: f.name })).sort(byName);
        const files = kids.filter(f => !f.isfolder && /^image\//i.test(f.contenttype || ""))
          .map(f => ({ fileid: f.fileid, name: f.name, width: f.width, height: f.height })).sort(byName);

        return new Response(JSON.stringify({
          folder: target.name || null, folderid: target.folderid || null,
          folders, folderCount: folders.length, count: files.length, files
        }), { headers: { ...JH, "Cache-Control": "public, max-age=600" } });
      } catch (e) {
        return json({ error: String(e.message || e) }, 502);
      }
    }

    if (url.pathname === "/raw") {
      const bkg = (url.searchParams.get("bkg") || BOOKINGS[0]).trim().toUpperCase();
      if (!BKG_RE.test(bkg)) return json({ error: "Invalid booking number format" }, 400);
      try {
        const budget = newBudget();
        const session = await openSession(budget);
        const html = await queryBooking(budget, session, bkg, 5);
        const t = strip(html);
        if (url.searchParams.get("full"))
          return new Response(t, { headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
        let parsed = null, perr = null;
        try { parsed = parseBooking(html, bkg); } catch (e) { perr = String(e.message || e); }
        return json({ booking: bkg, htmlLen: html.length, textLen: t.length,
          budgetUsed: budget.used, parseError: perr, parsed });
      } catch (e) {
        return json({ error: String(e.message || e), booking: bkg }, 502);
      }
    }

    if (url.pathname === "/debug") {
      const out = { at: stampNow() };
      const budget = newBudget(10);
      try {
        const r = await fetch(PAGE, { headers: PAGE_HEADERS });
        const body = await r.text();
        Object.assign(out, {
          status: r.status,
          cfRay: r.headers.get("cf-ray"),
          colo: (r.headers.get("cf-ray") || "").split("-")[1] || null,
          length: body.length,
          hasCsrf: /name="_csrf"/.test(body)
        });
      } catch (e) { out.fetchError = String(e.message || e); }
      try { const sess = await openSession(budget); out.session = !!sess.csrf; out.sessionCookie = sess.cookie; }
      catch (e) { out.sessionError = String(e.message || e); }
      out.budgetUsed = budget.used;
      try { out.lastrun = JSON.parse((await env.OQC.get("lastrun")) || "null"); } catch (_) {}
      try { out.sessionLog = await env.OQC.get("sessionLog"); } catch (_) {}
      return json(out);
    }

    if (url.pathname === "/collect-marnet" && req.method === "POST") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      try {
        const result = await collectMarnet(env);
        return json({ ok: true, ...result });
      } catch (e) {
        return json({ error: String(e.message || e) }, 502);
      }
    }

    if (url.pathname === "/collect" && req.method === "POST") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const maps = url.searchParams.get("maps") === "1";
      /* bkg 파라미터: 쉼표 구분 또는 단일 부킹번호 → forceBkg로 mapFresh 무시 강제 재조회 */
      const bkgParam = url.searchParams.get("bkg") || "";
      const forceBkg = bkgParam ? bkgParam.split(",").map(b => b.trim()).filter(Boolean) : [];
      const trigger = maps ? (forceBkg.length ? "manual-maps-force" : "manual-maps") : "manual";
      try {
        const p = maps ? await collectMaps(env, forceBkg) : await collectSchedule(env);
        await env.OQC.put("lastrun", JSON.stringify({
          at: stampNow(), trigger, ok: true,
          count: p.ok, mapOk: p.mapOk, carried: p.carried,
          budgetUsed: maps ? p.budgetUsedMaps : p.budgetUsed,
          errors: maps ? p.mapErrors : p.errors
        }));
        return json(p);
      } catch (e) {
        await env.OQC.put("lastrun", JSON.stringify({
          at: stampNow(), trigger, ok: false, error: String(e.message || e)
        }));
        return json({ error: String(e.message || e) }, 502);
      }
    }

    if (url.pathname === "/errorlog") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const raw = await env.OQC.get("errorLog");
      const log = raw ? JSON.parse(raw) : [];
      return json({ count: log.length, log: [...log].reverse() });
    }

    /* ── /backups : KV 에 저장된 백업 날짜 목록 (SYSTEM 탭 RESTORE 창, X-Refresh-Key) ── */
    if (url.pathname === "/backups" && req.method === "GET") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const dates = [];
      let c = undefined;
      do {
        const r = await env.OQC.list({ prefix: BACKUP_PREFIX, ...(c ? { cursor: c } : {}) });
        for (const k of r.keys) dates.push(k.name.slice(BACKUP_PREFIX.length));
        c = r.list_complete ? undefined : r.cursor;
      } while (c);
      return json({ dates: dates.sort().reverse() });
    }

    /* ── /backup : KV 전체 스냅샷 반환 (GitHub Actions 매일 백업용, X-Refresh-Key 인증)
       ?save=1 이면 같은 내용을 KV "backup:<UTC 날짜>" 에도 남긴다(BACKUP_KEEP_DAYS 뒤 자동 삭제).
       2026-11-04부터 백업 파일을 공개 저장소에 올리지 않으므로 /restore 는 이 KV 사본에서 복원한다. ── */
    if (url.pathname === "/backup") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      const keys = ["shipments","bookings","pomap","poeta","pophoto","history","alertstate","lastrun","cursor","sessionLog","raw_material_history"];
      const kv = {};
      for (const k of keys) {
        const v = await env.OQC.get(k, "text");
        if (v !== null) try { kv[k] = JSON.parse(v); } catch { kv[k] = v; }
      }
      /* delayHistory:YYYY-MM, schedule:{bkg}, map:{bkg}, coa:json:<파일> 키도 수집 — cursor pagination */
      for (const prefix of ["delayHistory:", "schedule:", "map:", "coa:json:"]) {
        let bCursor = undefined, bComplete = false;
        while (!bComplete) {
          const bRes = await env.OQC.list({ prefix, ...(bCursor ? { cursor: bCursor } : {}) });
          for (const item of bRes.keys) {
            const v = await env.OQC.get(item.name, "text");
            if (v !== null) try { kv[item.name] = JSON.parse(v); } catch { kv[item.name] = v; }
          }
          if (bRes.list_complete) { bComplete = true; }
          else { bCursor = bRes.cursor; }
        }
      }
      const out = { backupAt: stampNow(), kv };
      if (url.searchParams.get("save") === "1") {
        await env.OQC.put(BACKUP_PREFIX + out.backupAt.slice(0, 10), JSON.stringify(out),
          { expirationTtl: BACKUP_KEEP_DAYS * 86400 });
      }
      return json(out);
    }

    /* ── /restore : 날짜 지정 → KV "backup:<날짜>" 사본 → KV 복원 (X-Refresh-Key 인증) ── */
    if (url.pathname === "/restore" && req.method === "POST") {
      if (!auth(req, env)) return json({ error: "Authentication failed" }, 401);
      let body;
      try { body = await req.json(); } catch { return json({ error: "JSON parse failed" }, 400); }
      const date = (body.date || "").trim(); // "YYYY-MM-DD" 형식
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date must be YYYY-MM-DD" }, 400);

      /* 2026-11-04 전에는 공개 저장소 backups/ 에서 받았다. 이제 /backup?save=1 이 남긴 KV 사본만 쓴다. */
      const saved = await env.OQC.get(BACKUP_PREFIX + date);
      if (saved === null) return json({ error: `Backup not found for ${date}` }, 404);

      let backup;
      try { backup = JSON.parse(saved); } catch { return json({ error: "Backup is not valid JSON" }, 502); }
      const kv = backup.kv || backup; // backupAt 래퍼 있을 수도 없을 수도

      /* 복원 대상 키 (shipments는 /collect로 재수집하므로 제외) */
      const RESTORE_KEYS = ["bookings","pomap","poeta","pophoto","history","alertstate","cursor"];
      const restored = [], skipped = [];
      for (const k of RESTORE_KEYS) {
        if (kv[k] !== undefined) {
          await env.OQC.put(k, JSON.stringify(kv[k]));
          restored.push(k);
        } else { skipped.push(k); }
      }
      /* 원자재 누적: 덮어쓰지 않고 병합 — 현재 KV 값이 우선, 빠진 날짜만 백업에서 채움 */
      if (kv.raw_material_history && kv.raw_material_history.items) try {
        const cur = await readRawHistory(env, true);
        for (const [name, days] of Object.entries(kv.raw_material_history.items)) {
          cur.items[name] = { ...days, ...(cur.items[name] || {}) };
        }
        cur.units = { ...(kv.raw_material_history.units || {}), ...cur.units };
        cur.groups = { ...(kv.raw_material_history.groups || {}), ...(cur.groups || {}) };
        cur.fx = { ...(kv.raw_material_history.fx || {}), ...(cur.fx || {}) };
        for (const f of ["freqs", "sources", "labels"])
          cur[f] = { ...(kv.raw_material_history[f] || {}), ...(cur[f] || {}) };
        try { rebuildUsd(cur); } catch (_) {}               /* USD 값은 원본+환율로 다시 계산 */
        await env.OQC.put(RAW_HISTORY_KEY, JSON.stringify(cur));
        restored.push(RAW_HISTORY_KEY + " (merge)");
      } catch (e) { skipped.push(RAW_HISTORY_KEY + ": " + e.message); }
      /* delayHistory:YYYY-MM, schedule:{bkg}, map:{bkg} 키 복원 */
      for (const [k, v] of Object.entries(kv)) {
        if (k.startsWith("delayHistory:") || k.startsWith("schedule:") || k.startsWith("map:")) {
          await env.OQC.put(k, JSON.stringify(v));
          restored.push(k);
        }
      }
      return json({ ok: true, restoredFrom: date, restored, skipped,
        note: "shipments not restored — run POST /collect to rebuild shipments cache",
        postRestoreAction: "Run POST /collect after restore to rebuild shipments cache" });
    }

    return json({ error: "Not found",
      paths: ["/login", "/data", "/lookup?bkg=", "/bookings", "/po", "/advice", "/coa?file=", "/pcloud?code=", "/history", "/alertstate", "/notify-test", "/weekly-test", "/collect", "/collect?maps=1", "/backup", "/backups", "/restore", "/raw?bkg=", "/debug", "/public/calendar"] }, 404);
  },

  /* Cron — 분(minute)으로 종류를 구분한다.
     일정 수집:   0 *\/3 * * *      (3시간마다 정각, 하루 8회)
     지도 수집:  10 *\/3 * * *      (3시간마다 10분, 하루 8회)
     stale retry: 15,45 * * * *   (매 시 15분·45분, 하루 40회)
     weekly 메일:  0 3 * * 2       (UTC 월요일 03:00 = LA 일요일 19:00 PST / 20:00 PDT = 한국 월요일 12:00)
     ※ Cloudflare 크론의 요일 번호는 1=일요일, 2=월요일이다(일반 크론과 하루 차이).
       요일 숫자에 기대지 않고 "03:00 정각 + 요일 지정" 형태면 weekly로 본다. */
  async scheduled(evt, env, ctx) {
    const cron = evt.cron || "";
    const cronMin = parseInt((cron.match(/^\s*(\d+)/) || [])[1] ?? "99", 10);
    const isWeekly = /^\s*0\s+3\s+\*\s+\*\s+(?!\*\s*$)\S+\s*$/.test(cron);
    const isMaps = !isWeekly && cronMin === 10;
    const isStaleRetry = !isWeekly && (cronMin === 15 || cronMin === 45);
    const trigger = isWeekly ? "cron-weekly" : isMaps ? "cron-maps" : isStaleRetry ? "cron-stale" : "cron";

    ctx.waitUntil((async () => {

      /* ── AIS 선박 위치 수집 (5,20,35,50분 · HMM 수집과 분리, 실패해도 영향 없음) ── */
      if (/^\s*5,20,35,50\s/.test(cron)) {
        try {
          await pollAIS(env, 780); /* 13분 청취: 정적 메시지(6분 주기) 수신 + 15분 크론 제한 여유 */
        } catch(e) {
          console.error('AIS poll error:', e.message);
        }
        return;
      }

      /* ── 원자재 가격 수집 (매일 새벽 3시 KST = 18:00 UTC) ── */
      if (/^0\s+18\s+/.test(cron)) {
        try {
          await collectRawMaterials(env);
        } catch(e) {
          console.error('raw material collect error:', e.message);
        }
        return;
      }

      /* ── weekly 이메일 ── */
      if (isWeekly) {
        try {
          const r = await sendWeeklyEmail(env);
          await env.OQC.put("lastrun", JSON.stringify({
            at: stampNow(), trigger, cron, ok: true, weekly: r
          }));
        } catch(e) {
          await env.OQC.put("lastrun", JSON.stringify({
            at: stampNow(), trigger, cron, ok: false, error: String(e?.message || e)
          }));
        }
        return;
      }

      /* ── stale retry ── */
      if (isStaleRetry) {
        /* 최근 15분 이내 전체 수집이 있었으면 skip */
        const lastrunRaw = await env.OQC.get("lastrun").catch(() => null);
        const lastrun = lastrunRaw ? (() => { try { return JSON.parse(lastrunRaw); } catch(_) { return {}; } })() : {};
        if (lastrun.trigger === "cron" && lastrun.at && (Date.now() - new Date(lastrun.at).getTime()) < 15 * 60 * 1000) {
          return;
        }
        const saved = await getSaved(env);
        if (!saved || !Array.isArray(saved.shipments) || !saved.shipments.length) return;

        const shipments = saved.shipments;

        /* 스케줄 실패 부킹 재시도 */
        const schedFail = shipments.filter(s => s.staleItem).map(s => s.booking);
        if (schedFail.length) {
          try {
            const r = await collectSchedule(env, schedFail);
            const errs = (r.errors || []).map(msg => ({ tag: "cron-stale", msg }));
            if (errs.length) await appendErrorLog(env, errs);
          } catch (_) {}
        }

        /* 지도 실패 부킹 재시도 */
        const mapFail = shipments.filter(s => !s.etaActual && (s.mapError || !s.route || !s.route.length));
        if (mapFail.length) {
          try {
            const forceBkg = mapFail.map(s => s.booking);
            await collectMaps(env, forceBkg);
          } catch (_) {}
        }

        await env.OQC.put("lastrun", JSON.stringify({
          at: stampNow(), trigger, cron,
          schedRetry: schedFail.length, mapRetry: mapFail.length
        }));
        return;
      }

      /* ── 일정 수집 또는 지도 수집 ── */
      const p = await (isMaps ? collectMaps(env) : collectSchedule(env));
      let notifyResult = {}, notifyError = null;
      let arrivalResult = {}, arrivalError = null;
      if (!isMaps) {
        const cronErrs = (p.errors || []).map(msg => ({ tag: "cron", msg }));
        if (cronErrs.length) await appendErrorLog(env, cronErrs);
        /* 알림 메일 */
        const saved = await getSaved(env);
        if (saved) {
          try { notifyResult = await notifyIfNeeded(env, saved); }
          catch (e) { notifyError = String(e?.message || e); }
          try { arrivalResult = await notifyArrivalIfNeeded(env, saved); }
          catch (e) { arrivalError = String(e?.message || e); }
        }
      }
      await env.OQC.put("lastrun", JSON.stringify({
        at: stampNow(), trigger, cron, ok: true,
        count: p.ok, mapOk: p.mapOk,
        carried: Array.isArray(p.carried) ? p.carried.length : (p.carried || 0),
        budgetUsed: isMaps ? p.budgetUsedMaps : p.budgetUsed,
        errors: isMaps ? p.mapErrors : p.errors,
        ...(isMaps ? {} : {
          mailSent: notifyResult?.sent ?? 0,
          mailBookings: notifyResult?.bookings ?? [],
          mailError: notifyError,
          arrivalSent: arrivalResult?.sent ?? 0,
          arrivalBookings: arrivalResult?.bookings ?? [],
          arrivalError: arrivalError
        })
      }));

    })().catch(e => env.OQC.put("lastrun", JSON.stringify({
      at: stampNow(), trigger, cron, ok: false, error: String(e.message || e)
    }))));
  }
};

/* ---------- 에러 로그 누적 ----------
   [cron] / [retry-N] 태그만 저장. [manual] REFRESH는 저장 안 함.
   KV "errorLog" 에 최대 50개 유지 (7일 TTL). */
async function appendErrorLog(env, entries) {
  if (!entries || !entries.length) return;
  const kst = t => {
    const d = new Date(typeof t === "number" ? t : Date.now());
    return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(11, 19);
  };
  const newRows = entries.map(e => ({ t: kst(), tag: e.tag, msg: e.msg }));
  let existing = [];
  try { existing = JSON.parse(await env.OQC.get("errorLog") || "[]"); } catch (_) {}
  const combined = [...existing, ...newRows].slice(-50);
  await env.OQC.put("errorLog", JSON.stringify(combined), { expirationTtl: 7 * 24 * 3600 }).catch(() => {});
}

/* ---------- 세션 로그 (성공/실패 모두 기록) ----------
   KV "sessionLog" 에 최대 200개 유지 (14일 TTL)
   { t, date, ok, tag, booking, attempt, code, loc } */
async function appendSessionLog(env, entries) {
  if (!entries || !entries.length) return;
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  const date = now.toISOString().slice(5, 10).replace('-', '/'); // MM/DD
  const time = now.toISOString().slice(11, 16);                  // HH:MM
  const newRows = entries.map(e => ({
    t: Date.now(), date, time,
    ok: e.ok,
    tag: e.tag || 'cron',
    booking: e.booking,
    attempt: e.attempt || 1,
    round: e.round || null,
    code: e.code || null,
    loc: e.loc || null
  }));
  let existing = [];
  try { existing = JSON.parse(await env.OQC.get("sessionLog") || "[]"); } catch (_) {}
  const combined = [...existing, ...newRows].slice(-200);
  await env.OQC.put("sessionLog", JSON.stringify(combined), { expirationTtl: 14 * 24 * 3600 }).catch(() => {});
}

/* rev.20 실험: 일정 수집 실행 요약 { t, tag, n, ok, pageTries, queryReqs, sessions, sec } */
async function appendRetryExp(env, row) {
  let existing = [];
  try { existing = JSON.parse(await env.OQC.get("retryExp") || "[]"); } catch (_) {}
  const combined = [...existing, { t: Date.now(), ...row }].slice(-500);
  await env.OQC.put("retryExp", JSON.stringify(combined), { expirationTtl: 30 * 24 * 3600 }).catch(() => {});
}
