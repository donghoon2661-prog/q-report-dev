/* ── PS3 / PS5 고정 항로 좌표
   출처: HMM Tracking Map 실제 항로 기반
   PS3: PKG → SIN → VUNG TAU → YANTIAN → 대만동쪽 → 일본근해 → 태평양 → LA
   PS5: PKG → SIN → VUNG TAU → HAI PHONG → 중국해안 → 대만해협 → 일본근해 → 태평양 → LA ── */
const ROUTE_PS3 = [
  [2.937, 101.301],   /* PORT KLANG */
  [1.251, 103.727],   /* SINGAPORE */
  [10.33, 107.07],    /* BA RIA VUNG TAU */
  [16.0,  111.5],     /* 남중국해 */
  [22.28, 114.17],    /* YANTIAN, SHENZHEN */
  [24.0,  119.5],     /* 대만 동쪽 */
  [28.0,  130.0],     /* 일본 규슈 남쪽 */
  [35.0,  141.0],     /* 일본 근해 */
  [40.0,  155.0],     /* 북태평양 진입 */
  [47.0,  175.0],     /* 북태평양 중간 */
  [47.0, -170.0],     /* 날짜변경선 통과 */
  [43.0, -150.0],     /* 태평양 동부 */
  [36.0, -130.0],     /* LA 접근 */
  [33.76, -118.27],   /* LOS ANGELES */
];

const ROUTE_PS5 = [
  [2.937, 101.301],   /* PORT KLANG */
  [1.251, 103.727],   /* SINGAPORE */
  [10.33, 107.07],    /* BA RIA VUNG TAU */
  [16.5,  107.5],     /* 베트남 해안 북상 */
  [20.93, 107.08],    /* HAI PHONG */
  [21.5,  108.5],     /* 통킹만 */
  [22.5,  113.5],     /* 중국 광둥 해안 */
  [24.0,  118.0],     /* 대만 해협 */
  [26.0,  121.5],     /* 대만 북쪽 */
  [30.0,  130.0],     /* 일본 규슈 */
  [35.0,  141.0],     /* 일본 근해 */
  [40.0,  155.0],     /* 북태평양 진입 */
  [47.0,  175.0],     /* 북태평양 중간 */
  [47.0, -170.0],     /* 날짜변경선 통과 */
  [43.0, -150.0],     /* 태평양 동부 */
  [36.0, -130.0],     /* LA 접근 */
  [33.76, -118.27],   /* LOS ANGELES */
];

/* 노선 판별: svc 우선, 없으면 names 기반 추정
   반환: { svc: 'PS3'|'PS5'|null, inferred: true|false } */
function detectService(s) {
  if (s.svc === 'PS3' || s.svc === 'PS5') return { svc: s.svc, inferred: false };
  const names = Array.isArray(s.names) ? s.names.join(',').toUpperCase() : '';
  if (names.includes('HAI PHONG')) return { svc: 'PS5', inferred: true };
  if (names.includes('YANTIAN'))   return { svc: 'PS3', inferred: true };
  return { svc: null, inferred: false };
}

/* 노선별 항로 좌표 반환 (경도 래핑 포함) */
function getServiceRoute(svc) {
  const r = svc === 'PS3' ? ROUTE_PS3 : svc === 'PS5' ? ROUTE_PS5 : null;
  if (!r) return null;
  return r.map(p => p[1] < -30 ? [p[0], p[1] + 360] : p);
}

/* ===== map.js — 지도 · 좌표 · 위치 계산 ===== */

/* ---------- 안전한 timestamp 파싱 ----------
   v가 이미 timezone 정보를 포함하면 Z를 붙이지 않는다 */
function safeDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(s);
  const iso = hasZone ? s : s.replace(" ", "T") + "Z";
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t) : null;
}
const safeT = v => { const d = safeDate(v); return d ? d.getTime() : null; };

