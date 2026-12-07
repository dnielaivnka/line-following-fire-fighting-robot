// ============================================================================
// KONFIGURASI TERPUSAT — LINE FOLLOWER & FIRE FIGHTING IoT STUDIO (v5)
// Sinkron 100% dengan ESP32-S2 Mini (Wi-Fi Always-ON, 5 Flame Digital, DT-Sense 8CH)
// ============================================================================

window.APP_CONFIG = {
  // 1. Koneksi HTTP Lokal ke ESP32-S2 (default Mobile Hotspot Windows: 192.168.137.100)
  esp: {
    defaultIp: "http://192.168.137.100",
    pollIntervalMs: 120
  },

  // 2. Konfigurasi MQTT over WebSocket (sinkron dengan firmware ESP32-S2)
  mqtt: {
    brokerUrl: "wss://broker.hivemq.com:8884/mqtt",
    topicPrefix: "lf_dariyan_robot",
    autoConnectOnStart: false
  },

  // 3. Sensor api digital (5 buah, 3.3V -> GPIO 12, 10, 9, 11, 13) — WiFi selalu ON
  flame: {
    labels: ["D1 Kiri Luar", "D2 Kiri", "D3 Tengah", "D4 Kanan", "D5 Kanan Luar"],
    // Firmware ESP32-S2 sudah menormalisasi: 1 = api terdeteksi, 0 = aman.
    // Jika terbalik, ubah lewat tombol Invert Sensor Api di tab Koneksi & Misi.
    invert: false
  },

  // 4. Batas & langkah (step) tombol -/+ untuk Tuning PID & Kecepatan
  limits: {
    kp:          { min: 0,  max: 100, step: 0.5,  default: 22.0 },
    ki:          { min: 0,  max: 10,  step: 0.01, default: 0.00 },
    kd:          { min: 0,  max: 100, step: 0.5,  default: 14.0 },
    baseSpeed:   { min: 40, max: 180, step: 5,    default: 110  },
    manualSpeed: { min: 40, max: 180, step: 5,    default: 120  }
  },

  // 5. Preset cepat PID
  presets: [
    {
      id: "stabil",
      name: "Stabil (Belokan Tajam)",
      desc: "Kecepatan rendah dengan redaman tinggi",
      kp: 18.0, ki: 0.00, kd: 20.0, baseSpeed: 85
    },
    {
      id: "normal",
      name: "Seimbang (Default)",
      desc: "Setelan standar lintasan umum",
      kp: 22.0, ki: 0.00, kd: 14.0, baseSpeed: 110
    },
    {
      id: "cepat",
      name: "Cepat (Trek Lurus)",
      desc: "Kecepatan tinggi, respon koreksi cepat",
      kp: 30.0, ki: 0.00, kd: 26.0, baseSpeed: 150
    }
  ],

  // 6. Parameter Deteksi Api Kamera v5.1 (Tuned khusus Korek Gas & Lilin, Anti-Benda Putih!)
  fireVision: {
    // --- Verifikasi waktu ---
    verifyDurationSec: 2.0,
    verifyStages: 2,
    flickerGraceMs: 450,

    // --- Dual-Space Warna (RGB + YCbCr ilmiah, mendukung nyala kuning terang korek) ---
    useYCbCr: true,          // Aktifkan filter YCbCr Celik & Demirel (tolak putih & kulit)
    ycbcrDiffMin: 20,        // Selisih minimal Cr - Cb (putih <= 8, korek/lilin 35..110)
    hueMax: 58,              // Hingga 58° agar nyala kuning terang korek gas ikut tertangkap!
    minSaturation: 30,       // % ; lampu putih < 10%, korek terang 32..80%
    minBrightness: 65,       // % ; tolak benda gelap
    minRedBlueDiff: 42,      // selisih R - B minimal (putih = 0..15, korek = 55..200)

    // --- Inti panas (wajib ada di dalam blob api; benda putih polos TIDAK diizinkan!) ---
    requireHotCore: true,
    coreMinR: 240,
    coreMinG: 205,
    coreMinWarm: 16,         // R - B minimal inti hangat (tolak LED putih murni)
    minCorePixels: 3,

    allowWhiteFlame: false,  // MATI default: benda/senter putih menyala PASTI DITOLAK!
    requireWarmRing: true,
    whiteMin: 244,           // Hanya untuk menyambung pusat overexposed DI DALAM halo api kuning-oranye

    // --- Bentuk blob ---
    minFirePixels: 20,       // Cukup kecil agar korek/lilin agak jauh tetap terdeteksi
    maxAreaPercent: 15,
    minHaloRatio: 0.10,      // Minimal 10% badan blob harus kuning-oranye asli (benda putih = 0% -> ditolak!)
    minAspect: 0.65,

    // --- Dinamika temporal (ramah nyala halus korek gas, tetap tolak lampu statis) ---
    requireFlicker: true,
    flickerMinPct: 0.4,
    flickerDeltaMin: 6,
    flickerWarmFrames: 5,
    minConfidence: 52,

    // --- Kalibrasi latar ---
    baselineFrames: 24,
    baselineDilatePx: 4
  },

  // 7. Preset cepat kondisi pencahayaan ruangan untuk Kamera Api
  roomPresets: [
    {
      id: "bright",
      name: "Ruangan Terang",
      desc: "Ketat terhadap silau jendela & lampu neon",
      minSaturation: 40, minBrightness: 74, ycbcrDiffMin: 28, minFirePixels: 26, flickerMinPct: 0.7, minConfidence: 58
    },
    {
      id: "normal",
      name: "Normal (Default)",
      desc: "Seimbang untuk korek gas & lilin di ruang standar",
      minSaturation: 30, minBrightness: 65, ycbcrDiffMin: 20, minFirePixels: 20, flickerMinPct: 0.4, minConfidence: 52
    },
    {
      id: "dim",
      name: "Gelap / Lilin Jauh",
      desc: "Peka untuk korek / lilin kecil atau agak jauh",
      minSaturation: 24, minBrightness: 55, ycbcrDiffMin: 16, minFirePixels: 14, flickerMinPct: 0.3, minConfidence: 46
    }
  ]
};
