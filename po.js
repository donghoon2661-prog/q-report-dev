/* ===== po.js — PO 매핑 · 갤러리 · T/S 체류일 ===== */

const PO_KEY  = "oqc_po_map_v1";
const KEY_KEY = "oqc_refresh_key";
const PO_URL  = API.replace(/\/data$/,"") + "/po";
const HIST_URL = API.replace(/\/data$/,"") + "/history";
let HIST = {};
let PO = {}, POETA = {}, PHOTOS = {};

async function loadHistory(){
  try{
    const r = await fetch(HIST_URL,{cache:"no-store"});
    HIST = r.ok ? (await r.json() || {}) : {};
  }catch(_){ HIST = {}; }
  return HIST;
}

async function loadPO(){
  try{
    const r = await fetch(PO_URL, {cache:"no-store"});
    if(!r.ok) throw new Error(r.status);
    const j = await r.json() || {};
    PO     = j.po  || j;
    POETA  = j.eta || {};
    PHOTOS = j.photos || {};
    try{ localStorage.setItem(PO_KEY, JSON.stringify({po:PO,eta:POETA,photos:PHOTOS,cachedAt:new Date().toISOString().slice(0,16).replace("T"," ")})); }catch(_){}
  }catch(_){
    try{
      const c = JSON.parse(localStorage.getItem(PO_KEY) || "{}") || {};
      PO = c.po || c; POETA = c.eta || {}; PHOTOS = c.photos || {};
      /* 캐시 사용 중임을 UI에 표시 */
      const cachedAt = c.cachedAt || null;
      const el = document.getElementById("rstatus");
      if(el && cachedAt) el.innerHTML += ` <span style="color:var(--buoy);font-size:11px">(PO: cached ${cachedAt})</span>`;
    }catch(__){ PO = {}; POETA = {}; PHOTOS = {}; }
  }
  return PO;
}

async function getKey(){
  let k = "";
  try{ k = localStorage.getItem(KEY_KEY) || ""; }catch(_){}
  if(!k){
    k = (prompt("Enter the refresh key to save PO mapping to the server:")||"").trim();
    if(k){ try{ localStorage.setItem(KEY_KEY,k); }catch(_){} }
  }
  return k;
}
function forgetKey(){ try{ localStorage.removeItem(KEY_KEY); }catch(_){} }

async function savePO(patch, mode, etaPatch, photoPatch){
  const key = await getKey();
  if(!key) return {ok:false, msg:"No key entered — nothing was saved."};
  const r = await fetch(PO_URL, {
    method:"POST",
    headers:{"Content-Type":"application/json","X-Refresh-Key":key},
    body: JSON.stringify({po:patch, eta:etaPatch||{}, photos:photoPatch||{}, mode:mode||"merge"})
  });
  const res = await r.json().catch(()=>({}));
  if(!r.ok){
    if(r.status===401) forgetKey();
    return {ok:false, msg: res.error || ("Save failed ("+r.status+")")};
  }
  PO = res.po || {}; POETA = res.eta || {}; PHOTOS = res.photos || {};
  try{ localStorage.setItem(PO_KEY, JSON.stringify({po:PO,eta:POETA,photos:PHOTOS})); }catch(_){}
  return {ok:true, res};
}