/* ---------- 진행바(rail) ---------- */
function railInfo(s){
  const legs = Array.isArray(s.legs) ? s.legs : [];
  if(!legs.length) return null;
  const nodes = [{ name: shortPort(legs[0].pol), arr: null, dep: legs[0].etd }];
  legs.forEach((l,i)=>{ nodes.push({ name: shortPort(l.pod), arr: l.eta, dep: legs[i+1] ? legs[i+1].etd : null }); });
  const merged = [];
  nodes.forEach(n=>{
    const prev = merged[merged.length-1];
    if(prev && prev.name === n.name){ prev.dep = n.dep || prev.dep; prev.arr = prev.arr || n.arr; }
    else merged.push({...n});
  });
  if(merged.length < 2) return null;
  const now = Date.now();
  const T = safeT;
  const last = merged.length-1;
  let i = 0, f = 0, atPort = true;
  for(let k=0;k<merged.length;k++){
    const dep = T(merged[k].dep), nextArr = T(merged[k+1] && merged[k+1].arr);
    const arr = T(merged[k].arr);
    if(arr && now < arr){ i = Math.max(0,k-1); f = 1; atPort = true; break; }
    if(dep && now < dep){ i = k; f = 0; atPort = true; break; }
    if(dep && nextArr && now >= dep && now < nextArr){ i = k; f = Math.min(1,(now-dep)/(nextArr-dep)); atPort = false; break; }
    i = k; f = 0; atPort = true;
  }
  if(i >= last){ i = last-1; f = 1; atPort = true; }
  const names = merged.map(n=>n.name);
  return {
    nodes: merged, names, i, f, atPort,
    pct: (i + f) / last,
    phase: atPort ? `${names[Math.min(i + (f>=1?1:0), last)]} — berthed` : `${names[i]} → ${names[i+1]}`
  };
}

/* ---------- 항로 합성 ---------- */
function synthRoute(s){
  if(Array.isArray(s.route) && s.route.length>=2) return false;
  const legs = Array.isArray(s.legs) ? s.legs : [];
  if(!legs.length) return false;
  const names = [shortPort(legs[0].pol)];
  legs.forEach(l=> names.push(shortPort(l.pod)));
  const merged=[], route=[];
  for(const n of names){
    if(merged.length && merged[merged.length-1]===n) continue;
    const xy = PORTXY[n];
    if(!xy) return false;
    merged.push(n); route.push(xy);
  }
  if(route.length<2) return false;
  const T = safeT;
  const now = Date.now();
  let idx=0, ratio=0;
  for(let k=0;k<legs.length;k++){
    const dep=T(legs[k].etd), arr=T(legs[k].eta);
    if(dep && arr && now>=dep && now<arr){ idx=k; ratio=Math.min(1,(now-dep)/(arr-dep)); break; }
    if(arr && now>=arr) idx=Math.min(k+1, route.length-2);
  }
  s.route=route; s.names=merged; s.idx=idx; s.ratio=ratio; s.routeSynth=true;
  return true;
}

/* ---------- 좌표 유틸 ---------- */
const wrap = p => [p[0], p[1] < -30 ? p[1] + 360 : p[1]];
const unwrap = l => ((l + 180) % 360) - 180;

