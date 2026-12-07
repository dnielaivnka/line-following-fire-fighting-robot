// ============================================================================
// FIRE DETECTOR v5 — COMPUTER VISION FISIKA API (TANPA ML, 60 FPS OFFLINE)
//
//   1. Zona Pantau (ROI)          : hanya area target yang dianalisis
//   2. Kalibrasi Latar            : pantulan lampu / benda oranye statis diabaikan
//   3. Dual-Color RGB + YCbCr     : rumus ilmiah Celik & Demirel (Y>Cb, Cr>Cb,
//                                   Cr-Cb >= threshold) -> jauh lebih akurat
//                                   menolak kulit, tembok hangat, & lampu LED
//   4. Inti Panas + Warm Halo Ring: mendukung lilin overexposed (putih terang)
//                                   dengan verifikasi ring hangat di tepi blob
//   5. Fisika Dinamika Temporal   : gabungan Border Flicker + Upper-Tip Sway
//                                   (goyangan ujung atas api) + Area Breathing
//                                   (fluktuasi luas nyala) -> skor keyakinan 0-100%
//   6. Pemilih Kamera (DeviceId)  : mendukung Webcam Laptop / USB / DroidCam
//
// Kelas FlameAnalyzer murni logika (tanpa DOM) sehingga bisa diuji di Node.
// ============================================================================

class FlameAnalyzer {
  constructor(w, h, params) {
    this.w = w;
    this.h = h;
    this.params = params; // referensi live dari UI

    const n = w * h;
    this.mask = new Uint8Array(n);     // 0=kosong, 1=badan api, 2=inti panas, 3=putih overexposed
    this.visited = new Uint8Array(n);
    this.stack = new Int32Array(n);
    this.yCur = new Uint8Array(n);     // luminansi Y frame sekarang
    this.yPrev = new Uint8Array(n);    // luminansi Y frame sebelumnya
    this.cbCur = new Uint8Array(n);    // krominansi Cb (0..255) untuk cek warm-halo ring
    this.crCur = new Uint8Array(n);    // krominansi Cr (0..255) untuk cek warm-halo ring
    this.hasPrev = false;
    this.hist = new Int32Array(256);   // histogram |selisih Y| seluruh frame
    this.noiseMed = 0;                 // estimasi noise kamera adaptif (level 0..255)

    this.baseline = null;              // Uint8Array piksel latar yang diabaikan
    this.calib = null;                 // state kalibrasi latar
    this.roi = null;                   // {x0,y0,x1,y1} ternormalisasi 0..1
    this.rb = { x0: 0, y0: 0, x1: w - 1, y1: h - 1 };

    this.tracks = [];                  // pelacak temporal antar-frame
    this.nextTrackId = 1;
  }

  setRoi(roi) {
    this.roi = roi ? { ...roi } : null;
  }

  clearBaseline() {
    this.baseline = null;
  }

  hasBaseline() {
    return !!this.baseline;
  }

  // ---- Klasifikasi piksel: Dual-Space RGB/HSV + YCbCr (Celik & Demirel) ----
  _classify(data, useRoi, useBaseline) {
    const { w, h, mask, yCur, cbCur, crCur } = this;
    const p = this.params;
    const base = useBaseline ? this.baseline : null;

    let rx0 = 0, ry0 = 0, rx1 = w - 1, ry1 = h - 1;
    if (useRoi && this.roi) {
      rx0 = Math.max(0, Math.floor(this.roi.x0 * w));
      ry0 = Math.max(0, Math.floor(this.roi.y0 * h));
      rx1 = Math.min(w - 1, Math.ceil(this.roi.x1 * w) - 1);
      ry1 = Math.min(h - 1, Math.ceil(this.roi.y1 * h) - 1);
    }
    this.rb = { x0: rx0, y0: ry0, x1: rx1, y1: ry1 };

    const rMin = Math.round((p.minBrightness ?? 65) * 2.55);
    const minSat = p.minSaturation ?? 30;
    const minRB = p.minRedBlueDiff ?? 42;
    const hueK = Math.min(1, (p.hueMax ?? 58) / 60);
    const useYCbCr = p.useYCbCr !== false;
    const ycbcrDiffMin = p.ycbcrDiffMin ?? 20;
    const cR = p.coreMinR ?? 240;
    const cG = p.coreMinG ?? 205;
    const cW = p.coreMinWarm ?? 16;
    // Piksel putih super-terang (mask=3) SELALU dicatat untuk menyambung pusat inti overexposed
    // di dalam halo kuning-oranye, TAPI benda putih polos tanpa halo kuning-oranye akan DITOLAK!
    const wMin = p.whiteMin ?? 244;

    mask.fill(0);
    let flameTotal = 0, coreTotal = 0;
    const hist = this.hist;
    const yPrev = this.yPrev;
    const useHist = this.hasPrev && useRoi;
    if (useHist) hist.fill(0);

    for (let y = 0; y < h; y++) {
      const rowIn = y >= ry0 && y <= ry1;
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        const idx = rowOff + x;
        const i = idx << 2;
        const r = data[i], g = data[i + 1], b = data[i + 2];

        // Konversi cepat BT.601 YCbCr (integer shift)
        const yv = (r * 77 + g * 150 + b * 29) >> 8;
        const cb = 128 + ((-43 * r - 85 * g + 128 * b) >> 8);
        const cr = 128 + ((128 * r - 107 * g - 21 * b) >> 8);
        yCur[idx] = yv;
        cbCur[idx] = cb < 0 ? 0 : cb > 255 ? 255 : cb;
        crCur[idx] = cr < 0 ? 0 : cr > 255 ? 255 : cr;

        if (useHist) {
          const dd = yv - yPrev[idx];
          hist[dd < 0 ? -dd : dd]++;
        }

        if (!rowIn || x < rx0 || x > rx1) continue;
        if (base && base[idx]) continue;

        const rb = r - b;
        const ycbcrOk = !useYCbCr || (yv > cb && cr > cb && (cr - cb) >= ycbcrDiffMin);

        if (r >= rMin && r >= g && g >= b && rb >= minRB &&
            rb * 100 >= minSat * r && (g - b) <= hueK * rb && ycbcrOk) {
          mask[idx] = 1;
          flameTotal++;
        } else if (r >= cR && g >= cG && rb >= cW && (!useYCbCr || (cr - cb) >= 12)) {
          mask[idx] = 2;
          coreTotal++;
        } else if (r >= wMin && g >= wMin && b >= wMin) {
          mask[idx] = 3; // Putih terang (kandidat api overexposed)
        }
      }
    }

