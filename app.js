// ---------- setup ----------
const cv = document.getElementById('c');
const g = cv.getContext('2d');
const $ = id => document.getElementById(id);
const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const DPR = Math.min(devicePixelRatio || 1, 2);

let W = innerWidth, H = innerHeight;
let N = +$('count').value;
let drones = [], stars = [], fireworks = [];
let mode = 'sphere', showRunning = true, showStage = 0, stageTime = 0;
let t0 = performance.now(), last = performance.now(), nextFw = 0;
let photo = null, photoUrl = null, photoFile = null, photoSeq = 0;
let pyCache = null, pyAbort = null;

// Cached static night sky & distant city skyline
const bg = document.createElement('canvas');
const bgg = bg.getContext('2d');

// Offscreen canvas for sampling text / uploaded photos
const off = document.createElement('canvas');
const og = off.getContext('2d', { willReadFrequently: true });

// ---------- drones & backdrop ----------
function makeDrones() {
  drones = Array.from({ length: N }, (_, i) => ({
    x: rnd(-W * 0.62, W * 0.62),
    y: rnd(-H * 0.42, H * 0.44),
    z: rnd(-340, 340),
    vx: rnd(-0.8, 0.8), vy: rnd(-1.1, 0.3), vz: rnd(-0.8, 0.8),
    tx: 0, ty: 0, tz: 0,
    r: 255, g: 205, b: 150, a: 0.22,
    tr: 255, tg: 220, tb: 180, ta: 0.22,
    sz: 1.4, tsz: 1.65,
    spdMul: rnd(0.74, 1.26),
    wait: 0,
    phase: (i * 2.39996) % 6.283
  }));
}

function drawBackdrop() {
  bg.width = W * DPR;
  bg.height = H * DPR;
  bgg.setTransform(DPR, 0, 0, DPR, 0, 0);

  const horizonY = H * 0.915;
  const sky = bgg.createLinearGradient(0, 0, 0, horizonY);
  sky.addColorStop(0, '#010105');
  sky.addColorStop(0.62, '#04050d');
  sky.addColorStop(1, '#0b0e1e');
  bgg.fillStyle = sky;
  bgg.fillRect(0, 0, W, horizonY);

  // Smooth horizon atmospheric glow across full sky rect (no hard seam)
  const haze = bgg.createRadialGradient(W * 0.5, horizonY, 10, W * 0.5, horizonY, W * 0.65);
  haze.addColorStop(0, 'rgba(36, 40, 70, 0.25)');
  haze.addColorStop(1, 'rgba(6, 6, 16, 0)');
  bgg.fillStyle = haze;
  bgg.fillRect(0, 0, W, horizonY);

  bgg.fillStyle = '#020206';
  bgg.fillRect(0, horizonY, W, H - horizonY);

  // Farther muted skyline layer for depth
  let fx = -10;
  while (fx < W + 20) {
    const bw = rnd(20, 56);
    const bh = rnd(H * 0.02, H * 0.075);
    bgg.fillStyle = '#060812';
    bgg.fillRect(fx, horizonY - bh, bw + 1, bh + 2);
    fx += bw + rnd(2, 8);
  }

  // Foreground city skyline anchored to horizonY
  let x = -8;
  while (x < W + 16) {
    const bw = rnd(14, 42);
    const bh = rnd(H * 0.012, H * 0.058);
    bgg.fillStyle = '#030408';
    bgg.fillRect(x, horizonY - bh, bw + 1, bh + 2);

    if (bw > 18 && bh > H * 0.024) {
      for (let wy = horizonY - bh + 5; wy < horizonY - 4; wy += 6) {
        for (let wx = x + 4; wx < x + bw - 4; wx += 5) {
          if (Math.random() < 0.16) {
            bgg.fillStyle = Math.random() < 0.72 ? 'rgba(255, 212, 150, 0.34)' : 'rgba(170, 200, 255, 0.24)';
            bgg.fillRect(wx, wy, 1.3, 1.3);
          }
        }
      }
    }
    x += bw + rnd(1, 5);
  }
}

function resize() {
  W = innerWidth;
  H = innerHeight;
  cv.width = W * DPR;
  cv.height = H * DPR;
  g.setTransform(DPR, 0, 0, DPR, 0, 0);

  const horizonY = H * 0.89;
  stars = Array.from({ length: 120 }, () => {
    const y = rnd(0, horizonY * 0.86);
    return {
      x: rnd(0, W),
      y,
      r: rnd(0.4, 1.05),
      base: clamp((1 - y / horizonY) * 0.5, 0.05, 0.5),
      p: rnd(0, 6.283),
      spd: rnd(0.0005, 0.0014)
    };
  });

  drawBackdrop();
  if (mode !== 'sphere') applyFormation(mode, false);
}

