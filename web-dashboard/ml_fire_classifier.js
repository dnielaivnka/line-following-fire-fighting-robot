// ============================================================================
// ML FIRE CLASSIFIER (v6) — Transfer Learning di Browser (MobileNet v2 + k-NN)
//
// Cara kerja:
//   - Memuat CNN MobileNet v2 (TensorFlow.js) untuk mengekstrak 1024 fitur visual.
//   - Melatih classifier Weighted Cosine k-NN langsung di browser (tanpa server):
//       Kelas 0 = "BUKAN API" (ruangan, rice cooker, benda putih, senter, orang)
//       Kelas 1 = "API"       (korek gas, lilin menyala berbagai sudut)
//   - Tersimpan otomatis di localStorage (tidak hilang saat browser di-refresh).
// ============================================================================

class MlFireClassifier {
  constructor() {
    this.model = null;
    this.loading = false;
    this.ready = false;
    this.loadError = null;

    // Dataset: array vektor ternormalisasi L2 (masing-masing Float32Array)
    this.samples = {
      safe: [],  // Kelas 0: BUKAN API
      fire: []   // Kelas 1: API
    };

    this.maxPerClass = 80;
    this.k = 7;
    this.emaProb = 0;

    // Canvas kecil khusus input MobileNet (224x224) agar cropping ROI cepat & bersih
    if (typeof document !== "undefined") {
      this.cropCanvas = document.createElement("canvas");
      this.cropCanvas.width = 224;
      this.cropCanvas.height = 224;
      this.cropCtx = this.cropCanvas.getContext("2d", { willReadFrequently: true });
    }

    this.loadFromStorage();
  }

  getCounts() {
    return {
      safe: this.samples.safe.length,
      fire: this.samples.fire.length
    };
  }

  isTrained() {
    return this.samples.safe.length >= 3 && this.samples.fire.length >= 3;
  }

  async ensureLoaded(onProgress) {
    if (this.ready && this.model) return true;
    if (this.loading) return false;

    if (typeof window === "undefined" || !window.tf || !window.mobilenet) {
      this.loadError = "Library TensorFlow.js / MobileNet belum termuat (cek koneksi internet).";
      if (onProgress) onProgress("error", this.loadError);
      return false;
    }

    this.loading = true;
    this.loadError = null;
    if (onProgress) onProgress("loading", "Memuat model CNN MobileNet v2 (~4 MB, sekali unduh lalu di-cache)...");

    try {
      await window.tf.ready();
      // MobileNet v2 alpha 0.50: sangat cepat (15-30 FPS di laptop) & akurat untuk Transfer Learning
      this.model = await window.mobilenet.load({ version: 2, alpha: 0.5 });

      // Warm-up 1 inferensi kosong agar prediksi pertama langsung instan
      if (this.cropCanvas) {
        const warm = this.model.infer(this.cropCanvas, true);
        warm.dispose();
      }

      this.ready = true;
      this.loading = false;
      if (onProgress) onProgress("ready", "Model ML MobileNet v2 siap!");
      return true;
    } catch (err) {
      this.loading = false;
      this.loadError = err && err.message ? err.message : String(err);
      if (onProgress) onProgress("error", `Gagal memuat MobileNet: ${this.loadError}`);
      return false;
    }
  }

  // Normalisasi L2 agar Cosine Similarity cukup dot product sederhana
  static normalizeVec(arr) {
    const n = arr.length;
    let sumSq = 0;
    for (let i = 0; i < n; i++) sumSq += arr[i] * arr[i];
    const inv = sumSq > 1e-12 ? 1 / Math.sqrt(sumSq) : 0;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = arr[i] * inv;
    return out;
  }

  static dot(a, b) {
    const n = Math.min(a.length, b.length);
    let s = 0;
    for (let i = 0; i < n; i++) s += a[i] * b[i];
    return s;
  }

  // Ekstrak vektor fitur 1024-dim dari sourceCanvas (dengan crop ROI jika ada)
  extractEmbedding(sourceCanvas, roi = null) {
    if (!this.ready || !this.model || !this.cropCtx) return null;

    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    let sx = 0, sy = 0, cw = sw, ch = sh;
    if (roi && roi.x1 > roi.x0 && roi.y1 > roi.y0) {
      sx = Math.floor(roi.x0 * sw);
      sy = Math.floor(roi.y0 * sh);
      cw = Math.max(16, Math.floor((roi.x1 - roi.x0) * sw));
      ch = Math.max(16, Math.floor((roi.y1 - roi.y0) * sh));
    }

    this.cropCtx.drawImage(sourceCanvas, sx, sy, cw, ch, 0, 0, 224, 224);

    let rawData = null;
    window.tf.tidy(() => {
      const emb = this.model.infer(this.cropCanvas, true);
      rawData = emb.dataSync();
    });

    if (!rawData) return null;
    return MlFireClassifier.normalizeVec(rawData);
  }

