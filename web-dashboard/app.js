(() => {
  const CFG = window.APP_CONFIG;
  const $ = (id) => document.getElementById(id);
  const FLAME_COUNT = (CFG.flame && CFG.flame.labels && CFG.flame.labels.length) || 5;

  // ==========================================================================
  // STATE APLIKASI
  // ==========================================================================
  const state = {
    activeTab: "dashboard",
    simMode: localStorage.getItem("lf_sim_mode") !== "0", // Default ON agar langsung bisa dites
    espHost: localStorage.getItem("lf_esp_host") || CFG.esp.defaultIp,
    mqttBroker: localStorage.getItem("lf_mqtt_broker") || CFG.mqtt.brokerUrl,
    mqttPrefix: localStorage.getItem("lf_mqtt_prefix") || CFG.mqtt.topicPrefix,

    espOnline: false,
    mqttConnected: false,
    mode: "IDLE",           // IDLE | AUTO | MANUAL | FIRE_MISSION | RETURNING | CALIBRATING
    cameraArmed: false,     // true = Mode 2 (Siaga Kamera Api -> auto-jalan saat kamera verifikasi api)
    missionPhase: 1,        // 1 = Standby & pantau kamera | 2 = Cari & padamkan api | 3 = Padam & pulang
    missionStage: "STANDBY",// STANDBY | SEARCHING | ALIGNING | EXTINGUISHING | UTURN_180 | RETURNING_HOME
    calibrated: false,
    flameEnabled: true,     // Toggle aktif/nonaktif 5 sensor api digital di ESP32-S2
    flameInvert: true,
    pollInFlight: false,
    espConfig: {
      uturnMinMs: 320,
      uturnMaxMs: 1100,
      endOfLineReturnMs: 3500
    },
    manualDir: "STOP",
    fan: false,
    garisHitam: true,
    error: 0,
    params: {
      kp: CFG.limits.kp.default,
      ki: CFG.limits.ki.default,
      kd: CFG.limits.kd.default,
      baseSpeed: CFG.limits.baseSpeed.default,
      manualSpeed: CFG.limits.manualSpeed.default
    },
    lineBin: [0, 0, 0, 1, 1, 0, 0, 0],
    lineRaw: [890, 940, 1180, 3420, 3380, 1080, 910, 860],
    flame: new Array(FLAME_COUNT).fill(0),   // 5 sensor api digital: 1 = api terdeteksi
    calibInfo: null,
    errorHistory: new Array(60).fill(0),
    userEditing: false,
    activeManualDir: "stop",
    simPhase: 0,
    simMissionTimers: []
  };

  // ==========================================================================
  // LOGGER & TOAST
  // ==========================================================================
  function addLog(msg, level = "ok") {
    const box = $("logBox");
    if (!box) return;
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const line = document.createElement("div");
    line.className = "log-line";
    const tsEl = document.createElement("span");
    tsEl.className = "log-time";
    tsEl.textContent = `[${ts}]`;
    const msgEl = document.createElement("span");
    msgEl.className = `log-msg ${level}`;
    msgEl.textContent = msg;       // textContent: pesan MQTT dari luar tidak bisa menyisipkan HTML
    line.append(tsEl, msgEl);
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  function showToast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove("show"), 2000);
  }

  // ==========================================================================
  // NAVIGASI TAB MENU
  // ==========================================================================
  const tabTitles = {
    dashboard: "Dashboard & Kontrol Mode",
    camera:    "Kamera Deteksi Api & Verifikasi MQTT",
    pid:       "Tuning PID & Kecepatan (Real-Time)",
    manual:    "Manual Drive (Remote Control)",
    settings:  "Koneksi ESP32, MQTT & Log Sistem"
  };

  function switchTab(tabId) {
    state.activeTab = tabId;
    $("pageTitle").textContent = tabTitles[tabId] || "LF Fire Studio";

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tabId);
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === `tab-${tabId}`);
    });
  }

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("btnGoCamera").addEventListener("click", () => switchTab("camera"));
  $("btnGoPid").addEventListener("click", () => switchTab("pid"));

  // ==========================================================================
  // INISIALISASI SENSOR STRIP (DI 3 TAB: DASHBOARD, PID, MANUAL)
  // ==========================================================================
  function buildSensorStrip(containerId, prefix) {
    const wrap = $(containerId);
    if (!wrap) return;
    wrap.innerHTML = "";
    for (let i = 0; i < 8; i++) {
      const box = document.createElement("div");
      box.className = "sensor-box";
      box.id = `${prefix}S${i}`;
      box.innerHTML = `
        <div class="sensor-led"></div>
        <div class="sensor-id">S${i + 1}</div>
        <div class="sensor-adc" id="${prefix}Adc${i}">0</div>
      `;
      wrap.appendChild(box);
    }
  }

  buildSensorStrip("dashSensorStrip", "dash");
  buildSensorStrip("pidSensorStrip", "pid");
  buildSensorStrip("manualSensorStrip", "man");

  // 5 sensor api digital (Dashboard & Manual). Dalam Mode Simulasi, klik untuk uji.
  function buildFlameStrip(containerId, prefix) {
    const wrap = $(containerId);
    if (!wrap) return;
    wrap.innerHTML = "";
    wrap.style.gridTemplateColumns = `repeat(${FLAME_COUNT}, 1fr)`;
    for (let i = 0; i < FLAME_COUNT; i++) {
      const box = document.createElement("div");
      box.className = "sensor-box flame";
      box.id = `${prefix}F${i}`;
      box.innerHTML = `
        <div class="sensor-led"></div>
        <div class="sensor-id">D${i + 1}</div>
        <div class="sensor-adc"></div>
      `;
      box.querySelector(".sensor-adc").textContent = CFG.flame.labels[i] || "";
      box.addEventListener("click", () => {
        if (!state.simMode) return;
        state.flame[i] = state.flame[i] ? 0 : 1;
        renderAll();
      });
      wrap.appendChild(box);
    }
  }

  buildFlameStrip("dashFlameStrip", "dash");
  buildFlameStrip("manualFlameStrip", "man");

  // ==========================================================================
  // INISIALISASI MQTT CLIENT
  // ==========================================================================
  const mqttClient = new window.RobotMqttClient(
    (msg, lvl) => addLog(msg, lvl),
    (isConn, text) => {
      state.mqttConnected = isConn;
      renderTopStatus();
      $("mqttStatusText").textContent = `MQTT: ${text}`;
    },
    (topic, text) => {
      addLog(`[MQTT SUB] ${topic} -> ${text}`, "ok");
      handleIncomingMqtt(topic, text);
    }
  );

  function handleIncomingMqtt(topic, text) {
    if (topic.endsWith("/mission")) {
      if (text.includes("FIRE_DETECTED")) {
        state.missionPhase = 2;
        state.missionStage = "ALIGNING";
        showToast("Api terdeteksi robot! Meluruskan ke sensor tengah D3...");
        renderAll();
      } else if (text.includes("EXTINGUISHING")) {
        state.missionPhase = 2;
        state.missionStage = "EXTINGUISHING";
        state.fan = true;
        renderAll();
      } else if (text.includes("FIRE_EXTINGUISHED") || text.includes("RETURNING")) {
        state.missionPhase = 3;
        state.missionStage = "RETURNING_HOME";
        state.mode = "RETURNING";
        state.fan = false;
        showToast("Putar balik 180° selesai! Robot berjalan pulang.");
        renderAll();
      } else if (text.includes("COMPLETE")) {
        state.missionPhase = 1;
        state.missionStage = "STANDBY";
        state.mode = "IDLE";
        fireDetector.resetVerification(true);
        showToast("Misi pemadaman selesai. Robot kembali standby.");
        renderAll();
      }
    } else if (topic.endsWith("/telemetry")) {
      try {
        const d = JSON.parse(text);
        // Selalu sinkronkan Auto-IP dari MQTT
        if (d.ip && d.ip !== "0.0.0.0") {
          const detectedHost = `http://${d.ip}`;
          if (state.espHost !== detectedHost && document.activeElement !== $("espHostInput")) {
            state.espHost = detectedHost;
            $("espHostInput").value = detectedHost;
            localStorage.setItem("lf_esp_host", detectedHost);
            addLog(`[AUTO-IP] IP ESP32-S2 otomatis disinkronkan ke ${detectedHost}`, "ok");
          }
        }
        // Jika HTTP lokal sudah ONLINE, abaikan /telemetry MQTT yg lebih telat agar IR strip anti-lag!
        if (!state.espOnline) {
          applyTelemetryData(d);
          state.errorHistory.push(state.error);
          if (state.errorHistory.length > 60) state.errorHistory.shift();
          renderAll();
        }
      } catch (_) {}
    }
  }

  // ==========================================================================
  // INISIALISASI FIRE DETECTOR (KAMERA + VERIFIKASI 2 TAHAP)
  // ==========================================================================
  const fireDetector = new window.FireDetector($("camVideo"), $("camCanvas"), {
    onFrameStats: (stats) => {
      const hudReason = $("hudReason");
      hudReason.textContent = stats.locked ? "TERVERIFIKASI (LOCKED)" : stats.reason;
      hudReason.classList.toggle("alert", stats.detectedNow || stats.locked);
      const conf = Number(stats.confidence || 0);
      const confPill = $("hudConfPill");
      if (confPill) {
        confPill.textContent = stats.mode === "ml" ? `ML: ${conf}%` : `SKOR: ${conf}%`;
        confPill.classList.toggle("pill-fire", stats.detectedNow || stats.locked);
      }
      if (stats.mode === "ml") {
        const cnt = fireDetector.getMlCounts();
        $("hudPixels").textContent = `ML API:${conf}% | DATA AMAN:${cnt.safe} | API:${cnt.fire}`;
      } else {
        $("hudPixels").textContent =
          `PX:${stats.firePixels} | CORE:${stats.corePixels} | KEDIP:${Number(stats.flicker).toFixed(1)}% | SWAY:${Number(stats.tipSway || 0).toFixed(1)}`;
      }

      const cs = $("calibStatus");
      if (stats.calibPct > 0) {
        cs.textContent = `Kalibrasi latar ${stats.calibPct}%...`;
        cs.className = "";
      } else if (stats.hasBaseline && state.calibInfo) {
        cs.textContent = `Latar: DIKALIBRASI (${state.calibInfo.excludedPct}% layar diabaikan)`;
        cs.className = "ok";
      } else {
        cs.textContent = "Latar: belum dikalibrasi";
        cs.className = "";
      }

      const targetSec = fireDetector.params.verifyDurationSec;
      const curSec = ((stats.progressPct / 100) * targetSec).toFixed(1);
      $("verifyPctText").textContent = `${Math.round(stats.progressPct)}% (${curSec}s / ${targetSec.toFixed(1)}s)`;
      $("verifyBar").style.width = `${stats.progressPct}%`;

      const c1 = $("stageChip1");
      const c2 = $("stageChip2");
      c1.textContent = `Konfirmasi 1/2 (${(targetSec / 2).toFixed(1)}s)`;
      c2.textContent = `Konfirmasi 2/2 (${targetSec.toFixed(1)}s) -> MQTT`;

      c1.className = "stage-chip" + (stats.locked ? " locked" : stats.stage >= 1 ? " done" : "");
      c2.className = "stage-chip" + (stats.locked ? " locked" : stats.stage >= 2 ? " done" : "");
    },
    onCalibrated: (info) => {
      state.calibInfo = info;
      addLog(`Kalibrasi latar selesai: ${info.excludedPx} px (${info.excludedPct}% layar) akan diabaikan.`, "ok");
      if (info.excludedPct > 25) {
        showToast("Terlalu banyak area terang terdeteksi — pastikan lilin PADAM & kurangi cahaya silau.");
        addLog("Peringatan: >25% layar masuk daftar abaikan. Pastikan lilin belum menyala saat kalibrasi.", "warn");
      } else {
        showToast("Kalibrasi latar selesai. Sekarang nyalakan lilin.");
      }
    },
    onMlCounts: (cnt) => {
      if ($("mlSampleBadge")) {
        $("mlSampleBadge").textContent = `Aman: ${cnt.safe} | Api: ${cnt.fire}`;
      }
    },
    onFireVerified: (info) => {
      if (!state.cameraArmed) {
        addLog(`API TERVERIFIKASI (${info.confidence || 0}%), namun mode masih ${state.mode} (bukan SIAGA KAMERA). Robot tetap diam.`, "warn");
        showToast("Api terdeteksi! Pilih mode 'SIAGA KAMERA' di Dashboard agar robot berangkat otomatis.");
        return;
      }
      addLog(`API TERVERIFIKASI 2/2 (${info.confidence || 0}%) -> Meluncurkan Misi Pemadaman Otomatis!`, "fire");
      showToast("API TERVERIFIKASI! Robot berangkat memadamkan api...");
      state.cameraArmed = false;
      startFireMission("CAMERA_VERIFIED");
    }
  });

  // Daftar kamera & dropdown pemilih webcam (Laptop / USB / DroidCam)
  async function populateCameraList() {
    const sel = $("camDeviceSelect");
    if (!sel) return;
    try {
      const devices = await fireDetector.listVideoDevices();
      const savedId = localStorage.getItem("lf_cam_device") || fireDetector.selectedDeviceId || "";
      sel.innerHTML = "";
      if (!devices.length) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "Kamera Default (izinkan akses kamera dulu)";
        sel.appendChild(opt);
        return;
      }
      devices.forEach((d, idx) => {
        const opt = document.createElement("option");
        opt.value = d.deviceId;
        opt.textContent = d.label || `Kamera #${idx + 1}`;
        sel.appendChild(opt);
      });
      if (savedId && devices.some((d) => d.deviceId === savedId)) {
        sel.value = savedId;
        fireDetector.selectedDeviceId = savedId;
      }
    } catch (_) {}
  }

  populateCameraList();

  if ($("btnRefreshCams")) {
    $("btnRefreshCams").addEventListener("click", async () => {
      await populateCameraList();
      showToast("Daftar kamera diperbarui.");
    });
  }

  if ($("camDeviceSelect")) {
    $("camDeviceSelect").addEventListener("change", async (e) => {
      const id = e.target.value;
      fireDetector.selectedDeviceId = id;
      try { localStorage.setItem("lf_cam_device", id); } catch (_) {}
      if (fireDetector.running && !fireDetector.simFlameActive) {
        try {
          await fireDetector.startCamera(id);
          showToast("Kamera diganti. Lakukan Kalibrasi Latar lagi.");
        } catch (err) {
          showToast(err.message);
        }
      }
    });
  }

  // --- Kontrol Mode ML (MobileNet + k-NN) vs Mode Fisika CV ---
  function updateMlUiState() {
    const isMl = fireDetector.detectionMode === "ml";
    if ($("mlPanel")) $("mlPanel").style.display = isMl ? "flex" : "none";
    if ($("cvPanel")) $("cvPanel").style.display = isMl ? "none" : "flex";
    if ($("btnModeMl")) {
      $("btnModeMl").classList.toggle("btn-primary", isMl);
    }
    if ($("btnModeCv")) {
      $("btnModeCv").classList.toggle("btn-primary", !isMl);
    }
    const cnt = fireDetector.getMlCounts();
    if ($("mlSampleBadge")) {
      $("mlSampleBadge").textContent = `Aman: ${cnt.safe} | Api: ${cnt.fire}`;
    }
  }

  async function ensureMlLoadedWithUi() {
    const stEl = $("mlModelStatus");
    const ok = await fireDetector.loadMlModel((stage, msg) => {
      if (stEl) stEl.textContent = `Status ML: ${msg}`;
      if (stage === "ready") {
        addLog(`[ML] ${msg}`, "ok");
        showToast("Model ML MobileNet siap! Silakan latih / uji kamera.");
      } else if (stage === "error") {
        addLog(`[ML] ${msg}`, "err");
        showToast(msg);
      } else {
        addLog(`[ML] ${msg}`, "warn");
      }
    });
    updateMlUiState();
    return ok;
  }

  if ($("btnModeMl")) {
    $("btnModeMl").addEventListener("click", () => {
      fireDetector.setDetectionMode("ml");
      updateMlUiState();
      ensureMlLoadedWithUi();
      showToast("Mode Deteksi: ML (MobileNet + k-NN)");
    });
  }

  if ($("btnModeCv")) {
    $("btnModeCv").addEventListener("click", () => {
      fireDetector.setDetectionMode("cv");
      updateMlUiState();
      showToast("Mode Deteksi: Fisika CV (YCbCr Offline)");
    });
  }

  if ($("btnReloadMl")) {
    $("btnReloadMl").addEventListener("click", () => ensureMlLoadedWithUi());
  }

  if ($("btnClearMl")) {
    $("btnClearMl").addEventListener("click", () => {
      fireDetector.clearMlDataset();
      updateMlUiState();
      showToast("Data latih ML direset. Silakan rekam ulang BUKAN API & API.");
      addLog("[ML] Dataset latih dihapus.", "warn");
    });
  }

  if ($("mlThrRange") && $("mlThrNum")) {
    const syncMlThr = (v) => {
      const val = Math.max(55, Math.min(95, Number(v) || 78));
      $("mlThrRange").value = val;
      $("mlThrNum").value = val;
      fireDetector.mlThreshold = val;
    };
    $("mlThrRange").addEventListener("input", () => syncMlThr($("mlThrRange").value));
    $("mlThrNum").addEventListener("input", () => syncMlThr($("mlThrNum").value));
  }

  function bindHoldTrainButton(btnId, clsName, labelId) {
    const btn = $(btnId);
    if (!btn) return;
    const startRec = async (e) => {
      e.preventDefault();
      if (!fireDetector.running) {
        showToast("Nyalakan Webcam dulu sebelum melatih ML!");
        return;
      }
      if (!fireDetector.ml || !fireDetector.ml.ready) {
        showToast("Memuat model MobileNet dulu, tunggu sebentar...");
        await ensureMlLoadedWithUi();
        return;
      }
      btn.classList.add("recording");
      fireDetector.setMlRecording(clsName);
    };
    const stopRec = (e) => {
      if (!btn.classList.contains("recording")) return;
      if (e) e.preventDefault();
      btn.classList.remove("recording");
      fireDetector.setMlRecording(null);
      updateMlUiState();
      const cnt = fireDetector.getMlCounts();
      addLog(`[ML] Contoh ${labelId} disimpan (Aman=${cnt.safe}, Api=${cnt.fire}).`, "ok");
      if (cnt.safe >= 3 && cnt.fire >= 3) {
        showToast(`ML terlatih & tersimpan! (Aman:${cnt.safe}, Api:${cnt.fire})`);
      }
    };
    btn.addEventListener("pointerdown", startRec);
    btn.addEventListener("pointerup", stopRec);
    btn.addEventListener("pointerleave", stopRec);
    btn.addEventListener("pointercancel", stopRec);
  }

  bindHoldTrainButton("btnTrainSafe", "safe", "BUKAN API");
  bindHoldTrainButton("btnTrainFire", "fire", "API");
  updateMlUiState();

  // Bind tombol kamera
  $("btnStartCam").addEventListener("click", async () => {
    try {
      const selId = $("camDeviceSelect") ? $("camDeviceSelect").value : "";
      await fireDetector.startCamera(selId);
      await populateCameraList();
      $("camPlaceholder").classList.add("hidden");
      $("camStatusPill").textContent = "WEBCAM LIVE";
      $("camStatusPill").classList.add("pill-fire");
      $("navCamBadge").textContent = "LIVE";
      $("btnSimFlame").style.display = "none";
      state.calibInfo = null;
      addLog("Webcam aktif! Memuat model ML MobileNet v2...", "ok");
      if (fireDetector.detectionMode === "ml") {
        ensureMlLoadedWithUi();
      }
    } catch (err) {
      showToast(err.message);
      addLog(`Gagal buka webcam: ${err.message}`, "err");
    }
  });

  $("btnSimCam").addEventListener("click", () => {
    fireDetector.setDetectionMode("cv");
    updateMlUiState();
    fireDetector.startSimulatedCamera();
    $("camPlaceholder").classList.add("hidden");
    $("camStatusPill").textContent = "SIMULASI API";
    $("camStatusPill").classList.add("pill-fire");
    $("navCamBadge").textContent = "SIM";
    $("btnSimFlame").style.display = "";
    $("btnSimFlame").textContent = "Padamkan Api Simulasi";
    state.calibInfo = null;
    addLog("Simulasi kamera aktif: ada lampu putih, pantulan hangat & kotak oranye (harus ditolak) + lilin berkedip (harus terdeteksi).", "fire");
  });

  $("btnStopCam").addEventListener("click", () => {
    fireDetector.stop();
    $("camPlaceholder").classList.remove("hidden");
    $("camStatusPill").textContent = "KAMERA OFF";
    $("camStatusPill").classList.remove("pill-fire");
    $("navCamBadge").textContent = "OFF";
    $("btnSimFlame").style.display = "none";
    state.calibInfo = null;
    addLog("Kamera dimatikan.", "warn");
  });

  $("btnResetTrigger").addEventListener("click", () => {
    fireDetector.resetVerification(true);
    showToast("Kunci trigger kamera direset.");
    addLog("Kunci trigger verifikasi api direset.", "ok");
  });

  $("btnManualFireTrigger").addEventListener("click", () => {
    startFireMission("MANUAL_BUTTON");
  });

  // Bind pengaturan filter kamera
  const fireParamBinders = {};
  function bindFireParam(rangeId, numId, paramKey) {
    const r = $(rangeId);
    const n = $(numId);
    if (!r || !n) return;
    const initVal = fireDetector.params[paramKey];
    r.value = initVal;
    n.value = initVal;

    const sync = (v) => {
      const val = Number(v);
      r.value = val;
      n.value = val;
      fireDetector.params[paramKey] = val;
    };
    r.addEventListener("input", () => sync(r.value));
    n.addEventListener("input", () => sync(n.value));
    fireParamBinders[paramKey] = sync;
  }

  bindFireParam("fvVerifySec", "fvVerifySecNum", "verifyDurationSec");
  bindFireParam("fvYcbcr", "fvYcbcrNum", "ycbcrDiffMin");
  bindFireParam("fvMinSat", "fvMinSatNum", "minSaturation");
  bindFireParam("fvMinVal", "fvMinValNum", "minBrightness");
  bindFireParam("fvMinPx", "fvMinPxNum", "minFirePixels");
  bindFireParam("fvFlicker", "fvFlickerNum", "flickerMinPct");

  // Preset cepat kondisi pencahayaan ruangan (Terang / Normal / Gelap)
  if ($("roomPresetsRow") && Array.isArray(CFG.roomPresets)) {
    CFG.roomPresets.forEach((rp) => {
      const btn = document.createElement("button");
      btn.className = "preset-btn";
      btn.innerHTML = `<strong>${rp.name}</strong><small>${rp.desc}</small>`;
      btn.addEventListener("click", () => {
        ["minSaturation", "minBrightness", "ycbcrDiffMin", "minFirePixels", "flickerMinPct"].forEach((k) => {
          if (rp[k] !== undefined && fireParamBinders[k]) fireParamBinders[k](rp[k]);
        });
        if (rp.minConfidence !== undefined) fireDetector.params.minConfidence = rp.minConfidence;
        showToast(`Preset kamera "${rp.name}" diterapkan`);
        addLog(`Preset kamera "${rp.name}" aktif (YCbCr>=${rp.ycbcrDiffMin}, Sat>=${rp.minSaturation}%, Kedip>=${rp.flickerMinPct}%).`, "ok");
      });
      $("roomPresetsRow").appendChild(btn);
    });
  }

  $("chkAutoTrigger").addEventListener("change", (e) => {
    fireDetector.autoTriggerEnabled = e.target.checked;
  });

  $("chkShowMask").addEventListener("change", (e) => {
    fireDetector.showMask = e.target.checked;
  });

  if ($("chkYcbcr")) {
    $("chkYcbcr").checked = fireDetector.params.useYCbCr !== false;
    $("chkYcbcr").addEventListener("change", (e) => {
      fireDetector.params.useYCbCr = e.target.checked;
    });
  }

  $("chkHotCore").addEventListener("change", (e) => {
    fireDetector.params.requireHotCore = e.target.checked;
    fireDetector.params.requireWarmRing = e.target.checked;
  });

  $("chkFlicker").addEventListener("change", (e) => {
    fireDetector.params.requireFlicker = e.target.checked;
  });

  // --- Kalibrasi latar ---
  $("btnCalibrate").addEventListener("click", () => {
    if (!fireDetector.running) {
      showToast("Nyalakan webcam atau simulasi dulu.");
      return;
    }
    if (fireDetector.simFlameActive && fireDetector.simFlameLit) {
      showToast("Padamkan api simulasi dulu sebelum kalibrasi.");
      return;
    }
    state.calibInfo = null;
    fireDetector.startCalibration();
    addLog("Kalibrasi latar dimulai: pantulan lampu & benda terang yang sudah ada akan diabaikan.", "ok");
  });

  [["btnExpDown", -1], ["btnExpUp", 1]].forEach(([id, dir]) => {
    $(id).addEventListener("click", async () => {
      const msg = await fireDetector.adjustExposure(dir);
      showToast(msg);
      addLog(`[KAMERA] ${msg}`, "ok");
    });
  });

  $("btnClearCalib").addEventListener("click", () => {
    fireDetector.clearCalibration();
    state.calibInfo = null;
    showToast("Kalibrasi latar dihapus.");
  });

  $("btnSimFlame").addEventListener("click", () => {
    fireDetector.simFlameLit = !fireDetector.simFlameLit;
    $("btnSimFlame").textContent = fireDetector.simFlameLit ? "Padamkan Api Simulasi" : "Nyalakan Api Simulasi";
  });

  // --- Zona Pantau (ROI): tarik mouse di atas video ---
  const camCanvas = $("camCanvas");
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  function updateRoiStatus() {
    const r = fireDetector.getRoi();
    $("roiStatus").textContent = r
      ? `Zona pantau: ${Math.round((r.x1 - r.x0) * 100)}% × ${Math.round((r.y1 - r.y0) * 100)}% layar`
      : "Zona pantau: seluruh layar";
  }

  try {
    const saved = JSON.parse(localStorage.getItem("lf_fire_roi") || "null");
    if (saved && saved.x1 > saved.x0 && saved.y1 > saved.y0 &&
        [saved.x0, saved.y0, saved.x1, saved.y1].every((v) => v >= 0 && v <= 1)) {
      fireDetector.setRoi(saved);
    }
  } catch (_) {}
  updateRoiStatus();

  let roiDrag = null;
  const toNorm = (e) => {
    const rc = camCanvas.getBoundingClientRect();
    return { x: clamp01((e.clientX - rc.left) / rc.width), y: clamp01((e.clientY - rc.top) / rc.height) };
  };
  const rectOf = (a, b) => ({
    x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y),
    x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y)
  });

  camCanvas.addEventListener("pointerdown", (e) => {
    if (!fireDetector.running) return;
    roiDrag = { start: toNorm(e), prev: fireDetector.getRoi() };
    camCanvas.setPointerCapture(e.pointerId);
  });
  camCanvas.addEventListener("pointermove", (e) => {
    if (!roiDrag) return;
    const r = rectOf(roiDrag.start, toNorm(e));
    if (r.x1 - r.x0 > 0.01 && r.y1 - r.y0 > 0.01) fireDetector.setRoi(r);
    updateRoiStatus();
  });
  const endRoiDrag = () => {
    if (!roiDrag) return;
    const r = fireDetector.getRoi();
    if (!r || r.x1 - r.x0 < 0.06 || r.y1 - r.y0 < 0.06) {
      fireDetector.setRoi(roiDrag.prev);      // klik biasa / kotak terlalu kecil -> batal
    } else {
      try { localStorage.setItem("lf_fire_roi", JSON.stringify(r)); } catch (_) {}
      addLog("Zona Pantau diatur. Lakukan Kalibrasi Latar lagi bila kamera bergeser.", "ok");
    }
    roiDrag = null;
    updateRoiStatus();
  };
  camCanvas.addEventListener("pointerup", endRoiDrag);
  camCanvas.addEventListener("pointercancel", endRoiDrag);

  $("btnClearRoi").addEventListener("click", () => {
    fireDetector.setRoi(null);
    try { localStorage.removeItem("lf_fire_roi"); } catch (_) {}
    updateRoiStatus();
    showToast("Zona Pantau dihapus (seluruh layar dipantau).");
  });

  // ==========================================================================
  // SIKLUS MISI PEMADAMAN API (FASE 1 STANDBY -> FASE 2 CARI & PADAMKAN -> FASE 3 PULANG)
  // WiFi ESP32 TIDAK PERNAH dimatikan: 5 sensor api digital tidak memakai ADC2.
  // ==========================================================================
  function clearSimTimers() {
    state.simMissionTimers.forEach((id) => clearTimeout(id));
    state.simMissionTimers = [];
  }

  async function startFireMission(source) {
    clearSimTimers();
    state.mode = "FIRE_MISSION";
    state.cameraArmed = false;
    state.missionPhase = 2;   // cari & padamkan api (WiFi tetap ON)
    state.missionStage = "SEARCHING";
    state.manualDir = "STOP";
    renderAll();

    // Prioritaskan HTTP lokal jika online (instan), MQTT jika HTTP offline atau sumber kamera
    if (state.simMode || !state.espOnline) {
      mqttClient.publish("cmd/trigger", { cmd: "START_FIRE_MISSION", source }, state.simMode);
    }
    if (!state.simMode && state.espOnline) {
      apiPost("/api/mode", { mode: "fire_mission" }).catch(() => {
        if (state.mqttConnected) mqttClient.publish("cmd/trigger", { cmd: "START_FIRE_MISSION", source }, false);
      });
    }

    addLog(`Misi Pemadam Api dimulai (${source}). Robot berjalan mengikuti jalur!`, "fire");

    // Mode Simulasi: skenario sensor api -> luruskan ke D3 -> kipas -> putar 180° -> pulang
    if (state.simMode) {
      const at = (ms, fn) => state.simMissionTimers.push(setTimeout(fn, ms));
      const setFlame = (arr) => { state.flame = arr.slice(); };

      at(1800, () => {
        setFlame([0, 0, 0, 0, 1]);
        state.missionStage = "ALIGNING";
        addLog("[SIM ESP32] D5 (Kanan luar) mendeteksi api -> robot memutar halus ke arah D3 tengah.", "fire");
        renderAll();
      });
      at(2700, () => {
        setFlame([0, 0, 0, 1, 0]);
        renderAll();
      });
      at(3500, () => {
        setFlame([0, 0, 1, 0, 0]);
        state.missionStage = "EXTINGUISHING";
        state.fan = true;
        addLog("[SIM ESP32] D3 (Tengah) mengunci api -> Motor STOP, Kipas XD67 MENIUP API...", "fire");
        renderAll();
      });
      at(6000, () => {
        setFlame([0, 0, 0, 0, 0]);
        state.fan = false;
        state.missionStage = "UTURN_180";
        addLog("[SIM ESP32] Api padam stabil! Memutar balik 180° sampai sensor garis mengunci...", "ok");
        renderAll();
      });
      at(7000, () => {
        state.missionPhase = 3;
        state.missionStage = "RETURNING_HOME";
        state.mode = "RETURNING";
        addLog("[SIM ESP32] Putar 180° selesai -> Kirim FIRE_EXTINGUISHED_RETURNING, robot berjalan pulang.", "ok");
        showToast("Simulasi: Api padam! Robot berjalan pulang.");
        renderAll();
      });
      at(11000, () => {
        state.missionPhase = 1;
        state.missionStage = "STANDBY";
        state.mode = "IDLE";
        fireDetector.resetVerification(true);
        addLog("[SIM ESP32] Robot tiba di kotak hitam start. Kembali ke Fase 1 (Standby).", "ok");
        showToast("Simulasi: Misi selesai, robot kembali standby.");
        renderAll();
      });
    }
  }

  // ==========================================================================
  // TUNING PID, PRESET & STEPPER
  // ==========================================================================
  CFG.presets.forEach((p) => {
    const btn = document.createElement("button");
    btn.className = "preset-btn";
    btn.innerHTML = `<strong>${p.name}</strong><small>Kp ${p.kp} • Kd ${p.kd} • Spd ${p.baseSpeed}</small>`;
    btn.title = p.desc;
    btn.addEventListener("click", () => {
      setParamUI("kp", p.kp);
      setParamUI("ki", p.ki);
      setParamUI("kd", p.kd);
      setParamUI("baseSpeed", p.baseSpeed);
      showToast(`Preset "${p.name}" diterapkan`);
      if ($("autoApplyToggle").checked) sendPid(false);
    });
    $("presetsRow").appendChild(btn);
  });

  const paramKeys = ["kp", "ki", "kd", "baseSpeed", "manualSpeed"];
  let autoApplyTimer = null;

  function clampParam(key, val) {
    const lim = CFG.limits[key];
    const num = Number(val);
    if (Number.isNaN(num)) return state.params[key];
    const c = Math.min(lim.max, Math.max(lim.min, num));
    const dec = lim.step < 0.1 ? 2 : lim.step < 1 ? 1 : 0;
    return Number(c.toFixed(dec));
  }

  function setParamUI(key, val) {
    const clean = clampParam(key, val);
    state.params[key] = clean;
    $(`${key}Range`).value = clean;
    $(`${key}Num`).value = clean;
    updatePidSummaries();
  }

  function updatePidSummaries() {
    $("valPidSummary").textContent = `${state.params.kp} / ${state.params.ki.toFixed(2)} / ${state.params.kd}`;
    $("valSpdSummary").textContent = `${state.params.baseSpeed} PWM`;
  }

  function triggerAutoApply() {
    if (!$("autoApplyToggle").checked) return;
    clearTimeout(autoApplyTimer);
    autoApplyTimer = setTimeout(() => sendPid(false), 180);
  }

  let editingReleaseTimer = null;
  function lockEditingBriefly(ms = 1600) {
    state.userEditing = true;
    clearTimeout(editingReleaseTimer);
    editingReleaseTimer = setTimeout(() => { state.userEditing = false; }, ms);
  }

  paramKeys.forEach((key) => {
    const lim = CFG.limits[key];
    const r = $(`${key}Range`);
    const n = $(`${key}Num`);
    [r, n].forEach((inp) => {
      inp.min = lim.min;
      inp.max = lim.max;
      inp.step = lim.step;
      inp.value = lim.default;
    });

    r.addEventListener("input", () => {
      lockEditingBriefly(1600);
      setParamUI(key, r.value);
      triggerAutoApply();
    });
    n.addEventListener("input", () => {
      lockEditingBriefly(1600);
      setParamUI(key, n.value);
      triggerAutoApply();
    });
    [r, n].forEach((inp) => {
      inp.addEventListener("change", () => lockEditingBriefly(1200));
    });
  });

  document.querySelectorAll(".step-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.target;
      const dir = Number(btn.dataset.dir);
      lockEditingBriefly(1600);
      setParamUI(key, state.params[key] + dir * CFG.limits[key].step);
      triggerAutoApply();
    });
  });

  // ==========================================================================
  // API HTTP LOKAL & KONTROL ROBOT
  // ==========================================================================
  function apiUrl(path) {
    return `${state.espHost.replace(/\/+$/, "")}${path}`;
  }

  async function apiPost(path, params = {}) {
    if (state.simMode) return { ok: true, simulated: true };
    const res = await fetch(apiUrl(path), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString()
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }

  async function sendPid(saveToFlash) {
    lockEditingBriefly(1400);
    const payload = {
      kp: state.params.kp,
      ki: state.params.ki,
      kd: state.params.kd,
      baseSpeed: state.params.baseSpeed,
      manualSpeed: state.params.manualSpeed,
      save: saveToFlash ? "1" : "0"
    };

    if (!state.simMode && state.espOnline) {
      try {
        await apiPost("/api/pid", payload);
        showToast(saveToFlash ? "PID & Speed tersimpan permanen di ESP32" : "PID & Speed diperbarui");
        addLog(`PID dikirim (Kp=${payload.kp}, Ki=${payload.ki}, Kd=${payload.kd}, Spd=${payload.baseSpeed}, Man=${payload.manualSpeed}, Save=${payload.save})`, "ok");
      } catch (_) {
        showToast("Gagal mengirim PID — cek koneksi ESP32");
      }
    } else if (state.mqttConnected || state.simMode) {
      mqttClient.publish("cmd/pid", payload, state.simMode);
      showToast(saveToFlash ? "PID dikirim & disimpan via MQTT" : "Parameter PID dikirim via MQTT");
    } else {
      showToast("Gagal mengirim PID — ESP32 offline");
    }
  }

  async function setRobotMode(modeStr) {
    const upper = modeStr.toUpperCase();
    if (upper === "FIRE_MISSION") {
      startFireMission("WEB_MANUAL_START");
      return;
    }

    clearSimTimers();
    if (upper === "CAMERA_ARMED") {
      // Mode 2: Siaga Kamera Api -> robot diam di Start, otomatis jalan begitu kamera deteksi api!
      state.mode = "IDLE";
      state.cameraArmed = true;
      state.missionPhase = 1;
      state.missionStage = "SIAGA_KAMERA";
      state.manualDir = "STOP";
      state.fan = false;
      fireDetector.resetVerification(true);
      renderAll();

      if (!state.simMode && state.espOnline) {
        apiPost("/api/mode", { mode: "idle" }).catch(() => {});
      } else if (state.mqttConnected || state.simMode) {
        mqttClient.publish("cmd/mode", { mode: "idle" }, state.simMode);
      }
      addLog("Mode SIAGA KAMERA API aktif! Robot akan otomatis berangkat begitu kamera memverifikasi api.", "fire");
      showToast("SIAGA KAMERA aktif — menunggu deteksi api kamera");
      return;
    }

    state.cameraArmed = false;
    state.mode = upper;
    state.missionPhase = 1;
    state.missionStage = "STANDBY";
    state.manualDir = "STOP";
    if (upper === "IDLE") state.fan = false;
    renderAll();

    if (!state.simMode && state.espOnline) {
      try {
        await apiPost("/api/mode", { mode: modeStr });
        showToast(`Mode aktif: ${upper}`);
      } catch (_) {
        if (state.mqttConnected) mqttClient.publish("cmd/mode", { mode: modeStr }, false);
        else showToast("Gagal mengubah mode (ESP32 offline)");
      }
    } else if (state.mqttConnected || state.simMode) {
      mqttClient.publish("cmd/mode", { mode: modeStr }, state.simMode);
      showToast(`Mode aktif: ${upper}`);
    } else {
      showToast("ESP32 offline — cek koneksi IP / MQTT");
    }
  }

  async function sendManual(dir) {
    if (dir === state.activeManualDir && dir !== "stop") return;
    state.activeManualDir = dir;
    state.manualDir = dir.toUpperCase();
    if (dir !== "stop") {
      clearSimTimers();
      state.cameraArmed = false;
      state.mode = "MANUAL";
      state.missionPhase = 1;
    }
    renderAll();

    // Anti-lag & anti-bentrok: jika HTTP lokal ONLINE, kirim via HTTP saja (jangan dobel MQTT!)
    if (!state.simMode && state.espOnline) {
      try {
        await apiPost("/api/manual", { dir, speed: state.params.manualSpeed });
      } catch (_) {}
    } else if (state.mqttConnected || state.simMode) {
      mqttClient.publish("cmd/manual", { dir, speed: state.params.manualSpeed }, state.simMode);
    }
  }

  async function setFanState(next) {
    state.fan = next;
    renderAll();
    if (!state.simMode && state.espOnline) {
      try {
        await apiPost("/api/fan", { state: next ? "1" : "0" });
        showToast(`Kipas XD67: ${next ? "ON" : "OFF"}`);
      } catch (_) {
        showToast("Gagal mengatur kipas");
      }
    } else if (state.mqttConnected || state.simMode) {
      mqttClient.publish("cmd/fan", { state: next ? 1 : 0 }, state.simMode);
      showToast(`Kipas XD67: ${next ? "ON" : "OFF"}`);
    }
  }

  async function setFlameSensorEnabled(next) {
    state.flameEnabled = Boolean(next);
    if (!state.flameEnabled) state.flame = new Array(FLAME_COUNT).fill(0);
    if ($("cfgFlameEnabled")) $("cfgFlameEnabled").checked = state.flameEnabled;
    renderAll();

    if (state.simMode) {
      showToast(`Simulasi: Sensor Api ${state.flameEnabled ? "AKTIF" : "NONAKTIF"}`);
      addLog(`[SIM] Sensor Api -> ${state.flameEnabled ? "AKTIF" : "NONAKTIF (BYPASS)"}`, "warn");
      return;
    }
    if (state.espOnline) {
      try {
        await apiPost("/api/config", { flameEnabled: state.flameEnabled ? "1" : "0" });
        showToast(`Sensor Api ESP32: ${state.flameEnabled ? "AKTIF" : "NONAKTIF"}`);
        addLog(`Sensor Api diubah ke ${state.flameEnabled ? "AKTIF" : "NONAKTIF (diabaikan ESP32)"}`, "ok");
        return;
      } catch (_) {}
    }
    if (state.mqttConnected) {
      mqttClient.publish("cmd/flame", { enabled: state.flameEnabled ? 1 : 0 }, false);
      showToast(`Sensor Api (MQTT): ${state.flameEnabled ? "AKTIF" : "NONAKTIF"}`);
    } else {
      showToast("Gagal ubah Sensor Api (ESP32 offline)");
    }
  }

  async function startLineCalibration() {
    if (state.simMode) {
      state.calibrated = true;
      renderAll();
      showToast("Simulasi: Auto-kalibrasi DT-Sense 8CH selesai.");
      addLog("[SIM] Auto-kalibrasi garis DT-Sense selesai.", "ok");
      return;
    }
    if (state.mqttConnected) {
      mqttClient.publish("cmd/trigger", { cmd: "CALIBRATE_LINE" }, false);
    }
    try {
      await apiPost("/api/calibrate", { action: "start" });
      state.mode = "CALIBRATING";
      renderAll();
      showToast("Kalibrasi 4 detik dimulai! Geser sensor kiri-kanan di atas garis hitam & putih.");
      addLog("Auto-kalibrasi DT-Sense 8CH dimulai (4 detik)...", "ok");
    } catch (_) {
      showToast("Gagal memulai kalibrasi (ESP32 offline)");
    }
  }

  async function saveEspMissionConfig() {
    const uturnMinMs = Math.max(100, Math.min(2000, Number($("cfgUturnMin").value) || 320));
    const uturnMaxMs = Math.max(400, Math.min(3500, Number($("cfgUturnMax").value) || 1100));
    const endOfLineReturnMs = Math.max(1000, Math.min(15000, Number($("cfgEolReturn").value) || 3500));
    const flameInvert = $("cfgFlameInvert").checked ? "1" : "0";
    const flameEnabled = ($("cfgFlameEnabled") ? $("cfgFlameEnabled").checked : state.flameEnabled) ? "1" : "0";

    state.espConfig = { uturnMinMs, uturnMaxMs, endOfLineReturnMs };
    state.flameInvert = flameInvert === "1";
    state.flameEnabled = flameEnabled === "1";

    if (state.simMode) {
      renderAll();
      showToast("Simulasi: Konfigurasi misi disimpan.");
      addLog(`[SIM CONFIG] uturn=${uturnMinMs}..${uturnMaxMs}ms, ujungJalur=${endOfLineReturnMs}ms, flameEn=${flameEnabled}, flameInv=${flameInvert}`, "ok");
      return;
    }
    try {
      await apiPost("/api/config", { uturnMinMs, uturnMaxMs, endOfLineReturnMs, flameInvert, flameEnabled });
      renderAll();
      showToast("Konfigurasi misi tersimpan permanen di Flash ESP32-S2!");
      addLog(`Config ESP32-S2 disimpan: uturn=${uturnMinMs}..${uturnMaxMs}ms, balikUjung=${endOfLineReturnMs}ms, flameEn=${flameEnabled}, flameInv=${flameInvert}`, "ok");
    } catch (_) {
      showToast("Gagal menyimpan konfigurasi (ESP32 offline)");
    }
  }

  // ==========================================================================
  // EVENT LISTENERS UI
  // ==========================================================================
  $("simToggle").checked = state.simMode;
  $("espHostInput").value = state.espHost;
  $("mqttBrokerInput").value = state.mqttBroker;
  $("mqttPrefixInput").value = state.mqttPrefix;

  if (localStorage.getItem("lf_theme") === "light") {
    document.body.classList.add("light-theme");
  }

  $("btnTheme").addEventListener("click", () => {
    const isLight = document.body.classList.toggle("light-theme");
    localStorage.setItem("lf_theme", isLight ? "light" : "dark");
    drawCharts();
  });

  $("simToggle").addEventListener("change", () => {
    state.simMode = $("simToggle").checked;
    localStorage.setItem("lf_sim_mode", state.simMode ? "1" : "0");
    showToast(state.simMode ? "Mode Simulasi aktif" : "Mode Hardware ESP32 aktif");
    addLog(state.simMode ? "Beralih ke Mode Simulasi lokal." : "Beralih ke Mode Hardware ESP32.", "warn");
    renderAll();
    if (!state.simMode) pollStatus();
  });

  document.querySelectorAll(".mode-card").forEach((card) => {
    card.addEventListener("click", () => setRobotMode(card.dataset.mode));
  });

  if ($("btnCalibrateLine")) $("btnCalibrateLine").addEventListener("click", startLineCalibration);
  if ($("btnPidCalibrate")) $("btnPidCalibrate").addEventListener("click", startLineCalibration);
  if ($("btnSaveEspConfig")) $("btnSaveEspConfig").addEventListener("click", saveEspMissionConfig);
  if ($("btnToggleFlame")) $("btnToggleFlame").addEventListener("click", () => setFlameSensorEnabled(!state.flameEnabled));

  $("btnPidStartAuto").addEventListener("click", () => setRobotMode("auto"));
  $("btnPidStop").addEventListener("click", () => setRobotMode("idle"));
  $("btnApplyPid").addEventListener("click", () => sendPid(false));
  $("btnSavePid").addEventListener("click", () => sendPid(true));

  $("btnFan").addEventListener("click", () => setFanState(!state.fan));
  $("btnManualFanOn").addEventListener("click", () => setFanState(true));
  $("btnManualFanOff").addEventListener("click", () => setFanState(false));

  $("btnPolarity").addEventListener("click", async () => {
    state.garisHitam = !state.garisHitam;
    renderAll();
    try {
      await apiPost("/api/polarity", { black: state.garisHitam ? "1" : "0" });
      showToast(`Warna garis: ${state.garisHitam ? "HITAM" : "PUTIH"}`);
    } catch (_) {}
  });

  $("btnEmergency").addEventListener("click", async () => {
    clearSimTimers();
    state.activeManualDir = "stop";
    state.cameraArmed = false;
    state.mode = "IDLE";
    state.missionPhase = 1;
    state.missionStage = "STANDBY";
    state.manualDir = "STOP";
    state.fan = false;
    if (state.simMode) state.flame = new Array(FLAME_COUNT).fill(0);
    fireDetector.resetVerification(true);
    renderAll();

    mqttClient.publish("cmd/trigger", { cmd: "EMERGENCY_STOP" }, state.simMode);
    try {
      await apiPost("/api/mode", { mode: "idle" });
      await apiPost("/api/fan", { state: "0" });
    } catch (_) {}
    addLog("EMERGENCY STOP ditekan! Semua motor dan kipas dihentikan.", "err");
    showToast("EMERGENCY STOP AKTIF!");
  });

  // Pengaturan Koneksi ESP & MQTT
  $("btnConnectEsp").addEventListener("click", () => {
    const raw = $("espHostInput").value.trim();
    if (!raw) return;
    state.espHost = raw.startsWith("http") ? raw : `http://${raw}`;
    $("espHostInput").value = state.espHost;
    localStorage.setItem("lf_esp_host", state.espHost);
    if (state.simMode) {
      state.simMode = false;
      $("simToggle").checked = false;
      localStorage.setItem("lf_sim_mode", "0");
    }
    showToast(`Menghubungkan ke ${state.espHost}...`);
    addLog(`Mencoba koneksi HTTP ke ${state.espHost}`, "ok");
    pollStatus();
  });

  $("btnConnectMqtt").addEventListener("click", () => {
    const broker = $("mqttBrokerInput").value.trim();
    const prefix = $("mqttPrefixInput").value.trim() || "lf_dariyan_robot";
    state.mqttBroker = broker;
    state.mqttPrefix = prefix;
    localStorage.setItem("lf_mqtt_broker", broker);
    localStorage.setItem("lf_mqtt_prefix", prefix);
    mqttClient.connect(broker, prefix);
  });

  $("btnDisconnectMqtt").addEventListener("click", () => {
    mqttClient.disconnect();
    showToast("MQTT diputuskan");
  });

  $("btnClearLog").addEventListener("click", () => {
    $("logBox").innerHTML = "";
  });

  // D-Pad pointer & Keyboard WASD
  document.querySelectorAll(".dpad-key").forEach((btn) => {
    const dir = btn.dataset.dir;
    const onDown = (e) => {
      e.preventDefault();
      btn.classList.add("pressed");
      sendManual(dir);
    };
    const onUp = (e) => {
      e.preventDefault();
      btn.classList.remove("pressed");
      if (dir !== "stop") sendManual("stop");
    };
    btn.addEventListener("pointerdown", onDown);
    btn.addEventListener("pointerup", onUp);
    btn.addEventListener("pointerleave", (e) => {
      if (btn.classList.contains("pressed")) onUp(e);
    });
    btn.addEventListener("pointercancel", onUp);
  });

  const keyMap = {
    KeyW: "fwd", ArrowUp: "fwd",
    KeyS: "bwd", ArrowDown: "bwd",
    KeyA: "left", ArrowLeft: "left",
    KeyD: "right", ArrowRight: "right",
    Space: "stop"
  };

  window.addEventListener("keydown", (e) => {
    if (document.activeElement.tagName === "INPUT") return;
    const dir = keyMap[e.code];
    if (!dir) return;
    e.preventDefault();
    const btn = document.querySelector(`.dpad-key[data-dir="${dir}"]`);
    if (btn) btn.classList.add("pressed");
    sendManual(dir);
  });

  window.addEventListener("keyup", (e) => {
    if (document.activeElement.tagName === "INPUT") return;
    const dir = keyMap[e.code];
    if (!dir) return;
    const btn = document.querySelector(`.dpad-key[data-dir="${dir}"]`);
    if (btn) btn.classList.remove("pressed");
    if (dir !== "stop") sendManual("stop");
  });

  // ==========================================================================
  // RENDER TAMPILAN & GRAFIK
  // ==========================================================================
  function flameSummary() {
    const idx = [];
    state.flame.forEach((v, i) => { if (v) idx.push(i); });
    if (!idx.length) return { count: 0, dir: "-", mean: 0 };
    const mean = idx.reduce((a, b) => a + b, 0) / idx.length;
    const mid = (FLAME_COUNT - 1) / 2;
    const dir = mean < mid - 0.5 ? "KIRI" : mean > mid + 0.5 ? "KANAN" : "DEPAN";
    return { count: idx.length, dir, mean };
  }

  function renderTopStatus() {
    const espPill = $("espStatusPill");
    const espText = $("espStatusText");
    espPill.classList.remove("online", "sim", "fire");

    const inMission = state.missionPhase === 2 || state.mode === "FIRE_MISSION";
    const returning = state.missionPhase === 3 || state.mode === "RETURNING";
    if (state.simMode) {
      espPill.classList.add(inMission ? "fire" : returning ? "info" : "sim");
      espText.textContent = inMission ? "SIM: MISI AKTIF" : returning ? "SIM: PULANG" : "SIMULASI";
    } else if (state.espOnline) {
      espPill.classList.add(inMission ? "fire" : returning ? "info" : "online");
      espText.textContent = inMission ? "MISI AKTIF" : returning ? "PULANG (180°)" : "ESP32-S2 ONLINE";
    } else {
      espText.textContent = "ESP32-S2 OFFLINE";
    }

    const mqttPill = $("mqttStatusPill");
    mqttPill.classList.remove("online", "sim");
    if (state.mqttConnected) {
      mqttPill.classList.add("online");
      $("sideMqtt").textContent = "ONLINE";
    } else if (state.simMode) {
      mqttPill.classList.add("sim");
      $("mqttStatusText").textContent = "MQTT: SIM";
      $("sideMqtt").textContent = "SIMULASI";
    } else {
      $("sideMqtt").textContent = "OFFLINE";
    }

    $("sideMode").textContent = state.cameraArmed ? "SIAGA KAMERA" : state.mode;
    if ($("sideStage")) $("sideStage").textContent = state.missionStage || "STANDBY";
    $("sideWifi").textContent = state.simMode ? "SIM" : state.espOnline ? "ON" : "OFFLINE";
    const fs = flameSummary();
    $("sideFlame").textContent = !state.flameEnabled
      ? "NONAKTIF"
      : fs.count
        ? `${fs.count}/${FLAME_COUNT} AKTIF`
        : "BERSIH";
  }

  function drawSingleChart(canvasId) {
    const canvas = $(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const mid = h / 2;

    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = "rgba(142, 168, 156, 0.28)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();
    ctx.setLineDash([]);

    const accent = getComputedStyle(document.body).getPropertyValue("--accent").trim() || "#7FD1A8";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    const hist = state.errorHistory;
    for (let i = 0; i < hist.length; i++) {
      const x = (i / (hist.length - 1)) * w;
      const cl = Math.max(-8, Math.min(8, hist[i]));
      const y = mid - (cl / 8) * (mid - 5);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function drawCharts() {
    drawSingleChart("dashErrorCanvas");
    drawSingleChart("pidErrorCanvas");
  }

  function renderAll() {
    renderTopStatus();

    $("dashModePill").textContent = state.cameraArmed ? "MODE: SIAGA KAMERA" : `MODE: ${state.mode}`;
    if ($("dashStagePill")) {
      $("dashStagePill").textContent = `STAGE: ${state.missionStage || "STANDBY"}`;
      $("dashStagePill").classList.toggle("pill-fire", state.missionPhase === 2);
      $("dashStagePill").classList.toggle("pill-info", state.missionPhase === 3);
    }
    if ($("calStatusPill")) {
      const calEl = $("calStatusPill");
      if (state.mode === "CALIBRATING") {
        calEl.textContent = "KALIBRASI 4 DTK...";
        calEl.className = "pill pill-fire";
      } else if (state.calibrated) {
        calEl.textContent = "TERKALIBRASI";
        calEl.className = "pill";
      } else {
        calEl.textContent = "BELUM KALIBRASI";
        calEl.className = "pill pill-warn";
      }
    }
    $("dirPill").textContent = `ARAH: ${state.manualDir}`;
    $("valPolarity").textContent = state.garisHitam ? "HITAM" : "PUTIH";
    $("valFan").textContent = state.fan ? "ON" : "OFF";

    const errStr = Number(state.error).toFixed(2);
    $("dashValError").textContent = errStr;
    $("pidValError").textContent = errStr;
    $("dashErrorPill").textContent = `ERROR: ${errStr}`;

    // Mode cards highlight
    document.querySelectorAll(".mode-card").forEach((card) => {
      card.classList.remove("active", "active-stop", "active-fire");
      const m = card.dataset.mode.toUpperCase();
      if (state.cameraArmed && state.mode === "IDLE") {
        if (m === "CAMERA_ARMED") card.classList.add("active-fire");
        return;
      }
      if (m === state.mode) {
        if (state.mode === "IDLE") card.classList.add("active-stop");
        else if (state.mode === "FIRE_MISSION") card.classList.add("active-fire");
        else card.classList.add("active");
      }
    });

    // Mission phases highlight
    $("stepPhase1").className = "m-step" + (state.missionPhase === 1 ? " current" : "");
    $("stepPhase2").className = "m-step" + (state.missionPhase === 2 ? " current-fire" : "");
    $("stepPhase3").className = "m-step" + (state.missionPhase === 3 ? " current" : "");

    // Sensor strips sync (Dashboard, PID, Manual)
    ["dash", "pid", "man"].forEach((prefix) => {
      for (let i = 0; i < 8; i++) {
        const box = $(`${prefix}S${i}`);
        const adc = $(`${prefix}Adc${i}`);
        if (box) box.classList.toggle("on", state.lineBin[i] === 1);
        if (adc) adc.textContent = state.lineRaw[i];
      }
    });

    // Sensor api digital (Dashboard & Manual)
    const fs = flameSummary();
    ["dash", "man"].forEach((prefix) => {
      for (let i = 0; i < FLAME_COUNT; i++) {
        const box = $(`${prefix}F${i}`);
        if (!box) continue;
        box.classList.toggle("on", state.flameEnabled && state.flame[i] === 1);
        box.classList.toggle("clickable", state.simMode);
        box.style.opacity = state.flameEnabled ? "1" : "0.38";
      }
    });
    const flmBtn = $("btnToggleFlame");
    if (flmBtn) {
      flmBtn.textContent = state.flameEnabled ? "Sensor Api: AKTIF" : "Sensor Api: NONAKTIF";
      flmBtn.className = state.flameEnabled ? "btn btn-soft btn-sm" : "btn btn-danger-soft btn-sm";
    }
    const fp = $("flamePill");
    if (!state.flameEnabled) {
      fp.textContent = "SENSOR API NONAKTIF";
      fp.classList.remove("pill-fire");
    } else {
      fp.textContent = fs.count ? `API: ${fs.dir} (${fs.count}/${FLAME_COUNT})` : "API: TIDAK ADA";
      fp.classList.toggle("pill-fire", fs.count > 0);
    }
    const dot = $("flameDirDot");
    dot.classList.toggle("show", state.flameEnabled && fs.count > 0);
    if (state.flameEnabled && fs.count) dot.style.left = `${6 + (fs.mean / (FLAME_COUNT - 1)) * 88}%`;

    updatePidSummaries();
    drawCharts();
  }

  function applyTelemetryData(d) {
    state.espOnline = true;
    if (d.ip && d.ip !== "0.0.0.0") {
      const detectedHost = `http://${d.ip}`;
      if (state.espHost !== detectedHost && document.activeElement !== $("espHostInput")) {
        state.espHost = detectedHost;
        $("espHostInput").value = detectedHost;
        localStorage.setItem("lf_esp_host", detectedHost);
        addLog(`[AUTO-IP] IP ESP32-S2 otomatis disinkronkan ke ${detectedHost}`, "ok");
      }
    }
    if (d.mode) state.mode = d.mode;
    if (d.missionStage) state.missionStage = d.missionStage;
    if (d.missionPhase !== undefined) state.missionPhase = Number(d.missionPhase);
    else if (d.mode === "FIRE_MISSION") state.missionPhase = 2;
    else if (d.mode === "RETURNING") state.missionPhase = 3;
    else if (d.mode === "IDLE") state.missionPhase = 1;

    if (d.calibrated !== undefined) state.calibrated = Boolean(d.calibrated);
    if (d.flameEnabled !== undefined) state.flameEnabled = Boolean(d.flameEnabled);
    if (d.manualDir) state.manualDir = d.manualDir;
    if (d.error !== undefined) state.error = Number(d.error);
    if (d.fan !== undefined) state.fan = Boolean(d.fan);
    if (d.garisHitam !== undefined) state.garisHitam = Boolean(d.garisHitam);
    if (Array.isArray(d.lineBin)) state.lineBin = d.lineBin;
    if (Array.isArray(d.lineRaw)) state.lineRaw = d.lineRaw;
    if (Array.isArray(d.flame)) {
      const inv = CFG.flame.invert ? 1 : 0;
      state.flame = Array.from({ length: FLAME_COUNT }, (_, i) => (Number(d.flame[i]) ? 1 : 0) ^ inv);
    }

    if (!state.userEditing) {
      if (d.kp !== undefined) setParamUI("kp", d.kp);
      if (d.ki !== undefined) setParamUI("ki", d.ki);
      if (d.kd !== undefined) setParamUI("kd", d.kd);
      if (d.baseSpeed !== undefined) setParamUI("baseSpeed", d.baseSpeed);
      if (d.manualSpeed !== undefined) setParamUI("manualSpeed", d.manualSpeed);

      if (d.uturnMinMs !== undefined && $("cfgUturnMin") && document.activeElement !== $("cfgUturnMin")) {
        $("cfgUturnMin").value = d.uturnMinMs;
      }
      if (d.uturnMaxMs !== undefined && $("cfgUturnMax") && document.activeElement !== $("cfgUturnMax")) {
        $("cfgUturnMax").value = d.uturnMaxMs;
      }
      if (d.endOfLineReturnMs !== undefined && $("cfgEolReturn") && document.activeElement !== $("cfgEolReturn")) {
        $("cfgEolReturn").value = d.endOfLineReturnMs;
      }
      if (d.flameInvert !== undefined && $("cfgFlameInvert") && document.activeElement !== $("cfgFlameInvert")) {
        $("cfgFlameInvert").checked = Boolean(d.flameInvert);
      }
      if (d.flameEnabled !== undefined && $("cfgFlameEnabled") && document.activeElement !== $("cfgFlameEnabled")) {
        $("cfgFlameEnabled").checked = Boolean(d.flameEnabled);
      }
    }
  }

  // ==========================================================================
  // LOOP TELEMETRI & SIMULASI
  // ==========================================================================
  function stepSimulation() {
    if (state.mode === "AUTO" || state.mode === "FIRE_MISSION" || state.mode === "RETURNING") {
      state.simPhase += 0.24;
      const damping = Math.max(0.22, 1.0 - state.params.kd / 140);
      state.error = Math.sin(state.simPhase) * 5.0 * damping;
    } else if (state.mode === "MANUAL") {
      if (state.manualDir === "LEFT") state.error = -4.2;
      else if (state.manualDir === "RIGHT") state.error = 4.2;
      else state.error = 0.0;
    } else {
      state.error = 0.0;
    }

    const center = ((state.error + 7) / 14) * 7;
    for (let i = 0; i < 8; i++) {
      const active = Math.abs(i - center) < 1.05;
      state.lineBin[i] = active ? 1 : 0;
      state.lineRaw[i] = active
        ? Math.round(3250 + Math.random() * 420)
        : Math.round(780 + Math.random() * 260);
    }

    state.errorHistory.push(state.error);
    if (state.errorHistory.length > 60) state.errorHistory.shift();
    renderAll();
  }

  async function pollStatus() {
    if (state.simMode) {
      stepSimulation();
      return;
    }
    if (state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 900);
      const res = await fetch(apiUrl("/api/status"), { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error("HTTP error");

      const d = await res.json();
      applyTelemetryData(d);
      state.errorHistory.push(state.error);
      if (state.errorHistory.length > 60) state.errorHistory.shift();
      renderAll();
    } catch (_) {
      state.espOnline = false;
      renderTopStatus();
    } finally {
      state.pollInFlight = false;
    }
  }

  // Mulai aplikasi
  addLog("LF Fire Studio v7 siap (Anti-Lag IR 120ms + 5 Mode + Toggle Sensor Api + ML MobileNet). Mode Simulasi aktif default.", "ok");
  renderAll();
  pollStatus();
  setInterval(pollStatus, CFG.esp.pollIntervalMs);
})();
