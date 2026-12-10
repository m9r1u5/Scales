/* Scales – live load cell indicator viewer (read only) */
(function () {
  'use strict';

  const REPO = 'm9r1u5/scales';
  const POLL_MS = 250;
  const STALE_MS = 3000;
  const $ = (id) => document.getElementById(id);
  const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

  // ---------- persisted settings ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('scales.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('scales.' + k, JSON.stringify(v)); } catch (e) {} }
  };

  // When the page is served by the bridge itself (http://pc:8090) use that address automatically.
  const servedByBridge = !isNative && location.protocol === 'http:' && !!location.host;
  let bridgeUrl = store.get('url', servedByBridge ? location.host : '');
  let demo = store.get('demo', !bridgeUrl);
  if (/[?&]demo=1/.test(location.search)) demo = true;

  // ---------- view state ----------
  let scales = [];          // latest data from bridge or demo
  let selected = store.get('sel', 0);
  let gridView = false;
  let lastOk = 0;
  let lastErr = '';
  let bridgeDemo = false;   // bridge is simulating (no indicators connected yet)
  let cfg = null;           // last /api/config answer (PC or phone, password set…)
  let tab = 'live';
  let fVat = store.get('fvat', 'all');   // vat shown on Movements / Reconcile ('all' or a vat id)
  let minMove = 20;

  // ---------- date helpers (same as DS3) ----------
  const pad = (n) => String(n).padStart(2, '0');
  const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseKey = (k) => { const p = k.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); };
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
  const niceD = (k) => parseKey(k).toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const shortD = (k) => parseKey(k).toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short' });
  const hm = (iso) => (iso || '').slice(11, 16);
  const csvNum = (v, dp) => (v === null || v === undefined || isNaN(v) ? '' : Number(v).toFixed(dp === undefined ? 1 : dp));
  const csvTxt = (t) => '"' + String(t == null ? '' : t).replace(/"/g, '""') + '"';
  const C = window.Capacitor;

  // ---------- seven segment display ----------
  const SEG = { // a b c d e f g
    '0': 'abcdef', '1': 'bc', '2': 'abdeg', '3': 'abcdg', '4': 'bcfg', '5': 'acdfg', '6': 'acdefg', '7': 'abc',
    '8': 'abcdefg', '9': 'abcdfg', '-': 'g', ' ': '', 'H': 'bcefg', 'o': 'cdeg', 'L': 'def', 'd': 'bcdeg',
    'i': 'c', 'n': 'ceg', 'E': 'adefg', 'r': 'eg', 'C': 'adef', 'P': 'abefg', 'U': 'bcdef', 'A': 'abcefg', 'b': 'cdefg', 't': 'defg'
  };
  const T = 8;
  const hseg = (x, y, l) => `${x},${y} ${x + T / 2},${y - T / 2} ${x + l - T / 2},${y - T / 2} ${x + l},${y} ${x + l - T / 2},${y + T / 2} ${x + T / 2},${y + T / 2}`;
  const vseg = (x, y, l) => `${x},${y} ${x + T / 2},${y + T / 2} ${x + T / 2},${y + l - T / 2} ${x},${y + l} ${x - T / 2},${y + l - T / 2} ${x - T / 2},${y + T / 2}`;
  const GEOM = {
    a: hseg(10, 8, 36), g: hseg(10, 50, 36), d: hseg(10, 92, 36),
    f: vseg(8, 10, 38), b: vseg(48, 10, 38), e: vseg(8, 52, 38), c: vseg(48, 52, 38)
  };
  const digits = [];
  function buildLed() {
    const box = $('ledDigits');
    for (let i = 0; i < 6; i++) {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '-2 0 66 102');
      const g = document.createElementNS(ns, 'g');
      g.setAttribute('transform', 'skewX(-6) translate(8 0)');
      const segs = {};
      for (const k of 'abcdefg') {
        const p = document.createElementNS(ns, 'polygon');
        p.setAttribute('points', GEOM[k]); p.setAttribute('class', 'seg');
        g.appendChild(p); segs[k] = p;
      }
      const dp = document.createElementNS(ns, 'circle');
      dp.setAttribute('cx', 58); dp.setAttribute('cy', 93); dp.setAttribute('r', 4.5); dp.setAttribute('class', 'seg');
      g.appendChild(dp); segs.dp = dp;
      svg.appendChild(g); box.appendChild(svg); digits.push(segs);
    }
  }
  // text: up to 6 chars, '.' attaches to previous char
  function showLed(text) {
    const cells = [];
    for (const ch of text) {
      if (ch === '.' && cells.length) cells[cells.length - 1].dp = true;
      else cells.push({ ch, dp: false });
    }
    while (cells.length < 6) cells.unshift({ ch: ' ', dp: false });
    const view = cells.slice(-6);
    view.forEach((c, i) => {
      const on = SEG[c.ch] !== undefined ? SEG[c.ch] : '';
      for (const k of 'abcdefg') digits[i][k].classList.toggle('on', on.includes(k));
      digits[i].dp.classList.toggle('on', c.dp);
    });
  }

  // ---------- number formatting ----------
  function num(raw, dp) { return raw / Math.pow(10, dp || 0); }
  function ledText(raw, dp) {
    if (raw === null || raw === undefined || isNaN(raw)) return '------';
    if (raw > 999999) return 'oL';
    if (raw < -199999) return '-oL';
    const neg = raw < 0; let s = String(Math.abs(raw));
    if (dp > 0) { s = s.padStart(dp + 1, '0'); s = s.slice(0, s.length - dp) + '.' + s.slice(s.length - dp); }
    return (neg ? '-' : '') + s;
  }
  function plain(raw, dp, unit) {
    if (raw === null || raw === undefined || isNaN(raw)) return '—';
    return num(raw, dp).toLocaleString('en-ZA', { minimumFractionDigits: dp, maximumFractionDigits: dp }) + (unit ? ' ' + unit : '');
  }


  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function fmt(v, d) { return v === null || v === undefined || isNaN(v) ? '–' : Number(v).toLocaleString('en-ZA', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); }
  function kgOf(s, raw) { return raw === null || raw === undefined ? null : num(raw, s.dp); }
  function cur() { return scales[Math.min(selected, scales.length - 1)]; }
  function isOnline(s) { return !!(s && s.online && (demo || Date.now() - lastOk < STALE_MS)); }

  // ---------- history: chart + filling / emptying ----------
  const hist = {};   // id -> { pts: [[t, kg]] one per 5 s for 30 min, fast: [[t, kg]] last 20 s, move: {dir, t0, w0} }
  function record() {
    const now = Date.now();
    scales.forEach((s) => {
      if (!isOnline(s)) return;
      const kg = kgOf(s, s.gross); if (kg === null) return;
      const h = hist[s.id] || (hist[s.id] = { pts: [], fast: [], move: null });
      h.fast.push([now, kg]); while (h.fast.length && now - h.fast[0][0] > 20000) h.fast.shift();
      const last = h.pts[h.pts.length - 1];
      if (!last || now - last[0] >= 5000) h.pts.push([now, kg]);
      while (h.pts.length && now - h.pts[0][0] > 1800000) h.pts.shift();
      // rate over the last 20 s (kg/min)
      let rate = 0;
      if (h.fast.length > 2 && now - h.fast[0][0] >= 8000) rate = (kg - h.fast[0][1]) / ((now - h.fast[0][0]) / 60000);
      h.rate = rate;
      const thr = Math.max(10, (s.cap || 0) * 0.001);     // kg/min that counts as moving
      const dir = rate > thr ? 'in' : rate < -thr ? 'out' : '';
      if (dir && (!h.move || h.move.dir !== dir)) h.move = { dir, t0: h.fast[0][0], w0: h.fast[0][1] };
      if (!dir && h.move && s.stable !== false && Math.abs(rate) < thr / 2) h.move = null;
      h.dir = h.move ? h.move.dir : '';
      // the PC program tracks movements itself: use its answer when it gives one
      if (s.state !== undefined) {
        const st = s.state === 'in' || s.state === 'out' ? s.state : '';
        h.dir = st;
        h.move = st ? { dir: st, w0: kg - (s.sofar || 0), since: s.since } : null;
        if (s.flowPerMin !== null && s.flowPerMin !== undefined) h.rate = s.flowPerMin;
      }
    });
  }

  // ---------- vat drawings (B1 and B2 from photos, plain for the rest) ----------
  const BLUE = ['#1d3c93', '#5b8cf0', '#183178'];
  function shapeOf(style) {
    if (style === 'b1') return { top: 126, coneTop: 200, bot: 242, w: 45 };
    if (style === 'b2') return { top: 84, coneTop: 188, bot: 236, w: 47 };
    return { top: 70, coneTop: 200, bot: 246, w: 44 };
  }
  function vatSvg(style, p, name) {
    const g = shapeOf(style), L = 85 - g.w, R = 85 + g.w;
    const inside = `M${L} ${g.top} H${R} V${g.coneTop} L85 ${g.bot} L${L} ${g.coneTop} Z`;
    const pipe = 'fill="none" stroke="#2a4fb5" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"';
    const frame = '#2f56c4';
    let back = '', front = '', inl = '', nameY = (g.top + g.coneTop) / 2;
    if (style === 'b1') {
      inl = 'M16 262 V32 Q16 22 26 22 H40';
      back = `<path d="M154 262 V32 Q154 22 144 22 H130" ${pipe}/>
        <rect x="24" y="112" width="8" height="176" fill="${frame}"/><rect x="138" y="112" width="8" height="176" fill="${frame}"/>
        <path d="M20 288 l16 0 l-4 -12 h-8z M134 288 l16 0 l-4 -12 h-8z" fill="${frame}"/>
        <rect x="32" y="250" width="106" height="4" fill="${frame}"/>`;
      front = `<rect x="32" y="22" width="106" height="88" rx="3" fill="url(#${p}steel)" stroke="#132a6b" stroke-width="1.5"/>
        <rect x="30" y="20" width="110" height="6" rx="2" fill="#3e6ad8"/>
        <path d="M20 108 H150 L144 118 H26 Z" fill="${frame}"/>
        <path d="M28 118 L40 128 M142 118 L130 128" stroke="${frame}" stroke-width="4"/>
        <rect x="50" y="110" width="70" height="17" fill="url(#${p}steel)" stroke="#132a6b" stroke-width="1"/>
        <rect x="128" y="196" width="26" height="15" rx="2" fill="#c9ced3" stroke="#555"/><rect x="133" y="200" width="16" height="7" fill="#200"/><text x="141" y="206.3" font-size="6" text-anchor="middle" fill="#ff2a1a" font-weight="700">88.8</text>
        <rect x="118" y="214" width="20" height="26" rx="2" fill="#cfd4d8" stroke="#666"/><rect x="122" y="219" width="12" height="7" fill="#2ecc71"/>`;
      nameY = 72;
    } else if (style === 'b2') {
      inl = 'M14 262 V36 Q14 28 22 28 H76 Q84 28 84 36 V50';
      back = `<path d="M158 262 V40 Q158 30 148 30 H142 Q134 30 134 40 V72" ${pipe}/>
        <rect x="24" y="74" width="8" height="214" fill="${frame}"/><rect x="138" y="74" width="8" height="214" fill="${frame}"/>
        <path d="M20 288 l16 0 l-4 -12 h-8z M134 288 l16 0 l-4 -12 h-8z" fill="${frame}"/>
        <rect x="32" y="200" width="106" height="4" fill="${frame}"/>
        <rect x="6" y="168" width="18" height="15" rx="2" fill="#d6d9a8" stroke="#666"/>`;
      front = `<path d="M38 76 L85 58 L132 76 Z" fill="url(#${p}steel)" stroke="#132a6b" stroke-width="1"/>
        <rect x="80" y="48" width="10" height="12" fill="#2a4fb5"/><rect x="77" y="46" width="16" height="4" rx="1" fill="#1d3c93"/>
        <ellipse cx="50" cy="64" rx="13" ry="5" transform="rotate(-24 50 64)" fill="#2f56c4" stroke="#132a6b"/>
        <rect x="33" y="74" width="104" height="11" rx="2" fill="#2f56c4" stroke="#132a6b" stroke-width="1"/>
        <path d="M20 72 H150 L146 80 H24 Z" fill="${frame}"/>`;
      nameY = 132;
    } else {
      inl = 'M14 262 V50 Q14 42 22 42 H58 V64';
      back = `<rect x="38" y="150" width="6" height="138" fill="${frame}"/><rect x="126" y="150" width="6" height="138" fill="${frame}"/>
        <path d="M44 214 L126 278 M126 214 L44 278" stroke="${frame}" stroke-width="3"/>`;
      front = `<path d="M${L} ${g.top} Q85 ${g.top - 16} ${R} ${g.top} Z" fill="url(#${p}steel)" stroke="#132a6b" stroke-width="1"/>`;
      nameY = (g.top + g.coneTop) / 2 - 8;
    }
    return `<defs>
        <linearGradient id="${p}steel" x1="0" x2="1"><stop offset="0" stop-color="${BLUE[0]}"/><stop offset=".38" stop-color="${BLUE[1]}"/><stop offset="1" stop-color="${BLUE[2]}"/></linearGradient>
        <linearGradient id="${p}oil" x1="0" x2="1"><stop class="oA" offset="0" stop-color="#b8740a"/><stop class="oB" offset=".42" stop-color="#f7b23b"/><stop class="oA" offset="1" stop-color="#b8740a"/></linearGradient>
        <clipPath id="${p}clip"><path d="${inside}"/></clipPath>
      </defs>
      <line x1="2" x2="168" y1="292" y2="292" stroke="#3a4148" stroke-width="3"/>
      ${back}
      <path d="${inl}" ${pipe}/>
      <path class="inflow flow" d="${inl}" fill="none" stroke="#2ecc71" stroke-width="2.4" stroke-dasharray="5 5" opacity="0"/>
      <path d="${inside}" fill="url(#${p}steel)" stroke="#132a6b" stroke-width="1.6"/>
      <path d="${inside}" fill="#0b1020" opacity=".35"/>
      <rect class="oil" x="${L - 2}" width="${2 * g.w + 4}" y="${g.bot}" height="0" fill="url(#${p}oil)" clip-path="url(#${p}clip)"/>
      <line class="surf" x1="${L}" x2="${R}" y1="${g.bot}" y2="${g.bot}" stroke="#f7b23b" stroke-width="2.5" clip-path="url(#${p}clip)" opacity="0"/>
      <g clip-path="url(#${p}clip)" stroke="rgba(255,255,255,.18)" stroke-width="1">
        <line x1="${L}" x2="${R}" y1="${(g.top + (g.coneTop - g.top) * 0.35).toFixed(1)}" y2="${(g.top + (g.coneTop - g.top) * 0.35).toFixed(1)}"/>
        <line x1="${L}" x2="${R}" y1="${(g.top + (g.coneTop - g.top) * 0.7).toFixed(1)}" y2="${(g.top + (g.coneTop - g.top) * 0.7).toFixed(1)}"/>
        <line x1="${L}" x2="${R}" y1="${g.coneTop}" y2="${g.coneTop}" stroke="rgba(0,0,0,.4)"/>
      </g>
      ${front}
      <rect x="82" y="${g.bot - 1}" width="6" height="${262 - g.bot}" fill="#22262a"/>
      <rect x="78" y="${g.bot + 6}" width="14" height="6" rx="1" fill="#15181b"/>
      <path d="M85 ${g.bot} V262 H166" fill="none" stroke="#22262a" stroke-width="5" stroke-linejoin="round"/>
      <path class="outflow flow" d="M85 ${g.bot} V262 H166" fill="none" stroke="#f39c12" stroke-width="2.4" stroke-dasharray="5 5" opacity="0"/>
      <path class="arrow" fill="#e8ecef" d=""/>
      <text class="vname" x="85" y="${nameY}" text-anchor="middle" font-weight="800" font-size="24" letter-spacing="2" fill="#e8ecef" stroke="#0b1020" stroke-width=".6">${esc(name || '')}</text>`;
  }
  // fill a drawing to a fraction (by volume of cylinder + cone)
  function fillSvg(svg, style, frac, low, dir) {
    const g = shapeOf(style), hk = g.bot - g.coneTop, hc = g.coneTop - g.top;
    const Vc = hk / 3, Vt = Vc + hc;
    let y = g.bot;
    if (frac !== null && frac > 0) {
      const v = Math.min(1, frac) * Vt;
      const h = v <= Vc ? hk * Math.cbrt(v / Vc) : hk + (v - Vc);
      y = +(g.bot - h).toFixed(1);
    }
    const oil = svg.querySelector('.oil'), surf = svg.querySelector('.surf'), ar = svg.querySelector('.arrow');
    oil.setAttribute('y', y); oil.setAttribute('height', Math.max(0, g.bot + 2 - y));
    surf.setAttribute('y1', y); surf.setAttribute('y2', y); surf.setAttribute('opacity', frac ? 1 : 0);
    surf.setAttribute('stroke', low ? '#ff7b54' : '#f7b23b');
    svg.querySelectorAll('.oB').forEach((e) => e.setAttribute('stop-color', low ? '#ff7b54' : '#f7b23b'));
    svg.querySelectorAll('.oA').forEach((e) => e.setAttribute('stop-color', low ? '#b8401c' : '#b8740a'));
    ar.setAttribute('d', frac === null ? '' : `M${85 + g.w + 3} ${y} l7 -5 v10 z`);
    svg.querySelector('.inflow').setAttribute('opacity', dir === 'in' ? 1 : 0);
    svg.querySelector('.outflow').setAttribute('opacity', dir === 'out' ? 1 : 0);
  }

  // ---------- rendering ----------
  function renderChips() {
    const box = $('chips');
    let html;
    if (tab === 'live') {
      html = scales.map((s, i) => {
        const d = (hist[s.id] || {}).dir;
        return `<button class="chip-v ${i === selected ? 'on' : ''} ${isOnline(s) ? '' : 'off'}" data-i="${i}">${esc(s.name)}${d === 'in' ? '<i>▲</i>' : d === 'out' ? '<i>▼</i>' : ''}</button>`;
      }).join('');
    } else {
      html = `<button class="chip-v ${fVat === 'all' ? 'on' : ''}" data-f="all">All vats</button>` +
        scales.map((s) => `<button class="chip-v ${String(fVat) === String(s.id) ? 'on' : ''}" data-f="${s.id}">${esc(s.name)}</button>`).join('');
    }
    if (box.dataset.h !== html) { box.innerHTML = html; box.dataset.h = html; }
  }

  let vatKey = '';
  function render() {
    renderConn();
    renderChips();
    if (tab !== 'live') return;
    if (gridView) { renderGrid(); return; }
    const s = cur();
    const flash = Math.floor(Date.now() / 700) % 2 === 0;
    const st = $('state');
    if (!s) {
      showLed(flash ? '------' : '');
      st.hidden = false;
      st.innerHTML = !demo && !bridgeUrl ? '⚙ <span>Open Settings and enter the PC program address.</span>' : `⚠ <span>Can't reach the PC program<small>${esc(lastErr || 'Waiting…')}</small></span>`;
      return;
    }
    const ok = isOnline(s);
    const h = hist[s.id] || {};
    $('ledName').textContent = s.name || '';
    $('ledUnit').textContent = s.unit || '';
    showLed(!ok ? (flash ? '------' : ' Err ') : ledText(s.gross, s.dp));
    $('stStable').classList.toggle('on', ok && s.stable !== false);
    $('stZero').classList.toggle('on', ok && s.gross === 0);
    $('stNet').classList.toggle('on', ok && !!s.tare);
    $('stIn').classList.toggle('on', ok && h.dir === 'in');
    $('stOut').classList.toggle('on', ok && h.dir === 'out');

    // problems only
    let sh = '';
    if (!demo && Date.now() - lastOk >= STALE_MS) sh = `⚠ <span>Can't reach the PC program<small>${esc(lastErr || 'Waiting…')}</small></span>`;
    else if (!ok) sh = `⚠ <span>No reading from ${esc(s.name)}<small>${esc(s.error || 'No reply')} – check the indicator and the RS485 cable</small></span>`;
    st.hidden = !sh;
    if (sh && st.dataset.h !== sh) { st.innerHTML = sh; st.dataset.h = sh; }

    // drawing
    const svg = $('vat');
    const key = s.style + '|' + s.name;
    if (key !== vatKey) { vatKey = key; svg.innerHTML = vatSvg(s.style, 'm', s.name); svg.setAttribute('aria-label', s.name + ' vat'); }
    const kg = ok ? kgOf(s, s.gross) : null;
    const cap = s.cap > 0 ? s.cap : 0;
    const frac = kg === null || !cap ? null : Math.max(0, kg / cap);
    const low = frac !== null && frac * 100 < (s.low || 0);
    fillSvg(svg, s.style, frac, low, ok ? h.dir : '');
    $('vPct').textContent = frac === null ? '–' : Math.round(frac * 100) + '%';
    $('vPct').classList.toggle('low', low);
    const u = s.unit || 'kg';
    if (s.dens > 0) { $('vWLbl').textContent = 'Litres'; $('vW').textContent = kg === null ? '–' : fmt(kg / s.dens) + ' L'; }
    else { $('vWLbl').textContent = 'Net'; $('vW').textContent = kg === null ? '–' : fmt(kgOf(s, s.net), s.dp) + ' ' + u; }
    $('vRoom').textContent = kg === null || !cap ? '–' : fmt(Math.max(0, cap - kg)) + ' ' + u + (s.dens > 0 ? ' · ' + fmt(Math.max(0, cap - kg) / s.dens) + ' L' : '');
    $('vCap').textContent = cap ? fmt(cap) + ' ' + u : 'Not set – ⚙ Vats';

    // chip
    let cls = '', t = '–', sub = '';
    if (!ok) { t = 'No reading'; sub = 'Waiting for the indicator'; }
    else if (h.dir === 'in' || h.dir === 'out') {
      const inn = h.dir === 'in';
      const so = kg - h.move.w0, r = Math.abs(h.rate || 0);
      cls = (inn ? 'in' : 'out') + ' pulse';
      t = (inn ? '▲ Filling  ' : '▼ Emptying  ') + (so >= 0 ? '+' : '−') + fmt(Math.abs(so)) + ' ' + u;
      sub = fmt(r) + ' ' + u + '/min' + (s.dens > 0 ? ' (' + fmt(r / s.dens) + ' L/min)' : '');
      if (cap && r > 0) {
        const left = inn ? Math.max(0, cap - kg) / r : kg / r;
        sub += ' · ' + (inn ? 'full' : 'empty') + ' in ' + (left < 90 ? Math.max(1, Math.round(left)) + ' min' : (left / 60).toFixed(1).replace('.', ',') + ' h');
      }
    } else if (low) { cls = 'low'; t = 'Low level'; sub = 'Below ' + fmt(s.low) + ' %'; }
    else { t = 'At rest'; sub = (s.stable === false ? 'Settling…' : 'Steady') + (bridgeDemo || demo ? ' · demo' : ''); }
    $('vChip').className = 'chip ' + cls;
    $('vChipT').textContent = t; $('vChipS').textContent = sub;

    drawChart(s);
  }

  // ---------- today: summary, chart, last movements (from the PC program) ----------
  let trend = null, trendAt = 0, trendVat = null, todayRow = null, recent = null, todayAt = 0;
  async function loadToday(force) {
    const s = cur(); if (!s) return;
    if (!force && trendVat === s.id && Date.now() - todayAt < 15000) return;
    const t = key(today()), vid = s.id;
    todayAt = Date.now();
    try {
      const [d, m] = await Promise.all([api('/api/days', { vat: vid, from: t, to: t }), api('/api/moves', { vat: vid, from: key(addDays(today(), -7)), to: t })]);
      if ((cur() || {}).id !== vid) return;
      todayRow = (d.rows || [])[0] || null; recent = (m.moves || []).slice(0, 5);
      if (d.minMovement) minMove = d.minMovement;
    } catch (e) { todayRow = null; recent = null; }
    if (force || trendVat !== vid || Date.now() - trendAt > 60000) {
      try { trend = await api('/api/trend', { vat: vid, date: t }); trendAt = Date.now(); trendVat = vid; } catch (e) { trend = null; trendVat = vid; }
    }
    renderToday(); drawChart();
  }
  function renderToday() {
    const s = cur(); if (!s) return;
    const r = todayRow;
    $('todayDate').textContent = r ? niceD(r.date) : '';
    const g = r ? sumCells(r.open, r.in, r.nIn, r.out, r.nOut, r.close, r.variance, 'Now', s.dens) : '<p class="small">Today\'s figures come from the PC program.</p>';
    if ($('todayGrid').dataset.h !== g) { $('todayGrid').innerHTML = g; $('todayGrid').dataset.h = g; }
    const rec = recent ? recent.map((m) => mvHtml(m, s.dens)).join('') || '<p class="small">No movements in the last 7 days.</p>' : '';
    if ($('recent').dataset.h !== rec) { $('recent').innerHTML = rec; $('recent').dataset.h = rec; }
  }
  function drawChart() {
    const s = cur();
    const cv = $('chart');
    const w = cv.clientWidth || 320, h = 170, r = window.devicePixelRatio || 1;
    cv.width = w * r; cv.height = h * r;
    const g = cv.getContext('2d'); g.scale(r, r); g.clearRect(0, 0, w, h);
    const pts = (trend && trend.points) || [];
    $('chartNow').textContent = s && isOnline(s) ? fmt(kgOf(s, s.gross)) + ' ' + (s.unit || 'kg') : '';
    const L = 52, R = 8, Tp = 8, B = 20;
    g.font = '10px system-ui,sans-serif'; g.fillStyle = '#8b96a1'; g.strokeStyle = '#2a3037'; g.lineWidth = 1;
    if (!pts.length) { $('chartNote').textContent = 'No readings yet today.'; return; }
    let lo = Infinity, hi = -Infinity;
    pts.forEach((p) => { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); });
    if (hi - lo < 100) { const m = (hi + lo) / 2; lo = m - 50; hi = m + 50; }
    const padv = (hi - lo) * 0.08; lo -= padv; hi += padv;
    const X = (min) => L + (w - L - R) * min / 1440, Y = (v) => Tp + (h - Tp - B) * (1 - (v - lo) / (hi - lo));
    for (let i = 0; i <= 4; i++) {
      const v = lo + (hi - lo) * i / 4, y = Y(v);
      g.beginPath(); g.moveTo(L, y); g.lineTo(w - R, y); g.stroke();
      g.textAlign = 'right'; g.fillText(Math.round(v).toLocaleString('en-ZA'), L - 4, y + 3);
    }
    for (let hh = 0; hh <= 24; hh += 6) { g.textAlign = hh === 24 ? 'right' : hh === 0 ? 'left' : 'center'; g.fillText(pad(hh) + ':00', X(hh * 60), h - 5); }
    g.strokeStyle = '#ff3b30'; g.lineWidth = 2; g.beginPath();
    pts.forEach((p, i) => { const x = X(p[0]), y = Y(p[1]); if (i && p[0] - pts[i - 1][0] > 15) g.moveTo(x, y); else if (i) g.lineTo(x, y); else g.moveTo(x, y); });
    g.stroke();
    $('chartNote').textContent = 'One reading per minute, kept by the PC program.';
  }

  // ---------- shared pieces for Today / Movements / Reconcile ----------
  const fmt1 = (v, d) => fmt(v, d === undefined ? 1 : d);
  function signed(v, d) {
    if (v === null || v === undefined || isNaN(v)) return '—';
    d = d === undefined ? 1 : d;
    const r = Number(Math.abs(v).toFixed(d));
    return (r === 0 ? '' : v > 0 ? '+' : '−') + fmt(Math.abs(v), d);
  }
  const lit = (kg, dens) => (dens > 0 && kg !== null && kg !== undefined ? kg / dens : null);
  function lt(kg, dens, sign) { const l = lit(kg, dens); if (l === null) return ''; return (sign ? signed(l, 0) : fmt(l, 0)) + ' L'; }
  function sumCells(open, inn, nIn, out, nOut, close, variance, closeLabel, dens) {
    const vc = variance === null || variance === undefined ? '' : Math.abs(variance) >= minMove ? 'warn' : '';
    return `<div><span>Opening</span><b>${fmt1(open)}</b><i>kg${dens > 0 ? ' · ' + lt(open, dens) : ''}</i></div>
      <div><span>Pumped in (${nIn})</span><b class="pos">${signed(inn)}</b><i>${lt(inn, dens, true)}</i></div>
      <div><span>Decanted (${nOut})</span><b class="neg">${signed(-out)}</b><i>${lt(-out, dens, true)}</i></div>
      <div><span>${closeLabel}</span><b>${fmt1(close)}</b><i>kg${dens > 0 ? ' · ' + lt(close, dens) : ''}</i></div>
      <div><span>Expected</span><b>${open === null || open === undefined ? '—' : fmt1(open + inn - out)}</b><i>opening + in − decanted</i></div>
      <div><span>Variance</span><b class="${vc}">${signed(variance)}</b><i>${lt(variance, dens, true)}</i></div>`;
  }
  function densOf(vid) { const s = scales.find((x) => x.id === vid); return s && s.dens > 0 ? s.dens : 0; }
  function mvHtml(m, dens) {
    const inn = m.delta >= 0;
    if (dens === undefined) dens = densOf(m.vat);
    const sameDay = (m.start || '').slice(0, 10) === (m.end || '').slice(0, 10);
    const when = `${shortD(m.end.slice(0, 10))} · ${sameDay ? hm(m.start) : shortD(m.start.slice(0, 10)) + ' ' + hm(m.start)}–${hm(m.end)}`;
    return `<div class="mv ${inn ? 'in' : 'out'}" data-id="${m.id}" data-vat="${m.vat === undefined ? '' : m.vat}">
      <div class="ar">${inn ? '▲' : '▼'}</div>
      <div class="body">
        <div class="top"><span>${m.vatName && (tab !== 'live') && fVat === 'all' ? '<span class="vtag">' + esc(m.vatName) + '</span> ' : ''}${inn ? 'PUMPED IN' : 'DECANTED'} ${fmt1(Math.abs(m.delta))} ${esc(m.unit || 'kg')}</span><span>${lt(Math.abs(m.delta), dens)}</span></div>
        <div class="sub">${when} · ${fmt1(m.startWeight)} → ${fmt1(m.endWeight)}</div>
        ${m.whileOff ? '<div class="flag">⚠ Happened while the PC program was off or not reading – times are approximate</div>' : ''}
        ${m.note ? `<div class="note">📝 ${esc(m.note)}</div>` : ''}
      </div></div>`;
  }

  let gridKey = '';
  function renderGrid() {
    const g = $('grid');
    const key = scales.map((s) => s.id + s.style + s.name).join('|');
    if (key !== gridKey) {
      gridKey = key;
      g.innerHTML = scales.map((s, i) => `<div class="vtile" data-i="${i}" data-id="${s.id}">
        <svg viewBox="0 0 170 300">${vatSvg(s.style, 't' + s.id, '')}</svg>
        <div class="body"><h3><span>${esc(s.name)}</span><span class="w"></span></h3>
        <div class="v"></div><div class="p"></div><div class="m"></div></div></div>`).join('') || '<p class="hint">No vats yet.</p>';
    }
    scales.forEach((s) => {
      const el = g.querySelector(`.vtile[data-id="${s.id}"]`); if (!el) return;
      const ok = isOnline(s), h = hist[s.id] || {};
      const kg = ok ? kgOf(s, s.gross) : null;
      const frac = kg === null || !(s.cap > 0) ? null : Math.max(0, kg / s.cap);
      const low = frac !== null && frac * 100 < (s.low || 0);
      fillSvg(el.querySelector('svg'), s.style, frac, low, ok ? h.dir : '');
      el.classList.toggle('offline', !ok);
      el.querySelector('.w').textContent = ok ? '' : '⚠';
      el.querySelector('.v').innerHTML = (ok ? esc(ledText(s.gross, s.dp)) : '------') + ` <small>${esc(s.unit || '')}</small>`;
      const p = el.querySelector('.p'); p.textContent = frac === null ? '' : Math.round(frac * 100) + '%'; p.classList.toggle('low', low);
      const m = el.querySelector('.m');
      m.className = 'm ' + (ok ? h.dir || '' : '');
      m.textContent = !ok ? (s.error || 'No reading') : h.dir === 'in' ? '▲ Filling ' + fmt(Math.abs(h.rate)) + ' kg/min' : h.dir === 'out' ? '▼ Emptying ' + fmt(Math.abs(h.rate)) + ' kg/min' : low ? 'Low level' : 'At rest';
    });
  }

  function renderConn() {
    const c = $('conn');
    c.className = 'conn';
    if (demo) { c.classList.add('demo'); $('connText').textContent = 'Demo'; }
    else if (!bridgeUrl) { c.classList.add('bad'); $('connText').textContent = 'Not set up'; }
    else if (Date.now() - lastOk < STALE_MS && bridgeDemo) { c.classList.add('demo'); $('connText').textContent = 'Demo (PC)'; }
    else if (Date.now() - lastOk < STALE_MS) { c.classList.add('ok'); $('connText').textContent = 'Live'; }
    else { c.classList.add('bad'); $('connText').textContent = 'Offline'; }
  }

  // ---------- data: bridge ----------
  function baseUrl(u) {
    u = (u || '').trim().replace(/\/+$/, '');
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
    return u;
  }
  async function fetchJson(url, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms || 2000);
    try {
      const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  }
  async function api(path, params, ms) {
    if (demo) return Demo.api(path, params || {});
    if (!bridgeUrl) throw new Error('Set the PC program address in Settings');
    const q = params ? '?' + Object.keys(params).map((k) => k + '=' + encodeURIComponent(params[k])).join('&') : '';
    return fetchJson(baseUrl(bridgeUrl) + path + q, ms || 6000);
  }
  async function post(path, body) {
    if (demo) return Demo.post(path, body);
    const r = await fetch(baseUrl(bridgeUrl) + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
    return r.json();
  }
  let busy = false;
  async function poll() {
    if (demo) { demoTick(); return; }
    if (!bridgeUrl || busy) return;
    busy = true;
    try {
      const j = await fetchJson(baseUrl(bridgeUrl) + '/api/scales', 2000);
      scales = j.scales || [];
      bridgeDemo = !!j.demo;
      if (j.minMovement) minMove = j.minMovement;
      lastOk = Date.now(); lastErr = '';
      record();
    } catch (e) {
      lastErr = e.name === 'AbortError' ? 'Bridge not answering' : (e.message || 'Bridge error');
    } finally { busy = false; }
  }

  // ---------- data: demo on the phone ----------
  const PLANT = ['B1', 'B2', 'B3', 'B4', 'B5', 'B9'];
  const demoVats = [
    { cap: 20000, w: 0, rate: 0 }, { cap: 12000, w: 0, rate: 0 }, { cap: 10000, w: 0, rate: 0 },
    { cap: 10000, w: 0, rate: 0 }, { cap: 10000, w: 0, rate: 0 }, { cap: 10000, w: 0, rate: 0 }
  ];
  // made-up history for the phone demo (60 days per vat)
  const Demo = (() => {
    let seed = 931;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const trendMap = {}, moves = {};
    const t0 = today();
    const iso = (d) => `${key(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const nowMin = () => { const n = new Date(); return n.getHours() * 60 + n.getMinutes(); };
    const ids = {};
    function addMove(i, st, en, w0, w1, note) {
      ids[i] = (ids[i] || 0) + 1;
      (moves[i] = moves[i] || []).push({ id: ids[i], vat: i, start: iso(st), end: iso(en), startWeight: +w0.toFixed(1), endWeight: +w1.toFixed(1), delta: +(w1 - w0).toFixed(1), unit: 'kg', whileOff: false, note: note || '' });
    }
    demoVats.forEach((v, i) => {
      let w = v.cap * (0.3 + 0.1 * (i % 5));
      trendMap[i] = {};
      for (let back = 60; back >= 0; back--) {
        const d = addDays(t0, -back), k = key(d), pts = [], ev = [];
        if (d.getDay() !== 0) {
          const n = 1 + Math.floor(rnd() * 4);
          for (let j = 0; j < n; j++) ev.push([420 + Math.floor(rnd() * 540), -Math.round(v.cap * (0.02 + rnd() * 0.12))]);
          if (rnd() < 0.45) ev.push([420 + Math.floor(rnd() * 420), Math.round(v.cap * (0.25 + rnd() * 0.35))]);
        }
        ev.sort((a, b) => a[0] - b[0]);
        const lim = back === 0 ? nowMin() - 2 : 1440;
        let ei = 0;
        for (let m = 0; m < lim; m += 5) {
          while (ei < ev.length && ev[ei][0] <= m) {
            const [mm, dl] = ev[ei++];
            if (w + dl < v.cap * 0.03 || w + dl > v.cap * 0.95) continue;
            const st = new Date(d); st.setMinutes(mm); const en = new Date(st.getTime() + Math.max(3, Math.abs(dl) / 250) * 60000);
            addMove(i, st, en, w, w + dl, dl > 0 ? 'Blend batch' : ''); w += dl;
          }
          w += (rnd() - 0.5) * 0.4;
          pts.push([m, +w.toFixed(1)]);
        }
        trendMap[i][k] = pts;
      }
      v.w = w;
    });
    function liveMinute(i, kg) {
      const k = key(new Date()), tm = trendMap[i], pts = tm[k] || (tm[k] = []), m = nowMin();
      if (!pts.length || pts[pts.length - 1][0] !== m) pts.push([m, +kg.toFixed(1)]);
    }
    function days(i, from, to) {
      const rows = [], tk = key(today()), tm = trendMap[i] || {};
      let carry = null;
      Object.keys(tm).sort().forEach((k) => { if (k < from && tm[k].length) carry = tm[k][tm[k].length - 1][1]; });
      for (let d = parseKey(from); key(d) <= to && key(d) <= tk; d = addDays(d, 1)) {
        const k = key(d), pts = tm[k] || [];
        const r = { date: k, open: carry !== null ? carry : (pts.length ? pts[0][1] : null), close: pts.length ? pts[pts.length - 1][1] : carry, in: 0, out: 0, nIn: 0, nOut: 0, noReadings: !pts.length };
        if (k === tk) r.close = +demoVats[i].w.toFixed(1);
        (moves[i] || []).forEach((m) => { if (m.end.slice(0, 10) === k) { if (m.delta >= 0) { r.in += m.delta; r.nIn++; } else { r.out -= m.delta; r.nOut++; } } });
        rows.push(r); carry = r.close;
      }
      return rows;
    }
    const pick = (p) => (p.vat === undefined || p.vat === 'all' ? demoVats.map((v, i) => i) : [+p.vat]);
    const name = (i) => (scales.find((x) => x.id === i) || {}).name || PLANT[i];
    return {
      addMove, liveMinute,
      api(path, p) {
        if (path === '/api/moves') {
          let list = [];
          pick(p).forEach((i) => (moves[i] || []).forEach((m) => { const e = m.end.slice(0, 10); if (e >= p.from && e <= p.to) list.push(Object.assign({}, m, { vatName: name(i) })); }));
          list.sort((a, b) => (a.end < b.end ? 1 : -1));
          return Promise.resolve({ minMovement: 20, moves: list });
        }
        if (path === '/api/days') {
          let total = null;
          pick(p).forEach((i) => {
            const rows = days(i, p.from, p.to);
            if (!total) { total = rows; return; }
            rows.forEach((r, j) => { const t = total[j]; t.open = t.open !== null && r.open !== null ? t.open + r.open : null; t.close = t.close !== null && r.close !== null ? t.close + r.close : null; t.in += r.in; t.out += r.out; t.nIn += r.nIn; t.nOut += r.nOut; t.noReadings = t.noReadings && r.noReadings; });
          });
          (total || []).forEach((r) => { r.variance = r.open === null || r.close === null ? null : r.close - r.open - r.in + r.out; });
          return Promise.resolve({ minMovement: 20, rows: total || [] });
        }
        if (path === '/api/trend') return Promise.resolve({ date: p.date, points: (trendMap[+p.vat] || {})[p.date] || [] });
        return Promise.reject(new Error('Not in demo'));
      },
      post(path, b) {
        if (path === '/api/note') { const m = (moves[b.vat] || []).find((x) => x.id === b.id); if (m) m.note = b.note; return Promise.resolve({ ok: !!m, message: m ? 'Saved' : 'Not found' }); }
        return Promise.resolve({ ok: false, message: 'Not available in demo mode' });
      }
    };
  })();

  function demoTick() {
    const saved = store.get('vats', {});
    const now = Date.now();
    scales = demoVats.map((v, i) => {
      if (!v.next) v.next = now + 15000 + i * 9000;
      if (now >= v.next) {
        if (v.rate) { Demo.addMove(i, new Date(v.ms), new Date(), v.mw, v.w, ''); v.rate = 0; v.next = now + 40000 + Math.random() * 90000; }
        else {
          const fill = v.w < v.cap * 0.35 || (v.w < v.cap * 0.8 && Math.random() < 0.4);
          v.rate = fill ? 250 + Math.random() * 120 : -(150 + Math.random() * 80);
          v.ms = now; v.mw = v.w; v.next = now + 60000 + Math.random() * 90000;
        }
      }
      v.w += v.rate * (POLL_MS / 60000) + (Math.random() - 0.5) * 0.4;
      if ((v.w > v.cap * 0.95 && v.rate > 0) || (v.w < v.cap * 0.04 && v.rate < 0)) v.next = now;
      Demo.liveMinute(i, v.w);
      const gross = Math.round(v.w * 10);
      const sv = saved[i] || {};
      const moving = !!v.rate;
      return {
        id: i, name: sv.name || PLANT[i], defaultName: PLANT[i], online: true, unit: 'kg', dp: 1,
        gross, net: gross, tare: 0, stable: !moving,
        state: moving ? (v.rate > 0 ? 'in' : 'out') : 'rest', sofar: moving ? +(v.w - v.mw).toFixed(1) : 0,
        flowPerMin: moving && now - v.ms > 10000 ? +v.rate.toFixed(1) : null,
        cap: sv.cap > 0 ? sv.cap : v.cap, dens: sv.dens >= 0 && sv.dens !== undefined ? sv.dens : 0.88, low: sv.low >= 0 && sv.low !== undefined ? sv.low : 10,
        style: sv.style || (i === 0 ? 'b1' : i === 1 ? 'b2' : 'plain')
      };
    });
    lastOk = Date.now();
  }

  // ---------- interactions ----------
  function select(i) {
    if (!scales.length) return;
    selected = (i + scales.length) % scales.length;
    store.set('sel', selected);
    trend = null; todayRow = null; recent = null; renderToday(); drawChart();
    render(); loadToday(true);
    const c2 = document.querySelector(`.chip-v[data-i="${selected}"]`);
    if (c2) c2.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }
  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip-v'); if (!b) return;
    if (b.dataset.f !== undefined) { setVatFilter(b.dataset.f === 'all' ? 'all' : +b.dataset.f); return; }
    if (gridView) toggleGrid(); select(+b.dataset.i);
  });
  $('grid').addEventListener('click', (e) => { const t = e.target.closest('.vtile'); if (t) { toggleGrid(); select(+t.dataset.i); } });
  function toggleGrid() { gridView = !gridView; gridKey = ''; $('single').hidden = gridView; $('grid').hidden = !gridView; $('btnView').textContent = gridView ? '▣' : '▦'; render(); if (!gridView) { loadToday(true); } }
  $('btnView').onclick = toggleGrid;

  let sx = null, sy = null;
  ['panel', 'vat'].forEach((id) => {
    $(id).addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    $(id).addEventListener('touchend', (e) => {
      if (sx === null) return;
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) select(selected + (dx < 0 ? 1 : -1));
      sx = null;
    });
  });

  // ---------- settings (admin password protected, same as DS3) ----------
  const showOnly = (ids) => ['gate', 'localBox', 'connBox', 'vatsBox', 'aboutBox'].forEach((x) => { $(x).hidden = !ids.includes(x); });
  async function openSettings() {
    adminPw = ''; cfg = null;                 // locks again every time Settings is opened
    $('inUrl').value = bridgeUrl; $('inDemo').checked = demo;
    $('ver').textContent = window.APP_VERSION || 'dev';
    ['testResult', 'updResult', 'vatsResult', 'gMsg', 'cfResult', 'cfAdminResult', 'lockNote', 'lockState', 'cfScanMsg'].forEach((x) => { $(x).textContent = ''; });
    ['gPw', 'gNew1', 'gNew2', 'cfNewPw', 'cfNewPw2'].forEach((x) => { $(x).value = ''; });
    $('cfScanList').innerHTML = '';
    $('settings').hidden = false;
    if (demo || !bridgeUrl) {
      // first set-up on this phone (or phone demo): only this phone's own settings – nothing on the PC to protect
      renderVatSettings();
      showOnly(['localBox', 'vatsBox', 'aboutBox']);
      return;
    }
    showOnly([]);
    $('lockNote').textContent = 'Checking…';
    let j;
    try { j = await fetchJson(baseUrl(bridgeUrl) + '/api/config', 4000); }
    catch (e) { $('lockNote').textContent = '⚠ Can\'t reach the PC program – check the PC address.'; showOnly(['localBox']); return; }
    $('lockNote').textContent = '';
    $('gLogin').hidden = !j.hasPassword;
    $('gCreate').hidden = j.hasPassword || !j.isPc;
    $('gNone').hidden = j.hasPassword || j.isPc;
    $('gAddr').hidden = !!j.isPc;
    showOnly(['gate']);
    setTimeout(() => { const f = j.hasPassword ? $('gPw') : $('gNew1'); if (!f.closest('[hidden]')) f.focus(); }, 50);
  }
  function closeSettings() { adminPw = ''; cfg = null; $('settings').hidden = true; }
  async function unlockWith(pw) {
    let j = await post('/api/unlock', { password: pw });
    if (!j.ok) return j.message || 'Wrong admin password.';
    adminPw = pw;
    // an older PC program sends the settings separately – fetch them the old way
    if (!j.mode && !j.source) { try { const o = await fetchJson(baseUrl(bridgeUrl) + '/api/config', 4000); if (o.source || o.mode) j = Object.assign({}, o, { ok: true }); } catch (e) { } }
    fillConn(j);
    if (!j.mode && !j.source) $('cfResult').textContent = '⚠ The PC program is out of date – press Update below (or U in the PC program window).';
    renderVatSettings();
    showOnly(['localBox', 'connBox', 'vatsBox', 'aboutBox']);
    $('lockState').textContent = '🔓 unlocked';
    return null;
  }
  $('gUnlock').onclick = async () => {
    const pw = $('gPw').value; if (!pw) { $('gMsg').textContent = 'Type the admin password.'; return; }
    $('gMsg').textContent = 'Checking…';
    try { const why = await unlockWith(pw); $('gMsg').textContent = why ? '✖ ' + why : ''; if (why) $('gPw').select(); }
    catch (e) { $('gMsg').textContent = '✖ Could not reach the PC program (an update may be needed).'; }
  };
  $('gPw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('gUnlock').click(); });
  $('gCreateBtn').onclick = async () => {
    const a = $('gNew1').value, b = $('gNew2').value;
    if (a.length < 4) { $('gMsg').textContent = '✖ Use at least 4 characters.'; return; }
    if (a !== b) { $('gMsg').textContent = '✖ The two passwords are not the same.'; return; }
    $('gMsg').textContent = 'Saving…';
    try {
      const j = await post('/api/admin-password', { newPassword: a });
      if (!j.ok) { $('gMsg').textContent = '✖ ' + j.message; return; }
      const why = await unlockWith(a);
      $('gMsg').textContent = why ? '✖ ' + why : '';
      if (!why) $('cfAdminResult').textContent = '✔ Admin password created. Remember it – you need it to open Settings.';
    } catch (e) { $('gMsg').textContent = '✖ Could not reach the PC program.'; }
  };
  $('gAddr').onclick = () => showOnly(['localBox']);
  $('btnSettings').onclick = openSettings;
  $('btnClose').onclick = closeSettings;
  $('settings').addEventListener('click', (e) => { if (e.target.id === 'settings') closeSettings(); });
  $('btnSave').onclick = () => {
    bridgeUrl = $('inUrl').value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    demo = $('inDemo').checked;
    store.set('url', bridgeUrl); store.set('demo', demo);
    scales = []; lastOk = 0; selected = 0; vatKey = ''; gridKey = '';
    Object.keys(hist).forEach((k) => delete hist[k]);
    $('settings').hidden = true; poll().then(render);
  };
  $('btnTest').onclick = async () => {
    const u = baseUrl($('inUrl').value);
    if (!u) { $('testResult').textContent = 'Enter the bridge address first.'; return; }
    $('testResult').textContent = 'Testing ' + u + ' …';
    try {
      const j = await fetchJson(u + '/api/scales', 3000);
      const n = (j.scales || []).length, on = (j.scales || []).filter((s) => s.online).length;
      $('testResult').textContent = `✔ Connected to bridge ${j.bridge || ''}: ${n} vat(s), ${on} reading.`;
    } catch (e) {
      $('testResult').textContent = '✖ Could not reach the bridge. Check the PC is on, the bridge is running, and the phone is on the same Wi-Fi.';
    }
  };

  // connection settings (stored on the PC running the bridge)
  let cfVats = [];
  function showConnFields() {
    const t = $('cfType').value;
    document.querySelectorAll('.cf-serial').forEach((e) => { e.hidden = t !== 'serial'; });
    document.querySelectorAll('.cf-tcp').forEach((e) => { e.hidden = !(t === 'modbus-tcp' || t === 'tcp-rtu'); });
    document.querySelectorAll('.cf-hw').forEach((e) => { e.hidden = t === 'demo' || t === 'network'; });
    document.querySelectorAll('.cf-line').forEach((e) => { e.hidden = t === 'demo' || t === 'network'; });
    document.querySelectorAll('.cf-net').forEach((e) => { e.hidden = t !== 'network'; });
    $('cfAddrHelp').textContent = t === 'modbus-tcp' ? 'Unit ID of each indicator (the RS485 address behind a Modbus TCP gateway, 1–247).' : 'Address of each indicator (1–247), as set on the indicator.';
  }
  function vatStatus(i) {
    const s = scales.find((x) => x.id === i);
    if (!s) return '';
    if (bridgeDemo) return `<div class="vatstat demo">Simulated (demo)</div>`;
    if (s.online) return `<div class="vatstat ok">✔ Reading OK · ${s.reads || 0} good, ${s.fails || 0} failed</div>`;
    return `<div class="vatstat bad">✖ ${esc(s.error || 'No reply')} · ${s.reads || 0} good, ${s.fails || 0} failed</div>`;
  }
  function renderVatRows(lock) {
    $('cfVats').innerHTML = cfVats.map((a, i) => `<div class="vatrow"><span>${esc((scales.find((x) => x.id === i) || {}).name || 'VAT ' + (i + 1))}</span>
      <input data-i="${i}" value="${a}" inputmode="numeric" maxlength="3" ${lock ? 'disabled' : ''}>
      <button data-del="${i}" ${lock || cfVats.length < 2 ? 'disabled' : ''}>✕</button></div><div data-st="${i}">${vatStatus(i)}</div>`).join('');
  }
  setInterval(() => {
    if ($('settings').hidden || $('connBox').hidden) return;
    document.querySelectorAll('[data-st]').forEach((e) => { const h = vatStatus(+e.dataset.st); if (e.innerHTML !== h) e.innerHTML = h; });
  }, 1000);
  let adminPw = '';
  let cfNet = [];
  const vName = (i) => (scales.find((x) => x.id === i) || {}).name || PLANT[i] || 'VAT ' + (i + 1);
  function renderNetRows(lock) {
    const dis = lock ? 'disabled' : '';
    $('cfNet').innerHTML = cfNet.map((v, i) => `<div class="vset" data-i="${i}">
      <div class="hd"><b style="font-size:16px;min-width:44px">${esc(vName(i))}</b>
        <label>IP address <input class="nHost" value="${esc(v.host || '')}" placeholder="192.168.0.10${i + 1}" inputmode="decimal" autocomplete="off" ${dis}></label>
        <button class="nDel" ${lock || cfNet.length < 2 ? 'disabled' : ''} style="flex:0 0 40px;height:40px;border-radius:8px;border:1px solid #39424c;background:#262c33">✕</button></div>
      <div class="g3 w1">
        <label>MAC address <input class="nMac" value="${esc(v.mac || '')}" placeholder="00-1A-2B-3C-4D-5E" autocomplete="off" ${dis}></label>
        <label>Port <input class="nPort" value="${v.port || 502}" inputmode="numeric" ${dis}></label>
        <label>Unit ID <input class="nUnit" value="${v.unit === undefined ? 1 : v.unit}" inputmode="numeric" ${dis}></label>
      </div>
      <label>Indicator <select class="nDrv" ${dis}>
        <option value="gmt" ${v.driver !== 'wall' ? 'selected' : ''}>Network indicator (same as DS3)</option>
        <option value="wall" ${v.driver === 'wall' ? 'selected' : ''}>Wall mount indicator register map</option>
      </select></label>
      <div data-st="${i}">${vatStatus(i)}</div></div>`).join('');
  }
  $('cfNet').addEventListener('input', (e) => {
    const r = e.target.closest('.vset'); if (!r) return; const v = cfNet[+r.dataset.i];
    if (e.target.classList.contains('nHost')) v.host = e.target.value.trim();
    if (e.target.classList.contains('nMac')) v.mac = e.target.value.trim();
    if (e.target.classList.contains('nPort')) v.port = +e.target.value || 502;
    if (e.target.classList.contains('nUnit')) v.unit = +e.target.value || 0;
  });
  $('cfNet').addEventListener('change', (e) => { const r = e.target.closest('.vset'); if (r && e.target.classList.contains('nDrv')) cfNet[+r.dataset.i].driver = e.target.value; });
  $('cfNet').addEventListener('click', (e) => { const r = e.target.closest('.vset'); if (r && e.target.classList.contains('nDel')) { cfNet.splice(+r.dataset.i, 1); renderNetRows(false); } });
  $('cfNetAdd').onclick = () => { cfNet.push({ host: '', mac: '', port: 502, unit: 1, driver: 'gmt' }); renderNetRows(false); };
  let scanFound = [];
  $('cfScan').onclick = async () => {
    const msg = $('cfScanMsg');
    msg.textContent = 'Scanning the network… (about 10 seconds)'; $('cfScanList').innerHTML = '';
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ password: adminPw }) });
      const j = await r.json();
      if (!j.ok) { msg.textContent = '✖ ' + (j.message || 'Scan failed'); return; }
      scanFound = j.found || [];
      const mb = scanFound.filter((f) => f.modbus).length;
      msg.textContent = `Found ${scanFound.length} device(s), ${mb} answering Modbus (port 502). Pick which vat each display belongs to.`;
      const opts = cfNet.map((v, i) => `<option value="${i}">${esc(vName(i))}</option>`).join('');
      $('cfScanList').innerHTML = scanFound.map((f, k) => `<div class="scanrow ${f.modbus ? 'mb' : ''}">
        <div><b>${esc(f.ip)}</b> ${f.modbus ? '<span class="pill">Modbus ✓</span>' : ''}<br><small>${esc(f.mac || 'MAC unknown')}${f.vat ? ' · now ' + esc(f.vat) : ''}</small></div>
        <select data-k="${k}"><option value="">Use for…</option>${opts}</select></div>`).join('');
    } catch (e) { msg.textContent = '✖ Could not reach the PC program (an update may be needed).'; }
  };
  $('cfScanList').addEventListener('change', (e) => {
    const k = e.target.dataset.k; if (k === undefined || e.target.value === '') return;
    const f = scanFound[+k], v = cfNet[+e.target.value];
    v.host = f.ip; if (f.mac) v.mac = f.mac;
    renderNetRows(false);
    $('cfScanMsg').textContent = `✔ ${f.ip} set for ${vName(+e.target.value)} – press Save connection.`;
  });
  function lockConn(lock) {
    $('cfFields').querySelectorAll('select,input,button').forEach((e) => { e.disabled = lock; });
    $('cfSave').hidden = lock;
    renderVatRows(lock);
    renderNetRows(lock);
  }
  $('cfVats').addEventListener('input', (e) => { if (e.target.dataset.i !== undefined) cfVats[+e.target.dataset.i] = e.target.value.replace(/\D/g, ''); });
  $('cfVats').addEventListener('click', (e) => { const d = e.target.dataset.del; if (d !== undefined) { cfVats.splice(+d, 1); renderVatRows(false); } });
  $('cfAdd').onclick = () => { const last = +cfVats[cfVats.length - 1] || 0; cfVats.push(String(Math.min(247, last + 1))); renderVatRows(false); };
  $('cfType').onchange = showConnFields;
  async function refreshConn() {
    try {
      let j = await post('/api/unlock', { password: adminPw });
      if (j.ok && !j.mode && !j.source) { try { const o = await fetchJson(baseUrl(bridgeUrl) + '/api/config', 4000); if (o.source || o.mode) j = Object.assign({}, o, { ok: true }); } catch (e) { } }
      if (j.ok) { fillConn(j); renderVatSettings(); }
    } catch (e) { }
  }
  function fillConn(j) {
    {
      cfg = j;
      const src = j.source || {};
      $('connRunning').textContent = 'Now: ' + (j.running || '');
      $('cfType').value = j.mode === 'network' ? 'network' : (src.type || 'serial');
      cfNet = (j.vats || []).map((v) => Object.assign({}, v));
      if (!cfNet.length) cfNet = [0, 1, 2, 3, 4, 5].map(() => ({ host: '', mac: '', port: 502, unit: 1, driver: 'gmt' }));
      $('cfDriver').value = src.driver || 'wall';
      const ports = [...new Set([...(j.comPorts || []), src.comPort].filter(Boolean))];
      $('cfCom').innerHTML = ports.map((p) => `<option ${p === src.comPort ? 'selected' : ''}>${esc(p)}</option>`).join('') || '<option value="">No COM ports found</option>';
      $('cfBaud').value = String(src.baud || 9600);
      $('cfParity').value = src.parity || 'None';
      $('cfBits').value = `${src.dataBits || 8},${src.stopBits || 1}`;
      $('cfHost').value = src.host || '';
      $('cfPort').value = String(src.port || 502);
      const dt = j.detect || {};
      $('cfMin').value = dt.minMovement !== undefined ? dt.minMovement : 20;
      $('cfBand').value = dt.restBand !== undefined ? dt.restBand : 5;
      $('cfSettle').value = dt.settleSeconds !== undefined ? dt.settleSeconds : 30;
      cfVats = (src.scales || []).map((x) => String(x.address));
      if (!cfVats.length) cfVats = ['1'];
      lockConn(false);
      $('cfResult').textContent = (j.lineError ? '⚠ ' + j.lineError : '');
      showConnFields();
    }
  }
  $('cfSetPw').onclick = async () => {
    const out = $('cfAdminResult');
    try {
      const a = $('cfNewPw').value, b = $('cfNewPw2').value;
      if (a.length < 4) { out.textContent = '✖ Use at least 4 characters.'; return; }
      if (a !== b) { out.textContent = '✖ The two passwords are not the same.'; return; }
      const j = await post('/api/admin-password', { password: adminPw, newPassword: a });
      out.textContent = (j.ok ? '✔ ' : '✖ ') + j.message;
      if (j.ok) { adminPw = a; $('cfNewPw').value = ''; $('cfNewPw2').value = ''; }
    } catch (e) { out.textContent = '✖ Could not reach the PC program.'; }
  };
  $('cfSave').onclick = async () => {
    const out = $('cfResult');
    const bits = $('cfBits').value.split(',');
    const body = {
      type: $('cfType').value, driver: $('cfDriver').value,
      comPort: $('cfCom').value, baud: +$('cfBaud').value, parity: $('cfParity').value, dataBits: +bits[0], stopBits: +bits[1],
      host: $('cfHost').value.trim(), port: +$('cfPort').value || 502, password: adminPw,
      scales: cfVats.map((a) => ({ address: +a || 0 })),
      detect: { minMovement: numIn($('cfMin')) || 20, restBand: numIn($('cfBand')) || 5, settleSeconds: Math.round(numIn($('cfSettle'))) || 30 }
    };
    if (body.type === 'network') {
      body.mode = 'network';
      body.vats = cfNet.map((v) => ({ host: (v.host || '').trim(), mac: (v.mac || '').trim(), port: +v.port || 502, unit: +v.unit, driver: v.driver || 'gmt' }));
      const bad = body.vats.findIndex((v) => !v.host && !v.mac);
      if (bad >= 0) { out.textContent = `✖ ${vName(bad)}: enter its IP address (or MAC address).`; return; }
    } else if (body.type !== 'demo' && body.scales.some((x) => x.address < 1 || x.address > 247)) { out.textContent = '✖ Every vat needs an address from 1 to 247.'; return; }
    out.textContent = 'Saving…';
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/config', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
      const j = await r.json();
      out.textContent = (j.ok ? '✔ ' : '✖ ') + j.message;
      if (j.ok) { scales = []; selected = 0; setTimeout(() => { poll().then(() => { vatKey = ''; gridKey = ''; render(); renderVatSettings(); refreshConn().then(() => { out.textContent = '✔ ' + j.message; }); }); }, 1200); }
    } catch (e) { out.textContent = '✖ Could not reach the PC program.'; }
  };

  // ---------- MOVEMENTS ----------
  const fDens = () => fVat === 'all' ? 0 : densOf(+fVat);
  const ltF = (kg, sign) => lt(kg, fDens(), sign);
  const litF = (kg) => lit(kg, fDens());
  let mData = null;
  function setRange(q) {
    const t = today();
    let a = t, b = t;
    if (q === 'yesterday') { a = b = addDays(t, -1); }
    else if (q === 'week') { a = addDays(t, -((t.getDay() + 6) % 7)); }
    else if (q === 'month') { a = new Date(t.getFullYear(), t.getMonth(), 1); }
    $('mFrom').value = key(a); $('mTo').value = key(b);
    document.querySelectorAll('#mQuick button').forEach((x) => x.classList.toggle('on', x.dataset.q === q));
    if (tab === 'moves') loadMoves();
  }
  async function loadMoves() {
    $('mMsg').textContent = 'Loading…';
    try {
      mData = await api('/api/moves', { vat: fVat, from: $('mFrom').value, to: $('mTo').value });
      $('mMsg').textContent = '';
    } catch (e) { mData = null; $('mMsg').textContent = '✖ Could not load: ' + (e.message || e); }
    renderMoves();
  }
  function kindFilter() { return (document.querySelector('input[name=mKind]:checked') || {}).value || 'all'; }
  function filteredMoves() {
    const k = kindFilter();
    return ((mData && mData.moves) || []).filter((m) => k === 'all' || (k === 'in' ? m.delta >= 0 : m.delta < 0));
  }
  function renderMoves() {
    const list = filteredMoves();
    let inn = 0, out = 0, ni = 0, no = 0;
    list.forEach((m) => { if (m.delta >= 0) { inn += m.delta; ni++; } else { out -= m.delta; no++; } });
    $('mSum').innerHTML = mData ? `<span>${list.length} movement${list.length === 1 ? '' : 's'}</span><span class="pos">Pumped in ${fmt1(inn)} ${'kg'} (${ni}) ${ltF(inn)}</span><span class="neg">Decanted ${fmt1(out)} ${'kg'} (${no}) ${ltF(out)}</span>` : '';
    $('mList').innerHTML = mData ? (list.map((m) => mvHtml(m)).join('') || '<p class="small center">No movements in this period.</p>') : '';
  }
  $('mQuick').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setRange(b.dataset.q); });
  ['mFrom', 'mTo'].forEach((id) => $(id).addEventListener('change', () => { document.querySelectorAll('#mQuick button').forEach((x) => x.classList.remove('on')); loadMoves(); }));
  document.querySelectorAll('input[name=mKind]').forEach((r) => r.addEventListener('change', renderMoves));

  // notes
  let noteMove = null;
  document.addEventListener('click', (e) => {
    const mv = e.target.closest('.mv');
    if (!mv) return;
    const id = +mv.dataset.id, vat = mv.dataset.vat;
    const all = [].concat((mData && mData.moves) || [], recent || [], (rMoves && rMoves.moves) || []);
    noteMove = all.find((m) => m.id === id && String(m.vat) === vat);
    if (!noteMove) return;
    $('noteTitle').textContent = (noteMove.vatName ? noteMove.vatName + ' – ' : '') + (noteMove.delta >= 0 ? 'Pumped in ' : 'Decanted ') + fmt1(Math.abs(noteMove.delta)) + ' ' + 'kg';
    $('noteInfo').textContent = niceD(noteMove.end.slice(0, 10)) + ', ' + hm(noteMove.start) + '–' + hm(noteMove.end);
    $('noteIn').value = noteMove.note || ''; $('noteMsg').textContent = '';
    $('noteBox').hidden = false; $('noteIn').focus();
  });
  $('noteCancel').onclick = () => { $('noteBox').hidden = true; };
  $('noteBox').addEventListener('click', (e) => { if (e.target.id === 'noteBox') $('noteBox').hidden = true; });
  $('noteSave').onclick = async () => {
    if (!noteMove) return;
    $('noteMsg').textContent = 'Saving…';
    try {
      const j = await post('/api/note', { vat: noteMove.vat, id: noteMove.id, note: $('noteIn').value.trim() });
      if (!j.ok) { $('noteMsg').textContent = '✖ ' + j.message; return; }
      noteMove.note = $('noteIn').value.trim();
      $('noteBox').hidden = true;
      if (tab === 'moves') loadMoves(); else if (tab === 'recon') loadRecon(); else loadToday(true);
    } catch (e) { $('noteMsg').textContent = '✖ Could not save – is the PC program running?'; }
  };

  // ---------- RECONCILE ----------
  let rPeriod = 'day', rAnchor = today(), rData = null, rMoves = null;
  function rRange() {
    const a = new Date(rAnchor);
    if (rPeriod === 'day') return [a, a];
    if (rPeriod === 'week') { const s = addDays(a, -((a.getDay() + 6) % 7)); return [s, addDays(s, 6)]; }
    const s = new Date(a.getFullYear(), a.getMonth(), 1); return [s, new Date(a.getFullYear(), a.getMonth() + 1, 0)];
  }
  function rLabel() {
    const [a, b] = rRange();
    if (rPeriod === 'day') return niceD(key(a));
    if (rPeriod === 'week') return 'Week ' + a.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' }) + ' – ' + b.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
    return a.toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' });
  }
  async function loadRecon() {
    const [a, b] = rRange();
    $('rLabel').textContent = rLabel();
    $('rNext').disabled = b >= today();
    $('rMsg').textContent = 'Loading…';
    try {
      const p = { vat: fVat, from: key(a), to: key(b) };
      [rData, rMoves] = await Promise.all([api('/api/days', p), rPeriod === 'day' ? api('/api/moves', p) : Promise.resolve(null)]);
      $('rMsg').textContent = '';
    } catch (e) { rData = null; rMoves = null; $('rMsg').textContent = '✖ Could not load: ' + (e.message || e); }
    renderRecon();
  }
  function rTotals() {
    const rows = (rData && rData.rows) || [];
    if (!rows.length) return null;
    const t = { open: rows[0].open, close: rows[rows.length - 1].close, in: 0, out: 0, nIn: 0, nOut: 0, missing: 0 };
    rows.forEach((r) => { t.in += r.in; t.out += r.out; t.nIn += r.nIn; t.nOut += r.nOut; if (r.noReadings) t.missing++; });
    t.expected = t.open === null ? null : t.open + t.in - t.out;
    t.variance = t.open === null || t.close === null ? null : t.close - t.expected;
    t.isToday = rows[rows.length - 1].date === key(today());
    return t;
  }
  function renderRecon() {
    const t = rTotals();
    const u = 'kg';
    if (!t) { $('rSummary').innerHTML = '<p class="small center">No data for this period.</p>'; $('rDaysCard').hidden = true; return; }
    const thr = t.in + t.out;
    const pct = t.variance === null || thr <= 0 ? '' : ' (' + (Math.abs(t.variance) / thr * 100).toFixed(2) + '% of product moved)';
    const vc = t.variance !== null && Math.abs(t.variance) >= minMove ? 'warn' : '';
    const row = (label, sub, v, cls, sign) => `<div class="row ${cls || ''}"><span>${label}<small>${sub || ''}</small></span><b>${sign ? signed(v) : fmt1(v)} ${u}<small>${ltF(v, sign)}</small></b></div>`;
    $('rSummary').innerHTML =
      row('Opening', 'weight at the start', t.open) +
      row('<span class="pos">+ Pumped in</span>', t.nIn + ' movement' + (t.nIn === 1 ? '' : 's'), t.in, '', true) +
      row('<span class="neg">− Decanted</span>', t.nOut + ' movement' + (t.nOut === 1 ? '' : 's'), -t.out, '', true) +
      row('= Expected closing', 'opening + in − decanted', t.expected, 'total') +
      row(t.isToday ? 'Actual now' : 'Actual closing', t.isToday ? 'live weight' : 'weight at the end', t.close, 'total') +
      `<div class="row var"><span>Variance<small>actual − expected${pct}</small></span><b class="${vc}">${signed(t.variance)} ${u}<small>${ltF(t.variance, true)}</small></b></div>` +
      (t.missing ? `<p class="small warn">⚠ ${t.missing} day${t.missing === 1 ? '' : 's'} with no readings (PC program off) – product moved then shows only in the variance.</p>` : '');

    const card = $('rDaysCard');
    card.hidden = false;
    if (rPeriod === 'day') {
      $('rDaysTitle').textContent = 'Movements';
      const ms = (rMoves && rMoves.moves) || [];
      $('rDays').innerHTML = `<tr><td style="white-space:normal">${ms.map((m) => mvHtml(m)).join('') || '<p class="small">No movements this day.</p>'}</td></tr>`;
      return;
    }
    $('rDaysTitle').textContent = 'Day by day (' + u + ')';
    const rows = rData.rows;
    let h = '<tr><th>Date</th><th>Opening</th><th>In</th><th>Decanted</th><th>Closing</th><th>Var.</th></tr>';
    rows.forEach((r) => {
      h += `<tr class="${r.noReadings ? 'nod' : ''}"><td>${shortD(r.date)}</td><td>${fmt1(r.open, 0)}</td><td class="pos">${r.in ? fmt1(r.in, 0) : '–'}</td><td class="neg">${r.out ? fmt1(r.out, 0) : '–'}</td><td>${fmt1(r.close, 0)}</td><td class="${r.variance !== null && Math.abs(r.variance) >= minMove ? 'warn' : ''}">${signed(r.variance, 0)}</td></tr>`;
    });
    h += `<tr class="tot"><td>Total</td><td>${fmt1(t.open, 0)}</td><td class="pos">${fmt1(t.in, 0)}</td><td class="neg">${fmt1(t.out, 0)}</td><td>${fmt1(t.close, 0)}</td><td>${signed(t.variance, 0)}</td></tr>`;
    $('rDays').innerHTML = h;
  }
  $('rPeriod').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    rPeriod = b.dataset.p; document.querySelectorAll('#rPeriod button').forEach((x) => x.classList.toggle('on', x === b));
    loadRecon();
  });
  $('rPrev').onclick = () => { rAnchor = rPeriod === 'day' ? addDays(rAnchor, -1) : rPeriod === 'week' ? addDays(rAnchor, -7) : new Date(rAnchor.getFullYear(), rAnchor.getMonth() - 1, 1); loadRecon(); };
  $('rNext').onclick = () => {
    let n = rPeriod === 'day' ? addDays(rAnchor, 1) : rPeriod === 'week' ? addDays(rAnchor, 7) : new Date(rAnchor.getFullYear(), rAnchor.getMonth() + 1, 1);
    if (n > today()) n = today();
    rAnchor = n; loadRecon();
  };

  // ---------- export: CSV, PDF, message ----------
  const vname = () => fVat === 'all' ? 'Blending vats' : ((scales.find((x) => String(x.id) === String(fVat)) || {}).name || 'Vat');
  const fileTag = () => vname().replace(/[^A-Za-z0-9]+/g, '_');

  async function saveFile(name, data, mime, isB64, msgEl, title) {
    if (isNative && C.Plugins && C.Plugins.Filesystem && C.Plugins.Share) {
      try {
        const opt = isB64 ? {} : { encoding: 'utf8' };
        const saved = await C.Plugins.Filesystem.writeFile(Object.assign({ path: name, data, directory: 'DOCUMENTS' }, opt)).then(() => true, () => false);
        const res = await C.Plugins.Filesystem.writeFile(Object.assign({ path: name, data, directory: 'CACHE' }, opt));
        msgEl.textContent = (saved ? '✔ Saved in Documents as ' + name + '. ' : '') + 'Choose Drive, WhatsApp, email or a printer app.';
        await C.Plugins.Share.share({ title, files: [res.uri], dialogTitle: title });
      } catch (e) { if (!/cancel/i.test(String((e && e.message) || e))) msgEl.textContent = '✖ Could not save: ' + ((e && e.message) || e); }
      return;
    }
    const bytes = isB64 ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) : data;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: mime }));
    a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    msgEl.textContent = '✔ Saved to Downloads as ' + name + (mime === 'application/pdf' ? ' – open it to print.' : '.');
  }
  const pdfB64 = (s) => btoa(s);
  const printed = () => 'Printed: ' + new Date().toLocaleString('en-ZA');

  // movements
  $('mCsv').onclick = () => {
    const list = filteredMoves();
    if (!list.length) { $('mMsg').textContent = 'Nothing to export.'; return; }
    const d = fDens();
    const lines = [['Vat', 'Date', 'Start', 'End', 'Direction', 'Start weight (' + 'kg' + ')', 'End weight (' + 'kg' + ')', 'Change (' + 'kg' + ')', d > 0 ? 'Litres' : '', 'Note', 'While PC was off'].map(csvTxt).join(',')];
    list.slice().reverse().forEach((m) => lines.push([csvTxt(m.vatName || ''), csvTxt(m.end.slice(0, 10)), csvTxt(m.start.replace('T', ' ')), csvTxt(m.end.replace('T', ' ')), csvTxt(m.delta >= 0 ? 'Pumped in' : 'Decanted'),
      csvNum(m.startWeight), csvNum(m.endWeight), csvNum(m.delta), d > 0 ? csvNum(m.delta / d, 0) : '', csvTxt(m.note), csvTxt(m.whileOff ? 'yes' : '')].join(',')));
    saveFile(`${fileTag()}_movements_${$('mFrom').value}_to_${$('mTo').value}.csv`, '﻿' + lines.join('\r\n'), 'text/csv', false, $('mMsg'), vname() + ' movements');
  };
  $('mPdf').onclick = () => {
    const list = filteredMoves();
    if (!list.length) { $('mMsg').textContent = 'Nothing to print.'; return; }
    const u = 'kg', d = fDens();
    const head = ['Vat', 'Date', 'Start', 'End', 'Dir', 'Note', 'From', 'To', 'Change'].concat(d > 0 ? ['Litres'] : []);
    const units = ['', '', '', '', '', '', u, u, u].concat(d > 0 ? ['L'] : []);
    let inn = 0, out = 0;
    const rows = list.slice().reverse().map((m) => {
      if (m.delta >= 0) inn += m.delta; else out -= m.delta;
      return { cells: [m.vatName || '', shortD(m.end.slice(0, 10)), hm(m.start), hm(m.end), m.delta >= 0 ? 'IN' : 'DEC', ((m.whileOff ? '(PC off) ' : '') + (m.note || '')).slice(0, 45), fmt1(m.startWeight), fmt1(m.endWeight), signed(m.delta)].concat(d > 0 ? [signed(m.delta / d, 0)] : []) };
    });
    const notes = [{ text: `Total pumped in: ${fmt1(inn)} ${u} ${ltF(inn)}    Total decanted: ${fmt1(out)} ${u} ${ltF(out)}    Movements: ${list.length}`, bold: true }];
    const pdf = window.makePdf(vname() + ' movements', `Period: ${niceD($('mFrom').value)} to ${niceD($('mTo').value)}    ${printed()}`, head, units, rows, null, { leftCols: 6, notes });
    saveFile(`${fileTag()}_movements_${$('mFrom').value}_to_${$('mTo').value}.pdf`, pdfB64(pdf), 'application/pdf', true, $('mMsg'), vname() + ' movements (PDF)');
  };

  // reconciliation
  function rName(ext) { const [a, b] = rRange(); return `${fileTag()}_reconciliation_${key(a)}${rPeriod === 'day' ? '' : '_to_' + key(b)}.${ext}`; }
  $('rCsv').onclick = () => {
    const t = rTotals(); if (!t) { $('rMsg').textContent = 'Nothing to export.'; return; }
    const u = 'kg', d = fDens();
    const L = (v) => (d > 0 && v !== null ? csvNum(v / d, 0) : '');
    const lines = [csvTxt(vname() + ' reconciliation – ' + rLabel()), '',
      ['Date', 'Opening (' + u + ')', 'Pumped in (' + u + ')', 'Pumped in movements', 'Decanted (' + u + ')', 'Decanted movements', 'Closing (' + u + ')', 'Variance (' + u + ')', d > 0 ? 'Variance (L)' : '', 'Note'].map(csvTxt).join(',')];
    rData.rows.forEach((r) => lines.push([csvTxt(r.date), csvNum(r.open), csvNum(r.in), r.nIn, csvNum(r.out), r.nOut, csvNum(r.close), csvNum(r.variance), L(r.variance), csvTxt(r.noReadings ? 'no readings' : '')].join(',')));
    lines.push([csvTxt('Total'), csvNum(t.open), csvNum(t.in), t.nIn, csvNum(t.out), t.nOut, csvNum(t.close), csvNum(t.variance), L(t.variance), ''].join(','));
    if (rPeriod === 'day' && rMoves && rMoves.moves.length) {
      lines.push('', ['Vat', 'Start', 'End', 'Direction', 'Change (' + u + ')', d > 0 ? 'Litres' : '', 'Note'].map(csvTxt).join(','));
      rMoves.moves.slice().reverse().forEach((m) => lines.push([csvTxt(m.vatName || ''), csvTxt(m.start.replace('T', ' ')), csvTxt(m.end.replace('T', ' ')), csvTxt(m.delta >= 0 ? 'Pumped in' : 'Decanted'), csvNum(m.delta), L(m.delta), csvTxt(m.note)].join(',')));
    }
    saveFile(rName('csv'), '﻿' + lines.join('\r\n'), 'text/csv', false, $('rMsg'), vname() + ' reconciliation');
  };
  $('rPdf').onclick = () => {
    const t = rTotals(); if (!t) { $('rMsg').textContent = 'Nothing to print.'; return; }
    const u = 'kg', d = fDens();
    const head = ['Date', 'Opening', 'Pumped in', 'Decanted', 'Closing', 'Variance'].concat(d > 0 ? ['Variance'] : []);
    const units = ['', u, u, u, u, u].concat(d > 0 ? ['L'] : []);
    const rows = rData.rows.map((r) => ({ cells: [shortD(r.date) + (r.noReadings ? ' (no readings)' : ''), fmt1(r.open), r.in ? fmt1(r.in) + ' (' + r.nIn + ')' : '-', r.out ? fmt1(r.out) + ' (' + r.nOut + ')' : '-', fmt1(r.close), signed(r.variance)].concat(d > 0 ? [signed(litF(r.variance), 0)] : []) }));
    rows.push({ bold: true, cells: ['Total', fmt1(t.open), fmt1(t.in) + ' (' + t.nIn + ')', fmt1(t.out) + ' (' + t.nOut + ')', fmt1(t.close), signed(t.variance)].concat(d > 0 ? [signed(litF(t.variance), 0)] : []) });
    const notes = [
      { text: `Opening ${fmt1(t.open)} ${u}  + pumped in ${fmt1(t.in)}  - decanted ${fmt1(t.out)}  = expected ${fmt1(t.expected)} ${u}.   Actual ${fmt1(t.close)} ${u}.   Variance ${signed(t.variance)} ${u} ${ltF(t.variance, true)}`, bold: true },
      { text: 'Variance = actual closing - (opening + pumped in - decanted). Weights from the load cells (gross weight).' + (d > 0 ? ' Litres at ' + d + ' kg/L.' : ''), size: 7.5 }
    ];
    if (rPeriod === 'day' && rMoves && rMoves.moves.length) {
      notes.push({ text: 'Movements:', bold: true });
      rMoves.moves.slice().reverse().forEach((m) => notes.push({ text: `${m.vatName ? m.vatName + '  ' : ''}${hm(m.start)}-${hm(m.end)}  ${m.delta >= 0 ? 'PUMPED IN' : 'DECANTED '}  ${signed(m.delta)} ${u} ${ltF(m.delta, true)}   ${m.note || ''}${m.whileOff ? ' (PC was off)' : ''}` }));
    }
    const pdf = window.makePdf(vname() + ' reconciliation - ' + rLabel(), printed(), head, units, rows, null, { leftCols: 1, notes });
    saveFile(rName('pdf'), pdfB64(pdf), 'application/pdf', true, $('rMsg'), vname() + ' reconciliation (PDF)');
  };
  $('rShare').onclick = async () => {
    const t = rTotals(); if (!t) { $('rMsg').textContent = 'Nothing to share.'; return; }
    const u = 'kg';
    const text = `${vname()} reconciliation\n${rLabel()}\n\nOpening: ${fmt1(t.open)} ${u} ${ltF(t.open)}\n+ Pumped in: ${fmt1(t.in)} ${u} ${ltF(t.in)} (${t.nIn})\n- Decanted: ${fmt1(t.out)} ${u} ${ltF(t.out)} (${t.nOut})\n= Expected: ${fmt1(t.expected)} ${u}\n${t.isToday ? 'Now' : 'Closing'}: ${fmt1(t.close)} ${u} ${ltF(t.close)}\nVariance: ${signed(t.variance)} ${u} ${ltF(t.variance, true)}`;
    try {
      if (isNative && C.Plugins && C.Plugins.Share) await C.Plugins.Share.share({ title: vname() + ' reconciliation', text, dialogTitle: 'Share' });
      else if (navigator.share) await navigator.share({ title: vname() + ' reconciliation', text });
      else { await navigator.clipboard.writeText(text); $('rMsg').textContent = '✔ Copied – paste it into WhatsApp or an email.'; }
    } catch (e) { /* cancelled */ }
  };

  // ---------- tabs ----------
  function showTab(t) {
    tab = t;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    $('single').hidden = t !== 'live' || gridView; $('grid').hidden = t !== 'live' || !gridView;
    ['moves', 'recon'].forEach((x) => { $('tab-' + x).hidden = x !== t; });
    $('btnView').hidden = t !== 'live';
    render();
    if (t === 'live') loadToday(true);
    if (t === 'moves') loadMoves();
    if (t === 'recon') loadRecon();
    window.scrollTo(0, 0);
  }
  $('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) showTab(g.dataset.goto); });
  window.addEventListener('resize', () => { if (tab === 'live') drawChart(); });
  function setVatFilter(v) { fVat = v; store.set('fvat', v); render(); if (tab === 'moves') loadMoves(); if (tab === 'recon') loadRecon(); }


  // ---------- vats: name, capacity, density, picture ----------
  function canEditVats() { return demo || !bridgeUrl || !!cfg; }
  function renderVatSettings() {
    const box = $('vatRows');
    if (!scales.length) { box.innerHTML = '<p class="small">No vats yet – connect to the PC program or turn on Demo mode first.</p>'; $('btnVats').hidden = true; return; }
    const lock = !canEditVats();
    box.innerHTML = scales.map((s) => `<div class="vset" data-id="${s.id}">
      <div class="hd"><svg viewBox="0 0 170 300">${vatSvg(s.style, 's' + s.id, '')}</svg>
        <label>Name <input class="vName" maxlength="16" value="${esc(s.name)}" placeholder="${esc(s.defaultName || s.name)}" autocomplete="off" ${lock ? 'disabled' : ''}></label></div>
      <div class="g3">
        <label>Capacity (kg) <input class="vCapIn" inputmode="decimal" value="${s.cap > 0 ? s.cap : ''}" placeholder="e.g. 10000" ${lock ? 'disabled' : ''}></label>
        <label>Density kg/L <input class="vDens" inputmode="decimal" value="${s.dens > 0 ? s.dens : ''}" placeholder="0.88" ${lock ? 'disabled' : ''}></label>
        <label>Low (%) <input class="vLow" inputmode="decimal" value="${s.low !== undefined ? s.low : 10}" ${lock ? 'disabled' : ''}></label>
      </div>
      <label>Picture <select class="vStyle" ${lock ? 'disabled' : ''}>
        <option value="b1" ${s.style === 'b1' ? 'selected' : ''}>Tall with top section (B1)</option>
        <option value="b2" ${s.style === 'b2' ? 'selected' : ''}>Flanged top with manhole (B2)</option>
        <option value="plain" ${s.style === 'plain' ? 'selected' : ''}>Plain vat with cone</option>
      </select></label></div>`).join('');
    $('btnVats').hidden = lock;
    box.querySelectorAll('.vStyle').forEach((sel) => sel.onchange = () => {
      const v = sel.closest('.vset'); v.querySelector('svg').innerHTML = vatSvg(sel.value, 's' + v.dataset.id, '');
    });
  }
  const numIn = (el) => { const v = parseFloat(String(el.value).replace(',', '.')); return isNaN(v) ? 0 : v; };
  $('btnVats').onclick = async () => {
    const out = $('vatsResult');
    const list = [...document.querySelectorAll('#vatRows .vset')].map((v) => ({
      id: +v.dataset.id, name: v.querySelector('.vName').value.trim().toUpperCase(),
      cap: numIn(v.querySelector('.vCapIn')), dens: numIn(v.querySelector('.vDens')), low: numIn(v.querySelector('.vLow')),
      style: v.querySelector('.vStyle').value
    }));
    if (demo) {
      const saved = {}; list.forEach((x) => { saved[x.id] = x; });
      store.set('vats', saved); demoTick(); vatKey = ''; gridKey = ''; render(); out.textContent = '✔ Saved on this phone (demo).'; return;
    }
    out.textContent = 'Saving…';
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/vats', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ password: adminPw, vats: list }) });
      const j = await r.json();
      out.textContent = (j.ok ? '✔ ' : '✖ ') + j.message;
      if (j.ok) { await poll(); vatKey = ''; gridKey = ''; render(); }
    } catch (e) { out.textContent = '✖ Could not save – is the PC program running (and up to date)?'; }
  };

  // update
  $('btnUpdate').onclick = async () => {
    const out = $('updResult');
    if (!isNative && servedByBridge) {
      out.textContent = 'Checking for updates…';
      try {
        const r = await fetch('/api/update', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
        const j = await r.json();
        if (j.result === 'latest') { out.textContent = 'You have the latest version (' + j.version + ').'; return; }
        if (j.result !== 'updating') { out.textContent = '✖ ' + (j.status || j.result); return; }
        const from = j.version; const until = Date.now() + 180000;
        const wait = async () => {
          try {
            const s = await fetchJson('/api/scales', 2000);
            if (s.bridge && s.bridge !== from) { out.textContent = '✔ Updated to ' + s.bridge + '. Reloading…'; setTimeout(() => location.reload(), 800); return; }
            out.textContent = s.updateStatus || 'Updating…';
            if (/failed/i.test(s.updateStatus || '')) return;
          } catch (e) { out.textContent = 'Restarting…'; }
          if (Date.now() < until) setTimeout(wait, 1500); else out.textContent = 'Update is taking long – check the PC program window.';
        };
        setTimeout(wait, 1500);
      } catch (e) { out.textContent = '✖ Could not reach the PC program.'; }
      return;
    }
    if (!isNative) {
      out.textContent = 'Reloading latest version…';
      try { if ('serviceWorker' in navigator) { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); } } catch (e) {}
      setTimeout(() => location.reload(), 400);
      return;
    }
    const apk = `https://github.com/${REPO}/releases/latest/download/Scales.apk`;
    out.textContent = 'Checking…';
    try {
      const j = await fetchJson(`https://api.github.com/repos/${REPO}/releases/latest`, 6000);
      const latest = String(j.tag_name || '').replace(/^v/, '');
      if (latest && cmpVer(latest, window.APP_VERSION || '0') <= 0) { out.textContent = 'You have the latest version (' + latest + ').'; return; }
      out.textContent = 'Downloading version ' + latest + '… open the file to install.';
    } catch (e) { out.textContent = 'Opening download…'; }
    window.open(apk, '_system');
  };
  function cmpVer(a, b) {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
    return 0;
  }

  // ---------- start ----------
  buildLed();
  showLed('888888');
  if ('serviceWorker' in navigator && window.isSecureContext && !isNative) navigator.serviceWorker.register('sw.js').catch(() => {});
  setRange('today');
  setTimeout(() => {
    poll().then(() => { if (demo) record(); render(); loadToday(true); });
    setInterval(() => { poll().then(() => { if (demo) record(); }); }, POLL_MS);
    setInterval(render, 200);
    setInterval(() => { if (tab === 'live' && !gridView) loadToday(false); }, 5000);
    setInterval(() => { if (tab === 'live' && !gridView) renderToday(); }, 1000);
  }, 600);
  if (!demo && !bridgeUrl) setTimeout(openSettings, 900);
})();