// ---------- crisp thin text sampling ----------
function wrapLines(text, maxWidth, font, track) {
  og.font = font;
  const measure = s => og.measureText(s).width + Math.max(0, s.length - 1) * track;
  if (measure(text) <= maxWidth || !text.includes(' ')) return [text];
  const words = text.trim().split(/\s+/);
  let best = [text], bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const diff = Math.abs(measure(a) - measure(b));
    if (diff < bestDiff) { bestDiff = diff; best = [a, b]; }
  }
  return best;
}

function drawTrackedText(text, cx, cy, track) {
  const chars = [...text];
  const widths = chars.map(ch => og.measureText(ch).width);
  const totalW = widths.reduce((a, b) => a + b, 0) + Math.max(0, chars.length - 1) * track;
  let x = cx - totalW * 0.5;
  og.textAlign = 'left';
  chars.forEach((ch, i) => {
    og.fillText(ch, x, cy);
    x += widths[i] + track;
  });
}

function buildTextPoints(raw, centerYOffset, maxW, maxH, budget, dotSize) {
  const s = raw.trim();
  if (!s) return [];
  const cw = 1000, ch = 260;
  off.width = cw;
  off.height = ch;
  og.clearRect(0, 0, cw, ch);
  og.fillStyle = '#fff';
  og.textBaseline = 'middle';

  let fs = s.length > 10 ? 125 : 165;
  let lines = [s], track = fs * 0.14;
  while (fs > 26) {
    track = fs * 0.14;
    const font = `300 ${fs}px system-ui,-apple-system,"Segoe UI",sans-serif`;
    lines = wrapLines(s, cw - 70, font, track);
    og.font = font;
    const widest = Math.max(...lines.map(l => og.measureText(l).width + Math.max(0, l.length - 1) * track));
    const totalH = lines.length * fs * 1.15;
    if (widest <= cw - 70 && totalH <= ch - 30) break;
    fs -= 6;
  }

  const lh = fs * 1.15;
  const startY = ch * 0.5 - ((lines.length - 1) * lh) * 0.5;
  lines.forEach((line, idx) => drawTrackedText(line, cw * 0.5, startY + idx * lh, track));

  const d = og.getImageData(0, 0, cw, ch).data;
  const isPhone = W <= 640;
  const effectiveBudget = isPhone ? Math.min(budget, Math.round(maxW * 3.8)) : budget;
  const scaledDot = isPhone ? dotSize * clamp(W / 820, 0.56, 1.0) : dotSize;
  const rawPts = sampleHex(cw, ch, effectiveBudget, (x, y) => {
    const i = (y * cw + x) * 4;
    return (d[i + 3] > 95 && d[i] > 95) ? [255, 214, 166, 0.96] : null;
  }, 5);

  const sc = Math.min(maxW / cw, maxH / ch);
  return rawPts.map(p => [
    (p[0] - 0.5) * cw * sc,
    centerYOffset + (p[1] - 0.5) * ch * sc,
    0,
    p[2], p[3], p[4], p[5],
    scaledDot
  ]);
}

// ---------- automatic subject-background separation & portrait rendering ----------
function computeBgMask(d, edge, iw, ih) {
  const n = iw * ih;
  const bgMask = new Uint8Array(n);
  const visited = new Uint8Array(n);
  const seedOf = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  let head = 0, tail = 0;

  const seed = (x, y) => {
    const idx = y * iw + x;
    if (visited[idx] || d[idx * 4 + 3] < 40) return;
    visited[idx] = 1;
    bgMask[idx] = 1;
    seedOf[idx] = idx;
    queue[tail++] = idx;
  };

  // Seed along top, left, and right edges (leave bottom where torso/shoulders meet frame)
  for (let x = 0; x < iw; x++) seed(x, 0);
  for (let y = 0; y < Math.floor(ih * 0.88); y++) {
    seed(0, y);
    seed(iw - 1, y);
  }

  let marked = tail;
  while (head < tail) {
    const idx = queue[head++];
    const x = idx % iw;
    const y = (idx - x) / iw;
    const p = idx * 4;
    const r0 = d[p], g0 = d[p + 1], b0 = d[p + 2];
    const sIdx = seedOf[idx];
    const sp = sIdx * 4;
    const sr = d[sp], sg = d[sp + 1], sb = d[sp + 2];

    const nbrs = [
      x > 0 ? idx - 1 : -1,
      x < iw - 1 ? idx + 1 : -1,
      y > 0 ? idx - iw : -1,
      y < ih - 1 ? idx + iw : -1
    ];

    for (let k = 0; k < 4; k++) {
      const ni = nbrs[k];
      if (ni < 0 || visited[ni]) continue;
      const np = ni * 4;
      if (d[np + 3] < 40) {
        visited[ni] = 1;
        bgMask[ni] = 1;
        continue;
      }
      if (edge[ni] > 22) continue;

      const stepDist = Math.abs(d[np] - r0) + Math.abs(d[np + 1] - g0) + Math.abs(d[np + 2] - b0);
      const seedDist = Math.abs(d[np] - sr) + Math.abs(d[np + 1] - sg) + Math.abs(d[np + 2] - sb);
      if (stepDist < 22 && seedDist < 84) {
        visited[ni] = 1;
        bgMask[ni] = 1;
        seedOf[ni] = sIdx;
        queue[tail++] = ni;
        marked++;
      }
    }
  }

  // If flood-fill consumed virtually the entire image, keep full image
  if (marked > n * 0.92) bgMask.fill(0);
  return bgMask;
}