function parsePO(text){
  const map = {}, eta = {}, photos = {}, bad = [];
  let cur = null, n = 0;
  const normDate = v => {
    const d = String(v||"").trim().replace(/[./]/g,"-");
    if(!/^\d{4}-\d{1,2}-\d{1,2}$/.test(d)) return null;
    const [y,m,dd] = d.split("-");
    return `${y}-${String(m).padStart(2,"0")}-${String(dd).padStart(2,"0")}`;
  };
  text.split(/\r?\n/).forEach((line,ln)=>{
    if(!line.trim()) return;
    const ph = line.trim().match(/^(\S+)[\s,\t]+(https?:\/\/\S*pcloud\S*)$/i);
    if(ph){
      const code = (ph[2].match(/[?&]code=([A-Za-z0-9_-]+)/)||[])[1];
      if(code) photos[ph[1].trim().toUpperCase()] = code;
      return;
    }
    const solo = line.trim().match(/^([A-Z]{4}\d{8})[\s,\t]+(\S+)?\s*$/i);
    if(solo){
      cur = solo[1].toUpperCase();
      const d = normDate(solo[2]);
      if(d) eta[cur] = d;
      if(!map[cur]) map[cur] = [];
      return;
    }
    const parts = line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/);
    const left  = (parts[0]||"").trim();
    const right = (parts[1]||"").trim().toUpperCase();
    const third = (parts[2]||"").trim();
    if(right){
      if(!/^[A-Z]{4}\d{8}$/.test(right)){ bad.push(ln+1); return; }
      cur = right;
      const d = normDate(third);
      if(d) eta[cur] = d;
    }
    if(!left) return;
    if(!cur){ bad.push(ln+1); return; }
    (map[cur] = map[cur] || []).push(left);
    n++;
  });
  return { map, eta, photos, bad, n };
}

function poSummary(booking){
  const list = PO[booking];
  if(!list || !list.length) return "";
  const lots = {};
  list.forEach(v=>{ const m=v.match(/^(\S+)/); const k=m?m[1]:v; lots[k]=(lots[k]||0)+1; });
  const parts = Object.keys(lots).map(k=>`${k} ×${lots[k]}`);
  return `${parts.join(", ")} (${list.length})`;
}

/* ---------- 매핑 개별 삭제 ---------- */
const escAttr = s => String(s).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
const lotOf = v => { const m = String(v).match(/^(\S+)/); return m ? m[1] : String(v); };

/* 표 LOTS 칸 — LOT별 칩, 각 칩의 ✕로 그 LOT만 뺄 수 있다 */
function poChipsHTML(k){
  const list = PO[k] || [];
  if(!list.length) return "—";
  const lots = {};
  list.forEach(v=>{ const l = lotOf(v); lots[l] = (lots[l]||0)+1; });
  const chips = Object.keys(lots).map(l=>
    `<span class="lotchip">${escAttr(l)} ×${lots[l]}<button class="polotdel" data-b="${escAttr(k)}" data-lot="${escAttr(l)}" title="Remove ${escAttr(l)} from ${escAttr(k)}" aria-label="Remove ${escAttr(l)}">✕</button></span>`);
  return `${chips.join(", ")} (${list.length})`;
}

/* 서버의 최신 매핑을 받아 일부만 고친 뒤 통째로 저장(replace)한다.
   최신본을 못 받으면 저장하지 않고, 한 번에 사라지는 항목이 예상보다 많으면 중단한다
   (replace가 서버 데이터를 비워 버리는 사고 방지). */
async function editMapping(mutate){
  let j;
  try{
    const r = await fetch(PO_URL,{cache:"no-store"});
    if(!r.ok) throw new Error("HTTP "+r.status);
    j = await r.json();
  }catch(e){ return {ok:false, msg:"Couldn't load the latest mapping — "+(e.message||e)}; }
  if(!j || typeof j.po!=="object" || j.po===null || Array.isArray(j.po))
    return {ok:false, msg:"Unexpected server response — nothing was changed."};
  const po = j.po, eta = j.eta||{}, photos = j.photos||{};
  const count = () => Object.keys(po).length + Object.keys(eta).length + Object.keys(photos).length;
  const before = count();
  mutate(po, eta, photos);
  if(before - count() > 3) return {ok:false, msg:"Too many entries would be removed — nothing was changed."};
  return savePO(po, "replace", eta, photos);
}

