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
  let page = 1;             // LCD page 1..3
  let showNet = false;      // G/N toggle (view only)
  let dispMode = 0;         // 0 current, 1 min, 2 max (view only)
  let hold = null;          // frozen scale snapshot
  let gridView = false;
  let lastOk = 0;
  let lastErr = '';
  let bridgeDemo = false;   // bridge is simulating (no indicators connected yet)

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
  function lcdNum(raw, dp) {   // "+002.692" style, 6 digits
    if (raw === null || raw === undefined || isNaN(raw)) return ' ------';
    const neg = raw < 0; let s = String(Math.abs(raw)).padStart(6, '0');
    if (dp > 0) s = s.slice(0, 6 - dp) + '.' + s.slice(6 - dp);
    return (neg ? '-' : '+') + s;
  }
  function plain(raw, dp, unit) {
    if (raw === null || raw === undefined || isNaN(raw)) return '—';
    return num(raw, dp).toLocaleString('en-ZA', { minimumFractionDigits: dp, maximumFractionDigits: dp }) + (unit ? ' ' + unit : '');
  }

  // ---------- setpoint status (approximate, from setpoint settings) ----------
  function spActive(s, sp) {
    if (!sp || !sp.mode) return false;
    const src = [s.gross, s.net, s.min, s.max][sp.assign || 0];
    if (src === null || src === undefined) return false;
    let a = false;
    if (sp.mode === 1) a = src < sp.value;
    else if (sp.mode === 2) a = src > sp.value;
    return sp.logic === 1 ? !a : a;
  }

  // ---------- rendering ----------
  function cur() { return scales[Math.min(selected, scales.length - 1)]; }
  function isOnline(s) { return !!(s && s.online && (demo || Date.now() - lastOk < STALE_MS)); }

  function renderChips() {
    const box = $('chips');
    const html = scales.map((s, i) =>
      `<button class="chip ${i === selected ? 'on' : ''} ${isOnline(s) ? '' : 'off'}" data-i="${i}">${esc(s.name)}</button>`).join('');
    if (box.dataset.h !== html) { box.innerHTML = html; box.dataset.h = html; }
  }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  function render() {
    renderConn();
    renderChips();
    if (gridView) { renderGrid(); return; }
    const live = cur();
    if (!live) { showLed('------'); $('lcdPage').innerHTML = `<div class="err">${demo ? 'STARTING' : bridgeUrl ? 'NO COMMS' : 'NO BRIDGE'}</div><div class="big">${bridgeUrl ? '' : 'OPEN ⚙'}</div>`; return; }
    const s = hold || live;
    const online = isOnline(live);
    $('ledUnit').textContent = s.unit || '';

    // LED display
    const flashPhase = Math.floor(Date.now() / 700) % 2 === 0;
    let val = showNet ? s.net : s.gross;
    if (dispMode === 1) val = s.min; else if (dispMode === 2) val = s.max;
    let txt = ledText(val, s.dp);
    if (!online) txt = flashPhase ? '------' : ' Err ';
    else if (hold && flashPhase) txt = ' HoLd';
    else if (dispMode === 1 && flashPhase) txt = '  Lo';
    else if (dispMode === 2 && flashPhase) txt = '  Hi';
    showLed(txt);

    // status LEDs
    const sp = s.sp || [];
    for (let i = 1; i <= 4; i++) $('stSP' + i).classList.toggle('on', online && spActive(s, sp.find((x) => x.n === i)));
    $('stZero').classList.toggle('on', online && s.gross === 0);
    $('stNet').classList.toggle('on', online && showNet);
    $('stMotion').classList.toggle('on', online && s.stable === false);

    // keys
    $('kGN').classList.toggle('on', showNet);
    $('kDisp').classList.toggle('on', dispMode > 0);
    $('kHold').classList.toggle('on', !!hold);
    document.querySelectorAll('[data-pg]').forEach((el) => el.classList.toggle('on', +el.dataset.pg === page));

    // LCD
    const u = (s.unit || '').padStart(3, ' ');
    const now = new Date(hold ? hold._t : Date.now());
    const d2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d2(now.getDate())}/${d2(now.getMonth() + 1)}/${now.getFullYear()} ${d2(now.getHours())}:${d2(now.getMinutes())}:${d2(now.getSeconds())}`;
    let h = '';
    if (!online) {
      h = `<div class="title">${esc(s.name)}</div><div class="err">NO COMMS</div><div style="text-align:center;font-size:11px;margin-top:6px">${esc((s.error || lastErr || '').slice(0, 60))}</div>`;
    } else if (page === 1) {
      h = `GROSS:${lcdNum(s.gross, s.dp)}${u}\nNET:  ${lcdNum(s.net, s.dp)}${u}\nTARE: ${lcdNum(s.tare, s.dp)}${u}` +
          `<div class="big">${esc(s.name)}</div><div style="font-size:11px;text-align:center">${stamp}${hold ? ' HOLD' : ''}</div>`;
    } else if (page === 2) {
      h = `<div class="title">SETPOINTS</div>`;
      if (!sp.length) h += `<div style="text-align:center;margin-top:10px">NOT AVAILABLE</div>`;
      else for (let i = 1; i <= 4; i++) {
        const p = sp.find((x) => x.n === i);
        const mode = !p || !p.mode ? ' OFF' : p.mode === 1 ? ' LO' : p.mode === 2 ? ' HI' : ' DEV';
        h += `SP${i}:${p ? lcdNum(p.value, s.dp) : ' ------'}${mode}\n`;
      }
    } else {
      h = `<div class="title">MIN/MAX</div>MIN: ${lcdNum(s.min, s.dp)}${u}\nMAX: ${lcdNum(s.max, s.dp)}${u}<div class="inv">READ ONLY</div>`;
    }
    $('lcdPage').innerHTML = h;
  }

  function renderGrid() {
    const g = $('grid');
    g.innerHTML = scales.map((s, i) => {
      const on = isOnline(s);
      return `<div class="tile ${on ? '' : 'offline'}" data-i="${i}">
        <h3><span>${esc(s.name)}</span><span>${on ? (s.stable === false ? '~' : '') : '⚠'}</span></h3>
        <div class="v">${on ? esc(ledText(s.gross, s.dp)) : '------'} <small>${esc(s.unit || '')}</small></div>
        <div class="meta"><span>NET ${on ? plain(s.net, s.dp) : '—'}</span><span>TARE ${on ? plain(s.tare, s.dp) : '—'}</span></div>
      </div>`;
    }).join('') || '<p class="hint">No vats yet.</p>';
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
    } catch (e) {
      lastErr = e.name === 'AbortError' ? 'Bridge not answering' : (e.message || 'Bridge error');
    } finally { busy = false; }
  }

  // ---------- data: demo ----------
  const demoVats = [
    { name: 'VAT 1', cap: 20000, w: 4200, rate: 35, tare: 0 },
    { name: 'VAT 2', cap: 15000, w: 11800, rate: -22, tare: 0 },
    { name: 'VAT 3', cap: 10000, w: 0, rate: 0, tare: 0 },
    { name: 'VAT 4', cap: 20000, w: 9600, rate: 28, tare: 0 },
    { name: 'VAT 5', cap: 15000, w: 3100, rate: -15, tare: 0 },
    { name: 'VAT 6', cap: 10000, w: 7400, rate: 12, tare: 0 }
  ];
  function demoTick() {
    const lab = store.get('labels', {});
    scales = demoVats.map((v, i) => {
      v.w += v.rate * (POLL_MS / 1000) + (Math.random() - 0.5) * 2;
      if (v.w > v.cap * 0.95 || v.w < 0) { v.rate = -v.rate; v.w = Math.max(0, v.w); }
      if (i === 2 && Math.random() < 0.004) v.rate = v.rate ? 0 : 18;
      const gross = Math.round(v.w * 10);
      const prev = v._g === undefined ? gross : v._g; v._g = gross;
      v.min = v.min === undefined ? gross : Math.min(v.min, gross);
      v.max = v.max === undefined ? gross : Math.max(v.max, gross);
      return {
        id: i, name: lab[i] || v.name, defaultName: v.name, online: true, unit: 'kg', dp: 1,
        gross, net: gross - v.tare, tare: v.tare, min: v.min, max: v.max,
        stable: Math.abs(gross - prev) <= 3,
        sp: [{ n: 1, mode: 2, assign: 0, value: v.cap * 9 }, { n: 2, mode: 1, assign: 0, value: 5000 }, { n: 3, mode: 0, assign: 0, value: 0 }, { n: 4, mode: 0, assign: 0, value: 0 }]
      };
    });
    lastOk = Date.now();
  }

  // ---------- interactions ----------
  function select(i) {
    if (!scales.length) return;
    selected = (i + scales.length) % scales.length;
    store.set('sel', selected); hold = null; dispMode = 0;
    const chip = document.querySelector(`.chip[data-i="${selected}"]`);
    render();
    const c2 = document.querySelector(`.chip[data-i="${selected}"]`) || chip;
    if (c2) c2.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }
  $('chips').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (b) { if (gridView) toggleGrid(); select(+b.dataset.i); } });
  $('grid').addEventListener('click', (e) => { const t = e.target.closest('.tile'); if (t) { toggleGrid(); select(+t.dataset.i); } });
  document.querySelectorAll('[data-pg]').forEach((el) => el.addEventListener('click', () => { page = +el.dataset.pg; render(); }));
  $('kGN').onclick = () => { showNet = !showNet; render(); };
  $('kDisp').onclick = () => { dispMode = (dispMode + 1) % 3; render(); };
  $('kHold').onclick = () => { const s = cur(); hold = hold ? null : (s ? Object.assign({ _t: Date.now() }, s) : null); render(); };
  function toggleGrid() { gridView = !gridView; $('single').hidden = gridView; $('grid').hidden = !gridView; $('btnView').textContent = gridView ? '▣' : '▦'; render(); }
  $('btnView').onclick = toggleGrid;

  let sx = null, sy = null;
  $('panel').addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  $('panel').addEventListener('touchend', (e) => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) select(selected + (dx < 0 ? 1 : -1));
    sx = null;
  });

  // settings
  function openSettings() {
    $('inUrl').value = bridgeUrl; $('inDemo').checked = demo;
    $('ver').textContent = window.APP_VERSION || 'dev';
    $('testResult').textContent = ''; $('updResult').textContent = ''; $('namesResult').textContent = '';
    renderNames();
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
    scales = []; lastOk = 0; selected = 0;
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
    $('cfVats').innerHTML = cfVats.map((a, i) => `<div class="vatrow"><span>VAT ${i + 1}</span>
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
    } catch (e) { /* older bridge or not reachable */ }
  }
  $('cfUnlock').onclick = async () => {
    const pw = $('cfPw').value; if (!pw) return;
    $('cfLockMsg').textContent = 'Checking…';
    try {
      const r = await fetch(baseUrl(bridgeUrl) + '/api/unlock', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ password: pw }) });
      const j = await r.json();
      if (j.ok) { adminPw = pw; $('cfPw').value = ''; $('cfLock').hidden = true; lockConn(false); showConnFields(); $('cfResult').textContent = '🔓 Unlocked – changes are saved on the PC.'; }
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
      if (j.ok) { scales = []; selected = 0; setTimeout(() => { poll().then(() => { render(); renderNames(); loadConn().then(() => { out.textContent = '✔ ' + j.message; }); }); }, 1200); }
    } catch (e) { out.textContent = '✖ Could not reach the PC program.'; }
  };

  // vat names
  function renderNames() {
    const box = $('names');
    if (!scales.length) { box.innerHTML = '<p class="small">No vats yet – connect to the bridge or turn on Demo mode first.</p>'; return; }
    box.innerHTML = scales.map((s) => `<label class="namerow"><span>${esc(s.defaultName || s.name)}</span>
      <input data-id="${s.id}" maxlength="16" value="${esc(s.name !== (s.defaultName || s.name) ? s.name : '')}" placeholder="${esc(s.defaultName || s.name)}" autocomplete="off"></label>`).join('');
  }
  $('btnNames').onclick = async () => {
    const out = $('namesResult');
    const inputs = [...document.querySelectorAll('#names input')];
    if (demo) {
      const lab = {};
      inputs.forEach((i) => { const v = i.value.trim().toUpperCase(); if (v) lab[i.dataset.id] = v; });
      store.set('labels', lab); demoTick(); render(); out.textContent = '✔ Names saved.'; return;
    }
    out.textContent = 'Saving…';
    try {
      for (const i of inputs) {
        const r = await fetch(baseUrl(bridgeUrl) + '/api/label', { method: 'POST', headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ id: +i.dataset.id, name: i.value.trim().toUpperCase() }) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
      }
      await poll(); render(); out.textContent = '✔ Names saved on the PC – all phones will show them.';
    } catch (e) { out.textContent = '✖ Could not save – is the bridge running?'; }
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
    setInterval(() => { poll(); }, POLL_MS);
    setInterval(render, 200);
  }, 600);
  if (!demo && !bridgeUrl) setTimeout(openSettings, 900);
})();