function buildPhotoAndNamePoints() {
  const name = $('txt').value.trim();
  if (!photo) {
    return buildTextPoints(name || 'DRONE SHOW', 0, W * (W < 640 ? 0.90 : 0.84), H * 0.42, N, 1.45);
  }

  const namePts = name
    ? buildTextPoints(name, H * 0.295, W * (W < 640 ? 0.74 : 0.48), H * 0.11, Math.round(N * 0.14), 1.15)
    : [];
  const photoBudget = Math.max(240, N - namePts.length);

  const maxDim = 360;
  const ar = photo.width / photo.height;
  const iw = ar >= 1 ? maxDim : Math.round(maxDim * ar);
  const ih = ar >= 1 ? Math.round(maxDim / ar) : maxDim;

  off.width = iw;
  off.height = ih;
  og.clearRect(0, 0, iw, ih);
  og.drawImage(photo, 0, 0, iw, ih);

  const d = og.getImageData(0, 0, iw, ih).data;
  const style = $('style').value;
  const thr = +$('thr').value;
  const rmBg = $('rm-bg').checked;
  const invert = $('invert').checked;

  const count = iw * ih;
  const lum = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const p = i * 4;
    let r = d[p], gr = d[p + 1], b = d[p + 2];
    if (invert) { r = 255 - r; gr = 255 - gr; b = 255 - b; }
    lum[i] = r * 0.299 + gr * 0.587 + b * 0.114;
  }

  // 3x3 smoothed luminance + Sobel edge magnitude
  const smooth = new Float32Array(count);
  const edge = new Float32Array(count);
  for (let y = 1; y < ih - 1; y++) {
    for (let x = 1; x < iw - 1; x++) {
      const idx = y * iw + x;
      smooth[idx] = (
        lum[idx - iw - 1] + lum[idx - iw] * 2 + lum[idx - iw + 1] +
        lum[idx - 1] * 2 + lum[idx] * 4 + lum[idx + 1] * 2 +
        lum[idx + iw - 1] + lum[idx + iw] * 2 + lum[idx + iw + 1]
      ) / 16;
    }
  }
  for (let y = 1; y < ih - 1; y++) {
    for (let x = 1; x < iw - 1; x++) {
      const idx = y * iw + x;
      const gx = -smooth[idx - iw - 1] + smooth[idx - iw + 1] - 2 * smooth[idx - 1] + 2 * smooth[idx + 1] - smooth[idx + iw - 1] + smooth[idx + iw + 1];
      const gy = -smooth[idx - iw - 1] - 2 * smooth[idx - iw] - smooth[idx - iw + 1] + smooth[idx + iw - 1] + 2 * smooth[idx + iw] + smooth[idx + iw + 1];
      edge[idx] = Math.hypot(gx, gy) * 0.28;
    }
  }

  const bgMask = rmBg ? computeBgMask(d, edge, iw, ih) : new Uint8Array(count);

  // Foreground luminance percentile normalization & 2D integral image for local facial contrast
  const fgHist = new Uint32Array(256);
  let fgTotal = 0;
  for (let i = 0; i < count; i++) {
    if (!bgMask[i] && d[i * 4 + 3] >= 40) {
      fgHist[clamp(lum[i] | 0, 0, 255)]++;
      fgTotal++;
    }
  }
  let p10 = 15, p90 = 235;
  if (fgTotal > 50) {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += fgHist[v];
      if (acc >= fgTotal * 0.1) { p10 = v; break; }
    }
    acc = 0;
    for (let v = 255; v >= 0; v--) {
      acc += fgHist[v];
      if (acc >= fgTotal * 0.08) { p90 = v; break; }
    }
  }
  const lumSpan = Math.max(36, p90 - p10);

  // Integral image of luminance for fast local mean (carves out eyes, brows, lips cleanly)
  const iw1 = iw + 1;
  const integ = new Float64Array(iw1 * (ih + 1));
  for (let y = 0; y < ih; y++) {
    let rowSum = 0;
    for (let x = 0; x < iw; x++) {
      rowSum += lum[y * iw + x];
      integ[(y + 1) * iw1 + (x + 1)] = integ[y * iw1 + (x + 1)] + rowSum;
    }
  }
  const localMean = (x, y, r) => {
    const x0 = Math.max(0, x - r), x1 = Math.min(iw - 1, x + r);
    const y0 = Math.max(0, y - r), y1 = Math.min(ih - 1, y + r);
    const sum = integ[(y1 + 1) * iw1 + (x1 + 1)] - integ[y0 * iw1 + (x1 + 1)] - integ[(y1 + 1) * iw1 + x0] + integ[y0 * iw1 + x0];
    return sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
  };

  const rawPhoto = sampleHex(iw, ih, photoBudget, (x, y, step) => {
    const idx = y * iw + x;
    const p = idx * 4;
    const a = d[p + 3];
    if (a < 40 || bgMask[idx]) return null;

    let r = d[p], gr = d[p + 1], b = d[p + 2];
    if (invert) { r = 255 - r; gr = 255 - gr; b = 255 - b; }
    const l = lum[idx];

    if (style === 'sketch') {
      let maxE = edge[idx];
      const rad = Math.max(1, Math.floor(step * 0.45));
      for (let oy = -rad; oy <= rad; oy++) {
        const yy = clamp(y + oy, 0, ih - 1) * iw;
        for (let ox = -rad; ox <= rad; ox++) {
          const ev = edge[yy + clamp(x + ox, 0, iw - 1)];
          if (ev > maxE) maxE = ev;
        }
      }

      const ln = clamp((l - p10) / lumSpan, 0, 1);
      const lm = clamp((localMean(x, y, 7) - p10) / lumSpan, 0, 1);
      const localDelta = ln - lm;

      // Higher Detail slider (thr) lowers threshold so more dots appear; lower Detail makes it sparser
      const toneCut = clamp(0.64 - thr / 300, 0.08, 0.56);
      const edgeCut = clamp(34 - thr * 0.14, 12, 34);

      const isEdge = maxE > edgeCut;
      const isLitFeature = ln > toneCut && localDelta > -0.11;
      if (!isEdge && !isLitFeature) return null;

      // Soft warm champagne-gold dot matching the video
      const bright = clamp(0.74 + Math.max(ln, maxE / 120) * 0.24, 0.74, 0.98);
      return [255, 212, 160, bright];
    }

    if (style === 'silhouette') {
      const ln = clamp((l - p10) / lumSpan, 0, 1);
      if (ln < clamp(0.68 - thr / 260, 0.05, 0.65) && edge[idx] < 24) return null;
      return [255, 212, 160, 0.96];
    }

    // Full colour mode
    const floor = l < 30 ? (30 - l) * 0.5 : 0;
    return [
      clamp(Math.round(r + floor), 0, 255),
      clamp(Math.round(gr + floor), 0, 255),
      clamp(Math.round(b + floor), 0, 255),
      clamp(a / 255, 0.45, 1)
    ];
  });

  const maxH = namePts.length ? H * 0.58 : H * 0.68;
  const centerY = namePts.length ? -H * 0.065 : 0;
  const sc = Math.min((W * (W < 640 ? 0.88 : 0.78)) / iw, maxH / ih);

  const photoPts = rawPhoto.map(p => [
    (p[0] - 0.5) * iw * sc,
    centerY + (p[1] - 0.5) * ih * sc,
    0,
    p[2], p[3], p[4], p[5],
    1.5
  ]);

  return photoPts.concat(namePts);
}

