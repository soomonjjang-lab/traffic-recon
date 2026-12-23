/* TRAFFIC RECON NAV — 최단경로 · 사고/정체 우회 길찾기
 * 무료 오픈 데이터: OSRM 도로 경로(실시간 교통 미반영), Nominatim 장소 검색
 * 실시간 교통 교차분석: data/live.json (국토교통부 국가교통정보센터)
 */
(function () {
  'use strict';

  const NV = window.__TR;
  if (!NV) return;
  const toast = NV.toast;

  const EVENT_RADIUS = 300;   // 돌발(사고·고장·공사 등) 교차 반경 m
  const CONG_RADIUS = 180;    // 정체·서행 링크 교차 반경 m

  const HIT_TYPES = {
    accident:     { label: '사고',     color: '#ff1f1f', weight: 100, order: 1 },
    disaster:     { label: '재난',     color: '#ff1f1f', weight: 100, order: 1 },
    breakdown:    { label: '고장',     color: '#ff3b30', weight: 40,  order: 2 },
    obstacle:     { label: '낙하물',   color: '#ff5a2e', weight: 30,  order: 3 },
    jam:          { label: '정체',     color: '#ff5722', weight: 35,  order: 4 },
    cevent:       { label: '차량증가', color: '#ff9800', weight: 12,  order: 5 },
    slow:         { label: '서행',     color: '#ffb300', weight: 8,   order: 6 },
    construction: { label: '공사',     color: '#ffc53d', weight: 6,   order: 7 },
    weather:      { label: '기상',     color: '#4aa8ff', weight: 6,   order: 8 }
  };
  const BADGE_ORDER = ['accident', 'disaster', 'breakdown', 'obstacle', 'jam', 'cevent', 'slow', 'construction', 'weather'];

  const QUICK_PLACES = [
    { name: '서울역',   lat: 37.5528527, lon: 126.9725721 },
    { name: '강남역',   lat: 37.5002304, lon: 127.0268054 },
    { name: '수원역',   lat: 37.2655058, lon: 127.0002150 },
    { name: '아산·탕정', lat: 36.7882137, lon: 127.0845547 },
    { name: '천안역',   lat: 36.8102804, lon: 127.1468400 },
    { name: '대전역',   lat: 36.3313521, lon: 127.4333650 },
    { name: '부산역',   lat: 35.1155532, lon: 129.0425868 }
  ];

  const state = {
    origin: null,
    dest: null,
    activeField: 'dest',
    routes: [],
    selectedId: null,
    recommendedId: null,
    shortestId: null,
    mode: 'dist',
    busy: false,
    dataReady: false,
    pendingAutoCalc: false,
    hitIds: new Set(),
    lastResults: [],
    resultsField: null,
    searchToken: 0,
    debounceTimers: { origin: null, dest: null },
    follow: false,
    watchId: null,
    followMarker: null,
    followCircle: null,
    userPos: null,
    nominatimCache: new Map(),
    routeLines: new Map(),
    startEndLayer: null
  };

  const dom = {};
  let map = NV.map;
  let routeLayer = null;

  /* ---------- helpers ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m];
    });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function fmtDur(sec) {
    const min = Math.max(1, Math.round(sec / 60));
    if (min < 60) return min + '분';
    return Math.floor(min / 60) + '시간 ' + (min % 60) + '분';
  }
  function fmtKm(m) { return (m / 1000).toFixed(1) + ' km'; }
  function fmtDist(m) { return m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(1) + ' km'; }
  function fmtKst(ms) {
    const d = new Date(Number(ms) + 9 * 3600 * 1000);
    const p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    const dp = p2 - p1, dl = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  /* ---------- geometry: distance point -> route polyline ---------- */
  function toLocal(geom) {
    const lat0 = geom[0][1], lon0 = geom[0][0];
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    const n = geom.length;
    const pts = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
      pts[2 * i] = (geom[i][0] - lon0) * kx;
      pts[2 * i + 1] = (geom[i][1] - lat0) * ky;
    }
    return { lat0: lat0, lon0: lon0, kx: kx, ky: ky, pts: pts, n: n };
  }
  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    if (dx === 0 && dy === 0) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }
  function minDistToRoute(lat, lon, L) {
    const px = (lon - L.lon0) * L.kx, py = (lat - L.lat0) * L.ky;
    let best = Infinity;
    const pts = L.pts, n = L.n;
    for (let i = 0; i < n - 1; i++) {
      const ax = pts[2 * i], ay = pts[2 * i + 1], bx = pts[2 * i + 2], by = pts[2 * i + 3];
      if (px < Math.min(ax, bx) - 600 || px > Math.max(ax, bx) + 600 ||
          py < Math.min(ay, by) - 600 || py > Math.max(ay, by) + 600) continue;
      const d = segDist(px, py, ax, ay, bx, by);
      if (d < best) { best = d; if (best < 3) return best; }
    }
    return best;
  }
  function congestionMinDist(it, L) {
    const c = it.raw;
    const path = (c.path && c.path.length) ? c.path : [[c.x, c.y]];
    let best = Infinity;
    for (let i = 0; i < path.length; i++) {
      const d = minDistToRoute(path[i][1], path[i][0], L);
      if (d < best) best = d;
      if (i < path.length - 1) {
        const dm = minDistToRoute((path[i][1] + path[i + 1][1]) / 2, (path[i][0] + path[i + 1][0]) / 2, L);
        if (dm < best) best = dm;
      }
      if (best < 5) break;
    }
    return best;
  }

  /* ---------- real-time overlap analysis ---------- */
  function eventType(e) {
    if (e.category === 'congestion') return 'cevent';
    return HIT_TYPES[e.category] ? e.category : 'other';
  }
  function analyzeRoute(rt) {
    const L = toLocal(rt.geometry);
    const counts = {};
    const hits = [];
    let score = 0;
    (NV.state.items || []).forEach(function (it) {
      let type = null, dist = Infinity;
      if (it.kind === 'event') {
        type = eventType(it.raw);
        if (type === 'other') return;
        dist = minDistToRoute(it.y, it.x, L);
        if (dist > EVENT_RADIUS) return;
      } else if (it.kind === 'congestion') {
        type = it.raw.rank === 3 ? 'jam' : 'slow';
        dist = congestionMinDist(it, L);
        if (dist > CONG_RADIUS) return;
      } else {
        return;
      }
      const meta = HIT_TYPES[type];
      if (!meta) return;
      counts[type] = (counts[type] || 0) + 1;
      score += meta.weight;
      hits.push({ id: it.id, item: it, type: type, meta: meta, distance: dist });
    });
    hits.sort(function (a, b) {
      return (a.meta.order - b.meta.order) || (a.distance - b.distance);
    });
    rt.analysis = { counts: counts, hits: hits, score: score };
    return rt.analysis;
  }
  function computeRecommended() {
    const rs = state.routes;
    if (!rs.length) { state.recommendedId = null; state.shortestId = null; return; }
    let shortest = rs[0], rec = rs[0];
    rs.forEach(function (rt) {
      if (rt.distM < shortest.distM) shortest = rt;
      const a = rt.analysis, b = rec.analysis;
      if (a.score < b.score ||
          (a.score === b.score && rt.durS < rec.durS) ||
          (a.score === b.score && rt.durS === rec.durS && rt.distM < rec.distM)) rec = rt;
    });
    state.shortestId = shortest.id;
    state.recommendedId = rec.id;
  }
  function sortedRoutes() {
    const arr = state.routes.slice();
    if (state.mode === 'time') {
      arr.sort(function (a, b) { return a.durS - b.durS || a.distM - b.distM; });
    } else if (state.mode === 'clean') {
      arr.sort(function (a, b) { return a.analysis.score - b.analysis.score || a.durS - b.durS || a.distM - b.distM; });
    } else {
      arr.sort(function (a, b) { return a.distM - b.distM || a.durS - b.durS; });
    }
    return arr;
  }
  function getSelectedRoute() {
    return state.routes.find(function (r) { return r.id === state.selectedId; }) || null;
  }

  /* ---------- OSRM ---------- */
  async function fetchOsrm(points, useAlternatives) {
    const coords = points.map(function (p) { return p.lon.toFixed(6) + ',' + p.lat.toFixed(6); }).join(';');
    const url = 'https://router.project-osrm.org/route/v1/driving/' + coords +
      '?alternatives=' + (useAlternatives ? 3 : 0) + '&overview=full&geometries=geojson&steps=true';
    const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error('OSRM HTTP ' + res.status);
    const json = await res.json();
    if (json.code !== 'Ok' || !json.routes || !json.routes.length) {
      throw new Error('경로 없음 (' + (json.code || 'NoRoute') + ')');
    }
    return json.routes;
  }
  function summarizeRoads(steps) {
    const totals = {};
    steps.forEach(function (s) {
      const nm = (s.name || '').trim();
      if (!nm) return;
      const m = s.maneuver || {};
      if (m.type === 'depart' || m.type === 'arrive') return;
      totals[nm] = (totals[nm] || 0) + (s.distance || 0);
    });
    const names = Object.keys(totals).sort(function (a, b) { return totals[b] - totals[a]; }).slice(0, 3);
    return names.join(' · ') || '도로명 정보 없음';
  }
  function convRoute(raw, idx) {
    const steps = [];
    (raw.legs || []).forEach(function (leg) { (leg.steps || []).forEach(function (s) { steps.push(s); }); });
    return {
      id: 'r' + idx,
      distM: raw.distance,
      durS: raw.duration,
      geometry: raw.geometry.coordinates,
      steps: steps,
      summaryRoads: summarizeRoads(steps),
      via: null,
      analysis: null
    };
  }
  function perpVia(a, b, sign, offKm) {
    const lat0 = ((a.lat + b.lat) / 2) * Math.PI / 180;
    const kx = 111.32 * Math.cos(lat0), ky = 110.54;
    const dx = (b.lon - a.lon) * kx, dy = (b.lat - a.lat) * ky;
    const d = Math.hypot(dx, dy);
    if (!d) return { lat: a.lat, lon: a.lon };
    const nx = -dy / d, ny = dx / d;
    const vx = dx / 2 + sign * nx * offKm, vy = dy / 2 + sign * ny * offKm;
    return { lat: a.lat + vy / ky, lon: a.lon + vx / kx };
  }
  function isDuplicateRoute(cand, list) {
    for (let i = 0; i < list.length; i++) {
      const ex = list[i];
      const dd = Math.abs(cand.distM - ex.distM) / Math.max(cand.distM, ex.distM, 1);
      if (dd > 0.03) continue;
      const L = toLocal(ex.geometry);
      const g = cand.geometry;
      const step = Math.max(1, Math.floor(g.length / 12));
      let sum = 0, cnt = 0;
      for (let k = 0; k < g.length; k += step) {
        sum += minDistToRoute(g[k][1], g[k][0], L);
        cnt++;
      }
      if (cnt && (sum / cnt) < 1500) return true;
    }
    return false;
  }

  /* ---------- Nominatim ---------- */
  async function nominatim(q) {
    const key = q.trim().toLowerCase();
    if (state.nominatimCache.has(key)) return state.nominatimCache.get(key);
    const url = 'https://nominatim.openstreetmap.org/search?format=json&countrycodes=kr&limit=5&accept-language=ko&q=' +
      encodeURIComponent(q.trim());
    const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error('Nominatim HTTP ' + res.status);
    const list = await res.json();
    state.nominatimCache.set(key, list);
    return list;
  }

  /* ---------- panel ---------- */
  function openPanel() {
    dom.panel.classList.remove('hidden');
    document.body.classList.add('nav-open');
    dom.navToggle.classList.add('on');
    dom.navToggle.setAttribute('aria-expanded', 'true');
  }
  function closePanel() {
    dom.panel.classList.add('hidden');
    document.body.classList.remove('nav-open');
    dom.navToggle.classList.remove('on');
    dom.navToggle.setAttribute('aria-expanded', 'false');
    stopFollow();
  }
  function togglePanel() {
    if (dom.panel.classList.contains('hidden')) openPanel(); else closePanel();
  }
  function setActiveField(field) {
    state.activeField = field;
    dom.panel.querySelectorAll('.qt-btn').forEach(function (b) {
      b.classList.toggle('on', b.dataset.t === field);
    });
  }
  function focusField(field) {
    setActiveField(field);
    (field === 'origin' ? dom.inpOrigin : dom.inpDest).focus();
  }
  function updateFieldMarks() {
    setFieldDot('origin');
    setFieldDot('dest');
  }
  function setFieldDot(field) {
    const wrap = dom.panel.querySelector('.nfield[data-field="' + field + '"]');
    if (!wrap) return;
    wrap.classList.toggle('set', !!state[field]);
  }
  function setCalcBusy(b) {
    dom.btnCalc.disabled = b;
    dom.btnCalc.classList.toggle('busy', b);
    dom.btnCalc.textContent = b ? '경로 계산 중…' : '경로 계산';
  }
  function showSummary(kind, html) {
    dom.navSummary.classList.remove('hidden');
    dom.navSummary.className = 'nav-summary ' + kind;
    dom.navSummary.innerHTML = html;
  }
  function hideSummary() {
    dom.navSummary.classList.add('hidden');
    dom.navSummary.innerHTML = '';
  }

  /* ---------- search results ---------- */
  function showResults(html, field) {
    state.resultsField = field;
    dom.searchResults.classList.remove('hidden');
    dom.searchResults.innerHTML = html;
  }
  function hideResults() {
    dom.searchResults.classList.add('hidden');
    dom.searchResults.innerHTML = '';
    state.resultsField = null;
  }
  function renderResults(field, list, q) {
    let html = '<div class="sres-head">‘' + esc(q) + '’ 검색 결과 <span>클릭하면 ' +
      (field === 'origin' ? '출발지' : '도착지') + '로 설정</span></div>';
    list.forEach(function (r, i) {
      const shortName = (r.name || r.display_name.split(',')[0]).trim();
      const rest = r.display_name.split(',').slice(1).join(',').trim();
      html += '<button type="button" class="sres-item" data-idx="' + i + '">' +
        '<b>' + esc(shortName) + '</b><small>' + esc(rest) + '</small></button>';
    });
    showResults(html, field);
  }
  async function doSearch(field, q) {
    q = (q || '').trim();
    if (!q) { toast('검색할 장소명을 입력해 주세요.'); focusField(field); return; }
    if (q.length < 2) { toast('장소명을 두 글자 이상 입력해 주세요.'); return; }
    focusField(field);
    const token = ++state.searchToken;
    showResults('<div class="sres-load"><span class="sres-spin"></span>장소 검색 중…</div>', field);
    try {
      const list = await nominatim(q);
      if (token !== state.searchToken) return;
      if (!list.length) {
        showResults('<div class="sres-empty">‘' + esc(q) + '’ 검색 결과가 없습니다.<br>역·도시·도로명으로 다시 검색해 보세요.</div>', field);
        return;
      }
      state.lastResults = list.slice(0, 5);
      renderResults(field, state.lastResults, q);
    } catch (err) {
      if (token !== state.searchToken) return;
      showResults('<div class="sres-empty err">장소 검색에 실패했습니다. 잠시 후 다시 시도해 주세요.<br>‘빠른 선택’ 칩으로 주요 역을 바로 고를 수 있습니다.</div>', field);
      toast('장소 검색 실패 · 잠시 후 다시 시도해 주세요.');
    }
  }
  function debounceSearch(field, ms) {
    clearTimeout(state.debounceTimers[field]);
    state.debounceTimers[field] = setTimeout(function () {
      const inp = field === 'origin' ? dom.inpOrigin : dom.inpDest;
      const q = inp.value.trim();
      if (q.length >= 2) doSearch(field, q);
    }, ms);
  }
  function selectResult(idx) {
    const field = state.resultsField || state.activeField;
    const r = state.lastResults[idx];
    if (!r) return;
    const shortName = (r.name || r.display_name.split(',')[0]).trim();
    setPoint(field, { lat: parseFloat(r.lat), lon: parseFloat(r.lon), name: shortName, display: r.display_name, source: 'search' });
    hideResults();
  }
  function setPoint(field, p) {
    state[field] = p;
    const inp = field === 'origin' ? dom.inpOrigin : dom.inpDest;
    inp.value = p.name;
    updateFieldMarks();
    updateExternalNav();
    if (state.routes.length) clearRoutes();
  }

  /* ---------- external navigation apps ---------- */
  function enc(s) { return encodeURIComponent(s || ''); }
  function pointLabel(p) {
    const n = String(p.name || '').replace(/[,/]/g, ' ').trim();
    return n || (p.lat.toFixed(4) + ' ' + p.lon.toFixed(4));
  }
  function updateExternalNav() {
    const a = state.origin, b = state.dest;
    if (!a || !b) {
      dom.extNav.classList.add('hidden');
      return;
    }
    dom.extNav.classList.remove('hidden');
    const n1 = pointLabel(a), n2 = pointLabel(b);
    dom.extRoute.textContent = n1 + ' → ' + n2;
    // 네이버 지도 웹 길찾기: /p/directions/{경도,위도,이름,,}/{경도,위도,이름,,}/-/car
    dom.lnkNaver.href = 'https://map.naver.com/p/directions/' +
      a.lon.toFixed(6) + ',' + a.lat.toFixed(6) + ',' + enc(n1) + ',,' + '/' +
      b.lon.toFixed(6) + ',' + b.lat.toFixed(6) + ',' + enc(n2) + ',,' + '/-/car';
    // 카카오맵 자동차 길찾기: /link/by/car/{이름,위도,경도}/{이름,위도,경도}
    dom.lnkKakao.href = 'https://map.kakao.com/link/by/car/' +
      enc(n1) + ',' + a.lat.toFixed(6) + ',' + a.lon.toFixed(6) + '/' +
      enc(n2) + ',' + b.lat.toFixed(6) + ',' + b.lon.toFixed(6);
    // 티맵 앱 스킴: x=경도, y=위도
    dom.lnkTmap.href = 'tmap://route?startname=' + enc(n1) + '&startx=' + a.lon.toFixed(6) + '&starty=' + a.lat.toFixed(6) +
      '&goalname=' + enc(n2) + '&goalx=' + b.lon.toFixed(6) + '&goaly=' + b.lat.toFixed(6) + '&carType=1';
  }

  /* ---------- route calc ---------- */
  async function ensurePoint(field) {
    if (state[field]) return true;
    const inp = field === 'origin' ? dom.inpOrigin : dom.inpDest;
    const q = inp.value.trim();
    if (!q) return false;
    try {
      const list = await nominatim(q);
      if (!list || !list.length) {
        doSearch(field, q);
        toast('‘' + q + '’ 장소를 찾지 못했습니다. 검색 결과에서 선택해 주세요.');
        return false;
      }
      const r = list[0];
      const shortName = (r.name || r.display_name.split(',')[0]).trim();
      setPoint(field, { lat: parseFloat(r.lat), lon: parseFloat(r.lon), name: shortName, display: r.display_name, source: 'search' });
      toast('‘' + q + '’ 입력값으로 ‘' + shortName + '’을 선택했습니다.');
      return true;
    } catch (e) {
      toast('장소 검색에 실패했습니다. 잠시 후 다시 시도해 주세요.');
      return false;
    }
  }

  async function runCalc() {
    if (state.busy) return;
    hideResults();
    if (!state.origin) {
      const ok = await ensurePoint('origin');
      if (!ok) { if (!(state.origin)) { toast('출발지를 입력하거나 빠른 선택에서 골라 주세요.'); focusField('origin'); return; } }
      await sleep(600);
    }
    if (!state.dest) {
      const ok = await ensurePoint('dest');
      if (!ok) { if (!(state.dest)) { toast('도착지를 입력하거나 빠른 선택에서 골라 주세요.'); focusField('dest'); return; } }
    }
    const A = state.origin, B = state.dest;
    const direct = haversine(A.lat, A.lon, B.lat, B.lon);
    if (direct < 40) { toast('출발지와 도착지가 너무 가깝습니다.'); return; }
    if (direct > 900000) { toast('출발지와 도착지 거리가 너무 멉니다.'); return; }

    state.busy = true;
    setCalcBusy(true);
    showSummary('loading', '<span class="sres-spin"></span>실제 도로 경로(최단·대안)를 계산 중입니다…');
    try {
      let raws;
      try {
        raws = await fetchOsrm([A, B], true);
      } catch (e1) {
        await sleep(400);
        raws = await fetchOsrm([A, B], false);
      }
      const routes = raws.map(function (r, i) { return convRoute(r, i); });

      // OSRM이 대안 없이 1개만 줄 때: 수직 오프셋 경유점으로 우회 후보 최대 2회 추가 조회
      if (routes.length < 2 && direct > 4000) {
        const directKm = direct / 1000;
        const offKm = Math.max(1.8, Math.min(25, directKm * 0.18));
        const signs = [1, -1];
        for (let s = 0; s < signs.length && routes.length < 3; s++) {
          const via = perpVia(A, B, signs[s], offKm);
          if (via.lat < 33 || via.lat > 39.5 || via.lon < 124 || via.lon > 131.5) continue;
          await sleep(500);
          try {
            const vr = await fetchOsrm([A, via, B], false);
            const cand = convRoute(vr[0], routes.length);
            cand.via = via;
            if (!isDuplicateRoute(cand, routes)) routes.push(cand);
          } catch (e) { /* 우회 후보 실패는 무시 */ }
        }
      }

      if (!routes.length) throw new Error('경로를 찾지 못했습니다');
      routes.forEach(function (rt, i) { rt.id = 'r' + i; analyzeRoute(rt); });
      state.routes = routes;
      computeRecommended();
      const sorted = sortedRoutes();
      state.selectedId = sorted[0].id;
      state.busy = false;
      setCalcBusy(false);

      if (NV.state.filter !== 'all') NV.setFilter('all');
      state.pendingAutoCalc = false;
      renderRoutes();
      revealResultTop();
      const sel = getSelectedRoute();
      if (sel) fitRoute(sel);
      if (state.recommendedId && state.recommendedId !== state.shortestId) {
        toast('경로 ' + routes.length + '개 · 사고·정체를 피하는 추천 우회 경로를 초록색으로 표시했습니다.');
      } else {
        toast('경로 ' + routes.length + '개를 찾았습니다.');
      }
    } catch (err) {
      state.busy = false;
      setCalcBusy(false);
      const msg = String(err && err.message ? err.message : err).slice(0, 90);
      showSummary('error', '경로를 계산하지 못했습니다 (' + esc(msg) + '). 잠시 후 다시 시도해 주세요.');
      toast('경로 계산 실패 · 잠시 후 다시 시도해 주세요.');
    }
  }

  function clearRoutes() {
    state.routes = [];
    state.selectedId = null;
    state.recommendedId = null;
    state.shortestId = null;
    state.hitIds = new Set();
    hideSummary();
    dom.routeCards.innerHTML = '';
    dom.routeDetail.classList.add('hidden');
    drawRoutes();
    applyHitHighlights();
  }

  function setMode(mode) {
    state.mode = mode;
    dom.navMode.querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.m === mode);
    });
    if (state.routes.length) {
      const sorted = sortedRoutes();
      state.selectedId = sorted[0].id;
      renderRoutes();
      const sel = getSelectedRoute();
      if (sel) fitRoute(sel);
    }
  }

  /* ---------- route cards ---------- */
  function hitName(item) {
    if (item.kind === 'event') {
      const e = item.raw;
      return [e.roadNm || e.scope || '', e.lcInfo || e.areaInfo || e.msg || ''].filter(Boolean).join(' ').trim();
    }
    const c = item.raw;
    return [c.routeNm || '', c.sctnNm || '', c.dirNm || ''].filter(Boolean).join(' · ');
  }
  function cardHtml(rt, idx) {
    const isSel = rt.id === state.selectedId;
    const isRec = rt.id === state.recommendedId;
    const isShort = rt.id === state.shortestId;
    const counts = rt.analysis.counts;
    let badges = '', any = false;
    BADGE_ORDER.forEach(function (t) {
      if (counts[t]) {
        any = true;
        badges += '<span class="rbadge b-' + t + '"><i style="--c:' + HIT_TYPES[t].color + '"></i>' +
          HIT_TYPES[t].label + ' ' + counts[t] + '</span>';
      }
    });
    if (!any) badges = '<span class="rbadge b-clean"><i></i>클린</span>';

    let tags = '';
    if (isRec) {
      const recText = (isRec && !isShort) ? '추천 우회' : (rt.analysis.score === 0 ? '추천 경로' : '위험 최소');
      tags += '<span class="rtag rec">' + recText + '</span>';
    }
    if (isShort) tags += '<span class="rtag short">최단거리</span>';
    if (isShort && !isRec && rt.analysis.score > 0) tags += '<span class="rtag warn">주의</span>';
    if (rt.via) tags += '<span class="rtag via">우회 경유</span>';

    const lineCls = isRec ? 'rec' : (rt.analysis.score > 0 ? 'caution' : 'alt');

    let hitsHtml = '';
    if (isSel) {
      if (rt.analysis.hits.length) {
        hitsHtml = '<div class="rc-hits"><div class="rc-hits-head">이 경로와 겹치는 실시간 돌발·정체 <b>' +
          rt.analysis.hits.length + '건</b> <small>탭하면 위치·CCTV 확인</small></div><div class="rc-hit-list">' +
          rt.analysis.hits.map(function (h) {
            return '<button type="button" class="hit-btn" data-hit-id="' + esc(h.id) + '">' +
              '<i style="--c:' + h.meta.color + '"></i>' +
              '<span class="hb-tag" style="--c:' + h.meta.color + '">' + h.meta.label + '</span>' +
              '<span class="hb-name">' + esc(hitName(h.item)) + '</span>' +
              '<span class="hb-dist">' + fmtDist(h.distance) + '</span></button>';
          }).join('') + '</div></div>';
      } else {
        hitsHtml = '<div class="rc-hits clean">겹치는 사고·고장·정체 없음 — <b>클린 경로</b></div>';
      }
    }

    return '<div class="rcard line-' + lineCls + (isSel ? ' sel' : '') + (isRec ? ' is-rec' : '') + '" data-rid="' + rt.id + '">' +
      '<button type="button" class="rcard-main" data-rid="' + rt.id + '">' +
        '<span class="rc-rank">' + (idx + 1) + '</span>' +
        '<span class="rc-body">' +
          '<span class="rc-tags">' + tags + '</span>' +
          '<span class="rc-metrics"><b>' + fmtKm(rt.distM) + '</b><span>약 ' + fmtDur(rt.durS) + ' <small>OSRM</small></span></span>' +
          '<span class="rc-road">' + esc(rt.summaryRoads) + '</span>' +
          '<span class="rc-badges">' + badges + '</span>' +
        '</span>' +
      '</button>' +
      hitsHtml +
    '</div>';
  }

  function renderRoutes() {
    if (!state.routes.length) {
      dom.routeCards.innerHTML = '';
      dom.routeDetail.classList.add('hidden');
      hideSummary();
      drawRoutes();
      applyHitHighlights();
      return;
    }
    const sorted = sortedRoutes();
    const sel = getSelectedRoute();
    const dataTime = NV.state.data ? fmtKst(NV.state.data.generatedAtMs) : '--:--';
    showSummary('ok', '실시간 돌발·정체 교차분석 완료 · 경로 <b>' + state.routes.length + '</b>개 · 사고/정체 기준 <b>data/live.json ' + dataTime + ' KST</b> 수집');
    dom.routeCards.innerHTML = sorted.map(function (rt, i) { return cardHtml(rt, i); }).join('');
    renderDetail(sel);
    drawRoutes();
    applyHitHighlights();
  }

  /* 경로 조회 직후: 경로 요약 + 그 바로 아래 외부 내비 탭 바가 패널 안에 바로 보이도록 스크롤을 맞춘다 */
  function revealResultTop() {
    const body = dom.panel ? dom.panel.querySelector('.nav-body') : null;
    if (!body || !dom.navSummary || dom.navSummary.classList.contains('hidden')) return;
    requestAnimationFrame(function () {
      const br = body.getBoundingClientRect();
      const sr = dom.navSummary.getBoundingClientRect();
      const delta = Math.round(sr.top - br.top - 4);
      if (Math.abs(delta) > 2) body.scrollTop += delta;
    });
  }

  /* ---------- steps & detail ---------- */
  const MOD_KO = {
    left: '좌회전', right: '우회전', straight: '직진',
    'slight left': '약간 좌회전', 'slight right': '약간 우회전',
    'sharp left': '급좌회전', 'sharp right': '급우회전', uturn: '유턴'
  };
  function stepText(step) {
    const m = step.maneuver || {};
    const type = m.type || 'turn';
    const mod = MOD_KO[m.modifier] || '';
    const road = (step.name || m.name || '').trim() || (step.ref ? step.ref : '');
    let verb = '';
    if (type === 'depart') verb = '출발';
    else if (type === 'arrive') verb = '도착';
    else if (type === 'turn') verb = mod || '진행';
    else if (type === 'continue') verb = (mod && mod !== '직진') ? mod : '계속 직진';
    else if (type === 'new name') verb = mod ? ('도로 변경 · ' + mod) : '도로 변경';
    else if (type === 'merge') verb = mod ? ('합류 · ' + mod) : '합류';
    else if (type === 'on ramp') verb = mod ? ('고속도로 진입 · ' + mod) : '고속도로 진입';
    else if (type === 'off ramp') verb = mod ? ('고속도로 진출 · ' + mod) : '고속도로 진출';
    else if (type === 'fork') verb = mod ? ('분기 · ' + mod) : '분기';
    else if (type.indexOf('roundabout') >= 0 || type === 'rotary') {
      verb = (m.exit ? '회전교차로 ' + m.exit + '번 출구' : '회전교차로') + (mod ? ' · ' + mod : '');
    }
    else if (type === 'end of road') verb = mod ? ('도로 끝 · ' + mod) : '도로 끝';
    else verb = mod || '진행';
    return { verb: verb, road: road, dist: step.distance || 0, type: type, mod: m.modifier || '' };
  }
  function renderDetail(rt) {
    if (!rt) { dom.routeDetail.classList.add('hidden'); return; }
    dom.routeDetail.classList.remove('hidden');
    dom.stepHead.textContent = '단계 안내 · ' + fmtKm(rt.distM) + ' · 약 ' + fmtDur(rt.durS);
    const rows = rt.steps.map(function (s, i) {
      const t = stepText(s);
      const minor = ['continue', 'new name', 'fork'].indexOf(t.type) >= 0 && !/left|right|uturn/.test(t.mod);
      const hw = t.type === 'on ramp' || t.type === 'off ramp';
      return '<li class="step' + (minor ? ' minor' : '') + (hw ? ' hw' : '') + (t.type === 'arrive' ? ' arrive' : '') + '">' +
        '<span class="st-n">' + (i + 1) + '</span>' +
        '<span class="st-body"><b>' + esc(t.verb) + '</b>' + (t.road ? ' <span class="st-road">' + esc(t.road) + '</span>' : '') + '</span>' +
        '<span class="st-dist">' + (t.dist > 0 ? fmtDist(t.dist) : '') + '</span></li>';
    }).join('');
    dom.routeSteps.innerHTML = rows;
  }

  /* ---------- map layer drawing ---------- */
  function lineStyle(rt) {
    const isSel = rt.id === state.selectedId;
    const isRec = rt.id === state.recommendedId;
    const isShort = rt.id === state.shortestId;
    if (isRec) {
      return { color: '#12e8a5', dash: null, opacity: isSel ? 1 : 0.82, weight: isSel ? 7 : 5.5, casing: isSel ? 1 : 0.7 };
    }
    if (rt.analysis.score > 0) {
      const serious = (rt.analysis.counts.accident || rt.analysis.counts.breakdown || rt.analysis.counts.disaster);
      return { color: serious ? '#ff3b2f' : '#ff7a1a', dash: '12 9', opacity: isSel ? 1 : 0.85, weight: isSel ? 6 : 4.5, casing: isSel ? 1 : 0.6 };
    }
    return { color: '#8fa7b6', dash: '5 8', opacity: isSel ? 0.95 : 0.45, weight: isSel ? 5 : 3.5, casing: isSel ? 0.8 : 0.35 };
  }
  function routeLatLngs(rt) { return rt.geometry.map(function (p) { return [p[1], p[0]]; }); }

  function drawRoutes() {
    routeLayer.clearLayers();
    state.routeLines = new Map();
    if (state.startEndLayer) { map.removeLayer(state.startEndLayer); state.startEndLayer = null; }
    if (!state.routes.length) return;

    state.routes.forEach(function (rt) {
      const latlngs = routeLatLngs(rt);
      const st = lineStyle(rt);
      const casing = L.polyline(latlngs, {
        pane: 'routePane', color: '#01080b', weight: st.weight + 4.5, opacity: 0.85 * st.casing,
        lineCap: 'round', lineJoin: 'round', interactive: false
      });
      const line = L.polyline(latlngs, {
        pane: 'routePane', color: st.color, weight: st.weight, opacity: st.opacity,
        dashArray: st.dash || null, lineCap: st.dash ? 'butt' : 'round', lineJoin: 'round', className: 'rt-line'
      });
      line.on('click', function (ev) {
        L.DomEvent.stopPropagation(ev);
        selectRoute(rt.id);
      });
      routeLayer.addLayer(casing);
      routeLayer.addLayer(line);
      state.routeLines.set(rt.id, { casing: casing, line: line });
    });

    const sel = getSelectedRoute();
    if (sel && state.origin && state.dest) {
      state.startEndLayer = L.layerGroup().addTo(map);
      const mkIcon = function (cls, txt) {
        return L.divIcon({
          className: 'rt-pin-wrap',
          html: '<div class="rt-pin ' + cls + '">' + txt + '</div>',
          iconSize: [30, 30], iconAnchor: [15, 15]
        });
      };
      state.startEndLayer.addLayer(L.marker([state.origin.lat, state.origin.lon], { icon: mkIcon('start', '출'), pane: 'routePinPane', interactive: false }));
      state.startEndLayer.addLayer(L.marker([state.dest.lat, state.dest.lon], { icon: mkIcon('end', '도'), pane: 'routePinPane', interactive: false }));
    }
  }

  function selectRoute(id) {
    if (state.selectedId === id) return;
    state.selectedId = id;
    renderRoutes();
    const rt = getSelectedRoute();
    if (rt) fitRoute(rt);
  }

  function applyHitHighlights() {
    const sel = getSelectedRoute();
    const ids = new Set();
    if (sel) sel.analysis.hits.forEach(function (h) { ids.add(h.id); });
    state.hitIds = ids;
    NV.state.markerMap.forEach(function (mk, id) {
      const el = mk.getElement();
      if (!el) return;
      const hit = ids.has(id);
      el.classList.toggle('route-hit', hit);
      const pm = el.querySelector('.pm');
      if (pm) pm.classList.toggle('route-hit', hit);
      if (mk.__baseZ == null) mk.__baseZ = mk.options.zIndexOffset || 0;
      mk.setZIndexOffset(hit ? mk.__baseZ + 4000 : mk.__baseZ);
    });
  }

  function fitRoute(rt) {
    const latlngs = routeLatLngs(rt);
    if (!latlngs.length) return;
    const bounds = L.latLngBounds(latlngs);
    const mobile = window.matchMedia('(max-width: 760px)').matches;
    const css = getComputedStyle(document.documentElement);
    const hudH = parseInt(css.getPropertyValue('--hud-h'), 10) || (mobile ? 150 : 132);
    if (mobile) {
      let bottomPad = Math.round(window.innerHeight * 0.5);
      if (dom.panel && !dom.panel.classList.contains('hidden')) {
        const pr = dom.panel.getBoundingClientRect();
        if (pr.height > 0 && pr.top > 0) bottomPad = Math.max(90, Math.round(window.innerHeight - pr.top + 12));
      }
      map.fitBounds(bounds, { paddingTopLeft: [18, hudH + 14], paddingBottomRight: [18, bottomPad], maxZoom: 13.5 });
    } else {
      const detailOpen = !document.getElementById('detail').classList.contains('hidden');
      const rightPad = detailOpen ? 420 : 40;
      map.fitBounds(bounds, { paddingTopLeft: [428, hudH + 18], paddingBottomRight: [rightPad, 28], maxZoom: 13.5 });
    }
  }

  /* ---------- hit click -> detail + nearby live CCTV ---------- */
  function openHitItem(itemId) {
    const item = (NV.state.items || []).find(function (i) { return i.id === itemId; });
    if (!item) return;
    NV.selectItem(item, { fly: true });
    if (item.cctvs && item.cctvs.length) {
      setTimeout(function () {
        if (NV.state.selectedId === item.id) NV.playCctv(item.cctvs[0]);
      }, 850);
    }
  }

  /* ---------- GPS: current location & follow ---------- */
  function geoErrorMsg(err) {
    if (!window.navigator.geolocation) return '이 브라우저는 위치 기능을 지원하지 않습니다.';
    if (!err) return '위치를 가져오지 못했습니다.';
    if (err.code === 1) return '위치 권한이 거부되었습니다. 브라우저·폰 설정에서 위치 권한을 허용해 주세요.';
    if (err.code === 2) return '위치 정보를 사용할 수 없습니다. GPS가 꺼져 있을 수 있습니다.';
    if (err.code === 3) return '위치 확인 시간이 초과되었습니다. 다시 시도해 주세요.';
    return '위치를 가져오지 못했습니다.';
  }
  function useGpsOrigin() {
    if (!window.navigator.geolocation) { toast('이 브라우저는 위치 기능을 지원하지 않습니다.'); return; }
    dom.btnGps.disabled = true;
    dom.btnGps.textContent = '위치 확인 중…';
    navigator.geolocation.getCurrentPosition(function (pos) {
      dom.btnGps.disabled = false;
      dom.btnGps.textContent = '📍 현재 위치로 출발';
      const c = pos.coords;
      state.userPos = { lat: c.latitude, lon: c.longitude };
      setPoint('origin', { lat: c.latitude, lon: c.longitude, name: '현재 위치', source: 'gps' });
      toast('현재 위치를 출발지로 설정했습니다 (정확도 ±' + Math.round(c.accuracy || 0) + 'm)');
    }, function (err) {
      dom.btnGps.disabled = false;
      dom.btnGps.textContent = '📍 현재 위치로 출발';
      toast(geoErrorMsg(err));
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 });
  }
  function stopFollow() {
    if (state.watchId != null && window.navigator.geolocation) {
      try { navigator.geolocation.clearWatch(state.watchId); } catch (e) {}
    }
    state.watchId = null;
    state.follow = false;
    if (state.followMarker) { map.removeLayer(state.followMarker); state.followMarker = null; }
    if (state.followCircle) { map.removeLayer(state.followCircle); state.followCircle = null; }
    dom.btnFollow.classList.remove('on');
    dom.btnFollow.textContent = '◎ 내 위치 따라가기';
  }
  function updateFollowMarker(lat, lon, acc) {
    if (!state.followMarker) {
      state.followCircle = L.circle([lat, lon], {
        radius: acc || 30, pane: 'routePinPane', color: '#3f9dff', weight: 1,
        opacity: 0.7, fillColor: '#3f9dff', fillOpacity: 0.12, interactive: false
      }).addTo(map);
      state.followMarker = L.circleMarker([lat, lon], {
        radius: 7, pane: 'routePinPane', color: '#ffffff', weight: 2.5,
        fillColor: '#2f8cff', fillOpacity: 1, interactive: false
      }).addTo(map);
    } else {
      state.followMarker.setLatLng([lat, lon]);
      state.followCircle.setLatLng([lat, lon]);
      if (acc) state.followCircle.setRadius(acc);
    }
  }
  function toggleFollow() {
    if (state.follow) { stopFollow(); toast('내 위치 따라가기를 껐습니다.'); return; }
    if (!window.navigator.geolocation) { toast('이 브라우저는 위치 기능을 지원하지 않습니다.'); return; }
    state.follow = true;
    dom.btnFollow.classList.add('on');
    dom.btnFollow.textContent = '◎ 위치 추적 중 ✕';
    toast('내 위치를 따라갑니다. GPS 위치 권한이 필요합니다.');
    state.watchId = navigator.geolocation.watchPosition(function (pos) {
      const c = pos.coords;
      state.userPos = { lat: c.latitude, lon: c.longitude };
      updateFollowMarker(c.latitude, c.longitude, c.accuracy);
      if (state.follow) map.setView([c.latitude, c.longitude], Math.max(map.getZoom(), 13.5), { animate: true });
    }, function (err) {
      toast(geoErrorMsg(err));
      stopFollow();
    }, { enableHighAccuracy: true, maximumAge: 4000, timeout: 12000 });
  }

  /* ---------- bind UI ---------- */
  function bindField(field) {
    const inp = field === 'origin' ? dom.inpOrigin : dom.inpDest;
    const btn = field === 'origin' ? dom.btnOriginSearch : dom.btnDestSearch;
    inp.addEventListener('focus', function () { setActiveField(field); });
    inp.addEventListener('input', function () {
      if (state[field] && inp.value.trim() !== state[field].name) {
        state[field] = null;
        updateFieldMarks();
        updateExternalNav();
        if (state.routes.length) clearRoutes();
      }
      const q = inp.value.trim();
      if (q.length >= 2) debounceSearch(field, 700);
      else hideResults();
    });
    inp.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (state.resultsField === field && state.lastResults.length && !dom.searchResults.classList.contains('hidden')) {
          selectResult(0);
        } else {
          doSearch(field, inp.value.trim());
        }
      } else if (ev.key === 'Escape') {
        hideResults();
      }
    });
    btn.addEventListener('click', function () {
      doSearch(field, inp.value.trim());
    });
  }

  function init() {
    dom.panel = document.getElementById('navPanel');
    dom.navToggle = document.getElementById('navToggle');
    dom.navClose = document.getElementById('navClose');
    dom.inpOrigin = document.getElementById('inpOrigin');
    dom.inpDest = document.getElementById('inpDest');
    dom.btnOriginSearch = document.getElementById('btnOriginSearch');
    dom.btnDestSearch = document.getElementById('btnDestSearch');
    dom.btnSwap = document.getElementById('btnSwap');
    dom.btnGps = document.getElementById('btnGps');
    dom.btnFollow = document.getElementById('btnFollow');
    dom.searchResults = document.getElementById('searchResults');
    dom.quickChips = document.getElementById('quickChips');
    dom.btnCalc = document.getElementById('btnCalc');
    dom.navMode = document.getElementById('navMode');
    dom.navSummary = document.getElementById('navSummary');
    dom.routeCards = document.getElementById('routeCards');
    dom.routeDetail = document.getElementById('routeDetail');
    dom.stepHead = document.getElementById('stepHead');
    dom.routeSteps = document.getElementById('routeSteps');
    dom.extNav = document.getElementById('extNav');
    dom.extRoute = document.getElementById('extRoute');
    dom.lnkNaver = document.getElementById('lnkNaver');
    dom.lnkKakao = document.getElementById('lnkKakao');
    dom.lnkTmap = document.getElementById('lnkTmap');

    map.createPane('routePane'); map.getPane('routePane').style.zIndex = 445;
    map.createPane('routePinPane'); map.getPane('routePinPane').style.zIndex = 1080;
    routeLayer = L.layerGroup().addTo(map);

    // quick chips
    dom.quickChips.innerHTML = QUICK_PLACES.map(function (p, i) {
      return '<button type="button" class="qchip" data-i="' + i + '">' + esc(p.name) + '</button>';
    }).join('');
    dom.quickChips.addEventListener('click', function (ev) {
      const b = ev.target.closest('.qchip');
      if (!b) return;
      const p = QUICK_PLACES[Number(b.dataset.i)];
      const target = state.activeField;
      setPoint(target, { lat: p.lat, lon: p.lon, name: p.name, source: 'chip' });
      if (target === 'origin' && !state.dest) setActiveField('dest');
      else if (target === 'dest' && !state.origin) setActiveField('origin');
      toast(b.textContent + ' → ' + (target === 'origin' ? '출발지' : '도착지') + '로 설정');
    });
    dom.panel.querySelectorAll('.qt-btn').forEach(function (b) {
      b.addEventListener('click', function () { setActiveField(b.dataset.t); });
    });

    dom.navToggle.addEventListener('click', togglePanel);
    dom.navClose.addEventListener('click', closePanel);
    bindField('origin');
    bindField('dest');

    dom.searchResults.addEventListener('click', function (ev) {
      const item = ev.target.closest('.sres-item');
      if (!item) return;
      selectResult(Number(item.dataset.idx));
    });

    dom.btnSwap.addEventListener('click', function () {
      const o = state.origin, d = state.dest;
      state.origin = d; state.dest = o;
      dom.inpOrigin.value = d ? d.name : '';
      dom.inpDest.value = o ? o.name : '';
      updateFieldMarks();
      updateExternalNav();
      if (state.origin && state.dest && state.routes.length) runCalc();
      else { clearRoutes(); toast('출발·도착을 바꿨습니다.'); }
    });

    dom.btnGps.addEventListener('click', useGpsOrigin);
    dom.btnFollow.addEventListener('click', toggleFollow);
    dom.btnCalc.addEventListener('click', runCalc);

    dom.navMode.addEventListener('click', function (ev) {
      const b = ev.target.closest('button[data-m]');
      if (!b) return;
      setMode(b.dataset.m);
    });

    dom.routeCards.addEventListener('click', function (ev) {
      const hit = ev.target.closest('.hit-btn');
      if (hit) {
        L.DomEvent.stopPropagation(ev);
        openHitItem(hit.dataset.hitId);
        return;
      }
      const cardBtn = ev.target.closest('.rcard-main');
      if (cardBtn) {
        selectRoute(cardBtn.dataset.rid);
      }
    });

    // data hook: refresh analysis when live.json updates; run deep link calc once
    NV.on('render', function () { applyHitHighlights(); });
    NV.on('data', function () {
      state.dataReady = true;
      if (state.routes.length) {
        state.routes.forEach(function (rt) { analyzeRoute(rt); });
        computeRecommended();
        if (!state.routes.some(function (r) { return r.id === state.selectedId; })) state.selectedId = sortedRoutes()[0].id;
        renderRoutes();
        toast('실시간 데이터 갱신 · 경로 겹침을 다시 분석했습니다.');
      } else if (state.pendingAutoCalc) {
        state.pendingAutoCalc = false;
        runCalc();
      }
    });

    // deep link: ?nav=1&from=lat,lon,이름&to=lat,lon,이름&mode=dist|time|clean
    const q = new URLSearchParams(location.search);
    const fromP = q.get('from'), toP = q.get('to');
    if (q.get('nav') === '1' || fromP || toP) {
      openPanel();
      const m = q.get('mode');
      if (m === 'dist' || m === 'time' || m === 'clean') {
        state.mode = m;
        dom.navMode.querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.dataset.m === m); });
      }
      if (fromP) parsePointParam('origin', fromP);
      if (toP) parsePointParam('dest', toP);
      if (state.origin && state.dest) {
        if (state.dataReady) runCalc(); else state.pendingAutoCalc = true;
      }
    }
  }

  function parsePointParam(field, s) {
    const parts = s.split(',');
    if (parts.length < 2) return;
    const lat = parseFloat(parts[0]), lon = parseFloat(parts[1]);
    if (!isFinite(lat) || !isFinite(lon)) return;
    const name = parts.slice(2).join(',').trim() || (lat.toFixed(4) + ' ' + lon.toFixed(4));
    setPoint(field, { lat: lat, lon: lon, name: name, source: 'deep' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
