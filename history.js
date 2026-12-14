/* ===== history.js — HISTORY 탭 ===== */

const HIST_API = (typeof HISTORY_API !== "undefined")
  ? HISTORY_API
  : ((typeof API_ROOT !== "undefined" ? API_ROOT : "") + "/delayhistory");
let histCache = null;
let histCacheAt = 0;
const HIST_CACHE_TTL = 5 * 60 * 1000; /* 5분 */
let histChartInst = null;

function histBadgeClass(d){
  if(d===null||d===undefined) return "b-plain";
  if(d<=0) return "b-green";
  if(d>=7) return "b-red";
  if(d>=4) return "b-amber";
  return "b-plain";
}
function histBadgeLabel(d){
  if(d===null||d===undefined) return "N/A";
  if(d<=0){ const n=Math.abs(d); return n===0?"ON TIME":(n===1?"1 DAY EARLY":`${n} DAYS EARLY`); }
  return d===1?"1 DAY DELAY":`${d} DAYS DELAY`;
}
function histShortDate(s){ return s ? monAbbr(String(s).slice(5,7))+"/"+String(s).slice(8,10)+yrTag(s) : "—"; }

async function loadHistoryData(){
  if(histCache && (Date.now() - histCacheAt) < HIST_CACHE_TTL) return histCache;
  try {
    const monthsRes = await fetch(HIST_API,{cache:"no-store"}).then(r=>r.ok?r.json():{months:[]});
    const months = monthsRes.months||[];
    const results = await Promise.allSettled(months.map(m=>
      fetch(`${HIST_API}?month=${m}`,{cache:"no-store"}).then(r=>r.ok?r.json():Promise.reject(new Error("HTTP "+r.status)))
    ));
    const byEtdMonth = {};
    results.forEach((res,i)=>{
      if(res.status !== "fulfilled"){ console.warn("[history] month load failed:", months[i], res.reason); return; }
      (res.value.records||[]).forEach(rec=>{
        const key = rec.polDepMonth || "unknown";
        (byEtdMonth[key] = byEtdMonth[key]||[]).push(rec);
      });
    });
    histCache = byEtdMonth;
    histCacheAt = Date.now();
  } catch(e) {
    console.error("[history] loadHistoryData failed:", e);
    if(!histCache) histCache = {};
  }
  return histCache;
}

