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
    const html = scales.map((s, i) => {
      const d = (hist[s.id] || {}).dir;
      return `<button class="chip-v ${i === selected ? 'on' : ''} ${isOnline(s) ? '' : 'off'}" data-i="${i}">${esc(s.name)}${d === 'in' ? '<i>▲</i>' : d === 'out' ? '<i>▼</i>' : ''}</button>`;
    }).join('');
    if (box.dataset.h !== html) { box.innerHTML = html; box.dataset.h = html; }
  }

  let vatKey = '';
  function render() {
    renderConn();
    renderChips();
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

  let chartAt = 0;
  function drawChart(s) {
    if (Date.now() - chartAt < 1000) return; chartAt = Date.now();
    const cv = $('chart');
    const w = cv.clientWidth || 320, hh = 160, r = window.devicePixelRatio || 1;
    cv.width = w * r; cv.height = hh * r;
    const g = cv.getContext('2d'); g.scale(r, r); g.clearRect(0, 0, w, hh);
    const pts = ((hist[s.id] || {}).pts || []).slice();
    const kg = isOnline(s) ? kgOf(s, s.gross) : null;
    if (kg !== null) pts.push([Date.now(), kg]);
    $('chartNow').textContent = kg === null ? '' : fmt(kg) + ' ' + (s.unit || 'kg');
    const L = 52, R = 8, Tp = 8, B = 20, now = Date.now(), t0 = now - 1800000;
    g.font = '10px system-ui,sans-serif'; g.fillStyle = '#8b96a1'; g.strokeStyle = '#2a3037'; g.lineWidth = 1;
    if (pts.length < 2) { $('chartNote').textContent = 'The line builds up while this screen is open (one point every 5 seconds).'; return; }
    let lo = Infinity, hi = -Infinity;
    pts.forEach((p) => { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); });
    if (hi - lo < 50) { const m = (hi + lo) / 2; lo = m - 25; hi = m + 25; }
    const pv = (hi - lo) * 0.08; lo -= pv; hi += pv;
    const X = (t) => L + (w - L - R) * (t - t0) / 1800000, Y = (v) => Tp + (hh - Tp - B) * (1 - (v - lo) / (hi - lo));
    for (let i = 0; i <= 4; i++) {
      const v = lo + (hi - lo) * i / 4, y = Y(v);
      g.beginPath(); g.moveTo(L, y); g.lineTo(w - R, y); g.stroke();
      g.textAlign = 'right'; g.fillText(Math.round(v).toLocaleString('en-ZA'), L - 4, y + 3);
    }
    [30, 20, 10, 0].forEach((m) => { g.textAlign = m === 0 ? 'right' : m === 30 ? 'left' : 'center'; g.fillText(m ? '−' + m + ' min' : 'now', X(now - m * 60000), hh - 5); });
    g.strokeStyle = '#ff3b30'; g.lineWidth = 2; g.beginPath();
    pts.forEach((p, i) => { const x = X(p[0]), y = Y(p[1]); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
    g.stroke();
    $('chartNote').textContent = 'Kept while this screen is open.';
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
  let busy = false;
  async function poll() {
    if (demo) { demoTick(); return; }
    if (!bridgeUrl || busy) return;
    busy = true;
    try {
      const j = await fetchJson(baseUrl(bridgeUrl) + '/api/scales', 2000);
      scales = j.scales || [];
      bridgeDemo = !!j.demo;
      lastOk = Date.now(); lastErr = '';
      record();
    } catch (e) {
      lastErr = e.name === 'AbortError' ? 'Bridge not answering' : (e.message || 'Bridge error');
    } finally { busy = false; }
  }

  // ---------- data: demo on the phone ----------
  const PLANT = ['B1', 'B2', 'B3', 'B4', 'B5', 'B9'];
  const demoVats = [
    { cap: 20000, w: 12400, rate: 330 }, { cap: 12000, w: 4200, rate: -220 }, { cap: 10000, w: 8000, rate: 0 },
    { cap: 10000, w: 1200, rate: 260 }, { cap: 10000, w: 5000, rate: 0 }, { cap: 10000, w: 9200, rate: -130 }
  ];
  function demoTick() {
    const saved = store.get('vats', {});
    scales = demoVats.map((v, i) => {
      v.w += v.rate * (POLL_MS / 60000) + (Math.random() - 0.5) * 0.4;
      if (v.w > v.cap * 0.95 || v.w < v.cap * 0.05) v.rate = -v.rate;
      if (Math.random() < 0.0015) v.rate = v.rate ? 0 : (Math.random() < 0.5 ? 280 : -200);
      const gross = Math.round(v.w * 10);
      const sv = saved[i] || {};
      return {
        id: i, name: sv.name || PLANT[i], defaultName: PLANT[i], online: true, unit: 'kg', dp: 1,
        gross, net: gross, tare: 0, stable: v.rate === 0,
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
    store.set('sel', selected); chartAt = 0;
    render();
    const c2 = document.querySelector(`.chip-v[data-i="${selected}"]`);
    if (c2) c2.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }
  $('chips').addEventListener('click', (e) => { const b = e.target.closest('.chip-v'); if (b) { if (gridView) toggleGrid(); select(+b.dataset.i); } });
  $('grid').addEventListener('click', (e) => { const t = e.target.closest('.vtile'); if (t) { toggleGrid(); select(+t.dataset.i); } });
  function toggleGrid() { gridView = !gridView; gridKey = ''; $('single').hidden = gridView; $('grid').hidden = !gridView; $('btnView').textContent = gridView ? '▣' : '▦'; render(); }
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

  // settings
  function openSettings() {
    $('inUrl').value = bridgeUrl; $('inDemo').checked = demo;
    $('ver').textContent = window.APP_VERSION || 'dev';
    $('testResult').textContent = ''; $('updResult').textContent = ''; $('vatsResult').textContent = '';
    renderVatSettings();
    loadConn();
    $('settings').hidden = false;
  }
  $('btnSettings').onclick = openSettings;
  $('btnClose').onclick = () => { $('settings').hidden = true; adminPw = ''; };
  $('settings').addEventListener('click', (e) => { if (e.target.id === 'settings') { $('settings').hidden = true; adminPw = ''; } });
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
    document.querySelectorAll('.cf-hw').forEach((e) => { e.hidden = t === 'demo'; });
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
  function lockConn(lock) {
    $('cfFields').querySelectorAll('select,input,button').forEach((e) => { e.disabled = lock; });
    $('cfSave').hidden = lock;
    renderVatRows(lock);
  }
  $('cfVats').addEventListener('input', (e) => { if (e.target.dataset.i !== undefined) cfVats[+e.target.dataset.i] = e.target.value.replace(/\D/g, ''); });
  $('cfVats').addEventListener('click', (e) => { const d = e.target.dataset.del; if (d !== undefined) { cfVats.splice(+d, 1); renderVatRows(false); } });
  $('cfAdd').onclick = () => { const last = +cfVats[cfVats.length - 1] || 0; cfVats.push(String(Math.min(247, last + 1))); renderVatRows(false); };
  $('cfType').onchange = showConnFields;
  async function loadConn() {
    const box = $('connBox');
    box.hidden = true;
    if (demo || !bridgeUrl) return;
    try {
      const j = await fetchJson(baseUrl(bridgeUrl) + '/api/config', 3000);
      cfg = j;
      const src = j.source || {};
      $('connRunning').textContent = 'Now: ' + (j.running || '');
      $('cfType').value = src.type || 'serial';
      $('cfDriver').value = src.driver || 'wall';
      const ports = [...new Set([...(j.comPorts || []), src.comPort].filter(Boolean))];
      $('cfCom').innerHTML = ports.map((p) => `<option ${p === src.comPort ? 'selected' : ''}>${esc(p)}</option>`).join('') || '<option value="">No COM ports found</option>';
      $('cfBaud').value = String(src.baud || 9600);
      $('cfParity').value = src.parity || 'None';
      $('cfBits').value = `${src.dataBits || 8},${src.stopBits || 1}`;
      $('cfHost').value = src.host || '';
      $('cfPort').value = String(src.port || 502);
      cfVats = (src.scales || []).map((x) => String(x.address));
      if (!cfVats.length) cfVats = ['1'];
      if (!j.canEdit && !adminPw) cfVats = cfVats.slice();
      const lock = !j.canEdit && !adminPw;
      lockConn(lock);
      $('cfResult').textContent = (j.lineError ? '⚠ Line: ' + j.lineError : '');
      // phones: admin password
      $('cfLock').hidden = j.canEdit || !!adminPw;
      $('cfLockMsg').textContent = j.hasPassword ? 'Enter the admin password to change the connection.' : 'No admin password set yet – set one in Settings on the PC to allow changes from phones.';
      $('cfPw').disabled = $('cfUnlock').disabled = !j.hasPassword;
      // PC: set the password
      $('cfAdmin').hidden = !j.isPc;
      $('cfAdminState').textContent = j.hasPassword ? 'A password is set. Phones can change the connection after entering it.' : 'No password yet – phones can only view the connection.';
      showConnFields();
      box.hidden = false;
      renderVatSettings();
    } catch (e) { /* older bridge or not reachable */ }
  }
  $('cfUnlock').onclick = async () => {
    const pw = $('cfPw').value; if (!pw) return;
    $('cfLockMsg').textContent = 'Checking…';
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/unlock', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ password: pw }) });
      const j = await r.json();
      if (j.ok) { adminPw = pw; $('cfPw').value = ''; $('cfLock').hidden = true; lockConn(false); showConnFields(); $('cfResult').textContent = '🔓 Unlocked – changes are saved on the PC.'; renderVatSettings(); }
      else $('cfLockMsg').textContent = '✖ ' + j.message;
    } catch (e) { $('cfLockMsg').textContent = '✖ Could not reach the PC program.'; }
  };
  $('cfSetPw').onclick = async () => {
    const out = $('cfAdminResult');
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/admin-password', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ password: $('cfNewPw').value }) });
      const j = await r.json();
      out.textContent = (j.ok ? '✔ ' : '✖ ') + j.message;
      if (j.ok) { $('cfNewPw').value = ''; loadConn(); }
    } catch (e) { out.textContent = '✖ Could not reach the PC program.'; }
  };
  $('cfSave').onclick = async () => {
    const out = $('cfResult');
    const bits = $('cfBits').value.split(',');
    const body = {
      type: $('cfType').value, driver: $('cfDriver').value,
      comPort: $('cfCom').value, baud: +$('cfBaud').value, parity: $('cfParity').value, dataBits: +bits[0], stopBits: +bits[1],
      host: $('cfHost').value.trim(), port: +$('cfPort').value || 502, password: adminPw,
      scales: cfVats.map((a) => ({ address: +a || 0 }))
    };
    if (body.type !== 'demo' && body.scales.some((x) => x.address < 1 || x.address > 247)) { out.textContent = '✖ Every vat needs an address from 1 to 247.'; return; }
    out.textContent = 'Saving…';
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/config', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
      const j = await r.json();
      out.textContent = (j.ok ? '✔ ' : '✖ ') + j.message;
      if (j.ok) { scales = []; selected = 0; setTimeout(() => { poll().then(() => { vatKey = ''; gridKey = ''; render(); renderVatSettings(); loadConn().then(() => { out.textContent = '✔ ' + j.message; }); }); }, 1200); }
    } catch (e) { out.textContent = '✖ Could not reach the PC program.'; }
  };

  // ---------- vats: name, capacity, density, picture ----------
  function canEditVats() { return demo || (cfg && (cfg.canEdit || !!adminPw)); }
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
    $('vatsLock').hidden = !lock || !cfg;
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
  setTimeout(() => {
    poll().then(render);
    setInterval(() => { poll().then(() => { if (demo) record(); }); }, POLL_MS);
    setInterval(render, 200);
  }, 600);
  if (!demo && !bridgeUrl) setTimeout(openSettings, 900);
})();