// Staggered hexagonal lattice sampler capped cleanly at budget
function sampleHex(w, h, budget, evalPixel, minStep = 2) {
  for (let dy = minStep; dy <= 24; dy++) {
    const dx = Math.max(2, Math.round(dy * 1.12));
    const pts = [];
    let row = 0;
    for (let y = 0; y < h; y += dy, row++) {
      const x0 = (row & 1) ? Math.floor(dx * 0.5) : 0;
      for (let x = x0; x < w; x += dx) {
        const res = evalPixel(x, y, dy);
        if (res) pts.push([x / w, y / h, res[0], res[1], res[2], res[3]]);
      }
    }
    if (pts.length <= budget) return pts;
    if (dy === 24) {
      const out = [];
      for (let k = 0; k < budget; k++) out.push(pts[Math.floor((k * pts.length) / budget)]);
      return out;
    }
  }
  return [];
}

// Disperse drones wide apart across 3D sky before slowly assembling next formation
function disperseField() {
  for (let i = 0; i < N; i++) {
    const d = drones[i];
    const ang = Math.atan2(d.y, d.x) + rnd(-0.65, 0.65);
    const kick = rnd(1.8, 4.6);
    d.vx += Math.cos(ang) * kick;
    d.vy += Math.sin(ang) * kick;
    d.vz += rnd(-3.6, 3.6);
    d.tx = rnd(-W * 0.62, W * 0.62);
    d.ty = rnd(-H * 0.42, H * 0.40);
    d.tz = rnd(-320, 320);
    d.tr = 255;
    d.tg = 192;
    d.tb = 136;
    d.ta = 0.45;
    d.tsz = 1.25;
    d.wait = 0;
  }
}