async function onPoTableClick(e){
  const rowBtn = e.target.closest(".podel"), lotBtn = e.target.closest(".polotdel");
  if(!rowBtn && !lotBtn) return;
  const st = document.getElementById("postatus");
  let out, done;
  if(rowBtn){
    const b = rowBtn.dataset.b;
    if(!confirm(`Delete ALL mapping data for ${b}?\n(PO/containers, original ETA and photo link)\nThis can't be undone.`)) return;
    out = await editMapping((po,eta,ph)=>{ delete po[b]; delete eta[b]; delete ph[b]; });
    done = `${b} deleted`;
  }else{
    const b = lotBtn.dataset.b, lot = lotBtn.dataset.lot;
    const n = (PO[b]||[]).filter(v=>lotOf(v)===lot).length;
    if(!confirm(`Remove "${lot}" (${n} entr${n===1?"y":"ies"}) from ${b}?\nThis can't be undone.`)) return;
    out = await editMapping(po=>{
      const rest = (po[b]||[]).filter(v=>lotOf(v)!==lot);
      if(rest.length) po[b] = rest; else delete po[b];
    });
    done = `${lot} removed from ${b}`;
  }
  if(out.ok){ renderPOTable(); try{ if(CUR) render(CUR); }catch(err){ console.warn('render after delete', err); } }
  if(st) st.textContent = out.ok ? done + " — saved to server." : "Not deleted — " + out.msg;
}

let PO_SHOW_ARRIVED = false;
function renderPOTable(){
  const el = document.getElementById("potable");
  if(!el) return;
  const etdOf = b => {
    const sh = CUR && (CUR.shipments||[]).find(x=>x.booking===b);
    return sh ? (TS(sh.polDep) ?? TS(sh.eta) ?? Infinity) : Infinity;
  };
  const keys = [...new Set([].concat(
    Object.keys(PO||{}), Object.keys(POETA||{}), Object.keys(PHOTOS||{})
  ))].sort((a,b)=>{
    /* ORIGINAL ETA 오름차순 — ETA 없는 부킹은 뒤로, 같으면 ETD → 부킹번호순 */
    const ea = POETA[a] || "9999-99-99", eb = POETA[b] || "9999-99-99";
    if(ea !== eb) return ea < eb ? -1 : 1;
    const d = etdOf(a) - etdOf(b);
    return d || String(a).localeCompare(String(b));
  });
  if(!keys.length){ el.innerHTML=""; return; }
  /* 숨김 기준: ACTUAL POD 확인(etaActual)된 부킹, 또는 수집 대상에서 빠졌고 원 ETA가 오늘 이전인 부킹.
     데이터는 그대로 두고 표시만 거른다. */
  const today = new Date().toISOString().slice(0,10);
  const isArrived = k => {
    const sh = CUR && (CUR.shipments||[]).find(x=>x.booking===k);
    if(sh) return !!sh.etaActual;
    const e = POETA[k];
    return !!e && e < today;
  };
  const arrivedKeys = keys.filter(isArrived);
  const shown = PO_SHOW_ARRIVED ? keys : keys.filter(k=>!isArrived(k));
  el.innerHTML = (arrivedKeys.length
      ? `<p class="note"><button class="btn ghost" id="poarrived">${PO_SHOW_ARRIVED?"Hide":"Show"} arrived (${arrivedKeys.length})</button></p>`
      : "")
    + `<table><thead><tr>
      <th>BOOKING</th><th>PKG ETD</th><th>LOTS</th><th>CNTR</th><th>PHOTOS</th><th>ORIGINAL ETA</th><th></th>
    </tr></thead><tbody>`
    + shown.map(k=>{
        const known  = CUR && CUR.shipments.some(s=>s.booking===k);
        const nCntr  = (PO[k]||[]).length;
        const hasPic = !!PHOTOS[k];
        const eta    = POETA[k] || null;
        return `<tr>
          <td class="b">${k}${known?"":'<span class="l">(not tracked)</span>'}</td>
          <td class="l">${(()=>{const sh=CUR&&(CUR.shipments||[]).find(x=>x.booking===k); return sh?fmtDT(sh.polDep):"—";})()}</td>
          <td class="l">${poChipsHTML(k)}</td>
          <td>${nCntr || "—"}</td>
          <td class="${hasPic?"yes":"no"}">${hasPic?"O":"X"}</td>
          <td class="${eta?"":"no"}">${eta || "N/A"}</td>
          <td><button class="podel" data-b="${escAttr(k)}" title="Delete all mapping data for ${escAttr(k)}" aria-label="Delete ${escAttr(k)}">✕</button></td>
        </tr>`;
      }).join("")
    + `</tbody></table>`;
  el.onclick = onPoTableClick;
  const tg = document.getElementById("poarrived");
  if(tg) tg.addEventListener("click", ()=>{ PO_SHOW_ARRIVED = !PO_SHOW_ARRIVED; renderPOTable(); });
}

