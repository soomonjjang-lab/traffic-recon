/* TRAFFIC RECON — 실시간 교통 감시 지도
 * 데이터: 국토교통부 국가교통정보센터 실시간 돌발상황/소통/CCTV, 한국도로공사 실시간 소통 집계
 * 지도: Esri World Imagery (Leaflet)
 */
(function () {
  'use strict';

  const KST_OFFSET = 9 * 3600 * 1000;
  const REGIONS = {
    asan: { label: '아산·천안', minLon: 126.70, maxLon: 127.45, minLat: 36.60, maxLat: 37.10 },
    metro: { label: '수도권', minLon: 126.30, maxLon: 127.90, minLat: 36.90, maxLat: 38.30 }
  };

  const CAT = {
    accident:     { label: '사고',         css: 'accident',     color: '#ff1f1f', prio: 0,   glyph: '사', pulse: true,  size: 46, z: 1000 },
    breakdown:    { label: '고장차',       css: 'breakdown',    color: '#ff3b30', prio: 1,   glyph: '고', pulse: true,  size: 38, z: 950 },
    obstacle:     { label: '낙하물·장애물', css: 'obstacle',    color: '#ff5a2e', prio: 2,   glyph: '장', pulse: true,  size: 38, z: 900 },
    weather:      { label: '기상',         css: 'weather',      color: '#4aa8ff', prio: 3,   glyph: '기', pulse: false, size: 26, z: 800 },
    congestion:   { label: '차량증가·정체', css: 'cevent',      color: '#ff9800', prio: 4,   glyph: '정', pulse: false, size: 26, z: 820 },
    construction: { label: '공사·작업',    css: 'construction', color: '#ffc53d', prio: 5,   glyph: '공', pulse: false, size: 24, z: 700 },
    event:        { label: '이벤트·홍보',  css: 'event',        color: '#b388ff', prio: 6,   glyph: '이', pulse: false, size: 24, z: 650 },
    disaster:     { label: '재난',         css: 'accident',     color: '#ff1f1f', prio: 7,   glyph: '재', pulse: true,  size: 40, z: 980 },
    other:        { label: '기타',         css: 'weather',      color: '#9aa7b0', prio: 8,   glyph: '기', pulse: false, size: 24, z: 640 }
  };
  const JAM  = { label: '정체', css: 'jam',  color: '#ff5722', prio: 4.5, glyph: '정', pulse: true,  size: 38, z: 880 };
  const SLOW = { label: '서행', css: 'slow', color: '#ffb300', prio: 8.5, glyph: '서', pulse: false, size: 22, z: 600 };

  // 사고·혼잡 CCTV 필터: 실제 사고·고장·낙하물·정체·서행 위치 반경 2km 안의 가장 가까운 1~2대만
  const REL_EVENT_CATS = { accident: 1, breakdown: 1, obstacle: 1, disaster: 1, congestion: 1 };
  const CCTV_RADIUS_M = 2000;
  const CCTV_PER_LOCATION = 2;

  const state = {
    data: null,
    items: [],
    filtered: [],
    filter: 'all',
    cctvMode: 'relevant',
    relevantCctv: { byId: new Map(), groups: [] },
    selectedId: null,
    markerMap: new Map(),
    currentCctvs: []
  };

  /* ---------- helpers ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m];
    });
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtTime(ms, full) {
    if (!ms) return '-';
    const d = new Date(Number(ms) + KST_OFFSET);
    const t = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    if (!full) return t;
    return pad2(d.getUTCMonth() + 1) + '/' + pad2(d.getUTCDate()) + ' ' + t;
  }
  function inRegion(it, key) {
    const r = REGIONS[key];
    return it.x >= r.minLon && it.x <= r.maxLon && it.y >= r.minLat && it.y <= r.maxLat;
  }
  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2600);
  }
  function fireHook(name) {
    const hooks = window.__TR && window.__TR.hooks && window.__TR.hooks[name];
    if (!hooks) return;
    hooks.forEach(function (fn) { try { fn(); } catch (e) { console.error(e); } });
  }
  function haversineM(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    const dp = p2 - p1, dl = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  /* ---------- map ---------- */
  const map = L.map('map', {
    zoomControl: false,
    attributionControl: false,
    minZoom: 5,
    maxZoom: 18,
    zoomSnap: 0.5,
    wheelPxPerZoomLevel: 120
  });
  map.setView([36.4, 127.8], 7);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    minZoom: 5, maxZoom: 18
  }).addTo(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  map.createPane('tracePane'); map.getPane('tracePane').style.zIndex = 430;
  map.createPane('cctvDots'); map.getPane('cctvDots').style.zIndex = 560;

  const lineLayer = L.layerGroup().addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  const cctvLayer = L.layerGroup().addTo(map);

  /* ---------- items ---------- */
  function buildItems(data) {
    const items = [];
    (data.events || []).forEach(function (e) {
      const meta = CAT[e.category] || CAT.other;
      items.push({
        kind: 'event', id: e.id, raw: e,
        label: e.typeNm || meta.label, meta: meta, color: meta.color,
        prio: meta.prio, occurMs: e.occurMs || 0,
        x: e.x, y: e.y, cctvs: e.cctvs || []
      });
    });
    (data.congestion || []).forEach(function (c) {
      const meta = c.rank === 3 ? JAM : SLOW;
      items.push({
        kind: 'congestion', id: c.id, raw: c,
        label: meta.label, meta: meta, color: meta.color,
        prio: meta.prio, occurMs: data.generatedAtMs || 0,
        x: c.x, y: c.y, cctvs: c.cctvs || []
      });
    });
    items.sort(function (a, b) {
      if (a.prio !== b.prio) return a.prio - b.prio;
      if (a.kind === 'congestion' && b.kind === 'congestion') return (a.raw.speed || 0) - (b.raw.speed || 0);
      return (b.occurMs || 0) - (a.occurMs || 0);
    });
    return items;
  }

  function matchFilter(it, f) {
    if (f === 'all') return true;
    if (f === 'event') return it.kind === 'event';
    if (f === 'jam') return it.kind === 'congestion' && it.raw.rank === 3;
    if (f === 'slow') return it.kind === 'congestion' && it.raw.rank === 2;
    if (f === 'asan' || f === 'metro') return inRegion(it, f);
    return true;
  }

  /* ---------- markers & lines ---------- */
  function makeMarker(item) {
    const m = item.meta;
    let rings = '';
    if (m.pulse) {
      rings = '<span class="ring r1"></span>' + (m.css === 'accident' ? '<span class="ring r2"></span>' : '');
    }
    const html = '<div class="pm pm-' + m.css + '">' + rings + '<b>' + m.glyph + '</b></div>';
    const icon = L.divIcon({
      className: 'pm-wrap',
      html: html,
      iconSize: [m.size, m.size],
      iconAnchor: [m.size / 2, m.size / 2]
    });
    const marker = L.marker([item.y, item.x], { icon: icon, zIndexOffset: m.z, keyboard: false });
    marker.on('click', function () { selectItem(item, { fly: true }); });
    return marker;
  }

  function addLine(item) {
    const c = item.raw;
    if (!c.path || c.path.length < 2) return;
    const latlngs = c.path.map(function (p) { return [p[1], p[0]]; });
    const jam = c.rank === 3;
    const line = L.polyline(latlngs, {
      pane: 'tracePane',
      color: jam ? '#ff3d1c' : '#ffb300',
      weight: jam ? 5 : 3,
      opacity: jam ? 0.95 : 0.8,
      lineCap: 'round',
      lineJoin: 'round',
      className: 'cg-line'
    });
    line.on('click', function (ev) {
      L.DomEvent.stopPropagation(ev);
      selectItem(item, { fly: false });
    });
    lineLayer.addLayer(line);
  }

  function computeRelevantCctv(items) {
    const byId = new Map();
    const groups = [];
    const all = (state.data && state.data.cctv) || [];
    items.forEach(function (it) {
      if (!it || !it.raw) return;
      if (it.kind === 'event') {
        if (!REL_EVENT_CATS[it.raw.category]) return;
      } else if (it.kind !== 'congestion') {
        return;
      }
      const near = [];
      for (let i = 0; i < all.length; i++) {
        const d = haversineM(it.y, it.x, all[i].y, all[i].x);
        if (d <= CCTV_RADIUS_M) near.push({ c: all[i], d: d });
      }
      near.sort(function (a, b) { return a.d - b.d; });
      const picked = near.slice(0, CCTV_PER_LOCATION);
      if (!picked.length) return;
      const cs = picked.map(function (x) {
        return Object.assign({}, x.c, { distKm: Number((x.d / 1000).toFixed(2)), _nearM: x.d });
      });
      groups.push({ item: it, cctvs: cs });
      cs.forEach(function (c) { if (!byId.has(c.cctvId)) byId.set(c.cctvId, c); });
    });
    return { byId: byId, groups: groups };
  }

  function render() {
    markerLayer.clearLayers();
    lineLayer.clearLayers();
    state.markerMap = new Map();
    const items = state.items.filter(function (it) { return matchFilter(it, state.filter); });
    state.filtered = items;
    state.relevantCctv = computeRelevantCctv(items);
    items.forEach(function (it) {
      if (it.kind === 'congestion') addLine(it);
      const mk = makeMarker(it);
      markerLayer.addLayer(mk);
      state.markerMap.set(it.id, mk);
    });
    renderCounters();
    renderFeed();
    renderChips();
    renderCctvMode();
    markSelected();
    refreshCctvDots();
    fireHook('render');
  }

  /* ---------- HUD ---------- */
  function renderCounters() {
    if (!state.data) return;
    const S = state.data.stats;
    const relCount = state.relevantCctv && state.relevantCctv.byId ? state.relevantCctv.byId.size : 0;
    const cctvLabel = state.cctvMode === 'relevant' ? '근처 CCTV' : 'CCTV';
    const cctvVal = state.cctvMode === 'relevant' ? relCount : S.cctv.unique;
    const defs = [
      { c: '#ff1f1f', label: '사고', v: S.events.accident, cls: 'accident' },
      { c: '#ff3b30', label: '고장차', v: S.events.breakdown },
      { c: '#ff5a2e', label: '낙하물', v: S.events.obstacle },
      { c: '#4aa8ff', label: '기상', v: S.events.weather },
      { c: '#ffc53d', label: '공사·작업', v: S.events.construction },
      { c: '#ff5722', label: '정체', v: S.congestion.jam },
      { c: '#ffb300', label: '서행', v: S.congestion.slow },
      { c: '#ff9800', label: '차량증가', v: S.events.congestionEvent },
      { c: '#4fd8ff', label: cctvLabel, v: cctvVal }
    ];
    document.getElementById('counters').innerHTML = defs.map(function (d) {
      return '<span class="stat ' + (d.cls || '') + '" style="--c:' + d.c + '"><i></i>' + d.label + ' <b>' + d.v + '</b></span>';
    }).join('');
  }

  function renderChips() {
    const counts = {
      all: state.items.length,
      event: state.items.filter(function (i) { return i.kind === 'event'; }).length,
      jam: state.items.filter(function (i) { return i.kind === 'congestion' && i.raw.rank === 3; }).length,
      slow: state.items.filter(function (i) { return i.kind === 'congestion' && i.raw.rank === 2; }).length,
      asan: state.items.filter(function (i) { return inRegion(i, 'asan'); }).length,
      metro: state.items.filter(function (i) { return inRegion(i, 'metro'); }).length
    };
    const defs = [
      { id: 'all', label: '전체', cls: '' },
      { id: 'event', label: '사고·돌발', cls: 'chip-event' },
      { id: 'jam', label: '정체', cls: 'chip-jam' },
      { id: 'slow', label: '서행', cls: 'chip-slow' },
      { id: 'asan', label: '아산·천안', cls: 'chip-region' },
      { id: 'metro', label: '수도권', cls: 'chip-region' }
    ];
    const el = document.getElementById('chips');
    el.innerHTML = defs.map(function (d) {
      return '<button type="button" class="chip ' + d.cls + (state.filter === d.id ? ' on' : '') + '" data-f="' + d.id + '">' +
        d.label + '<span>' + counts[d.id] + '</span></button>';
    }).join('');
    el.querySelectorAll('.chip').forEach(function (b) {
      b.addEventListener('click', function () {
        state.filter = b.dataset.f;
        render();
        toast(REGIONS[state.filter] ? REGIONS[state.filter].label + ' 지역 알림만 표시합니다.' : b.textContent.replace(/\d+/g, '').trim() + ' 필터 적용');
      });
    });
  }

  function renderCctvMode() {
    const el = document.getElementById('cctvMode');
    if (!el) return;
    el.querySelectorAll('.cm-btn').forEach(function (b) {
      const on = b.dataset.cm === state.cctvMode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const cnt = document.getElementById('cmRelevantCount');
    if (cnt) cnt.textContent = state.relevantCctv && state.relevantCctv.byId ? state.relevantCctv.byId.size : 0;
  }

  function updateDataTime() {
    if (!state.data) return;
    const ageMin = Math.max(0, Math.round((Date.now() - state.data.generatedAtMs) / 60000));
    const el = document.getElementById('dataTime');
    const txt = '수집 ' + fmtTime(state.data.generatedAtMs) + ' KST' + (ageMin >= 1 ? ' · ' + ageMin + '분 전' : '');
    el.textContent = txt;
    el.classList.toggle('warn', ageMin > 20);
    const ft = document.getElementById('footTime');
    if (ft) ft.textContent = txt + ' · ';
  }

  function tickClock() {
    const d = new Date(Date.now() + KST_OFFSET);
    document.getElementById('clock').textContent = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
    updateDataTime();
  }

  /* ---------- feed ---------- */
  function renderFeed() {
    const list = document.getElementById('feedList');
    const items = state.filtered;
    document.getElementById('feedCount').textContent = items.length + '건';
    if (!items.length) {
      list.innerHTML = '<div class="feed-empty">선택한 조건에 표시할 알림이 없습니다.</div>';
      renderFeedCctv();
      return;
    }
    const frag = document.createDocumentFragment();
    items.forEach(function (it) { frag.appendChild(feedRow(it)); });
    list.innerHTML = '';
    list.appendChild(frag);
    renderFeedCctv();
  }

  function renderFeedCctv() {
    const el = document.getElementById('feedCctv');
    if (!el || !state.data) return;
    if (state.cctvMode !== 'relevant') {
      el.classList.remove('hidden');
      el.innerHTML = '<div class="fcc-head">전체 CCTV <b>' + state.data.cctv.length + '대</b><small>줌 10 이상에서 지도에 표시</small></div>';
      return;
    }
    const rel = state.relevantCctv || { byId: new Map(), groups: [] };
    let html = '<div class="fcc-head">사고·혼잡 근처 CCTV <b>' + rel.byId.size + '대</b><small>반경 2km · 위치당 최대 2대</small></div>';
    if (!rel.groups.length) {
      html += '<div class="feed-empty" style="padding:10px 12px">표시할 사고·혼잡 위치가 없거나 근처 CCTV가 없습니다.</div>';
    } else {
      rel.groups.forEach(function (g) {
        const it = g.item;
        const nm = it.kind === 'event'
          ? ((it.raw.roadNm || it.raw.scope || '') + (it.raw.lcInfo ? ' ' + it.raw.lcInfo : ''))
          : ((it.raw.routeNm || '') + ' ' + (it.raw.sctnNm || ''));
        const names = g.cctvs.map(function (c) { return c.name || 'CCTV'; }).join(' · ');
        const first = g.cctvs[0];
        const dist = first && first.distKm != null ? Number(first.distKm).toFixed(1) + 'km' : '';
        html += '<button type="button" class="fcc-item" data-item-id="' + esc(it.id) + '" style="--c:' + (it.color || '#4fd8ff') + '">' +
          '<span class="fcc-tag">' + esc(it.label) + '</span>' +
          '<span class="fcc-name">' + esc(nm) + ' — ' + esc(names) + '</span>' +
          '<span class="fcc-count">' + esc(dist) + (g.cctvs.length > 1 ? ' · ' + g.cctvs.length + '대' : '') + '</span>' +
          '</button>';
      });
    }
    el.innerHTML = html;
    el.classList.remove('hidden');
  }

  function feedRow(item) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fitem' + (state.selectedId === item.id ? ' on' : '');
    btn.style.setProperty('--c', item.color);
    btn.dataset.id = item.id;
    if (item.kind === 'event') {
      const e = item.raw;
      const place = e.lcInfo || e.areaInfo || e.scope || '';
      const msg = e.msg || e.detailNm || '';
      btn.innerHTML = '<span class="fbar"></span><span class="fmain">' +
        '<span class="fl1"><span class="ftag">' + esc(item.label) + '</span><b>' + esc(e.roadNm || e.scope) + '</b>' +
        '<span class="ftime">' + fmtTime(e.occurMs) + '</span></span>' +
        '<span class="fl2">' + esc(place + (msg ? ' · ' + msg : '')) + '</span></span>';
    } else {
      const c = item.raw;
      btn.innerHTML = '<span class="fbar"></span><span class="fmain">' +
        '<span class="fl1"><span class="ftag">' + esc(item.label) + '</span><b>' + esc(c.routeNm) + '</b>' +
        '<span class="fspd">' + Math.round(c.speed) + ' km/h</span></span>' +
        '<span class="fl2">' + esc((c.sctnNm || '') + (c.dirNm ? ' · ' + c.dirNm : '')) + '</span></span>';
    }
    btn.addEventListener('click', function () { selectItem(item, { fly: true }); });
    return btn;
  }

  /* ---------- detail panel ---------- */
  const detailEl = document.getElementById('detail');
  const dBadge = document.getElementById('dBadge');
  const dTime = document.getElementById('dTime');
  const dBody = document.getElementById('dBody');
  const videoBox = document.getElementById('videoBox');
  const videoEl = document.getElementById('cctvVideo');
  const vStatus = videoBox.querySelector('.vstatus');
  const vName = videoBox.querySelector('.vname');

  function cctvSection(item) {
    const cs = item.cctvs || [];
    let html = '<div class="cctv-head">근처 실시간 CCTV <small>거리순 · ' + cs.length + '개</small></div>';
    if (!cs.length) {
      return html + '<div class="no-cctv">이 지점 근처 CCTV 정보가 없습니다.</div>';
    }
    cs.forEach(function (c, i) {
      html += '<div class="cctv-item">' +
        '<div class="cmeta"><b>' + esc(c.name || 'CCTV') + '</b>' +
        '<small>' + Number(c.distKm).toFixed(2) + ' km · ' + esc(c.detail || '') + ' · ' + esc(c.cctvId) + '</small></div>' +
        '<button class="play-btn" type="button" data-cctv="' + i + '">▶ LIVE</button></div>';
    });
    return html;
  }

  function renderDetail(item) {
    dBadge.textContent = item.label;
    dBadge.style.setProperty('--c', item.color);
    hideVideo();
    if (item.kind === 'event') {
      const e = item.raw;
      dTime.textContent = fmtTime(e.occurMs, true) + ' 발생';
      const longTerm = (state.data.generatedAtMs - (e.occurMs || 0)) > 24 * 3600 * 1000;
      const title = (e.roadNm || e.scope) + (e.lcInfo ? ' · ' + e.lcInfo : '');
      const sub = e.msg || e.detailNm || e.areaInfo || (e.scope + ' 돌발상황');
      const rows = [
        ['유형', esc(e.typeNm || item.label) + (e.detailNm ? ' · ' + esc(e.detailNm) : '')],
        ['구분', esc(e.scope) + (e.roadNo ? ' · ' + esc(e.roadNo) + '번 노선' : '')],
        ['방향', esc(e.dirNm || '-')],
        ['위치', esc(e.lcInfo || e.areaInfo || '-')],
        ['안내', esc(e.msg || '-')],
        ['발생', fmtTime(e.occurMs, true) + (longTerm ? ' <span class="pill">장기 지속</span>' : '')],
        ['등록', fmtTime(e.regMs, true)],
        ['좌표', Number(e.y).toFixed(5) + ', ' + Number(e.x).toFixed(5), 'mono']
      ];
      dBody.innerHTML = '<h2>' + esc(title) + '</h2><p class="sub">' + esc(sub) + '</p>' +
        '<dl class="rows">' + rows.map(function (r) {
          return '<dt>' + r[0] + '</dt><dd class="' + (r[2] || '') + '">' + r[1] + '</dd>';
        }).join('') + '</dl>' + cctvSection(item);
    } else {
      const c = item.raw;
      const jam = c.rank === 3;
      const pct = Math.round(c.ratio * 100);
      dTime.textContent = '수집 ' + fmtTime(state.data.generatedAtMs, true);
      const title = (c.routeNm || '') + ' ' + (c.sctnNm || '');
      const sub = (c.dirNm || '') + ' · 평균 ' + c.speed + ' km/h (제한 ' + c.limit + ')';
      const rows = [
        ['상태', (jam ? '정체' : '서행') + ' <span class="pill">제한속도 대비 ' + pct + '%</span>'],
        ['평균속도', Number(c.speed).toFixed(1) + ' km/h', 'big'],
        ['제한속도', c.limit + ' km/h'],
        ['구간', esc(c.sctnNm || '-')],
        ['노선', esc(c.routeNm || '-') + (c.routeNo ? ' (' + esc(c.routeNo) + '번)' : '')],
        ['방향', esc(c.dirNm || '-')],
        ['구간길이', (Number(c.lengthM) / 1000).toFixed(1) + ' km'],
        ['통행시간', c.timeS ? (Number(c.timeS) / 60).toFixed(1) + '분' : '-'],
        ['관측', '수집 ' + fmtTime(state.data.generatedAtMs, true) + ' KST'],
        ['좌표', Number(c.y).toFixed(5) + ', ' + Number(c.x).toFixed(5), 'mono']
      ];
      dBody.innerHTML = '<h2>' + esc(title) + '</h2><p class="sub">' + esc(sub) + '</p>' +
        '<dl class="rows">' + rows.map(function (r) {
          return '<dt>' + r[0] + '</dt><dd class="' + (r[2] || '') + '" style="' + (r[2] === 'big' ? '--c:' + item.color : '') + '">' + r[1] + '</dd>';
        }).join('') + '</dl>' + cctvSection(item);
    }
  }

  function showDetail() {
    detailEl.classList.remove('hidden');
    document.body.classList.add('detail-open');
  }
  function hideDetail() {
    detailEl.classList.add('hidden');
    document.body.classList.remove('detail-open');
    state.selectedId = null;
    markSelected();
    hideVideo();
    document.querySelectorAll('.fitem.on').forEach(function (el) { el.classList.remove('on'); });
  }

  function markSelected() {
    state.markerMap.forEach(function (mk, id) {
      const el = mk.getElement();
      if (el) {
        el.classList.toggle('selected', id === state.selectedId);
        const pm = el.querySelector('.pm');
        if (pm) pm.classList.toggle('selected', id === state.selectedId);
      }
    });
  }

  function selectItem(item, opts) {
    opts = opts || {};
    state.selectedId = item.id;
    state.currentCctvs = item.cctvs || [];
    renderDetail(item);
    showDetail();
    markSelected();
    document.querySelectorAll('.fitem').forEach(function (el) {
      el.classList.toggle('on', el.dataset.id === item.id);
    });
    if (opts.fly) {
      const z = item.kind === 'event' ? (item.raw.category === 'accident' ? 13 : 12) : 12;
      map.flyTo([item.y, item.x], Math.max(map.getZoom(), z), { duration: 0.7 });
    }
  }

  function openCctvDetail(c) {
    state.selectedId = null;
    markSelected();
    dBadge.textContent = 'CCTV';
    dBadge.style.setProperty('--c', '#4fd8ff');
    dTime.textContent = '실시간 CCTV';
    hideVideo();
    state.currentCctvs = [c];
    dBody.innerHTML = '<h2>' + esc(c.name || 'CCTV') + '</h2><p class="sub">' + esc(c.detail || '') + '</p>' +
      '<dl class="rows">' +
      '<dt>CCTV ID</dt><dd class="mono">' + esc(c.cctvId) + '</dd>' +
      '<dt>관할</dt><dd>' + esc(c.group || '-') + ' · ' + (c.roadTy === '1' ? '고속도로' : '일반도로') + '</dd>' +
      '<dt>좌표</dt><dd class="mono">' + Number(c.y).toFixed(5) + ', ' + Number(c.x).toFixed(5) + '</dd>' +
      '</dl>' +
      '<div class="cctv-head">실시간 영상</div>' +
      '<div class="cctv-item"><div class="cmeta"><b>' + esc(c.name || 'CCTV') + '</b><small>' + esc(c.detail || '') + '</small></div>' +
      '<button class="play-btn" type="button" data-cctv="0">▶ LIVE</button></div>';
    showDetail();
    map.flyTo([c.y, c.x], Math.max(map.getZoom(), 14), { duration: 0.6 });
  }

  /* ---------- live HLS playback ---------- */
  let hlsInst = null;
  let playToken = 0;
  let currentCctv = null;

  function setVStatus(cls, text) {
    vStatus.className = 'vstatus ' + cls;
    vStatus.textContent = text;
  }
  function stopVideo() {
    playToken++;
    if (hlsInst) { try { hlsInst.destroy(); } catch (e) {} hlsInst = null; }
    try { videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); } catch (e) {}
  }
  function hideVideo() {
    stopVideo();
    videoBox.classList.add('hidden');
  }

  async function playCctv(cctv) {
    if (!cctv || !cctv.appUrl) { toast('이 CCTV는 실시간 스트림 주소가 없습니다.'); return; }
    stopVideo();
    const token = ++playToken;
    currentCctv = cctv;
    videoBox.classList.remove('hidden');
    try { videoBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
    vName.textContent = (cctv.name || 'CCTV') + (cctv.distKm ? ' · ' + Number(cctv.distKm).toFixed(2) + ' km' : '');
    setVStatus('connecting', '연결 중…');
    videoEl.muted = true;
    videoEl.setAttribute('playsinline', '');
    let retries = 0;

    async function resolveUrl() {
      const r = await fetch(cctv.appUrl + '!hls', { cache: 'no-store' });
      const t = (await r.text()).trim();
      if (!/^https?:\/\//i.test(t)) throw new Error('invalid hls url');
      return t.replace(/^http:\/\//i, 'https://');
    }

    async function start() {
      if (token !== playToken) return;
      try {
        const src = await resolveUrl();
        if (token !== playToken) return;
        if (window.Hls && window.Hls.isSupported()) {
          if (hlsInst) { try { hlsInst.destroy(); } catch (e) {} }
          const inst = new window.Hls({
            enableWorker: true,
            lowLatencyMode: false,
            liveSyncDurationCount: 3,
            manifestLoadingTimeOut: 10000,
            manifestLoadingMaxRetry: 1,
            fragLoadingMaxRetry: 2,
            backBufferLength: 30
          });
          hlsInst = inst;
          inst.on(window.Hls.Events.MANIFEST_PARSED, function () {
            if (token !== playToken) return;
            videoEl.play().catch(function () {});
            setVStatus('live', '● LIVE');
          });
          inst.on(window.Hls.Events.ERROR, function (_ev, data) {
            if (token !== playToken) return;
            if (data && data.fatal) {
              if (retries < 4) {
                retries++;
                try { inst.destroy(); } catch (e) {}
                hlsInst = null;
                setTimeout(start, 700);
              } else {
                setVStatus('fail', '연결 실패');
              }
            }
          });
          inst.loadSource(src);
          inst.attachMedia(videoEl);
        } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
          videoEl.src = src;
          videoEl.play().catch(function () {});
          setVStatus('live', '● LIVE');
        } else {
          setVStatus('fail', 'HLS 미지원');
        }
      } catch (err) {
        if (token !== playToken) return;
        if (retries < 3) { retries++; setTimeout(start, 900); }
        else setVStatus('fail', '연결 실패');
      }
    }
    start();
  }

  dBody.addEventListener('click', function (ev) {
    const btn = ev.target.closest('[data-cctv]');
    if (!btn) return;
    const c = state.currentCctvs[Number(btn.dataset.cctv)];
    if (c) playCctv(c);
  });
  document.getElementById('vRetry').addEventListener('click', function () {
    if (currentCctv) playCctv(currentCctv);
  });
  document.getElementById('dClose').addEventListener('click', hideDetail);

  /* ---------- CCTV dots ---------- */
  let cctvDotRaf = null;
  function refreshCctvDots() {
    if (!state.data) return;
    if (cctvDotRaf) cancelAnimationFrame(cctvDotRaf);
    cctvDotRaf = requestAnimationFrame(function () {
      cctvLayer.clearLayers();
      const z = map.getZoom();
      const b = map.getBounds().pad(0.05);

      if (state.cctvMode === 'relevant') {
        // 기본: 실제 사고·고장·낙하물·정체·서행 위치 반경 2km 안의 가장 가까운 1~2대만
        if (z < 9) return;
        const rel = state.relevantCctv && state.relevantCctv.byId ? state.relevantCctv.byId : new Map();
        rel.forEach(function (c) {
          if (!b.contains([c.y, c.x])) return;
          const dot = L.circleMarker([c.y, c.x], {
            pane: 'cctvDots',
            radius: z >= 13 ? 5.5 : (z >= 11 ? 4.5 : 3.5),
            color: '#8ce8ff',
            weight: 1.5,
            opacity: 0.95,
            fillColor: '#4fd8ff',
            fillOpacity: 0.85
          });
          dot.on('click', function (ev) {
            L.DomEvent.stopPropagation(ev);
            openCctvDetail(c);
          });
          cctvLayer.addLayer(dot);
        });
        return;
      }

      // 전체 CCTV 보기
      if (z < 10) return;
      const inView = state.data.cctv.filter(function (c) { return b.contains([c.y, c.x]); }).slice(0, 600);
      inView.forEach(function (c) {
        const dot = L.circleMarker([c.y, c.x], {
          pane: 'cctvDots',
          radius: z >= 13 ? 4 : 3,
          color: '#4fd8ff',
          weight: 1,
          opacity: 0.9,
          fillColor: '#4fd8ff',
          fillOpacity: 0.7
        });
        dot.on('click', function (ev) {
          L.DomEvent.stopPropagation(ev);
          openCctvDetail(c);
        });
        cctvLayer.addLayer(dot);
      });
    });
  }
  map.on('moveend', refreshCctvDots);
  map.on('zoomend', refreshCctvDots);

  /* ---------- initial view & HUD sizing ---------- */
  function measureHud() {
    const h = document.getElementById('hudTop').offsetHeight;
    document.documentElement.style.setProperty('--hud-h', h + 'px');
  }
  window.addEventListener('resize', measureHud);
  measureHud();

  function fitNation() {
    if (!state.items.length) return;
    const bounds = L.latLngBounds(state.items.map(function (i) { return [i.y, i.x]; }));
    const mobile = window.matchMedia('(max-width: 760px)').matches;
    map.fitBounds(bounds, {
      paddingTopLeft: mobile ? [16, 152] : [70, 150],
      paddingBottomRight: mobile ? [16, 120] : [70, 90]
    });
  }

  /* ---------- load & auto refresh ---------- */
  let loadedOnce = false;
  async function loadData() {
    try {
      const res = await fetch('data/live.json?ts=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const d = await res.json();
      const first = !state.data;
      const changed = !state.data || state.data.generatedAt !== d.generatedAt;
      state.data = d;
      if (changed) {
        state.items = buildItems(d);
        renderCounters();
        render();
        updateDataTime();
        measureHud();
        if (!loadedOnce) {
          loadedOnce = true;
          fitNation();
          const ld = document.getElementById('loading');
          if (ld) { ld.classList.add('hide'); setTimeout(function () { if (ld.parentNode) ld.parentNode.removeChild(ld); }, 450); }
          tickClock();
          applyDeepLink();
        } else {
          toast('새로운 교통 데이터로 갱신되었습니다 (' + fmtTime(d.generatedAtMs) + ' KST)');
        }
        fireHook('data');
      }
    } catch (e) {
      if (!loadedOnce) {
        document.getElementById('loading').innerHTML = '<p style="color:#ff8d84;padding:0 24px;text-align:center">실시간 데이터를 불러오지 못했습니다. 잠시 후 새로고침해 주세요.</p>';
      }
    }
  }

  /* ---------- deep link (?filter=asan&sel=accident&cctv=1) ---------- */
  function applyDeepLink() {
    const q = new URLSearchParams(location.search);
    const cm = q.get('cm');
    if (cm === 'all' || cm === 'relevant') {
      state.cctvMode = cm;
      render();
    }
    const f = q.get('filter');
    if (f && ['all', 'event', 'jam', 'slow', 'asan', 'metro'].indexOf(f) >= 0) {
      state.filter = f;
      render();
    }
    const sel = q.get('sel');
    if (sel) {
      let it = null;
      if (sel === 'first') it = state.filtered[0];
      else if (sel === 'accident') it = state.filtered.find(function (i) { return i.kind === 'event' && i.raw.category === 'accident'; });
      else if (/^\d+$/.test(sel)) it = state.filtered[Number(sel)];
      else it = state.filtered.find(function (i) { return i.id === sel; });
      if (it) {
        selectItem(it, { fly: true });
        if (q.get('cctv') === '1' && it.cctvs && it.cctvs.length) {
          setTimeout(function () { playCctv(it.cctvs[0]); }, 900);
        }
      }
    }
  }

  document.getElementById('feedToggle').addEventListener('click', function () {
    const feed = document.getElementById('feed');
    feed.classList.toggle('collapsed');
    this.textContent = feed.classList.contains('collapsed') ? '펼치기' : '접기';
  });

  document.getElementById('cctvMode').addEventListener('click', function (ev) {
    const b = ev.target.closest('.cm-btn');
    if (!b || !b.dataset.cm || b.dataset.cm === state.cctvMode) return;
    state.cctvMode = b.dataset.cm;
    render();
    toast(state.cctvMode === 'relevant'
      ? '실시간 사고·고장·낙하물·정체·서행 위치 근처(반경 2km) CCTV만 표시합니다.'
      : '전국 CCTV 전체를 표시합니다 (줌 10 이상에서 지도에 표시).');
  });

  document.getElementById('feedCctv').addEventListener('click', function (ev) {
    const b = ev.target.closest('.fcc-item');
    if (!b) return;
    const it = state.items.find(function (i) { return i.id === b.dataset.itemId; });
    if (it) selectItem(it, { fly: true });
  });

  renderCctvMode();

  /* ---------- public API for the nav module ---------- */
  const api = {
    map: map,
    state: state,
    selectItem: selectItem,
    playCctv: playCctv,
    toast: toast,
    render: render,
    setFilter: function (f) { state.filter = f; render(); },
    hooks: { render: [], data: [] },
    on: function (name, fn) { (api.hooks[name] || (api.hooks[name] = [])).push(fn); }
  };
  window.__TR = api;

  setInterval(tickClock, 1000);
  setInterval(loadData, 60000);
  tickClock();
  loadData();
})();