// Band-based spatial assignment + optional slow wide-apart staggered convergence
function assign(pts, slowBuild) {
  if (!pts.length) {
    drones.forEach(d => {
      d.tx = rnd(-W * 0.4, W * 0.4);
      d.ty = H * 0.45;
      d.tz = rnd(-90, 90);
      d.ta = 0;
      d.wait = 0;
    });
    return;
  }

  let minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  const rangeY = Math.max(1, maxY - minY);
  const bands = Math.max(4, Math.round(Math.sqrt(pts.length) * 0.45));

  const sortedPts = pts.slice().sort((a, b) => {
    const ba = Math.floor(((a[1] - minY) / rangeY) * bands);
    const bb = Math.floor(((b[1] - minY) / rangeY) * bands);
    return ba - bb || a[0] - b[0];
  });

  const dr = drones.slice().sort((a, b) => {
    const ba = Math.floor(((a.y - minY) / rangeY) * bands);
    const bb = Math.floor(((b.y - minY) / rangeY) * bands);
    return ba - bb || a.x - b.x;
  });

  dr.forEach((d, i) => {
    if (i < sortedPts.length) {
      const p = sortedPts[i];
      d.tx = p[0]; d.ty = p[1]; d.tz = p[2];
      d.tr = p[3]; d.tg = p[4]; d.tb = p[5]; d.ta = p[6];
      d.tsz = p[7];
      // Stagger start slightly when building from wide apart so face emerges organically
      d.wait = slowBuild ? rnd(0, 1.35) : 0;
    } else {
      d.tx = rnd(-W * 0.42, W * 0.42);
      d.ty = H * 0.45;
      d.tz = rnd(-100, 100);
      d.ta = 0;
      d.tsz = 1.0;
      d.wait = 0;
    }
  });
}

function updateSphere(tm) {
  const R = Math.min(W, H) * (W <= 640 ? 0.38 : 0.34);
  const ry = tm * 0.00042;
  const rx = 0.25;
  const cosY = Math.cos(ry), sinY = Math.sin(ry);
  const cosX = Math.cos(rx), sinX = Math.sin(rx);

  for (let i = 0; i < N; i++) {
    const phi = Math.acos(1 - 2 * (i + 0.5) / N);
    const th = Math.PI * (1 + Math.sqrt(5)) * i;
    const x = Math.sin(phi) * Math.cos(th);
    const y = Math.cos(phi);
    const z = Math.sin(phi) * Math.sin(th);

    const x2 = x * cosY + z * sinY;
    const z2 = -x * sinY + z * cosY;
    const y2 = y * cosX - z2 * sinX;
    const z3 = y * sinX + z2 * cosX;

    const d = drones[i];
    d.tx = x2 * R;
    d.ty = y2 * R;
    d.tz = z3 * R;
    d.tr = 255;
    d.tg = Math.round(208 + y * 14);
    d.tb = Math.round(156 + z3 * 18);
    d.ta = 0.96;
    d.tsz = 1.75;
  }
}

// ---------- subtle distant horizon fireworks ----------
function spawnFirework() {
  const left = Math.random() < 0.5;
  const cx = left ? rnd(W * 0.05, W * 0.20) : rnd(W * 0.80, W * 0.95);
  const cy = (W <= 640 && W < H) ? rnd(H * 0.10, H * 0.42) : rnd(H * 0.16, H * 0.66);
  const hue = [28, 12, 205, 330][Math.floor(Math.random() * 4)];
  for (const ring of [[44, 1.8, 2.3], [26, 0.9, 1.3]]) {
    const [count, sMin, sMax] = ring;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * 6.283 + rnd(-0.03, 0.03);
      const spd = rnd(sMin, sMax);
      fireworks.push({
        x: cx, y: cy,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        life: 1,
        hue
      });
    }
  }
}

