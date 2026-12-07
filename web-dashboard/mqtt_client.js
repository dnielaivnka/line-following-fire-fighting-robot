// ============================================================================
// MQTT CLIENT OVER WEBSOCKET (dengan dukungan fallback Mode Simulasi)
// ============================================================================

class RobotMqttClient {
  constructor(onLog, onStatusChange, onMessage) {
    this.client = null;
    this.connected = false;
    this.brokerUrl = window.APP_CONFIG.mqtt.brokerUrl;
    this.topicPrefix = window.APP_CONFIG.mqtt.topicPrefix;
    this.onLog = onLog;
    this.onStatusChange = onStatusChange;
    this.onMessage = onMessage;
  }

  topic(suffix) {
    const cleanPrefix = (this.topicPrefix || "lf_dariyan_robot").replace(/\/+$/, "");
    return `${cleanPrefix}/${suffix}`;
  }

  connect(brokerUrl, topicPrefix) {
    this.brokerUrl = brokerUrl.trim();
    this.topicPrefix = topicPrefix.trim() || "lf_dariyan_robot";

    if (this.client) {
      this.disconnect();
    }

    if (typeof window.mqtt === "undefined") {
      this.onLog("Library MQTT.js belum termuat (cek koneksi internet atau pakai Mode Simulasi).", "warn");
      this.onStatusChange(false, "NO LIB");
      return;
    }

    this.onLog(`Menghubungkan MQTT ke ${this.brokerUrl} ...`, "info");
    this.onStatusChange(false, "CONNECTING");

    try {
      const clientId = "lf_studio_" + Math.random().toString(16).slice(2, 8);
      this.client = window.mqtt.connect(this.brokerUrl, {
        clientId,
        clean: true,
        connectTimeout: 5000,
        reconnectPeriod: 4000
      });

      this.client.on("connect", () => {
        this.connected = true;
        this.onStatusChange(true, "CONNECTED");
        this.onLog(`MQTT terhubung (${this.brokerUrl})`, "ok");

        const subs = [this.topic("telemetry"), this.topic("mission")];
        this.client.subscribe(subs, (err) => {
          if (!err) {
            this.onLog(`Subscribe: ${subs.join(", ")}`, "ok");
          }
        });
      });

      this.client.on("message", (topic, payload) => {
        const text = payload.toString();
        this.onMessage(topic, text);
      });

      this.client.on("error", (err) => {
        this.onLog(`MQTT Error: ${err.message || err}`, "err");
      });

      this.client.on("close", () => {
        if (this.connected) {
          this.onLog("Koneksi MQTT terputus.", "warn");
        }
        this.connected = false;
        this.onStatusChange(false, "DISCONNECTED");
      });
    } catch (e) {
      this.onLog(`Gagal inisialisasi MQTT: ${e.message}`, "err");
      this.onStatusChange(false, "ERROR");
    }
  }

  disconnect() {
    if (this.client) {
      try { this.client.end(true); } catch (_) {}
      this.client = null;
    }
    this.connected = false;
    this.onStatusChange(false, "DISCONNECTED");
  }

  publish(suffix, payload, simMode = false) {
    const fullTopic = this.topic(suffix);
    const msg = typeof payload === "string" ? payload : JSON.stringify(payload);

    if (simMode) {
      this.onLog(`[SIM MQTT PUB] ${fullTopic} -> ${msg}`, "ok");
      return true;
    }

    if (!this.client || !this.connected) {
      this.onLog(`Gagal publish (${fullTopic}): MQTT belum terhubung.`, "warn");
      return false;
    }

    this.client.publish(fullTopic, msg, { qos: 1 });
    this.onLog(`[MQTT PUB] ${fullTopic} -> ${msg}`, "ok");
    return true;
  }
}

window.RobotMqttClient = RobotMqttClient;