  // Tambahkan contoh latih (label: "safe" | "fire")
  addSample(label, sourceCanvas, roi = null) {
    if (label !== "safe" && label !== "fire") return false;
    const vec = this.extractEmbedding(sourceCanvas, roi);
    if (!vec) return false;
    return this.addVectorSample(label, vec);
  }

  addVectorSample(label, vec) {
    if (label !== "safe" && label !== "fire") return false;
    const norm = vec instanceof Float32Array ? vec : MlFireClassifier.normalizeVec(vec);
    const list = this.samples[label];
    list.push(norm);
    if (list.length > this.maxPerClass) list.shift();
    return true;
  }

  // Prediksi Weighted Cosine k-NN dari vektor fitur
  predictVector(vec) {
    if (!this.isTrained() || !vec) {
      return { trained: false, fireProb: 0, safeProb: 0, label: "UNTRAINED" };
    }

    const scored = [];
    for (let i = 0; i < this.samples.safe.length; i++) {
      scored.push({ cls: 0, sim: MlFireClassifier.dot(vec, this.samples.safe[i]) });
    }
    for (let i = 0; i < this.samples.fire.length; i++) {
      scored.push({ cls: 1, sim: MlFireClassifier.dot(vec, this.samples.fire[i]) });
    }

    scored.sort((a, b) => b.sim - a.sim);
    const topK = Math.min(this.k, scored.length);

    // Bobot eksponensial (softmax-like temperature) agar tetangga paling mirip dominan
    let wFire = 0, wSafe = 0;
    for (let i = 0; i < topK; i++) {
      const w = Math.exp(Math.max(0, scored[i].sim) * 10);
      if (scored[i].cls === 1) wFire += w;
      else wSafe += w;
    }

    const total = wFire + wSafe;
    const rawFireProb = total > 0 ? (wFire / total) * 100 : 0;
    // Smoothing ringan (EMA) agar tidak loncat-loncat antar frame
    this.emaProb = this.emaProb * 0.45 + rawFireProb * 0.55;
    const fireProb = Math.round(this.emaProb);

    return {
      trained: true,
      fireProb,
      safeProb: 100 - fireProb,
      rawFireProb: Math.round(rawFireProb),
      topSim: Number((scored[0] ? scored[0].sim : 0).toFixed(3)),
      label: fireProb >= 50 ? "API" : "BUKAN API"
    };
  }

  predict(sourceCanvas, roi = null) {
    if (!this.ready || !this.isTrained()) {
      return { trained: this.isTrained(), ready: this.ready, fireProb: 0, safeProb: 0, label: "STANDBY" };
    }
    const vec = this.extractEmbedding(sourceCanvas, roi);
    if (!vec) return { trained: true, ready: true, fireProb: 0, safeProb: 0, label: "STANDBY" };
    const res = this.predictVector(vec);
    res.ready = true;
    return res;
  }

  clearDataset() {
    this.samples.safe = [];
    this.samples.fire = [];
    this.emaProb = 0;
    try { localStorage.removeItem("lf_ml_fire_dataset_v1"); } catch (_) {}
  }

  // Simpan vektor dengan kuantisasi Int8 (-127..127) agar hemat ruang localStorage (~1 KB per sampel)
  saveToStorage() {
    try {
      const pack = (list) => list.map((v) => {
        const arr = new Array(v.length);
        for (let i = 0; i < v.length; i++) arr[i] = Math.round(Math.max(-1, Math.min(1, v[i])) * 127);
        return arr;
      });
      const payload = {
        v: 1,
        safe: pack(this.samples.safe),
        fire: pack(this.samples.fire)
      };
      localStorage.setItem("lf_ml_fire_dataset_v1", JSON.stringify(payload));
      return true;
    } catch (_) {
      return false;
    }
  }

  loadFromStorage() {
    try {
      const raw = localStorage.getItem("lf_ml_fire_dataset_v1");
      if (!raw) return false;
      const obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.safe) || !Array.isArray(obj.fire)) return false;
      const unpack = (list) => list.map((arr) => {
        const f = new Float32Array(arr.length);
        for (let i = 0; i < arr.length; i++) f[i] = arr[i] / 127;
        return MlFireClassifier.normalizeVec(f);
      });
      this.samples.safe = unpack(obj.safe);
      this.samples.fire = unpack(obj.fire);
      return this.isTrained();
    } catch (_) {
      return false;
    }
  }
}

if (typeof window !== "undefined") {
  window.MlFireClassifier = MlFireClassifier;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { MlFireClassifier };
}