async function applyPO(){
  const st = document.getElementById("postatus");
  const btn = document.getElementById("posave");
  const txt = document.getElementById("poin").value;
  if(!txt.trim()){ st.textContent="Nothing to apply."; return; }
  const { map, eta, photos, bad, n } = parsePO(txt);
  const keys = Object.keys(map);
  if(!keys.length && !Object.keys(photos).length){
    st.innerHTML = `No rows parsed. The first line must carry a booking number.`; return;
  }
  btn.disabled = true; st.textContent = "Saving to server…";
  const out = await savePO(map, "merge", eta, photos);
  btn.disabled = false;
  renderPOTable();
  if(CUR) render(CUR);
  const ph = Object.keys(photos);
  const parts = [];
  if(n) parts.push(`${n} PO row(s) → ${keys.length} booking(s)`);
  if(Object.keys(eta).length) parts.push(`${Object.keys(eta).length} original schedule date(s)`);
  if(ph.length) parts.push(`${ph.length} photo folder(s): ${ph.join(", ")}`);
  st.innerHTML = out.ok
    ? (parts.length ? parts.join(" · ") : "Nothing recognised") + ` — saved to server, visible on any device.`
      + (bad.length? ` Skipped line(s): ${bad.slice(0,8).join(", ")}${bad.length>8?"…":""}` : "")
    : `Not saved — ${out.msg}`;
}

async function clearPO(){
  const st = document.getElementById("postatus");
  const typed = prompt(
    "This deletes ALL mapping data on the server — PO/containers, original schedules and photo links.\n" +
    "It affects every device and cannot be undone.\n\nType  DELETE ALL  to continue:");
  if((typed||"").trim().toUpperCase() !== "DELETE ALL"){
    st.textContent = "Cancelled — nothing was deleted."; return;
  }
  st.textContent = "Clearing…";
  const out = await savePO({}, "replace", {}, {});
  renderPOTable();
  if(CUR) render(CUR);
  st.textContent = out.ok ? "Cleared on server." : ("Not cleared — " + out.msg);
}

/* ---------- T/S 체류일 ---------- */
function tsDwell(s){
  if(!s.tsArr || !s.tsDep) return null;
  const D = (a,b)=> (new Date(b+"Z") - new Date(a+"Z"))/86400000;
  const cur = D(s.tsArr, s.tsDep);
  if(!isFinite(cur)) return null;
  const first = (HIST[s.booking]||[]).find(e=>e.first);
  const plan = (first && first.tsArr && first.tsDep) ? D(first.tsArr, first.tsDep) : null;
  const departed = (s.events||[]).some(e=>{
    const m=(e.mode||"").toUpperCase(), st=(e.status||"").toUpperCase();
    return s.vessel && m.includes(s.vessel.toUpperCase()) && st.includes("DEPARTURE");
  });
  return { cur: Math.round(cur*10)/10, plan: plan===null ? null : Math.round(plan*10)/10,
    diff: plan===null ? null : Math.round((cur-plan)*10)/10, actual: departed };
}
function tsDwellHTML(s){
  const t = tsDwell(s);
  if(!t) return "";
  const lbl = t.actual ? "actual" : "scheduled";
  let extra = "";
  if(t.plan!==null && t.diff!==0){
    const cls = t.diff>0 ? "late" : "early";
    extra = ` <span class="dtag ${cls}">${t.diff>0?"+":""}${t.diff}d vs plan</span>`;
  }else if(t.plan!==null){ extra = ` <span class="dtag early">on plan</span>`; }
  const planTxt = t.plan!==null ? `plan ${t.plan}d → ` : "";
  return `<div class="tsdwell">T/S DWELL <b>${planTxt}${t.cur}d</b> <i>(${lbl})</i>${extra}
    <span class="dim">${fmtDT(s.tsArr)} → ${fmtDT(s.tsDep)}</span></div>`;
}