    if (useHist) {
      const half = (w * h) >> 1;
      let acc = 0, m = 0;
      for (; m < 256; m++) { acc += hist[m]; if (acc >= half) break; }
      this.noiseMed = m;
    }
    return { flameTotal, coreTotal };
  }

  // ---- Cek ring hangat (warm halo) 2-3 px di sekitar blob putih ------------
  // Lilin overexposed selalu punya pinggiran hangat (Cr > Cb + 8) tepat di luar
  // inti putihnya, sedangkan lampu LED putih dingin pinggirannya netral/kebiruan.
  _warmRingRatio(blob) {
    const { w, h, mask, cbCur, crCur } = this;
    const pad = 3;
    const x0 = Math.max(0, blob.x0 - pad), x1 = Math.min(w - 1, blob.x1 + pad);
    const y0 = Math.max(0, blob.y0 - pad), y1 = Math.min(h - 1, blob.y1 + pad);
    let warm = 0, border = 0;
    for (let y = y0; y <= y1; y++) {
      const off = y * w;
      for (let x = x0; x <= x1; x++) {
        const idx = off + x;
        if (mask[idx] !== 0) continue; // hanya periksa cincin piksel di luar blob
        // Cek apakah bertetangga dekat dengan blob
        const nearX = x >= blob.x0 - 2 && x <= blob.x1 + 2;
        const nearY = y >= blob.y0 - 2 && y <= blob.y1 + 2;
        if (!nearX || !nearY) continue;
        border++;
        if ((crCur[idx] - cbCur[idx]) >= 10) warm++;
      }
    }
    return border > 0 ? warm / border : 0;
  }

  // ---- Komponen terhubung (8-arah) + centroid atas untuk Upper-Tip Sway ----
  _findBlobs(minArea) {
    const { w, mask, visited, stack, crCur, cbCur } = this;
    const { x0, y0, x1, y1 } = this.rb;
    visited.fill(0);
    const blobs = [];

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const start = y * w + x;
        if (!mask[start] || visited[start]) continue;

        let sp = 0;
        stack[sp++] = start;
        visited[start] = 1;

        let area = 0, flame = 0, core = 0, white = 0;
        let bx0 = x, bx1 = x, by0 = y, by1 = y;
        let sumX = 0, sumY = 0, sumCrCb = 0;
        // Simpan koordinat y minimum & x rata-rata untuk piksel tertinggi (ujung api)
        let tipSumX = 0, tipCnt = 0;

        while (sp > 0) {
          const pIdx = stack[--sp];
          const py = (pIdx / w) | 0;
          const px = pIdx - py * w;
          area++;
          sumX += px;
          sumY += py;
          sumCrCb += (crCur[pIdx] - cbCur[pIdx]);

          const mv = mask[pIdx];
          if (mv === 1) flame++; else if (mv === 2) core++; else white++;
          if (px < bx0) bx0 = px;
          if (px > bx1) bx1 = px;
          if (py < by0) {
            by0 = py;
            tipSumX = px;
            tipCnt = 1;
          } else if (py <= by0 + 2) {
            tipSumX += px;
            tipCnt++;
          }
          if (py > by1) by1 = py;

          for (let dy = -1; dy <= 1; dy++) {
            const ny = py + dy;
            if (ny < y0 || ny > y1) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = px + dx;
              if (nx < x0 || nx > x1) continue;
              const nIdx = ny * w + nx;
              if (mask[nIdx] && !visited[nIdx]) {
                visited[nIdx] = 1;
                stack[sp++] = nIdx;
              }
            }
          }
        }

        if (area >= minArea) {
          blobs.push({
            area, flame, core, white,
            x0: bx0, y0: by0, x1: bx1, y1: by1,
            cx: sumX / area,
            cy: sumY / area,
            tipX: tipCnt > 0 ? tipSumX / tipCnt : (bx0 + bx1) / 2,
            tipY: by0,
            meanCrCb: sumCrCb / area
          });
        }
      }
    }
    blobs.sort((a, b) => b.area - a.area);
    return blobs.slice(0, 8);
  }

  // ---- Border Flicker adaptif terhadap noise kamera ------------------------
  _flickerOf(blob) {
    if (!this.hasPrev) return 0;
    const { w, h, yCur, yPrev } = this;
    const pad = 3;
    const x0 = Math.max(0, blob.x0 - pad), x1 = Math.min(w - 1, blob.x1 + pad);
    const y0 = Math.max(0, blob.y0 - pad), y1 = Math.min(h - 1, blob.y1 + pad);
    const T = Math.max(this.params.flickerDeltaMin ?? 8, 4 * this.noiseMed + 4);
    let hit = 0, n = 0;
    for (let y = y0; y <= y1; y++) {
      const off = y * w;
      for (let x = x0; x <= x1; x++) {
        const d = yCur[off + x] - yPrev[off + x];
        if ((d < 0 ? -d : d) >= T) hit++;
        n++;
      }
    }
    return n ? (hit / n) * 100 : 0;
  }

  // ---- Pelacakan temporal: Flicker + Upper-Tip Sway + Area Breathing -------
  _matchTrack(blob) {
    const cx = blob.cx;
    const cy = blob.cy;
    const tol = Math.max(blob.x1 - blob.x0, blob.y1 - blob.y0) + 8;
    let best = null, bestD = Infinity;
    for (const t of this.tracks) {
      if (t.seen) continue;
      const d = Math.hypot(t.cx - cx, t.cy - cy);
      if (d < tol && d < bestD) { best = t; bestD = d; }
    }

    const f = this._flickerOf(blob);
    if (best) {
      const tipStep = Math.hypot(blob.tipX - best.prevTipX, blob.tipY - best.prevTipY);
      const areaStepPct = best.prevArea > 0
        ? (Math.abs(blob.area - best.prevArea) / best.prevArea) * 100
        : 0;

      best.cx = cx; best.cy = cy;
      best.prevTipX = blob.tipX;
      best.prevTipY = blob.tipY;
      best.prevArea = blob.area;
      best.age++;
      best.missed = 0;

      if (best.age === 2) {
        best.flk = f;
        best.tipSway = tipStep;
        best.areaVar = areaStepPct;
      } else if (best.age > 2) {
        best.flk = best.flk * 0.78 + f * 0.22;
        best.tipSway = best.tipSway * 0.78 + tipStep * 0.22;
        best.areaVar = best.areaVar * 0.78 + areaStepPct * 0.22;
      }
      best.seen = true;
      return best;
    }

    const t = {
      id: this.nextTrackId++,
      cx, cy,
      prevTipX: blob.tipX,
      prevTipY: blob.tipY,
      prevArea: blob.area,
      age: 1,
      flk: 0,
      tipSway: 0,
      areaVar: 0,
      missed: 0,
      seen: true
    };
    this.tracks.push(t);
    return t;
  }

  // ---- Hitung skor keyakinan (0..100%) berdasarkan 4 pilar fisika api ------
  _computeConfidence(b, track, hasHalo, warmRing) {
    const p = this.params;
    let score = 0;

    // 1. Pilar Warna & YCbCr (maks 30 poin)
    if (hasHalo) {
      const ycbcrBonus = Math.min(1, Math.max(0, (b.meanCrCb - 15) / 45));
      score += 18 + ycbcrBonus * 12;
    } else if (b.whiteMode) {
      // Api putih overexposed mendapat poin warna dari cincin halo hangat di luarnya
      score += 10 + Math.min(1, warmRing / 0.25) * 16;
    }

    // 2. Pilar Inti Panas (maks 20 poin)
    const lit = b.core + b.white;
    if (lit >= (p.minCorePixels ?? 3)) {
      score += 14 + Math.min(6, (lit / Math.max(1, b.area)) * 18);
    }

    // 3. Pilar Bentuk Tegak / Teardrop (maks 15 poin)
    const bw = b.x1 - b.x0 + 1;
    const bh = b.y1 - b.y0 + 1;
    const asp = bh / bw;
    if (asp >= 1.1 && asp <= 4.5) score += 15;
    else if (asp >= 0.75) score += 10;
    else score += 4;

    // 4. Pilar Dinamika Temporal: Flicker + Upper-Tip Sway + Area Breathing (maks 35 poin)
    const flkTarget = Math.max(0.4, p.flickerMinPct ?? 0.9);
    const flkScore = Math.min(20, (track.flk / flkTarget) * 14);
    const swayScore = Math.min(8, track.tipSway * 5.0);
    const breathScore = Math.min(7, track.areaVar * 1.4);
    score += flkScore + swayScore + breathScore;

    return Math.round(Math.min(100, Math.max(0, score)));
  }

  // ---- Analisis satu frame -------------------------------------------------
  analyze(data) {
    const p = this.params;
    const { w, h } = this;
    const total = w * h;

    this._classify(data, true, true);
    for (const t of this.tracks) t.seen = false;

    const result = {
      detectedNow: false,
      reason: "AMAN",
      firePixels: 0,
      corePixels: 0,
      areaPct: 0,
      flicker: 0,
      tipSway: 0,
      areaVar: 0,
      confidence: 0,
      box: null,
      boxOk: false
    };

    const minArea = Math.max(4, p.minFirePixels ?? 30);
    const blobs = this._findBlobs(minArea);

    let bestOk = null;
    let bestShapeOk = null;
    let worst = null;

    for (const b of blobs) {
      const areaPct = (b.area / total) * 100;
      b.areaPct = areaPct;
      let reject = null;
      const bw = b.x1 - b.x0 + 1;
      const bh = b.y1 - b.y0 + 1;

      const lit = b.core + b.white;
      const haloRatio = b.flame / b.area;
      const minHalo = p.minHaloRatio ?? 0.10;
      // Wajib punya badan api kuning-oranye nyata (>= 10% luas & >= 5 px)
      const hasHalo = b.flame >= 5 && haloRatio >= minHalo;
      // Cek benda putih polos: mayoritas putih (mask=3) dengan nyaris nol halo kuning-oranye
      const isPureWhiteObj = !hasHalo && (b.white / b.area >= 0.45);
      // Mode putih murni hanya aktif jika user secara eksplisit mengaktifkan allowWhiteFlame
      b.whiteMode = isPureWhiteObj && p.allowWhiteFlame === true;
      const warmRing = (hasHalo || b.whiteMode) ? this._warmRingRatio(b) : 0;
      const minAsp = p.minAspect ?? 0.65;

      if (areaPct > (p.maxAreaPercent ?? 15)) {
        reject = "DITOLAK (CAHAYA TERLALU LUAS)";
      } else if (isPureWhiteObj && !b.whiteMode) {
        reject = "DITOLAK (CAHAYA PUTIH)";
      } else if (p.requireHotCore && lit < (p.minCorePixels ?? 3)) {
        reject = "DITOLAK (TIDAK ADA INTI API)";
      } else if (!hasHalo && !b.whiteMode) {
        reject = "DITOLAK (BENTUK BUKAN API)";
      } else if (b.whiteMode && p.requireWarmRing !== false && warmRing < 0.15) {
        reject = "DITOLAK (CAHAYA PUTIH)";
      } else if (bh / bw < minAsp) {
        reject = "DITOLAK (BENTUK BUKAN API)";
      }

      if (reject) {
        if (!worst) { worst = b; worst.reason = reject; }
        continue;
      }

      const track = this._matchTrack(b);
      b.flicker = track.flk;
      b.tipSway = track.tipSway;
      b.areaVar = track.areaVar;
      b.warm = track.age >= (p.flickerWarmFrames ?? 5);
      b.confidence = this._computeConfidence(b, track, hasHalo, warmRing);

      // Dinamika temporal gabungan: lulus jika border flicker cukup ATAU
      // (pada api kuning-oranye asli seperti korek gas halus) ujung api bergoyang / luasnya bernapas
      const flkMin = p.flickerMinPct ?? 0.4;
      const flickerHit = track.flk >= flkMin;
      const laminarFlameDance = hasHalo && (track.tipSway >= 0.42 || track.areaVar >= 1.5);
      const dynamicsOk = flickerHit || laminarFlameDance;

      const needFlicker = p.requireFlicker || b.whiteMode;
      const temporalPass = !needFlicker || (b.warm && (b.whiteMode ? flickerHit : dynamicsOk));
      const confPass = b.confidence >= (p.minConfidence ?? 52);

      b.flickerOk = temporalPass && confPass;

      if (b.flickerOk) {
        if (!bestOk || b.confidence > bestOk.confidence) bestOk = b;
      } else if (!bestShapeOk || b.confidence > bestShapeOk.confidence) {
        bestShapeOk = b;
        bestShapeOk.pendingReason = !b.warm
          ? "MENGUKUR KEDIPAN..."
          : !temporalPass
            ? "DITOLAK (TIDAK BERKEDIP)"
            : `SKOR RENDAH (${b.confidence}%)`;
      }
    }

    this.tracks = this.tracks.filter((t) => {
      if (!t.seen) t.missed++;
      return t.missed <= 8;
    });

    if (bestOk) {
      result.detectedNow = true;
      result.reason = `API TERDETEKSI (${bestOk.confidence}%)`;
      result.boxOk = true;
      this._fill(result, bestOk);
    } else if (bestShapeOk) {
      result.reason = bestShapeOk.pendingReason || "MENGUKUR KEDIPAN...";
      this._fill(result, bestShapeOk);
    } else if (worst) {
      result.reason = worst.reason;
      this._fill(result, worst);
    }

    const tmp = this.yPrev;
    this.yPrev = this.yCur;
    this.yCur = tmp;
    this.hasPrev = true;

    return result;
  }

  _fill(result, b) {
    result.firePixels = b.flame;
    result.corePixels = b.core;
    result.areaPct = Number((b.areaPct || 0).toFixed(2));
    result.flicker = Number((b.flicker || 0).toFixed(1));
    result.tipSway = Number((b.tipSway || 0).toFixed(2));
    result.areaVar = Number((b.areaVar || 0).toFixed(1));
    result.confidence = b.confidence || 0;
    result.box = { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
  }

  // ---- Kalibrasi latar -----------------------------------------------------
  startCalibration(frames) {
    this.calib = {
      left: frames,
      total: frames,
      hits: new Uint8Array(this.w * this.h)
    };
    this.baseline = null;
  }

  isCalibrating() {
    return !!this.calib;
  }

  calibrationProgress() {
    return this.calib ? 1 - this.calib.left / this.calib.total : 0;
  }

  feedCalibration(data) {
    const c = this.calib;
    if (!c) return null;
    this._classify(data, false, false);
    const { mask, w, h } = this;
    for (let i = 0; i < w * h; i++) if (mask[i]) c.hits[i] = 1;
    c.left--;
    if (c.left > 0) return null;

    const r = Math.max(0, Math.round(this.params.baselineDilatePx ?? 4));
    this.baseline = this._dilate(c.hits, r);
    let count = 0;
    for (let i = 0; i < this.baseline.length; i++) if (this.baseline[i]) count++;
    this.calib = null;
    this.tracks = [];
    return { excludedPx: count, excludedPct: Number(((count / (w * h)) * 100).toFixed(1)) };
  }

  _dilate(src, r) {
    const { w, h } = this;
    if (r <= 0) return Uint8Array.from(src);
    const tmp = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);

    const rowSum = new Int32Array(w + 1);
    for (let y = 0; y < h; y++) {
      const off = y * w;
      for (let x = 0; x < w; x++) rowSum[x + 1] = rowSum[x] + src[off + x];
      for (let x = 0; x < w; x++) {
        const a = Math.max(0, x - r);
        const b = Math.min(w, x + r + 1);
        tmp[off + x] = rowSum[b] - rowSum[a] > 0 ? 1 : 0;
      }
    }

    const colSum = new Int32Array(h + 1);
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) colSum[y + 1] = colSum[y] + tmp[y * w + x];
      for (let y = 0; y < h; y++) {
        const a = Math.max(0, y - r);
        const b = Math.min(h, y + r + 1);
        out[y * w + x] = colSum[b] - colSum[a] > 0 ? 1 : 0;
      }
    }
    return out;
  }

  resetTracking() {
    this.tracks = [];
    this.hasPrev = false;
  }
}