function getNameAndPhotoBudget() {
  const name = $('txt').value.trim();
  const namePts = name
    ? buildTextPoints(name, H * 0.345, W * (W < 640 ? 0.78 : 0.56), H * 0.125, Math.round(N * 0.14), 1.35)
    : [];
  return { name, namePts, photoBudget: Math.max(240, N - namePts.length) };
}

function scaleServerPhotoPoints(data, namePts) {
  const maxH = namePts.length ? H * 0.70 : H * 0.80;
  const centerY = namePts.length ? -H * 0.065 : 0;
  const aspect = data.aspect || 1;
  const pw = aspect >= 1 ? 1 : aspect;
  const ph = aspect >= 1 ? 1 / aspect : 1;
  const sc = Math.min((W * 0.88) / pw, maxH / ph);

  const photoPts = data.points.map(p => [
    (p[0] - 0.5) * pw * sc,
    centerY + (p[1] - 0.5) * ph * sc,
    0,
    p[2], p[3], p[4], p[5],
    p[6] ?? 1.45
  ]);
  return photoPts.concat(namePts);
}

function currentPhotoCacheKey(budget) {
  return `${photoSeq}:${budget}:${$('style').value}:${$('thr').value}:${$('rm-bg').checked ? 1 : 0}:${$('oval-crop').checked ? 1 : 0}:${$('invert').checked ? 1 : 0}`;
}

