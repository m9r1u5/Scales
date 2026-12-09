/* Small built-in PDF writer (no internet or add-ons needed) - same as the Tank Levels app */
(function () {
var HW = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
function pdfClean(t){ return String(t).replace(/[\u2212\u2013\u2014]/g, '-').replace(/\u2248/g, '~').replace(/\u2192/g, '->').replace(/[   ]/g, ' ').replace(/[^\x20-\x7e]/g, '?'); }
function pdfW(t, size, bold){ t = pdfClean(t); var w = 0; for (var i = 0; i < t.length; i++){ w += HW[t.charCodeAt(i) - 32] || 556; } return w * size / 1000 * (bold ? 1.06 : 1); }
function pdfEsc(t){ return pdfClean(t).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
function makePdf(title, info, head, units, rows, prods, opts){
  opts = opts || {};
  var LC = opts.leftCols === undefined ? 2 : opts.leftCols;
  var PW = 842, PH = 595, M = 28, avail = PW - 2 * M, n = head.length, size = 8.5, gap = 8, cw = [];
  for (;;){
    cw = [];
    for (var c = 0; c < n; c++){
      var w = Math.max(pdfW(head[c], size, true), pdfW(units[c] || '', size, false), prods ? pdfW(prods[c] || '', size * 0.8, true) : 0);
      rows.forEach(function(r){ w = Math.max(w, pdfW(r.cells[c], size, r.bold || (c === n - 1 && r.boldLast)), r.sub ? pdfW(r.sub[c] || '', size * 0.75, false) : 0); });
      cw.push(w + gap);
    }
    var tot = cw.reduce(function(a, b){ return a + b; }, 0);
    if (tot <= avail || size <= 5.5) break;
    size -= 0.25;
  }
  var extra = (avail - cw.reduce(function(a, b){ return a + b; }, 0)) / n;
  if (extra > 0) cw = cw.map(function(w){ return w + extra; });
  var lh = size * 1.75, pages = [], cur = null, y = 0;
  function txt(x, yy, t, bold, sz){ return 'BT /' + (bold ? 'F2' : 'F1') + ' ' + sz.toFixed(2) + ' Tf ' + x.toFixed(2) + ' ' + yy.toFixed(2) + ' Td (' + pdfEsc(t) + ') Tj ET\n'; }
  function line(x1, y1, x2, y2, w, g){ return g + ' G ' + w + ' w ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' m ' + x2.toFixed(2) + ' ' + y2.toFixed(2) + ' l S\n'; }
  function cell(c, t, yy, bold, sz){
    sz = sz || size;
    var x = M; for (var i = 0; i < c; i++) x += cw[i];
    if (c < LC) return txt(x + 2, yy, t, bold, sz);
    return txt(x + cw[c] - 3 - pdfW(t, sz, bold), yy, t, bold, sz);
  }
  function newPage(){
    cur = '';
    cur += txt(M, PH - M - 12, title, true, 14);
    cur += txt(PW - M - pdfW(info, 8, false), PH - M - 12, info, false, 8);
    cur += line(M, PH - M - 18, PW - M, PH - M - 18, 1.2, '0');
    y = PH - M - 34;
    var hy = y;
    for (var c = 0; c < n; c++){ cur += cell(c, head[c], hy, true); }
    if (prods){ hy -= size + 1; for (c = 0; c < n; c++){ if (prods[c]) cur += cell(c, prods[c], hy, true, size * 0.8); } }
    hy -= size + 1;
    for (c = 0; c < n; c++){ if (units[c]) cur += cell(c, units[c], hy, false); }
    y = hy - 5;
    cur += line(M, y, PW - M, y, 0.8, '0');
    y -= lh;
    pages.push(cur);
  }
  newPage();
  rows.forEach(function(r){
    var rh = lh + (r.sub ? size * 0.85 : 0);
    if (y - (rh - lh) < M + 14){ pages[pages.length - 1] = cur; newPage(); }
    if (r.daystart) cur += line(M, y + lh - size * 0.45, PW - M, y + lh - size * 0.45, 0.6, '0.45');
    for (var c = 0; c < n; c++){
      cur += cell(c, r.cells[c], y, r.bold || (c === n - 1 && r.boldLast));
      if (r.sub && r.sub[c]) cur += cell(c, r.sub[c], y - size * 0.95, false, size * 0.75);
    }
    y -= rh;
  });
  if (opts.notes && opts.notes.length){
    y -= 8;
    opts.notes.forEach(function(nl){
      var sz = nl.size || 8.5;
      if (y < M + 14){ pages[pages.length - 1] = cur; cur = ''; pages.push(cur); y = PH - M - 20; }
      cur += txt(M, y, nl.text, nl.bold, sz);
      y -= sz * 1.6;
    });
  }
  pages[pages.length - 1] = cur;
  pages = pages.map(function(p, i){ return p + txt(PW - M - 40, M - 12, 'Page ' + (i + 1) + ' of ' + pages.length, false, 7); });
  var objs = [], np = pages.length;
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  var kids = []; for (var i = 0; i < np; i++) kids.push((5 + i * 2) + ' 0 R');
  objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + np + ' >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  for (i = 0; i < np; i++){
    objs[5 + i * 2] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PW + ' ' + PH + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + (6 + i * 2) + ' 0 R >>';
    objs[6 + i * 2] = '<< /Length ' + pages[i].length + ' >>\nstream\n' + pages[i] + 'endstream';
  }
  var out = '%PDF-1.4\n', off = [];
  for (i = 1; i < objs.length; i++){ off[i] = out.length; out += i + ' 0 obj\n' + objs[i] + '\nendobj\n'; }
  var xref = out.length;
  out += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
  for (i = 1; i < objs.length; i++) out += ('0000000000' + off[i]).slice(-10) + ' 00000 n \n';
  out += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
  return out;
}
window.makePdf = makePdf;
})();