// ============================================================================
// FireDetector — multi-webcam / simulasi + canvas + mesin verifikasi waktu
// ============================================================================
class FireDetector {
  constructor(videoEl, canvasEl, callbacks) {
    this.video = videoEl;
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext("2d", { willReadFrequently: true });

    this.workCanvas = document.createElement("canvas");
    this.workCanvas.width = 320;
    this.workCanvas.height = 240;
    this.workCtx = this.workCanvas.getContext("2d", { willReadFrequently: true });

    this.cb = callbacks || {};
    this.stream = null;
    this.running = false;
    this.simFlameActive = false;
    this.simFlameLit = true;
    this.showMask = false;
    this.autoTriggerEnabled = true;
    this.selectedDeviceId = "";

    this.params = { ...window.APP_CONFIG.fireVision };
    this.analyzer = new FlameAnalyzer(320, 240, this.params);

    // Mode deteksi: "ml" (TensorFlow.js MobileNet + k-NN) atau "cv" (Fisika YCbCr)
    this.detectionMode = "ml";
    this.ml = (typeof window !== "undefined" && window.MlFireClassifier)
      ? new window.MlFireClassifier()
      : null;
    this.mlThreshold = 78;           // Ambang probabilitas API ML (%)
    this.mlRecordingClass = null;    // "safe" | "fire" | null
    this.lastMlSampleAt = 0;
    this.lastMlPredictAt = 0;
    this.lastMlRes = { trained: false, ready: false, fireProb: 0, safeProb: 0, label: "STANDBY" };

    this.accumulatedMs = 0;
    this.lastFireSeenAt = 0;
    this.lastFrameAt = 0;
    this.lastVideoTime = -1;
    this.triggerLocked = false;
    this.currentStage = 0;
    this.rafId = null;
  }