function histMonthLabel(ym){
  if(!ym||ym==="unknown") return {m:"UNKNOWN",y:""};
  const [y,mo] = ym.split("-");
  const names=["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  return { m:names[parseInt(mo,10)-1]||mo, y };
}

/* ---------- 국가 필터 (2026-11-09) ----------
   미국: /delayhistory 기록. 한국: /ais 의 도착 등록 선적(plan.arrived).
   ALL 의 월 카드·상세는 합치고, 평균 지표는 미국 기준 그대로 둔다(운송 기간이 달라 섞지 않는다). */
let histFilter = "all";

function histEsc(v){
  return String(v == null ? "" : v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function histDayDiff(a, b){
  if(!a || !b) return null;
  const d = Math.round((Date.parse(String(b).slice(0,10)+"T00:00:00Z") - Date.parse(String(a).slice(0,10)+"T00:00:00Z")) / 86400000);
  return isFinite(d) ? d : null;
}

function krHistoryData(){
  const plans = (window.CountryUI && typeof CountryUI.getPlans === "function") ? CountryUI.getPlans() : {};
  const out = {};
  Object.values(plans).forEach(p=>{
    if(p.arrived !== true || String(p.pod||"").toUpperCase().indexOf("BUSAN") === -1) return;
    const etd = String(p.etd||"").slice(0,10), eta = String(p.eta||"").slice(0,10);
    if(!etd) return;
    (out[etd.slice(0,7)] = out[etd.slice(0,7)] || []).push({
      country: "KR",
      vessel: histEsc([p.vessel, p.voyage].filter(Boolean).join(" ")),
      booking: histEsc(p.booking || p.mbl),
      pol: histEsc(p.pol), pod: histEsc(p.pod),
      polDep: p.planEtd || "", polDepActualDate: etd,
      planEta: p.planEta || "", actualEta: eta, podBerthingAt: eta,
      delayDays: histDayDiff(p.planEta, eta),
      coa: Array.isArray(p.coa) ? p.coa : []
    });
  });
  return out;
}

/* 지금 필터의 월별 기록 */
function histView(usa){
  const kr = krHistoryData();
  if(histFilter === "usa") return usa;
  if(histFilter === "kr") return kr;
  if(histFilter === "au") return {};
  const all = {};
  [usa, kr].forEach(src=>Object.keys(src).forEach(k=>{ all[k] = (all[k]||[]).concat(src[k]); }));
  return all;
}

function renderHistoryBar(){
  const bar = document.getElementById("hist-cbar");
  if(!bar || !window.CountryGroups) return;
  CountryGroups.renderBar(bar, {filter: histFilter}, key=>{
    histFilter = key;
    renderHistoryMonths().catch(e=>console.error("History",e));
  });
}

async function renderHistoryMonths(){
  renderHistoryBar();
  const wrap = document.getElementById("hist-months");
  document.getElementById("hist-detail").hidden = true;
  wrap.hidden = false;
  wrap.innerHTML = `<div class="hist-empty">Loading…</div>`;
  let data;
  try{ data = await loadHistoryData(); }
  catch(e){ wrap.innerHTML = `<div class="hist-empty">Failed to load history — ${e.message||e}</div>`; return; }

  const usaData = data;
  data = histView(usaData);
  const keys = Object.keys(data).filter(k=>k!=="unknown").sort().reverse();
  if(!keys.length){
    wrap.innerHTML = `<div class="hist-empty">No completed shipments yet.</div>`;
    document.getElementById("hist-summary").style.display = "none";
    return;
  }
  document.getElementById("hist-summary").style.display = "";
  const statData = histFilter === "all" ? usaData : data;
  renderHistorySummary(statData, Object.keys(statData).filter(k=>k!=="unknown").sort().reverse());

  wrap.innerHTML = keys.map(k=>{
    const {m,y} = histMonthLabel(k);
    const n = data[k].length;
    return `<button class="hist-mcard" data-month="${k}">
      <div class="m">${m}</div><div class="y">${y} &middot; ${n} shipment${n===1?"":"s"}</div>
    </button>`;
  }).join("");

  wrap.querySelectorAll(".hist-mcard").forEach(b=>
    b.addEventListener("click",()=>renderHistoryDetail(b.dataset.month)));
}

function monthStats(data, keys){
  return keys.slice().sort().map(k=>{
    const recs = data[k]||[];
    const delays = recs.map(r=>r.delayDays).filter(d=>d!==null&&d!==undefined);
    const avg = delays.length ? delays.reduce((a,b)=>a+b,0)/delays.length : null;
    const max = delays.length ? Math.max(...delays) : null;
    const {m,y} = histMonthLabel(k);

    /* AVG TRANSIT 계산
       startDate = polDepActualDate || polDep
       endDate   = podBerthingAt    || actualEta */
    const transits = recs.map(r => {
      const from = r.polDepActualDate || r.polDep || null;
      const to   = r.podBerthingAt    || r.actualEta || null;
      if (!from || !to) return null;
      const s = new Date(from), e = new Date(to);
      if (isNaN(s) || isNaN(e)) return null;
      const d = Math.round((e - s) / 86400000);
      return d >= 0 ? d : null;
    }).filter(d => d !== null);
    const avgTransit = transits.length ? transits.reduce((a,b)=>a+b,0)/transits.length : null;

    return { key:k, label:`${m} ${y}`, vessels:recs.length, avg, max, avgTransit };
  });
}

function renderHistorySummary(data, keys){
  const stats = monthStats(data, keys);
  const tbody = document.getElementById("hist-stats-tbody");
  tbody.innerHTML = stats.map((s,i)=>`<tr data-idx="${i}">
      <td>${s.label}</td><td>${s.vessels}</td>
      <td>${s.avgTransit===null?"—":s.avgTransit.toFixed(1)+"d"}</td>
      <td>${s.avg===null?"—":s.avg.toFixed(1)+"d"}</td>
      <td>${s.max===null?"—":s.max+"d"}</td>
    </tr>`).join("");

  const ctx = document.getElementById("hist-chart");
  if(histChartInst){ histChartInst.destroy(); histChartInst = null; }
  if(typeof Chart === "undefined"){ console.warn("[history] Chart.js not loaded"); return; }
  const barColor = cssVar('--sail','#3FD0A6');
  histChartInst = new Chart(ctx, {
    type: "bar",
    data: {
      labels: stats.map(s=>s.label),
      datasets: [{ label: "Avg delay (days)", data: stats.map(s=>s.avg===null?0:s.avg),
        backgroundColor: barColor, borderRadius: 4, maxBarThickness: 46 }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display:false },
        tooltip: { callbacks: {
          title: items => stats[items[0].dataIndex].label,
          label: item => {
            const s = stats[item.dataIndex];
            return [`Vessels: ${s.vessels}`,`Avg transit: ${s.avgTransit===null?"—":s.avgTransit.toFixed(1)+"d"}`,`Avg delay: ${s.avg===null?"—":s.avg.toFixed(1)+"d"}`,`Max delay: ${s.max===null?"—":s.max+"d"}`];
          }
        }}
      },
      onHover: (evt, elements) => {
        tbody.querySelectorAll("tr").forEach(tr=>tr.classList.remove("hi"));
        if(elements.length){ const row = tbody.querySelector(`tr[data-idx="${elements[0].index}"]`); if(row) row.classList.add("hi"); }
      },
      scales: {
        x: { ticks:{ color:cssVar('--fog','#8AA4B5') }, grid:{ display:false } },
        y: { beginAtZero:true, ticks:{ color:cssVar('--fog','#8AA4B5') }, grid:{ color:cssVar('--line-soft','#162C3B') } }
      }
    }
  });

  tbody.querySelectorAll("tr").forEach(tr=>{
    tr.addEventListener("mouseenter", ()=>{
      tbody.querySelectorAll("tr").forEach(t=>t.classList.remove("hi"));
      tr.classList.add("hi");
    });
  });
}

function renderHistoryDetail(monthKey){
  const data = histView(histCache || {});
  const recs = (data[monthKey]||[]).slice().sort((a,b)=>(a.polDep||"").localeCompare(b.polDep||""));
  document.getElementById("hist-months").hidden = true;
  const detail = document.getElementById("hist-detail");
  detail.hidden = false;
  const {m,y} = histMonthLabel(monthKey);
  document.getElementById("hist-monthtitle").textContent = `${m} ${y}`;
  document.getElementById("hist-monthmeta").textContent = `ETD basis · ${recs.length} shipment${recs.length===1?"":"s"}`;

  /* TRANSIT 계산 헬퍼
     startDate = polDepActualDate(Actual Loading Port Departure) || polDep(계획)
     endDate   = podBerthingAt(Actual Discharging Port Arrival)  || actualEta(계획 fallback)
     음수 / NaN / 유효하지 않은 날짜 → "—" 표시 */
  const transitDays = (from, to) => {
    if (!from || !to) return null;
    const s = new Date(from), e = new Date(to);
    if (isNaN(s.getTime()) || isNaN(e.getTime())) return null;
    const d = Math.round((e - s) / 86400000);
    return d >= 0 ? d : null;  // 음수는 무효
  };

  const tbody = document.getElementById("hist-tbody");
  tbody.innerHTML = recs.map((r,i)=>{
    const dwell = (r.legBreakdown||[]).find(l=>l.label==="T/S Departure ETD");
    const dwellTxt = dwell && dwell.note ? dwell.note.split("d vs")[0]+"d" : "—";

    const startDate = r.polDepActualDate || r.polDep || null;
    const endDate   = r.podBerthingAt    || r.actualEta || null;
    const transit   = transitDays(startDate, endDate);
    const transitTxt = transit !== null ? `${transit}d` : "—";

    return `<tr>
      <td><span class="vname">${r.vessel||"—"}</span><span class="vbkg has-photo" data-bkg="${r.booking}" title="View photos">${r.booking}</span>${(r.coa||[]).map(c=>`<button type="button" class="pocoa" data-coa="${histEsc(c)}" title="Open COA original">COA</button>`).join("")}</td>
      <td class="route">${(r.pol||"").split(",")[0]||"—"} &rarr; ${(r.pod||"").split(",")[0]||"—"}</td>
      <td>${histShortDate(r.polDepActualDate || r.polDep)} <span class="plandate">(${histShortDate(r.polDep)})</span></td>
      <td class="dwell">${dwellTxt}</td>
      <td>${histShortDate(r.actualEta)} <span class="plandate">(${histShortDate(r.planEta)})</span></td>
      <td class="transit-cell">${transitTxt}</td>
      <td><span class="hist-badge ${histBadgeClass(r.delayDays)}" data-idx="${i}">${histBadgeLabel(r.delayDays)}</span></td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll(".vbkg[data-bkg]").forEach(b=>
    b.addEventListener("click",()=>openHistPhotos(b.dataset.bkg)));

  /* 한국 건은 구간별 지연 기록이 없어 팝업을 열지 않는다 */
  tbody.querySelectorAll(".hist-badge").forEach(b=>{
    const rec = recs[parseInt(b.dataset.idx,10)];
    if(rec.country) return;
    b.addEventListener("click",()=>openHistPopup(rec));
  });

  tbody.querySelectorAll(".pocoa[data-coa]").forEach(b=>
    b.addEventListener("click",()=>CountryUI.openCoaOriginal(b.dataset.coa)));

  document.getElementById("hist-back").onclick = ()=>{
    detail.hidden = true;
    document.getElementById("hist-months").hidden = false;
  };
}

function openHistPopup(rec){
  const popup = document.getElementById("hist-popup");
  document.getElementById("hist-popup-title").textContent = `${rec.vessel||"—"}${rec.voyage?" "+rec.voyage:""}`;
  document.getElementById("hist-popup-sub").textContent =
    `${rec.booking} · ${(rec.pol||"").split(",")[0]||"—"} → ${(rec.pod||"").split(",")[0]||"—"}`;

  const legs = rec.legBreakdown;
  const legsEl = document.getElementById("hist-popup-legs");
  if(!legs){
    legsEl.innerHTML = `<div class="hist-empty">This booking predates tracking start, so a leg-by-leg breakdown isn't available.</div>`;
  } else {
    legsEl.innerHTML = legs.map(l=>{
      const val = l.days===null ? "N/A" :
        (l.days===0 ? "ON TIME" : `${l.days>0?"+":""}${l.days} DAY${Math.abs(l.days)===1?"":"S"}`);
      const cls = (l.days===null||l.days<=0) ? "lv-plain" : "lv-red";
      const note = l.note ? `<span class="note">(${l.note})</span>` : "";
      return `<div class="hist-leg"><span>${l.label}</span><span class="${cls}">${val}${note}</span></div>`;
    }).join("");
  }
  document.getElementById("hist-popup-total").textContent = histBadgeLabel(rec.delayDays).replace(" DELAY","");
  popup.hidden = false;
}

document.getElementById("hist-popup-close").addEventListener("click",()=>{
  document.getElementById("hist-popup").hidden = true;
});
document.getElementById("hist-popup").addEventListener("click",e=>{
  if(e.target.id==="hist-popup") document.getElementById("hist-popup").hidden = true;
});

/* ---------- 히스토리: 부킹번호 클릭 → 사진 팝업 ----------
   MAPPING 표에서 숨겨진(도착 완료) 부킹도 PO/PHOTOS 데이터는 서버에 그대로 남아 있으므로
   여기서 컨테이너별 사진을 그대로 열람할 수 있다. po.js의 renderGallery/poFolderName 재사용. */
function openHistPhotos(booking){
  let ov = document.getElementById("hist-photo");
  if(!ov){
    ov = document.createElement("div");
    ov.id = "hist-photo";
    ov.hidden = true;
    ov.innerHTML = `<div id="hist-photo-card">
        <div class="hist-popuphead"><span id="hist-photo-title"></span><span id="hist-photo-close">&times;</span></div>
        <div id="hist-photo-sub"></div>
        <div id="hist-photo-body"></div>
      </div>`;
    document.body.appendChild(ov);
    const close = ()=>{ ov.hidden = true; };
    ov.addEventListener("click", e=>{ if(e.target===ov) close(); });
    document.getElementById("hist-photo-close").addEventListener("click", close);
    document.addEventListener("keydown", e=>{ if(e.key==="Escape" && !ov.hidden) close(); });
  }
  const list = (typeof PO!=="undefined" && PO[booking]) || [];
  const code = (typeof PHOTOS!=="undefined" && PHOTOS[booking]) || null;
  document.getElementById("hist-photo-title").textContent = booking;
  document.getElementById("hist-photo-sub").textContent = `${list.length} container(s)`;
  const body = document.getElementById("hist-photo-body");

  if(!code){
    body.innerHTML = `<div class="gal-title dim">No photo link registered for ${booking}</div>`;
    ov.hidden = false; return;
  }
  if(!list.length){
    body.innerHTML = `<div class="gal-title dim">No PO / container mapping for ${booking}</div>`;
    ov.hidden = false; return;
  }
  body.innerHTML = `<div class="pogrid">${list.map((v,k)=>{
      const m = v.match(/^(\S+)\s*\(Container\s*(\d+)\s*of\s*(\d+)\)/i);
      const fn = poFolderName(v);
      const attr = fn ? ` data-folder="${fn}" data-k="${k}" title="Click to view photos — ${fn}"` : "";
      const cls = fn ? "pocell has-photo" : "pocell";
      return m
        ? `<div class="${cls}"${attr}><span class="po">${m[1]}</span><span class="cn">${m[2]} / ${m[3]}</span></div>`
        : `<div class="${cls}"${attr}><span class="po">${v}</span></div>`;
    }).join("")}</div>
    <div class="gal-title">Select a container above to see its photos</div>
    <div id="hist-photo-gal"></div>`;
  const gal = document.getElementById("hist-photo-gal");
  body.querySelectorAll(".pocell.has-photo").forEach(cell=>{
    cell.addEventListener("click", ()=>{
      body.querySelectorAll(".pocell").forEach(c=>c.classList.remove("sel"));
      cell.classList.add("sel");
      const label = (list[+cell.dataset.k]||"").replace(/\s*\(/," (");
      gal.innerHTML = `<div class="galbox"></div>`;
      renderGallery(gal.querySelector(".galbox"), label, code, cell.dataset.folder);
    });
  });
  ov.hidden = false;
}
