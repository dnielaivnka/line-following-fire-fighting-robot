
const cameraBadge = document.getElementById("cameraBadge");

const fireBadge = document.getElementById("fireBadge");

const mqttBadge = document.getElementById("mqttBadge");

const robotBadge = document.getElementById("robotBadge");

const countValue = document.getElementById("countValue");

const progressBar = document.getElementById("progressBar");

const step1 = document.getElementById("step1");

const step2 = document.getElementById("step2");

const confidenceValue = document.getElementById("confidenceValue");

const cameraMessage = document.getElementById("cameraMessage");

const detectionMessage = document.getElementById("detectionMessage");

const mqttMessage = document.getElementById("mqttMessage");

const commandValue = document.getElementById("commandValue");

const robotMessage = document.getElementById("robotMessage");


function setBadge(element, text, status) {

    element.textContent = text;

    element.className = element.className
        .split(" ")
        .filter(item => ![
            "success",
            "warning",
            "error",
            "neutral",
            "running"
        ].includes(item))
        .join(" ");

    if (status) {
        element.classList.add(status);
    }
}


async function updateDashboard() {

    try {

        const response = await fetch(
            "/api/status",
            { cache: "no-store" }
        );

        if (!response.ok) {
            throw new Error("Gagal mengambil status backend");
        }

        const data = await response.json();


        // ======================================
        // CAMERA STATUS
        // ======================================

        if (data.camera_ready) {

            setBadge(
                cameraBadge,
                "CAMERA ONLINE",
                "success"
            );

        } else if (data.camera_error) {

            setBadge(
                cameraBadge,
                "CAMERA ERROR",
                "error"
            );

        } else {

            setBadge(
                cameraBadge,
                "CONNECTING",
                "warning"
            );

        }

        cameraMessage.textContent =
            data.camera_error || data.message;


        // ======================================
        // DETECTION COUNTER
        // ======================================

        const count = Math.min(
            data.fire_count,
            2
        );

        countValue.textContent = count;

        progressBar.style.width =
            (count / 2 * 100) + "%";

        step1.classList.toggle(
            "active",
            count >= 1
        );

        step2.classList.toggle(
            "active",
            count >= 2
        );


        // ======================================
        // CONFIDENCE
        // ======================================

        confidenceValue.textContent =
            "Confidence: " +
            (data.fire_detected
                ? Number(data.confidence).toFixed(2)
                : "--"
            );


        // ======================================
        // FIRE STATUS
        // ======================================

        if (data.start_sent) {

            setBadge(
                fireBadge,
                "FIRE CONFIRMED",
                "success"
            );

            detectionMessage.textContent =
                "Api berhasil divalidasi 2/2. START telah dikirim.";

        } else if (data.confirmed) {

            setBadge(
                fireBadge,
                "CONFIRMED",
                "success"
            );

            detectionMessage.textContent =
                "Deteksi 2/2 berhasil. Sedang mengirim START ke MQTT.";

        } else if (data.fire_detected) {

            setBadge(
                fireBadge,
                "FIRE DETECTED",
                "warning"
            );

            detectionMessage.textContent =
                "Api terdeteksi. Proses validasi " +
                count + "/2.";

        } else {

            setBadge(
                fireBadge,
                "WAITING",
                "neutral"
            );

            detectionMessage.textContent =
                "Menunggu api lilin terdeteksi oleh kamera.";

        }


        // ======================================
        // MQTT STATUS
        // ======================================

        if (data.mqtt_connected) {

            setBadge(
                mqttBadge,
                "CONNECTED",
                "success"
            );

            mqttMessage.textContent =
                "Terhubung dengan Mosquitto Broker.";

        } else {

            setBadge(
                mqttBadge,
                "DISCONNECTED",
                "error"
            );

            mqttMessage.textContent =
                "Menunggu koneksi Mosquitto Broker.";

        }


        // ======================================
        // ROBOT COMMAND
        // ======================================

        if (data.start_sent) {

            commandValue.textContent = "START";

            setBadge(
                robotBadge,
                "START SENT",
                "running"
            );

            robotMessage.textContent =
                "Perintah START telah dikirim melalui MQTT. Menunggu respons ESP32.";

        } else {

            commandValue.textContent = "WAITING";

            setBadge(
                robotBadge,
                "STANDBY",
                "neutral"
            );

            robotMessage.textContent =
                "Robot menunggu perintah START.";

        }

    } catch (error) {

        console.error(
            "Dashboard Error:",
            error
        );

        setBadge(
            cameraBadge,
            "BACKEND OFFLINE",
            "error"
        );

    }

}


// Update dashboard setiap 300 ms

updateDashboard();

setInterval(
    updateDashboard,
    300
);