  setRoi(roi) { this.analyzer.setRoi(roi); }
  getRoi() { return this.analyzer.roi; }

  setDetectionMode(mode) {
    this.detectionMode = mode === "cv" ? "cv" : "ml";
    this.mlRecordingClass = null;
    this.resetVerification(false);
  }

  async loadMlModel(onProgress) {
    if (!this.ml) {
      if (onProgress) onProgress("error", "Modul ml_fire_classifier.js tidak tersedia.");
      return false;
    }
    return await this.ml.ensureLoaded(onProgress);
  }

  setMlRecording(cls) {
    if (!this.running || !this.ml || !this.ml.ready) {
      this.mlRecordingClass = null;
      return false;
    }
    if (cls === "safe" || cls === "fire") {
      this.mlRecordingClass = cls;
      this.lastMlSampleAt = 0; // langsung ambil sampel pertama
      this.resetVerification(false);
      return true;
    }
    if (this.mlRecordingClass) {
      this.mlRecordingClass = null;
      this.ml.saveToStorage();
    }
    return false;
  }

  clearMlDataset() {
    if (this.ml) this.ml.clearDataset();
    this.lastMlRes = { trained: false, ready: !!(this.ml && this.ml.ready), fireProb: 0, safeProb: 0, label: "UNTRAINED" };
    this.resetVerification(true);
  }