/* ---------- 로트 사진 (pCloud) ---------- */
const PC_API  = "https://api.pcloud.com";
const PC_PROXY = API.replace(/\/data$/,"") + "/pcloud";
const pcCache = {};

async function pcList(code, folderName){
  const key = code + "|" + (folderName||"");
  if(pcCache[key]) return pcCache[key];
  const u = `${PC_PROXY}?code=${encodeURIComponent(code)}`
          + (folderName?`&folder=${encodeURIComponent(folderName)}`:"");
  const r = await fetch(u,{cache:"no-store"});
  const j = await r.json();
  if(j.error) throw new Error(j.error);
  pcCache[key] = j;
  return j;
}
const pcThumb = (code,id,size) => `${PC_API}/getpubthumb?code=${encodeURIComponent(code)}&fileid=${id}&size=${size||"240x320"}&crop=1&type=jpg`;

function poFolderName(poText){
  const m = String(poText).match(/^([A-Z]+)(\d+)\s*\(\s*Container\s*(\d+)\s*of/i);
  if(!m) return null;
  const d = m[2];
  if(d.length < 6) return null;
  const n = String(m[3]).padStart(2,"0");
  return `${m[1].toUpperCase()}-${d.slice(0,4)}-${d.slice(4)}-${n}`;
}

const PAGE_N = 5;
function renderGallery(el, label, code, folderName){
  const head = txt => `<div class="gal-h"><b>${label}</b> ${txt}</div>`;
  if(!code){ el.innerHTML = head(`<span class="dim">no photo link for this booking</span>`); return; }
  el.innerHTML = head(`<span class="dim">loading…</span>`);
  pcList(code, folderName).then(data=>{
    const files = data.files||[];
    if(!files.length){ el.innerHTML = head(`<span class="dim">no images</span>`); return; }
    let page = 0;
    const pages = Math.ceil(files.length/PAGE_N);
    const draw = () => {
      const slice = files.slice(page*PAGE_N,(page+1)*PAGE_N);
      el.innerHTML = head(
          `<span class="dim">${folderName} · ${files.length} photos · ${page+1}/${pages}</span>
           <span class="gal-nav">
             <button class="gnav" data-d="-1" ${page===0?"disabled":""}>‹</button>
             <button class="gnav" data-d="1" ${page>=pages-1?"disabled":""}>›</button>
           </span>`)
        + `<div class="gal">${slice.map(f=>`
          <a class="gcell" href="${pcThumb(code,f.fileid,"1200x1600")}" target="_blank" rel="noopener"
             title="${(f.name||"").replace(/"/g,"")}">
            <img loading="lazy" src="${pcThumb(code,f.fileid,"240x320")}" alt="${(f.name||"").replace(/"/g,"")}">
            <span class="gname">${f.name||""}</span></a>`).join("")}</div>`;
      el.querySelectorAll(".gnav").forEach(b=>b.addEventListener("click",e=>{
        e.stopPropagation(); page = Math.max(0,Math.min(pages-1,page+ +b.dataset.d)); draw();
      }));
    };
    draw();
  }).catch(e=>{ el.innerHTML = head(`<span class="warn">photos unavailable — ${e.message||e}</span>`); });
}