async function fetchPythonPhotoPoints(budget) {
  if (!photoFile || location.protocol === 'file:') return null;
  const key = currentPhotoCacheKey(budget);
  if (pyCache?.key === key) return pyCache;

  if (pyAbort) pyAbort.abort();
  pyAbort = new AbortController();

  const fd = new FormData();
  fd.append('file', photoFile);
  fd.append('budget', String(budget));
  fd.append('style', $('style').value);
  fd.append('detail', $('thr').value);
  fd.append('remove_bg', $('rm-bg').checked ? '1' : '0');
  fd.append('oval_crop', $('oval-crop').checked ? '1' : '0');
  fd.append('invert', $('invert').checked ? '1' : '0');

  try {
    const resp = await fetch('/api/process-photo', {
      method: 'POST',
      body: fd,
      signal: pyAbort.signal
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!Array.isArray(data.points)) return null;
    pyCache = { key, aspect: data.aspect, points: data.points };
    return pyCache;
  } catch (err) {
    if (err.name === 'AbortError') return 'aborted';
    return null;
  }
}

// ---------- modes & show sequence ----------
function applyFormation(m, swirl) {
  mode = m;
  t0 = performance.now();
  document.querySelectorAll('[data-m]').forEach(b => b.classList.toggle('on', b.dataset.m === m && !showRunning));
  $('btn-show').classList.toggle('on', showRunning);

  if (m === 'text') {
    assign(buildTextPoints($('txt').value || 'DRONE SHOW', 0, W * 0.90, H * 0.46, N, 1.75), swirl);
  } else if (m === 'image') {
    if (!photo) {
      assign(buildPhotoAndNamePoints(), swirl);
      return;
    }
    const { namePts, photoBudget } = getNameAndPhotoBudget();
    const key = currentPhotoCacheKey(photoBudget);
    if (pyCache?.key === key) {
      assign(scaleServerPhotoPoints(pyCache, namePts), swirl);
      return;
    }
    if (location.protocol !== 'file:' && photoFile) {
      fetchPythonPhotoPoints(photoBudget).then(res => {
        if (res === 'aborted' || mode !== 'image') return;
        if (res) {
          assign(scaleServerPhotoPoints(res, getNameAndPhotoBudget().namePts), swirl);
        } else {
          assign(buildPhotoAndNamePoints(), swirl);
        }
      });
    } else {
      assign(buildPhotoAndNamePoints(), swirl);
    }
  }
}

function startShow() {
  showRunning = true;
  showStage = 0;
  stageTime = performance.now();
  // Ensure drones start spread wide when replaying show
  drones.forEach(d => {
    d.wait = rnd(0, 0.65);
  });
  applyFormation('sphere', true);
}

// ---------- render loop ----------
function frame(now) {
  const dtSec = Math.min(0.05, (now - last) / 1000);
  last = now;
  const step = dtSec * 60;

  if (showRunning) {
    const elapsed = now - stageTime;
    if (showStage === 0 && elapsed > 4400) {
      // Stage 1: spread wide apart across the night sky
      showStage = 1;
      stageTime = now;
      mode = 'disperse';
      disperseField();
    } else if (showStage === 1 && elapsed > 1450) {
      // Stage 2: slowly converge from wide apart to build Portrait + Name
      showStage = 2;
      stageTime = now;
      applyFormation(photo ? 'image' : 'text', true);
    }
  }

  if (mode === 'sphere') updateSphere(now - t0);

  g.drawImage(bg, 0, 0, W, H);

  g.fillStyle = '#dce8ff';
  for (let i = 0; i < stars.length; i++) {
    const s = stars[i];
    g.globalAlpha = s.base * (0.7 + 0.3 * Math.sin(now * s.spd + s.p));
    g.fillRect(s.x, s.y, s.r, s.r);
  }
  g.globalAlpha = 1;

  g.globalCompositeOperation = 'lighter';
  if ($('fw').checked && now > nextFw) {
    spawnFirework();
    nextFw = now + rnd(2400, 4600);
  }
  for (let i = fireworks.length - 1; i >= 0; i--) {
    const f = fireworks[i];
    f.x += f.vx * step;
    f.y += f.vy * step;
    f.vy += 0.022 * step;
    f.vx *= Math.pow(0.985, step);
    f.life -= 0.014 * step;
    if (f.life <= 0) { fireworks.splice(i, 1); continue; }
    g.fillStyle = `hsla(${f.hue}, 90%, 66%, ${(f.life * 0.45).toFixed(3)})`;
    g.beginPath();
    g.arc(f.x, f.y, 1.4, 0, 6.283);
    g.fill();
  }

  const isPhone = W <= 640;
  const fov = Math.max(680, Math.min(W, H) * 1.18);
  const cx = W * 0.5, cy = (isPhone && W < H) ? H * 0.36 : H * 0.43;
  const dotScale = isPhone ? clamp(Math.min(W, H) / 680, 0.68, 1.0) : 1.0;
  const steer = 1 - Math.pow(0.925, step);
  const cLerp = 1 - Math.pow(0.93, step);
  const baseCruise = mode === 'sphere' ? 4.8 : mode === 'disperse' ? 5.6 : 4.2;

  for (let i = 0; i < N; i++) {
    const d = drones[i];

    if (d.wait > 0) d.wait = Math.max(0, d.wait - dtSec);
    const ready = d.wait > 0 ? 0.14 : 1.0;

    const dx = d.tx - d.x, dy = d.ty - d.y, dz = d.tz - d.z;
    const dist = Math.hypot(dx, dy, dz);
    const maxSpd = baseCruise * d.spdMul * ready;
    const speedCap = Math.min(maxSpd, dist * 0.042);
    const invD = dist > 0.001 ? speedCap / dist : 0;

    d.vx += (dx * invD - d.vx) * steer;
    d.vy += (dy * invD - d.vy) * steer;
    d.vz += (dz * invD - d.vz) * steer;

    d.x += d.vx * step;
    d.y += d.vy * step;
    d.z += d.vz * step;

    // Dimmer warm navigation beacon while flying wide apart; blooms as drone arrives
    const arrive = mode === 'disperse' ? 1.0 : (dist < 14 ? 1.0 : clamp(1.0 - (dist - 14) / 150, 0.34, 1.0));
    const targetA = d.ta * arrive;

    d.r += (d.tr - d.r) * cLerp;
    d.g += (d.tg - d.g) * cLerp;
    d.b += (d.tb - d.b) * cLerp;
    d.a += (targetA - d.a) * cLerp;
    d.sz += (d.tsz - d.sz) * cLerp;

    if (d.a < 0.02) continue;

    // Gentle correlated night-breeze hover sway
    const hx = Math.sin(now * 0.00075 + d.y * 0.006 + d.phase * 0.35) * 0.7;
    const hy = Math.cos(now * 0.00095 + d.x * 0.005 + d.phase * 0.45) * 0.5;
    const pz = Math.max(-fov * 0.65, d.z);
    const pScale = fov / (fov + pz);
    const sx = cx + (d.x + hx) * pScale;
    const sy = cy + (d.y + hy) * pScale;

    if (sx < -20 || sx > W + 20 || sy < -20 || sy > H + 20) continue;

    const alpha = d.a * clamp(pScale * 0.96, 0.34, 1.05);
    const rad = Math.max(isPhone ? 0.6 : 0.65, d.sz * pScale * dotScale);
    const R = d.r | 0, G = d.g | 0, B = d.b | 0;
    const spd = Math.hypot(d.vx, d.vy, d.vz);

    // Subtle motion streak only during brisk wide-sky transit
    if (spd > 1.8) {
      const tLen = Math.min(11, spd * 1.6) * pScale;
      const invS = 1 / spd;
      const tx = sx - d.vx * invS * tLen;
      const ty = sy - d.vy * invS * tLen;
      g.strokeStyle = `rgba(255,${Math.max(125, (G * 0.78 - spd * 4) | 0)},${Math.max(70, (B * 0.45) | 0)},${(alpha * 0.38).toFixed(3)})`;
      g.lineWidth = Math.max(1.0, rad * 1.3);
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(tx, ty);
      g.lineTo(sx, sy);
      g.stroke();
    }

    // Crisp hex-grid glow + sharp warm core
    g.fillStyle = `rgba(${R},${(G * 0.85) | 0},${(B * 0.7) | 0},${(alpha * 0.13).toFixed(3)})`;
    g.beginPath();
    g.arc(sx, sy, rad * 2.2, 0, 6.283);
    g.fill();

    const cR = Math.min(255, (R + (255 - R) * 0.25) | 0);
    const cG = Math.min(255, (G + (255 - G) * 0.18) | 0);
    const cB = Math.min(255, (B + (255 - B) * 0.14) | 0);
    g.fillStyle = `rgba(${cR},${cG},${cB},${(alpha * 0.96).toFixed(3)})`;
    g.beginPath();
    g.arc(sx, sy, rad, 0, 6.283);
    g.fill();
  }
  g.globalCompositeOperation = 'source-over';

  requestAnimationFrame(frame);
}

// ---------- UI & upload ----------
function loadPhotoFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/') && !/\.(jpe?g|png|webp)$/i.test(file.name)) return;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = URL.createObjectURL(file);
  photoFile = file;
  photoSeq++;
  pyCache = null;

  const im = new Image();
  im.onerror = () => {
    URL.revokeObjectURL(photoUrl);
    photoUrl = null;
    photoFile = null;
  };
  im.onload = () => {
    photo = im;
    // Warm up Python backend processing while Sphere intro plays
    fetchPythonPhotoPoints(getNameAndPhotoBudget().photoBudget);
    startShow();
  };
  im.src = photoUrl;
}