function locate(s){
  if(!Array.isArray(s.route) || s.route.length < 2) return null;
  const nm = portNames(s);

  /* etaActual(POD 실제 도착)이면 dense/non-dense 구분 없이 항상 100% 도착으로 처리
     (hasDensePos 분기보다 먼저 체크 — dense route라도 도착한 배는 무조건 100%)
     POD 접안(podBerthingActual)이거나 HMM 위치(idx)가 마지막 기항지를 가리킬 때도 도착지에 있는 것이다.
     그대로 두면 아래에서 idx가 마지막 구간 시작점으로 잘려 75% 같은 값이 나온다(KULM74959200). */
  const posRoute = (Array.isArray(s.rawRoute) && s.rawRoute.length >= 2) ? s.rawRoute : s.route;
  const atLastPort = Number.isFinite(s.idx) && s.idx >= posRoute.length - 1;
  if (s.etaActual || s.podBerthingActual || atLastPort) {
    const r = posRoute.map(wrap);
    const last = r[r.length - 1];
    return { pos: last, i: r.length - 2, f: 1, names: nm,
      from: nm[nm.length - 2] || nm[0], to: nm[nm.length - 1],
      phase: `${nm[nm.length - 1]} — berthed`, atPort: true, pct: 1 };
  }

  const idx = Number.isFinite(s.idx) ? s.idx : 0;
  const f   = Number.isFinite(s.ratio) ? Math.max(0, Math.min(1, s.ratio)) : 0;

  /* segBounds + dense route: 선박 마커를 실제 항로 위에 배치 */
  const hasDensePos = Array.isArray(s.segBounds) && s.segBounds.length >= 2
    && Array.isArray(s.rawRoute) && s.rawRoute.length >= 2
    && s.route.length > 10;

  let pos, atPort, done, total;

  if (hasDensePos) {
    /* dense route(s.route)와 segBounds를 이용해 정확한 위치 계산
       segBounds[idx]   = 이 구간의 시작 인덱스
       segBounds[idx+1] = 다음 구간 시작(= 이 구간 끝 다음) 또는 마지막 유효 인덱스 */
    const safeIdx = Math.max(0, Math.min(idx, s.rawRoute.length - 2));
    const sb = s.segBounds;
    const segStart = sb[safeIdx];
    /* idx+1이 마지막 waypoint면 sb[idx+1]은 마지막 유효 인덱스(inclusive) */
    const segEnd   = (safeIdx + 1 < sb.length) ? sb[safeIdx + 1] : (s.route.length - 1);

    /* segEnd가 segStart보다 큰 경우만 interpolation, 같으면 시작점 사용 */
    let denseA, denseB, segF;
    if (segEnd > segStart) {
      /* 구간 내 정확한 인덱스 */
      const span = segEnd - segStart;
      const raw  = segStart + span * f;
      const lo   = Math.floor(raw);
      const hi   = Math.min(lo + 1, segEnd);
      segF = raw - lo;
      denseA = s.route[lo];
      denseB = s.route[hi];
    } else {
      denseA = denseB = s.route[segStart] || s.route[0];
      segF = 0;
    }

    if (!denseA || !denseB) {
      /* fallback: dense route 자체를 선형 보간 */
      const r2 = s.route.map(wrap);
      const i2 = Math.max(0, Math.min(safeIdx, r2.length - 2));
      const a2 = r2[i2], b2 = r2[i2+1];
      pos = a2 && b2 ? [a2[0]+(b2[0]-a2[0])*f, a2[1]+(b2[1]-a2[1])*f] : wrap(s.route[0]);
    } else {
      const wa = wrap(denseA), wb = wrap(denseB);
      pos = [wa[0]+(wb[0]-wa[0])*segF, wa[1]+(wb[1]-wa[1])*segF];
    }
    atPort = f < 0.01;
    done = safeIdx + f;
    total = Math.max(1, s.rawRoute.length - 1);

  } else {
    /* 기존 로직: rawRoute(또는 route) 직선 보간 */
    const posRoute = (Array.isArray(s.rawRoute) && s.rawRoute.length >= 2) ? s.rawRoute : s.route;
    const r = posRoute.map(wrap);
    const i = Math.max(0, Math.min(idx, r.length - 2));
    const a = r[i], b = r[i+1];
    if(!a || !b) return null;
    pos = [a[0]+(b[0]-a[0])*f, a[1]+(b[1]-a[1])*f];
    atPort = f < 0.01;
    done = i + f;
    total = Math.max(1, r.length - 1);
  }

  const safeI = Math.max(0, Math.min(idx, nm.length - 2));

  /* 이벤트 기반 displayPosition 오버라이드 */
  const disp = getDisplayCoord(s);
  const c = disp ? disp.coord : null;
  const finalPos    = c ? [c[0], c[1] < -30 ? c[1] + 360 : c[1]] : pos;
  const finalAtPort = c ? true : atPort;
  const finalPhase  = c
    ? `${disp.loc} — berthed`
    : (atPort ? `${nm[safeI]} — berthed` : `${nm[safeI]} → ${nm[safeI+1]}`);

  return { pos: finalPos, i: safeI, f, names: nm, from: nm[safeI], to: nm[safeI+1],
    phase: finalPhase, atPort: finalAtPort, pct: done / total };
}

/* ---------- displayPosition: 이벤트 기반 지도 표시 위치 ----------
   원본 routePoints는 변경하지 않고 표시 위치만 별도 계산.
   events를 최신→과거 순으로 탐색하여:
   - IGNORE  → 건너뜀
   - ANCHOR  → PORT_COORDS[statusLoc] (없으면 routePoints fallback)
   - TRANSIT → routePoints
   위 세 분류 중 어느 것도 없으면 routePoints 사용 */