  getMlCounts() {
    return this.ml ? this.ml.getCounts() : { safe: 0, fire: 0 };
  }

  startCalibration() {
    if (!this.running) return false;
    this.analyzer.startCalibration(Math.max(5, this.params.baselineFrames));
    return true;
  }

  clearCalibration() { this.analyzer.clearBaseline(); }
  hasBaseline() { return this.analyzer.hasBaseline(); }

  // Daftar semua webcam yang terpasang (Webcam Laptop / USB / DroidCam)
  async listVideoDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === "videoinput");
  }

  async adjustExposure(dir) {
    const track = this.stream && this.stream.getVideoTracks()[0];
    if (!track || !track.getCapabilities) return "Nyalakan webcam dulu (simulasi tidak punya exposure).";
    const caps = track.getCapabilities();
    const set = track.getSettings ? track.getSettings() : {};
    try {
      if (caps.exposureCompensation) {
        const c = caps.exposureCompensation;
        const step = c.step || (c.max - c.min) / 10;
        const cur = set.exposureCompensation ?? 0;
        const next = Math.min(c.max, Math.max(c.min, cur + dir * step * 2));
        await track.applyConstraints({ advanced: [{ exposureCompensation: next }] });
        return `Exposure compensation: ${next.toFixed(2)} (rentang ${c.min}..${c.max})`;
      }
      if (caps.exposureTime) {
        const c = caps.exposureTime;
        const cur = set.exposureTime ?? (c.min + c.max) / 2;
        const next = Math.min(c.max, Math.max(c.min, cur * (dir < 0 ? 0.6 : 1.6)));
        await track.applyConstraints({ advanced: [{ exposureMode: "manual", exposureTime: next }] });
        return `Exposure time manual: ${Math.round(next)} (rentang ${c.min}..${c.max})`;
      }
    } catch (e) {
      return `Gagal mengatur exposure: ${e.message}`;
    }
    return "Webcam/browser ini tidak mengizinkan atur exposure dari web. Turunkan lewat aplikasi Camera/driver webcam, atau jauhkan kamera dari api.";
  }

  async startCamera(deviceId = "") {
    this.stop();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Browser tidak mendukung akses kamera (buka via http://127.0.0.1:8000 atau localhost).");
    }

    const chosenId = deviceId || this.selectedDeviceId;
    const videoConstraints = chosenId
      ? { deviceId: { exact: chosenId }, width: { ideal: 640 }, height: { ideal: 480 } }
      : { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "environment" };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
    } catch (_) {
      // Fallback jika deviceId lama sudah dicabut
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
    }

    const activeTrack = this.stream.getVideoTracks()[0];
    if (activeTrack && activeTrack.getSettings) {
      this.selectedDeviceId = activeTrack.getSettings().deviceId || chosenId;
    }

    this.video.srcObject = this.stream;
    await this.video.play();

    this._beginRun(false);
  }

  startSimulatedCamera() {
    this.stop();
    this._beginRun(true);
  }

  _beginRun(simulated) {
    this.canvas.width = 640;
    this.canvas.height = 480;
    this.running = true;
    this.simFlameActive = simulated;
    this.simFlameLit = true;
    this.lastVideoTime = -1;
    this.analyzer.clearBaseline();
    this.analyzer.resetTracking();
    this.lastFrameAt = performance.now();
    this._loop();
  }

  stop() {
    this.running = false;
    this.simFlameActive = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.video.srcObject = null;
    this.analyzer.calib = null;
    this.analyzer.resetTracking();
    this.resetVerification(false);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  resetVerification(unlockTrigger = true) {
    this.accumulatedMs = 0;
    this.lastFireSeenAt = 0;
    this.currentStage = 0;
    if (unlockTrigger) this.triggerLocked = false;
    this._emitUpdate({
      detectedNow: false,
      reason: "STANDBY",
      firePixels: 0,
      corePixels: 0,
      areaPct: 0,
      flicker: 0,
      tipSway: 0,
      areaVar: 0,
      confidence: 0,
      progressPct: 0,
      stage: 0,
      locked: this.triggerLocked,
      calibPct: 0,
      hasBaseline: this.analyzer.hasBaseline()
    });
  }

  // ---- Adegan simulasi (lampu putih + pantulan hangat + kotak oranye + lilin) ---
  _drawSimulatedScene(now) {
    const w = this.workCanvas.width;
    const h = this.workCanvas.height;
    const ctx = this.workCtx;

    ctx.fillStyle = "#3a4440";
    ctx.fillRect(0, 0, w, h);

    // 1) Lampu LED putih dingin di kiri atas
    const lampGrad = ctx.createRadialGradient(56, 48, 4, 56, 48, 34);
    lampGrad.addColorStop(0, "rgba(255, 255, 255, 1)");
    lampGrad.addColorStop(0.5, "rgba(236, 244, 255, 0.7)");
    lampGrad.addColorStop(1, "rgba(236, 244, 255, 0)");
    ctx.fillStyle = lampGrad;
    ctx.beginPath();
    ctx.arc(56, 48, 34, 0, Math.PI * 2);
    ctx.fill();

    // 2) Pantulan lampu hangat di kanan atas (statis)
    const warm = ctx.createRadialGradient(262, 52, 3, 262, 52, 26);
    warm.addColorStop(0, "rgba(255, 244, 205, 1)");
    warm.addColorStop(0.6, "rgba(255, 236, 190, 0.8)");
    warm.addColorStop(1, "rgba(255, 236, 190, 0)");
    ctx.fillStyle = warm;
    ctx.beginPath();
    ctx.arc(262, 52, 26, 0, Math.PI * 2);
    ctx.fill();

    // 3) Benda oranye statis
    ctx.fillStyle = "#EE7A1E";
    ctx.fillRect(34, 150, 42, 56);
    ctx.fillStyle = "#D9650F";
    ctx.fillRect(34, 150, 42, 8);

    // 4) Lilin berkedip dengan goyangan ujung atas & breathing area
    const cx = w * 0.58;
    const base = h * 0.86;
    ctx.fillStyle = "#e9e4d4";
    ctx.fillRect(cx - 9, base - 40, 18, 64);

    if (this.simFlameLit) {
      const flick = Math.sin(now * 0.021) * 3.2 + Math.cos(now * 0.047) * 2.2 + (Math.random() - 0.5) * 2.5;
      const sway = Math.sin(now * 0.015) * 2.8;
      const fx = cx + sway * 0.6;
      const fy = base - 56;
      const hh = 26 + flick;

      const outer = ctx.createRadialGradient(fx, fy, 2, fx, fy - 4, hh);
      outer.addColorStop(0, "rgba(255, 215, 60, 1)");
      outer.addColorStop(0.5, "rgba(255, 120, 15, 0.95)");
      outer.addColorStop(0.85, "rgba(225, 50, 8, 0.6)");
      outer.addColorStop(1, "rgba(225, 50, 8, 0)");
      ctx.fillStyle = outer;
      ctx.beginPath();
      ctx.ellipse(fx + sway * 0.5, fy - 8, 11 + flick * 0.25, hh * 0.95, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#FFF6D0";
      ctx.beginPath();
      ctx.ellipse(fx, fy + 2, 4.5, 8 + flick * 0.25, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  _analyzeFrame(now, dtMs) {
    const w = this.workCanvas.width;
    const h = this.workCanvas.height;

    if (this.simFlameActive) {
      this._drawSimulatedScene(now);
    } else if (this.video.readyState >= 2) {
      this.workCtx.drawImage(this.video, 0, 0, w, h);
    } else {
      return;
    }

    const an = this.analyzer;
    const p = this.params;

    let res;
    let mlModeActive = (this.detectionMode === "ml" && !!this.ml);

    if (mlModeActive) {
      // ---- MODE ML: TensorFlow.js MobileNet v2 + Weighted Cosine k-NN ----
      if (this.mlRecordingClass && this.ml.ready) {
        if (now - this.lastMlSampleAt >= 120) {
          this.lastMlSampleAt = now;
          this.ml.addSample(this.mlRecordingClass, this.workCanvas, an.roi);
          if (typeof this.cb.onMlCounts === "function") {
            this.cb.onMlCounts(this.ml.getCounts());
          }
        }
        const cnt = this.ml.getCounts();
        const tag = this.mlRecordingClass === "fire" ? `API (${cnt.fire})` : `BUKAN API (${cnt.safe})`;
        res = {
          detectedNow: false, reason: `MEREKAM: ${tag}`,
          firePixels: cnt.fire, corePixels: cnt.safe, areaPct: 0, flicker: 0,
          tipSway: 0, areaVar: 0, confidence: 0, box: null, boxOk: false,
          mlProb: 0, mlLabel: "RECORDING"
        };
      } else if (!this.ml.ready) {
        res = {
          detectedNow: false,
          reason: this.ml.loading ? "MEMUAT MOBILENET..." : "MODEL ML BELUM DIMUAT",
          firePixels: 0, corePixels: 0, areaPct: 0, flicker: 0,
          tipSway: 0, areaVar: 0, confidence: 0, box: null, boxOk: false,
          mlProb: 0, mlLabel: "LOADING"
        };
      } else if (!this.ml.isTrained()) {
        const cnt = this.ml.getCounts();
        res = {
          detectedNow: false,
          reason: `LATIH ML DULU (Aman:${cnt.safe} | Api:${cnt.fire})`,
          firePixels: cnt.fire, corePixels: cnt.safe, areaPct: 0, flicker: 0,
          tipSway: 0, areaVar: 0, confidence: 0, box: null, boxOk: false,
          mlProb: 0, mlLabel: "UNTRAINED"
        };
      } else {
        if (now - this.lastMlPredictAt >= 90) {
          this.lastMlPredictAt = now;
          this.lastMlRes = this.ml.predict(this.workCanvas, an.roi);
        }
        const mr = this.lastMlRes;
        const isFire = mr.fireProb >= this.mlThreshold;
        const boxRect = an.roi
          ? {
              x0: Math.floor(an.roi.x0 * w), y0: Math.floor(an.roi.y0 * h),
              x1: Math.ceil(an.roi.x1 * w) - 1, y1: Math.ceil(an.roi.y1 * h) - 1
            }
          : { x0: 8, y0: 8, x1: w - 9, y1: h - 9 };

        res = {
          detectedNow: isFire,
          reason: isFire ? `ML: API (${mr.fireProb}%)` : `ML: BUKAN API (${mr.safeProb}%)`,
          firePixels: this.ml.samples.fire.length,
          corePixels: this.ml.samples.safe.length,
          areaPct: 0,
          flicker: 0,
          tipSway: 0,
          areaVar: 0,
          confidence: mr.fireProb,
          box: isFire ? boxRect : null,
          boxOk: isFire,
          mlProb: mr.fireProb,
          mlLabel: isFire ? "API" : "BUKAN API"
        };
      }
    } else {
      // ---- MODE CV FISIKA (YCbCr + Inti Panas + Kedipan) ----
      const img = this.workCtx.getImageData(0, 0, w, h);
      const data = img.data;

      let calibInfo = null;
      if (an.isCalibrating()) {
        calibInfo = an.feedCalibration(data);
        if (calibInfo && typeof this.cb.onCalibrated === "function") {
          this.cb.onCalibrated(calibInfo);
        }
      }

      if (an.isCalibrating()) {
        res = {
          detectedNow: false, reason: "KALIBRASI LATAR...",
          firePixels: 0, corePixels: 0, areaPct: 0, flicker: 0,
          tipSway: 0, areaVar: 0, confidence: 0, box: null, boxOk: false
        };
      } else {
        res = an.analyze(data);
      }
    }

    const detectedNow = res.detectedNow;
    const targetMs = Math.max(500, p.verifyDurationSec * 1000);

    if (!this.triggerLocked) {
      if (detectedNow) {
        this.lastFireSeenAt = now;
        this.accumulatedMs = Math.min(targetMs, this.accumulatedMs + dtMs);
      } else if (now - this.lastFireSeenAt > p.flickerGraceMs) {
        this.accumulatedMs = Math.max(0, this.accumulatedMs - dtMs * 2.5);
      }
    }

    const progressPct = Math.min(100, (this.accumulatedMs / targetMs) * 100);
    const stages = p.verifyStages || 2;
    let stage = 0;
    if (progressPct >= 100) stage = stages;
    else if (progressPct >= 100 / stages) stage = 1;
    this.currentStage = stage;

    if (progressPct >= 100 && !this.triggerLocked) {
      this.triggerLocked = true;
      if (this.autoTriggerEnabled && typeof this.cb.onFireVerified === "function") {
        this.cb.onFireVerified({
          firePixels: res.firePixels,
          corePixels: res.corePixels,
          areaPct: res.areaPct,
          flicker: res.flicker,
          confidence: res.confidence
        });
      }
    }

    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const sx = cw / w;
    const sy = ch / h;

    if (!mlModeActive && this.showMask) {
      this._drawMask(w, h);
    } else {
      this.ctx.drawImage(this.workCanvas, 0, 0, cw, ch);
    }

    if (an.roi) {
      const r = an.roi;
      this.ctx.save();
      this.ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
      this.ctx.fillRect(0, 0, cw, r.y0 * ch);
      this.ctx.fillRect(0, r.y1 * ch, cw, ch - r.y1 * ch);
      this.ctx.fillRect(0, r.y0 * ch, r.x0 * cw, (r.y1 - r.y0) * ch);
      this.ctx.fillRect(r.x1 * cw, r.y0 * ch, cw - r.x1 * cw, (r.y1 - r.y0) * ch);
      this.ctx.setLineDash([8, 6]);
      this.ctx.lineWidth = 2;
      this.ctx.strokeStyle = "#7FD1A8";
      this.ctx.strokeRect(r.x0 * cw, r.y0 * ch, (r.x1 - r.x0) * cw, (r.y1 - r.y0) * ch);
      this.ctx.restore();
    }

    if (res.box) {
      const bx = res.box.x0 * sx;
      const by = res.box.y0 * sy;
      const bw = (res.box.x1 - res.box.x0 + 1) * sx;
      const bh = (res.box.y1 - res.box.y0 + 1) * sy;

      const col = this.triggerLocked ? "#7FD1A8" : res.boxOk ? "#FB923C" : "#FBBF24";
      this.ctx.lineWidth = 3;
      this.ctx.strokeStyle = col;
      this.ctx.strokeRect(bx, by, bw, bh);

      const label = this.triggerLocked
        ? `TERVERIFIKASI (${res.confidence}%) — MISI AKTIF`
        : res.boxOk
          ? `API ${res.confidence}% (${Math.round(progressPct)}% | T${Math.max(1, stage)}/${stages})`
          : res.reason;

      this.ctx.font = "bold 13px monospace";
      const tw = this.ctx.measureText(label).width + 14;
      this.ctx.fillStyle = "rgba(11, 18, 16, 0.85)";
      this.ctx.fillRect(bx, Math.max(0, by - 24), tw, 22);
      this.ctx.fillStyle = col;
      this.ctx.fillText(label, bx + 7, Math.max(15, by - 9));
    }

    if (mlModeActive && this.mlRecordingClass) {
      const cnt = this.ml.getCounts();
      const isFire = this.mlRecordingClass === "fire";
      this.ctx.fillStyle = isFire ? "rgba(234, 88, 12, 0.85)" : "rgba(21, 140, 97, 0.85)";
      this.ctx.fillRect(0, ch - 36, cw, 36);
      this.ctx.fillStyle = "#FFFFFF";
      this.ctx.font = "bold 14px monospace";
      this.ctx.fillText(
        isFire
          ? `MEREKAM CONTOH API... (${cnt.fire} sampel) — gerakkan korek/lilin pelan`
          : `MEREKAM BUKAN API... (${cnt.safe} sampel) — arahkan ke ruangan & benda putih`,
        12, ch - 13
      );
    } else if (mlModeActive && this.ml.ready && !this.ml.isTrained()) {
      this.ctx.fillStyle = "rgba(11, 18, 16, 0.82)";
      this.ctx.fillRect(0, ch - 36, cw, 36);
      this.ctx.fillStyle = "#FBBF24";
      this.ctx.font = "bold 13px monospace";
      this.ctx.fillText("Tahan tombol 'Latih BUKAN API' (3 dtk) lalu 'Latih API' (3 dtk) di kanan!", 12, ch - 13);
    } else if (an.isCalibrating()) {
      const pct = Math.round(an.calibrationProgress() * 100);
      this.ctx.fillStyle = "rgba(11, 18, 16, 0.78)";
      this.ctx.fillRect(0, ch - 34, cw, 34);
      this.ctx.fillStyle = "#7FD1A8";
      this.ctx.font = "bold 14px monospace";
      this.ctx.fillText(`KALIBRASI LATAR ${pct}% — jaga lilin tetap PADAM & kamera diam`, 12, ch - 12);
    }

    this._emitUpdate({
      mode: this.detectionMode,
      detectedNow,
      reason: res.reason,
      firePixels: res.firePixels,
      corePixels: res.corePixels,
      areaPct: res.areaPct,
      flicker: res.flicker,
      tipSway: res.tipSway,
      areaVar: res.areaVar,
      confidence: res.confidence,
      mlProb: res.mlProb || 0,
      progressPct: Number(progressPct.toFixed(1)),
      stage,
      locked: this.triggerLocked,
      calibPct: an.isCalibrating() ? Math.round(an.calibrationProgress() * 100) : 0,
      hasBaseline: an.hasBaseline()
    });
  }

  _drawMask(w, h) {
    const an = this.analyzer;
    const out = new Uint8ClampedArray(w * h * 4);
    const rb = an.rb;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const i = idx * 4;
        const inRoi = !an.roi || (x >= rb.x0 && x <= rb.x1 && y >= rb.y0 && y <= rb.y1);
        const m = an.mask[idx];
        if (m === 1) {
          out[i] = 251; out[i + 1] = 146; out[i + 2] = 60;
        } else if (m === 2) {
          out[i] = 255; out[i + 1] = 250; out[i + 2] = 180;
        } else if (m === 3) {
          out[i] = 235; out[i + 1] = 235; out[i + 2] = 255;
        } else if (an.baseline && an.baseline[idx]) {
          out[i] = 52; out[i + 1] = 84; out[i + 2] = 110;
        } else if (!inRoi) {
          out[i] = 4; out[i + 1] = 7; out[i + 2] = 6;
        } else {
          out[i] = 10; out[i + 1] = 16; out[i + 2] = 14;
        }
        out[i + 3] = 255;
      }
    }
    this.workCtx.putImageData(new ImageData(out, w, h), 0, 0);
    this.ctx.drawImage(this.workCanvas, 0, 0, this.canvas.width, this.canvas.height);
  }

  _emitUpdate(info) {
    if (typeof this.cb.onFrameStats === "function") {
      this.cb.onFrameStats(info);
    }
  }

  _loop() {
    if (!this.running) return;
    const now = performance.now();

    let analyze = true;
    if (this.simFlameActive) {
      analyze = now - this.lastFrameAt >= 32;
    } else {
      const t = this.video.currentTime;
      if (t === this.lastVideoTime) analyze = false;
      else this.lastVideoTime = t;
    }

    if (analyze) {
      const dt = Math.min(120, now - this.lastFrameAt);
      this.lastFrameAt = now;
      this._analyzeFrame(now, dt);
    }
    this.rafId = requestAnimationFrame(() => this._loop());
  }
}

if (typeof window !== "undefined") {
  window.FlameAnalyzer = FlameAnalyzer;
  window.FireDetector = FireDetector;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { FlameAnalyzer };
}