$('btn-show').onclick = startShow;

document.querySelectorAll('[data-m]').forEach(b => {
  b.onclick = () => {
    showRunning = false;
    applyFormation(b.dataset.m, true);
  };
});

$('txt').oninput = () => {
  showRunning = false;
  applyFormation(photo ? 'image' : 'text', false);
};

$('style').onchange = $('thr').oninput = $('rm-bg').onchange = $('oval-crop').onchange = $('invert').onchange = () => {
  if (mode === 'image') applyFormation('image', false);
};

$('count').oninput = () => { $('count-val').textContent = $('count').value; };
$('count').onchange = () => {
  N = +$('count').value;
  $('count-val').textContent = N;
  makeDrones();
  applyFormation(mode, false);
};

$('file').onchange = e => {
  loadPhotoFile(e.target.files[0]);
  e.target.value = '';
};

document.querySelector('label.btn').onkeydown = e => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    $('file').click();
  }
};

function toggleUI() {
  const hidden = $('panel').classList.toggle('hidden');
  $('btn-ui').textContent = hidden ? 'Show UI' : 'Hide UI';
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.();
  } else {
    document.exitFullscreen?.();
  }
}

$('btn-ui').onclick = toggleUI;
$('btn-fs').onclick = toggleFullscreen;
if (!document.fullscreenEnabled && !document.documentElement.requestFullscreen) {
  $('btn-fs').style.display = 'none';
}
$('btn-opts').onclick = () => {
  const open = $('panel').classList.toggle('opts-open');
  $('btn-opts').classList.toggle('on', open);
  $('btn-opts').setAttribute('aria-expanded', String(open));
};
addEventListener('fullscreenchange', () => {
  $('btn-fs').textContent = document.fullscreenElement ? 'Exit Full' : 'Fullscreen';
});

addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'h' || e.key === 'H') toggleUI();
  if (e.key === 'f' || e.key === 'F') toggleFullscreen();
});

let idleTimer = null;
function wakeControls() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add('idle'), 2600);
}
addEventListener('mousemove', wakeControls);
addEventListener('pointerdown', wakeControls, { passive: true });

let dragDepth = 0;
addEventListener('dragenter', e => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    dragDepth++;
    $('drop').classList.add('active');
  }
});
addEventListener('dragover', e => {
  if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
});
addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop').classList.remove('active');
});
addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').classList.remove('active');
  loadPhotoFile(e.dataTransfer?.files?.[0]);
});

addEventListener('resize', resize);
makeDrones();
resize();
startShow();
requestAnimationFrame(frame);