/* ---------- PO 팝업 ---------- */
let poSelected = null;
function paintMarkers(){
  const on1 = cssVar('--sail','#3FD0A6'), off = cssVar('--buoy','#FF6B35');
  markers.forEach((m,k)=>{
    if(!m || !m.setStyle) return;
    const on = (k===poSelected);
    m.setStyle({color: on?on1:off, fillColor: on?on1:off});
    if(on) m.bringToFront();
  });
}
function showPO(s,i){
  /* 펼쳐진 행을 다시 누르면 접는다 */
  const open0 = document.getElementById('popanel');
  if(open0 && !open0.hidden && open0.classList.contains('inline') && poSelected===i){ closePO(); return; }
  poSelected = i; paintMarkers();
  const list = PO[s.booking] || s.pos || [];
  let cells;
  if(!list.length){
    cells = `<p class="hint" style="margin:0">No PO mapping for this booking yet — use "MAPPING" above to paste it in.</p>`;
  }else{
    const CELLS = Math.max(list.length, 1);
    let out = "";
    for(let k=0;k<CELLS;k++){
      const v = list[k];
      if(!v){ out += `<div class="pocell empty">—</div>`; continue; }
      const m = v.match(/^(\S+)\s*\(Container\s*(\d+)\s*of\s*(\d+)\)/i);
      const fn = poFolderName(v);
      const pk = typeof poCellKey==="function" ? poCellKey(v) : null;
      const attr = (fn ? ` data-folder="${fn}" data-k="${k}"` : "")
                 + (pk ? ` data-pokey="${pk}"` : "");
      /* 사진 폴더가 실제로 있는지는 pCloud 목록을 받은 뒤 has-photo 를 붙인다 */
      const cls = "pocell";
      /* 그 컨테이너 COA 섹터로 가는 표시(QUALITY 를 볼 수 있을 때만). 점 색 = 해소 안 된 탐지의 최고 등급 */
      const coa = (typeof coaSectorOf==="function" && typeof ACCESS_ROLE!=="undefined" && ACCESS_ROLE!=="eta") ? coaSectorOf(v) : null;
      // 등급(색·A/B/C)은 관리자만 본다. 다른 계정은 "COA"만.
      const coaAdmin = ACCESS_ROLE==="admin";
      const coaBtn = coa ? `<button class="pocoa${coaAdmin?" g"+(coa.grade||"0"):""}" data-sheet="${coa.sheet}" data-idx="${coa.idx}" data-po="${v}" title="Open COA backdata">COA${coaAdmin&&coa.grade?" "+coa.grade:""}</button>` : "";
      out += m
        ? `<div class="${cls}"${attr}><span class="po">${m[1]}</span><span class="cn">${m[2]} / ${m[3]}</span>${coaBtn}</div>`
        : `<div class="${cls}"${attr}><span class="po">${v}</span>${coaBtn}</div>`;
    }
    cells = `<div class="pogrid">${out}</div>
      <div class="polegend">
        <span><i style="background:#7FD8FF"></i>PO No.</span>
        <span><i style="background:#F2C14E"></i>Container</span>
      </div>`;
  }
  const p=document.getElementById('popanel');
  let eta="";
  const orig = POETA[s.booking] || s.poEta;
  if(orig && s.eta){
    const gap=Math.round((new Date(s.eta.slice(0,10))-new Date(orig))/86400000);
    const tag = gap>0 ? `<b class="late">${gap}d BEHIND original plan</b>`
              : gap<0 ? `<b class="early">${-gap}d ahead of original plan</b>`
                      : `<b class="ontime">On original plan</b>`;
    eta=`<div class="poeta">
      <span>Original ETA <s>${orig}</s></span>
      <span>Current ETB <b class="cur">${s.eta.slice(0,10)}</b></span>
      ${tag}</div>`;
  }
  const note = s.poNote? `<p class="ponote">${s.poNote}</p>`:"";
  p.innerHTML = `<button class="close" id="poclose" title="Close">✕</button>
     <h3>${s.vessel} ${s.voyage}</h3>
     <div class="sb">${s.booking} · ${list.length} container(s)</div>
     ${tsDwellHTML(s)}${eta}${cells}${note}<div id="galwrap"></div>
     <p class="hintclose">TAP ANYWHERE TO CLOSE · ESC</p>`;
  p.hidden=false;
  placePO(p,i);
  document.getElementById('poclose').addEventListener('click',e=>{e.stopPropagation();closePO();});
  /* PO 칸의 COA 버튼 -> QUALITY 그 섹터 백데이터 (사진 열기와 겹치지 않게 전파를 막는다) */
  p.querySelectorAll(".pocoa").forEach(b=>b.addEventListener("click", ev=>{
    ev.stopPropagation();
    show("quality");
    if(typeof window.openCoaSector==="function") window.openCoaSector(b.dataset.sheet, +b.dataset.idx, {booking:s.booking, po:b.dataset.po});
  }));
  const gw = document.getElementById("galwrap");
  const code = PHOTOS[s.booking] || null;
  if(gw){
    gw.innerHTML = code
      ? `<div class="gal-title">Select a PO / container above to see its photos</div>`
      : `<div class="gal-title dim">No photo link registered for ${s.booking}</div>`;
    if(code){
      /* 부킹 폴더 바로 밑 하위 폴더 이름과 맞는 칸만 누를 수 있게 한다 */
      pcList(code).then(root=>{
        const have = new Set((root.folders||[]).map(f=>String(f.name).trim().toUpperCase()));
        let n = 0;
        p.querySelectorAll(".pocell[data-folder]").forEach(cell=>{
          if(!have.has(cell.dataset.folder.toUpperCase())) return;
          n++;
          cell.classList.add("has-photo");
          cell.title = "Click to view photos — " + cell.dataset.folder;
          cell.addEventListener("click", ev=>{
          ev.stopPropagation();
          p.querySelectorAll(".pocell").forEach(c=>c.classList.remove("sel"));
          cell.classList.add("sel");
          const label = (list[+cell.dataset.k]||"").replace(/\s*\(/," (");
          gw.innerHTML = `<div class="galbox"></div>`;
          renderGallery(gw.querySelector(".galbox"), label, code, cell.dataset.folder);
          });
        });
        if(!n) gw.innerHTML = `<div class="gal-title dim">No container photo folders for ${s.booking}</div>`;
      }).catch(e=>{ gw.innerHTML = `<div class="gal-title warn">photos unavailable — ${e.message||e}</div>`; });
    }
  }
  p.onclick = e => { if(e.target.closest('.pocell') || e.target.closest('.galbox')) return; closePO(); };
}
document.addEventListener('keydown',e=>{ if(e.key==="Escape") closePO(); });

/* 상세를 누른 행 바로 아래에 펼친다(2026-10-30). 표에 그 행이 안 보이면(지도·알림에서 연 경우 등) 예전처럼 표 자리에 띄운다. */
function placePO(p,i){
  const row = document.querySelector('.tablerow');
  row.classList.remove('open');   // 예전 방식으로 열려 있으면 표가 숨겨져 있어 행이 안 보이므로 먼저 푼다
  const tr = document.querySelector(`#vtbody tr[data-i="${i}"]`);
  if(!tr || !tr.offsetParent){
    restorePO(p);
    row.classList.add('open');
    return;
  }
  let host = document.getElementById('podetail-row');
  if(!host){
    host = document.createElement('tr');
    host.id = 'podetail-row';
    host.appendChild(document.createElement('td'));
  }
  host.firstChild.colSpan = tr.children.length;
  tr.after(host);
  host.firstChild.appendChild(p);
  p.classList.add('inline');
  requestAnimationFrame(()=>tr.scrollIntoView({block:'nearest',behavior:'smooth'}));
}
/* 원래 자리(.tablerow 끝)로 돌려놓는다. 표를 다시 그리기 전에도 불러야 패널이 같이 지워지지 않는다. */
function restorePO(p){
  p = p || document.getElementById('popanel');
  if(!p) return;
  const row = document.querySelector('.tablerow');
  if(p.parentElement !== row) row.appendChild(p);
  p.classList.remove('inline');
  row.classList.remove('open');
  const host = document.getElementById('podetail-row');
  if(host) host.remove();
}
function closePO(){
  const pp=document.getElementById('popanel'); if(!pp||pp.hidden) return;
  poSelected=null; paintMarkers();
  const p=document.getElementById('popanel');
  p.hidden=true; p.innerHTML="";
  restorePO(p);
  document.querySelectorAll('#vtbody tr,#otbody tr').forEach(t=>t.classList.remove('on'));
}
