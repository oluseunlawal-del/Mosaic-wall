// Shared helpers for admin, guest and wall pages.
const MW = (() => {
  const TILE = 480;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const key = () => { try { return localStorage.getItem('mw-key') || ''; } catch (e) { return ''; } };
  async function api(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'x-admin-key': key(), ...(opts.headers || {}) } });
    const ct = r.headers.get('content-type') || '';
    const body = ct.includes('json') ? await r.json() : await r.blob();
    if (!r.ok) throw new Error(body && body.error || ('Error ' + r.status));
    return body;
  }
  const cv = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const loadImg = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  function cover(x, img, w, h) {
    const iw = img.naturalWidth || img.videoWidth || img.width, ih = img.naturalHeight || img.videoHeight || img.height;
    const s = Math.max(w / iw, h / ih), sw = w / s, sh = h / s; x.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, 0, 0, w, h);
  }
  function rowName(r) { let s = ''; r++; while (r > 0) { const m = (r - 1) % 26; s = String.fromCharCode(65 + m) + s; r = Math.floor((r - 1) / 26); } return s; }
  const label = (i, cols, style) => style === 'rc' ? `R${Math.floor(i / cols) + 1}/C${i % cols + 1}` : rowName(Math.floor(i / cols)) + (i % cols + 1);
  const words = (i, cols, style) => `Row ${style === 'rc' ? Math.floor(i / cols) + 1 : rowName(Math.floor(i / cols))}, column ${i % cols + 1}`;

  // Square-crop a photo to TILE px; return jpeg + mean colour
  function prep(img) {
    const c = cv(TILE, TILE), x = c.getContext('2d'); cover(x, img, TILE, TILE);
    const p = x.getImageData(0, 0, TILE, TILE).data, m = [0, 0, 0];
    for (let j = 0; j < p.length; j += 4) { m[0] += p[j]; m[1] += p[j + 1]; m[2] += p[j + 2]; }
    const n = TILE * TILE; return { img: c.toDataURL('image/jpeg', .88), mean: m.map(v => v / n) };
  }
  // The slice of the main picture that sits under grid cell i (same crop as cellColors)
  function patch(target, i, cols, rows, size = TILE) {
    const iw = target.naturalWidth || target.width, ih = target.naturalHeight || target.height;
    const s = Math.max(cols / iw, rows / ih), sw = cols / s, sh = rows / s, cw = sw / cols, ch = sh / rows;
    const c = cv(size, size); c.getContext('2d').drawImage(target, (iw - sw) / 2 + (i % cols) * cw, (ih - sh) / 2 + Math.floor(i / cols) * ch, cw, ch, 0, 0, size, size);
    return c;
  }
  // Blend a guest photo with its spot: shift its colours towards the spot colour,
  // then overlay the matching slice of the main picture so the big image stays sharp.
  // With no photo (colour-fill tile) the slice of the main picture is used on its own.
  function tint(img, mean, t, shift, amt, size = TILE, tp = null) {
    const c = cv(size, size), x = c.getContext('2d');
    const P = tp ? tp.getContext('2d').getImageData(0, 0, size, size).data : null;
    if (!img) { if (tp) x.drawImage(tp, 0, 0); else { x.fillStyle = `rgb(${t})`; x.fillRect(0, 0, size, size); } return c; }
    cover(x, img, size, size);
    const d = x.getImageData(0, 0, size, size), p = d.data;
    for (let j = 0; j < p.length; j += 4) for (let k = 0; k < 3; k++) {
      let v = p[j + k] + (t[k] - mean[k]) * shift; v = v * (1 - amt) + (P ? P[j + k] : t[k]) * amt; p[j + k] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    x.putImageData(d, 0, 0); return c;
  }
  // Average colour of each grid cell of a picture
  function cellColors(img, cols, rows) {
    const k = 8, w = cols * k, h = rows * k, c = cv(w, h), x = c.getContext('2d'); cover(x, img, w, h);
    const d = x.getImageData(0, 0, w, h).data, out = [];
    for (let r = 0; r < rows; r++) for (let q = 0; q < cols; q++) {
      const a = [0, 0, 0];
      for (let y = 0; y < k; y++) for (let z = 0; z < k; z++) { const j = ((r * k + y) * w + q * k + z) * 4; a[0] += d[j]; a[1] += d[j + 1]; a[2] += d[j + 2]; }
      out.push(a.map(v => Math.round(v / (k * k))));
    }
    return out;
  }
  // Small map of the board with one spot highlighted
  function miniMap(canvas, meta, filledSet, i, accent = '#c8235f') {
    const cell = Math.max(3, Math.floor(320 / meta.cols)); canvas.width = cell * meta.cols; canvas.height = cell * meta.rows;
    const x = canvas.getContext('2d');
    meta.colors.forEach((t, j) => { x.fillStyle = filledSet.has(j) ? `rgb(${t})` : 'rgba(140,130,150,.28)'; x.fillRect((j % meta.cols) * cell, Math.floor(j / meta.cols) * cell, cell - 1, cell - 1); });
    if (i == null) return;
    const q = i % meta.cols, r = Math.floor(i / meta.cols);
    x.strokeStyle = accent; x.setLineDash([4, 4]); x.lineWidth = 1.5; x.beginPath();
    x.moveTo(q * cell + cell / 2, 0); x.lineTo(q * cell + cell / 2, canvas.height); x.moveTo(0, r * cell + cell / 2); x.lineTo(canvas.width, r * cell + cell / 2); x.stroke();
    x.setLineDash([]); x.lineWidth = 3; x.strokeRect(q * cell - 3, r * cell - 3, cell + 6, cell + 6);
    x.fillStyle = `rgb(${meta.colors[i]})`; x.fillRect(q * cell, r * cell, cell - 1, cell - 1);
  }
  // QR code (qrcodejs from cdnjs); falls back to plain link text
  let qrLib;
  function qr(el, text, size = 220) {
    const draw = () => { el.innerHTML = ''; try { new QRCode(el, { text, width: size, height: size, correctLevel: QRCode.CorrectLevel.M }); } catch (e) { el.textContent = text; } };
    if (window.QRCode) return draw();
    qrLib = qrLib || new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
    qrLib.then(draw, () => { el.textContent = text; });
  }
  return { TILE, esc, api, key, cv, loadImg, cover, rowName, label, words, prep, tint, patch, cellColors, miniMap, qr };
})();