const PORT_COORDS = {
  "PORT KLANG,MALAYSIA": [3.0007, 101.3925],   // Westports
  "SINGAPORE":           [1.2630, 103.7960],   // Pasir Panjang
  "LOS ANGELES, CA":     [33.7395, -118.2620], // LA항
};

const EV_ANCHOR = new Set([
  "Feeder Loading at POL",
  "Feeder Arrival at T/S Port",
  "Feeder Discharged at T/S Port",
  "Vessel Loading at POL",
  "Vessel Arrival at T/S Port",
  "Vessel Berthing at T/S Port",
  "Vessel Loading at T/S Port",
  "Vessel Discharged at T/S Port",
  "Vessel Arrival at POD",
  "Vessel Berthing at POD",
  "Vessel Discharged at POD",
]);

const EV_TRANSIT = new Set([
  "Vessel Departure from POL",
  "Vessel Departure from T/S Port",
]);

function getDisplayCoord(s) {
  const events = Array.isArray(s.events) ? s.events : [];
  for (const ev of events) {
    const status = ev.status || "";
    const loc    = ev.loc    || "";
    if (EV_ANCHOR.has(status)) {
      const coord = PORT_COORDS[loc];
      if (coord) return { coord, loc }; // { coord: [lat,lng], loc: "PORT KLANG,MALAYSIA" 등 }
      return null; // statusLoc이 PORT_COORDS에 없으면 routePoints fallback
    }
    if (EV_TRANSIT.has(status)) {
      return null; // 출항 이벤트 → routePoints
    }
    // IGNORE → 계속 탐색
  }
  return null; // events 없거나 위치 이벤트 없음 → routePoints
}

/* ---------- MAP ---------- */
let map, markers=[], tileLayer, usaGroup;
let mapUserTouched = false;

/* 모바일·카드 화면(폭 ≤900px 또는 force-cards)에서는 지도를 더 작게 축소하고, 전체 노선이 한눈에 보이게 맞춘다 */
function isCompactMap(){
  try{
    if (document.documentElement.classList.contains('force-cards')) return true;
    return !!(window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
  }catch(_){ return false; }
}
/* 지도 위의 모든 노선·마커를 한 화면에 맞춘다(사용자가 지도를 만지기 전까지만, 모바일 전용) */
window.fitAllRoutes = function(){
  try{
    if(!map || mapUserTouched || !isCompactMap()) return;
    let b = null;
    map.eachLayer(l=>{
      if(l === tileLayer) return;
      let lb = null;
      if(l instanceof L.Polyline) lb = l.getBounds();
      else if(l.getLatLng) lb = L.latLngBounds([l.getLatLng(), l.getLatLng()]);
      if(lb && lb.isValid()) b = b ? b.extend(lb) : L.latLngBounds(lb.getSouthWest(), lb.getNorthEast());
    });
    if(b && b.isValid()) map.fitBounds(b.pad(0.06), {animate:false, maxZoom:4});
  }catch(e){ /* 맞춤 실패는 무시 */ }
};

function initMap(data){
  if(map){ try{ map.remove(); }catch(_){} map = null; tileLayer = null; }
  markers = [];
  const compact = isCompactMap();
  mapUserTouched = false;
  map = L.map('map',{worldCopyJump:false,minZoom:compact?0:2,zoomSnap:0.25,zoomDelta:0.5}).setView([25,175],3);
  try{ map.getContainer().addEventListener('pointerdown',()=>{ mapUserTouched = true; },{once:true}); }catch(_){}
  tileLayer = L.tileLayer(TILE[THEME],
    {attribution:'&copy; OpenStreetMap &copy; CARTO', subdomains:'abcd', maxZoom:10}).addTo(map);
  usaGroup = L.layerGroup().addTo(map);

  const portSeen = {};
  const routeDrawn = {};   /* 같은 항로선을 선적마다 겹쳐 그리면 점선이 실선처럼 보인다 — 항로당 한 번만 */
  /* 미국 항로선은 하나만 그린다(11-09 대장님): 바다 위에서 배가 가장 많이 모인 지점의 항로 */
  const routeKey = s => s.route.length + '|' + s.route[0] + '|' + s.route[s.route.length - 1];
  const seaCount = {};
  let keepRoute = null, keepN = 0;
  data.shipments.forEach(s=>{
    if (!Array.isArray(s.route) || s.route.length <= 10) return;
    const here = locate(s);
    if (!here || here.atPort) return;
    const at = here.pos[0].toFixed(1) + ',' + here.pos[1].toFixed(1);
    seaCount[at] = (seaCount[at] || 0) + 1;
    if (seaCount[at] > keepN) { keepN = seaCount[at]; keepRoute = routeKey(s); }
  });

  data.shipments.forEach(s=>{
    if (!Array.isArray(s.route) || s.route.length <= 10 || routeKey(s) !== keepRoute) return;
    const det = detectService(s);
    /* dense route: marnet routing 완료 상태 (route 좌표가 기항지보다 훨씬 많음) */
    const hasDense = Array.isArray(s.route) && s.route.length > 10;
    /* 기항지 마커용 좌표: rawRoute(원본 기항지) 우선, 없으면 route */
    const portRoute = (Array.isArray(s.rawRoute) && s.rawRoute.length >= 2) ? s.rawRoute : s.route;
    const svcRoute = hasDense ? null : (det.svc ? getServiceRoute(det.svc) : null);
    if (!hasDense && !svcRoute && (!Array.isArray(s.route) || s.route.length < 2)) {
      return;
    }

    if (hasDense) {
      /* marnet dense route — unwrapCoords 완료된 연속 경도, 선사 무관 */
      const rk = s.route.length + '|' + s.route[0] + '|' + s.route[s.route.length - 1];
      if (!routeDrawn[rk]) L.polyline(s.route, {
        color: cssVar('--buoy', '#FF6B35'), weight: 1.5, opacity: 0.9, dashArray: '4,4'
      }).addTo(usaGroup);
      routeDrawn[rk] = 1;
      /* 기항지 마커: rawRoute 기반 */
      const r = portRoute.map(wrap);
      r.forEach((p,k)=>{
        const key = p[0].toFixed(2)+","+p[1].toFixed(2);
        if(portSeen[key]) return; portSeen[key]=1;
        L.circleMarker(p,{radius:4,color:cssVar('--fog','#8AA4B5'),weight:1.5,
                          fillColor:cssVar('--ink','#07141C'),fillOpacity:1})
          .bindTooltip(s.names[k] || ("P"+(k+1)),{className:'vsl-tip',direction:'top'}).addTo(usaGroup);
      });
    } else if (svcRoute) {
      /* HMM 실제 항로가 아직 없는 선적: 수동 대체 항로는 그리지 않고 기항지만 찍는다(11-09 대장님) */
      const r = portRoute.map(wrap);
      r.forEach((p,k)=>{
        const key = p[0].toFixed(2)+","+p[1].toFixed(2);
        if(portSeen[key]) return; portSeen[key]=1;
        L.circleMarker(p,{radius:4,color:cssVar('--fog','#8AA4B5'),weight:1.5,
                          fillColor:cssVar('--ink','#07141C'),fillOpacity:1})
          .bindTooltip(s.names[k] || ("P"+(k+1)),{className:'vsl-tip',direction:'top'}).addTo(usaGroup);
      });
    } else {
      /* UNKNOWN — 기항지 마커만 */
      const r = portRoute.map(wrap);
      r.forEach((p,k)=>{
        const key = p[0].toFixed(2)+","+p[1].toFixed(2);
        if(portSeen[key]) return; portSeen[key]=1;
        L.circleMarker(p,{radius:4,color:'#E53935',weight:1.5,
                          fillColor:cssVar('--ink','#07141C'),fillOpacity:1})
          .bindTooltip(s.names[k] || ("P"+(k+1)),{className:'vsl-tip',direction:'top'}).addTo(usaGroup);
      });
    }
  });

  /* 0.05도 이내 같은 위치 → 클러스터링 */
  const CLUSTER_D = 0.05;
  /* 같은 배에 실린 부킹은 일정 추정 위치가 조금 달라도 한 마커로(2026-12-14 ONE HONOLULU 0232E 두 개로 보임).
     환적항 출항(tsDepActual)이 끝난 부킹은 모선 선명+항차, 아직이면 피더 선명으로 본다. 출항 전은 묶지 않는다. */
  const shipKey = s => {
    if (!s) return '';
    if (s.tsDepActual && s.vessel) return 'M:' + s.vessel + '|' + (s.voyage || '');
    if (s.polDepActual && s.feeder) return 'F:' + s.feeder;
    return '';
  };
  const located = data.shipments.map((s, idx) => {
    const L2 = locate(s);
    if (!L2) return null;
    return { s, idx, L2, lat: L2.pos[0], lng: L2.pos[1] };
  });

  /* 클러스터 그룹 생성 */
  const clusters = [];
  const assigned = new Array(located.length).fill(false);
  for (let i = 0; i < located.length; i++) {
    if (!located[i] || assigned[i]) continue;
    const grp = [i];
    for (let j = i + 1; j < located.length; j++) {
      if (!located[j] || assigned[j]) continue;
      const dlat = Math.abs(located[i].lat - located[j].lat);
      const dlng = Math.abs(located[i].lng - located[j].lng);
      const sameShip = shipKey(located[i].s) && shipKey(located[i].s) === shipKey(located[j].s);
      if (sameShip || (dlat <= CLUSTER_D && dlng <= CLUSTER_D)) { grp.push(j); assigned[j] = true; }
    }
    assigned[i] = true;
    clusters.push(grp);
  }

  /* 클러스터별 마커 생성
     markers[i] = i번째 shipment의 마커 (app.js select()가 목록 인덱스로 찾음)
     클러스터에 묶인 shipment들은 모두 같은 클러스터 마커를 가리킨다 */
  markers = new Array(data.shipments.length).fill(null);
  clusters.forEach(grp => {
    const first = located[grp[0]];
    const lat = first.lat, lng = first.lng;
    const count = grp.length;
    const atPort = grp.every(i => located[i].L2.atPort);

    if (count === 1) {
      /* 단독 마커 */
      const { s, idx, L2 } = first;
      const m = L.circleMarker([lat, lng], {
        radius: 8, color: cssVar('--buoy','#FF6B35'), weight: 2,
        fillColor: '#FF6B35', fillOpacity: L2.atPort ? 1 : 0.45
      }).addTo(usaGroup);
      m.bindTooltip(`${s.vessel} ${s.voyage}`, {className:'vsl-tip', direction:'top', offset:[0,-6]});
      m.on('click', () => { select(s, idx, false); showPO(s, idx); });
      markers[idx] = m;
    } else {
      /* 클러스터 마커 — 숫자 표시 */
      const vessels = [...new Set(grp.map(i => `${located[i].s.vessel} ${located[i].s.voyage}`))].map(v => {
        const n = grp.filter(i => `${located[i].s.vessel} ${located[i].s.voyage}` === v).length;
        return n > 1 ? `${v} · ${n} shipments` : v;
      }).join('<br>');
      const icon = L.divIcon({
        className: '',
        html: `<div style="width:28px;height:28px;border-radius:50%;background:#FF6B35;border:2px solid #FF6B35;opacity:${atPort?1:0.7};display:flex;align-items:center;justify-content:center;font-family:'IBM Plex Mono',monospace;font-size:11px;font-weight:600;color:#07141C;line-height:1">${count}</div>`,
        iconSize: [28, 28], iconAnchor: [14, 14]
      });
      const m = L.marker([lat, lng], { icon }).addTo(usaGroup);
      m.bindTooltip(vessels, {className:'vsl-tip', direction:'top', offset:[0,-14]});
      m.on('click', () => {
        const { s, idx } = located[grp[0]];
        select(s, idx, false); showPO(s, idx);
      });
      grp.forEach(i => { markers[located[i].idx] = m; });
    }
  });
  const uniq = [...new Set(markers.filter(Boolean))];
  if(uniq.length) map.fitBounds(L.featureGroup(uniq).getBounds().pad(0.35));
  if (typeof window.onMapReady === 'function') { try { window.onMapReady(map, usaGroup); } catch (e) { console.error(e); } }
  window.fitAllRoutes();
}
