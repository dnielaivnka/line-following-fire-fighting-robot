
import cv2
import time
import threading
from pathlib import Path

from flask import Flask, Response, jsonify, send_from_directory
from ultralytics import YOLO
import paho.mqtt.client as mqtt


# ==================================================
# 1. CONFIGURATION
# ==================================================

BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIR = BASE_DIR.parent / "frontend"
MODEL_PATH = BASE_DIR / "best.pt"

# MQTT
MQTT_BROKER = "127.0.0.1"
MQTT_PORT = 1883
MQTT_TOPIC = "robot/command"

# Camera
CAMERA_INDEX = 0
CAMERA_WIDTH = 1280
CAMERA_HEIGHT = 720

# YOLO
CONFIDENCE_THRESHOLD = 0.10
IMAGE_SIZE = 960

# Validasi dua kali
REQUIRED_DETECTIONS = 2
SAMPLE_INTERVAL = 0.5

# Flask
HOST = "127.0.0.1"
PORT = 5000


# ==================================================
# 2. FLASK & SHARED STATE
# ==================================================

app = Flask(__name__)

state_lock = threading.Lock()
latest_frame = None
stop_event = threading.Event()

state = {
    "camera_ready": False,
    "camera_error": None,
    "fire_detected": False,
    "confidence": 0.0,
    "fire_count": 0,
    "required_count": REQUIRED_DETECTIONS,
    "confirmed": False,
    "start_sent": False,
    "mqtt_connected": False,
    "message": "Menunggu kamera..."
}


# ==================================================
# 3. DASHBOARD ROUTES
# ==================================================

@app.route("/")
def index():
    return send_from_directory(
        FRONTEND_DIR,
        "index.html"
    )


@app.route("/style.css")
def style():
    return send_from_directory(
        FRONTEND_DIR,
        "style.css"
    )


@app.route("/script.js")
def script():
    return send_from_directory(
        FRONTEND_DIR,
        "script.js"
    )


@app.route("/api/status")
def api_status():

    with state_lock:
        current_state = state.copy()

    return jsonify(current_state)


# ==================================================
# 4. CAMERA VIDEO STREAM
# ==================================================

def generate_frames():

    global latest_frame

    while not stop_event.is_set():

        with state_lock:

            if latest_frame is None:
                frame = None
            else:
                frame = latest_frame.copy()

        if frame is None:

            time.sleep(0.05)
            continue

        success, buffer = cv2.imencode(
            ".jpg",
            frame
        )

        if success:

            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n\r\n"
                + buffer.tobytes()
                + b"\r\n"
            )

        time.sleep(0.03)


@app.route("/video_feed")
def video_feed():

    return Response(
        generate_frames(),
        mimetype="multipart/x-mixed-replace; boundary=frame"
    )


# ==================================================
# 5. MQTT CALLBACK
# ==================================================

def on_connect(
    client,
    userdata,
    flags,
    reason_code,
    properties
):

    connected = (reason_code == 0)

    with state_lock:
        state["mqtt_connected"] = connected

    if connected:
        print("[MQTT] Broker connected!")
    else:
        print("[MQTT ERROR] Connection failed:", reason_code)


def on_disconnect(
    client,
    userdata,
    disconnect_flags,
    reason_code,
    properties
):

    with state_lock:
        state["mqtt_connected"] = False

    print("[MQTT] Broker disconnected.")


# ==================================================
# 6. CAMERA + YOLO WORKER
# ==================================================

def camera_worker(model, fire_ids, mqtt_client):

    global latest_frame

    camera = cv2.VideoCapture(
        CAMERA_INDEX,
        cv2.CAP_DSHOW
    )

    camera.set(
        cv2.CAP_PROP_FRAME_WIDTH,
        CAMERA_WIDTH
    )

    camera.set(
        cv2.CAP_PROP_FRAME_HEIGHT,
        CAMERA_HEIGHT
    )

    if not camera.isOpened():

        with state_lock:
            state["camera_error"] = "Webcam gagal dibuka."
            state["message"] = "Kamera tidak tersedia."

        print("[ERROR] Webcam gagal dibuka!")
        camera.release()
        return

    print("[CAMERA] Webcam active!")

    with state_lock:
        state["camera_ready"] = True
        state["camera_error"] = None
        state["message"] = "Kamera aktif. Arahkan ke api lilin."

    # Detection variables
    fire_count = 0
    confirmed = False
    start_sent = False

    last_sample_time = 0
    last_publish_attempt = 0

    previous_count = 0

    try:

        while not stop_event.is_set():

            ret, frame = camera.read()

            if not ret:
                print("[ERROR] Gagal membaca frame.")
                time.sleep(0.05)
                continue

            # --------------------------------------
            # YOLO DETECTION
            # --------------------------------------

            results = model.predict(

                source=frame,

                imgsz=IMAGE_SIZE,

                conf=CONFIDENCE_THRESHOLD,

                iou=0.45,

                classes=fire_ids,

                device="cpu",

                verbose=False

            )

            result = results[0]

            output = result.plot()

            fire_detected = False
            best_confidence = 0.0

            if result.boxes is not None:

                for box in result.boxes:

                    confidence = float(box.conf[0])

                    fire_detected = True

                    best_confidence = max(
                        best_confidence,
                        confidence
                    )

            current_time = time.monotonic()

            # --------------------------------------
            # VALIDASI 2 KALI
            # --------------------------------------

            if (
                not confirmed
                and current_time - last_sample_time >= SAMPLE_INTERVAL
            ):

                last_sample_time = current_time

                previous_count = fire_count

                if fire_detected:

                    fire_count = min(
                        fire_count + 1,
                        REQUIRED_DETECTIONS
                    )

                    print(
                        f"[DETECTION] FIRE "
                        f"{fire_count}/{REQUIRED_DETECTIONS}"
                    )

                else:

                    fire_count = 0

                    if previous_count > 0:
                        print("[INFO] Api tidak terdeteksi. Hitungan reset.")

                if fire_count >= REQUIRED_DETECTIONS:

                    confirmed = True

                    print("\n[FIRE CONFIRMED] API TERKONFIRMASI 2/2!")

            # --------------------------------------
            # MQTT SEND START
            # --------------------------------------

            if (
                confirmed
                and not start_sent
                and current_time - last_publish_attempt >= 1.5
            ):

                last_publish_attempt = current_time

                if mqtt_client.is_connected():

                    print("[MQTT] Mengirim START...")

                    try:

                        info = mqtt_client.publish(
                            MQTT_TOPIC,
                            payload="START",
                            qos=1,
                            retain=False
                        )

                        if info.rc == mqtt.MQTT_ERR_SUCCESS:

                            info.wait_for_publish(timeout=3)

                            if info.is_published():

                                start_sent = True

                                print("[MQTT SUCCESS] START terkirim!")
                                print("[MQTT TOPIC]", MQTT_TOPIC)
                                print("[MQTT MESSAGE] START")
                                print("[ROBOT] Perintah START berhasil dikirim!")

                            else:

                                print("[MQTT ERROR] Publish belum terkonfirmasi.")

                        else:

                            print("[MQTT ERROR] Publish gagal.")

                    except Exception as error:

                        print("[MQTT ERROR]", error)

                else:

                    print("[MQTT] Menunggu koneksi broker...")

            # --------------------------------------
            # DASHBOARD STATUS
            # --------------------------------------

            if start_sent:

                display_status = "START SENT"
                color = (0, 165, 255)
                message = "Perintah START berhasil dikirim!"

            elif confirmed:

                display_status = "FIRE CONFIRMED 2/2"
                color = (0, 0, 255)
                message = "Api terkonfirmasi. Mengirim START..."

            elif fire_detected:

                display_status = f"FIRE DETECTED {fire_count}/2"
                color = (0, 255, 255)
                message = "Api terdeteksi. Melakukan validasi..."

            else:

                display_status = "WAITING FOR FIRE"
                color = (0, 255, 0)
                message = "Arahkan kamera ke api lilin."

            cv2.putText(
                output,
                display_status,
                (20, 40),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.8,
                color,
                2
            )

            cv2.putText(
                output,
                f"Detection: {fire_count}/{REQUIRED_DETECTIONS}",
                (20, 75),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.7,
                color,
                2
            )

            cv2.putText(
                output,
                f"Confidence: {best_confidence:.2f}",
                (20, 110),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.7,
                color,
                2
            )

            # Update shared state
            with state_lock:

                state["fire_detected"] = fire_detected

                state["confidence"] = round(
                    best_confidence,
                    3
                )

                state["fire_count"] = fire_count

                state["confirmed"] = confirmed

                state["start_sent"] = start_sent

                state["mqtt_connected"] = mqtt_client.is_connected()

                state["message"] = message

                latest_frame = output.copy()

    except Exception as error:

        print("[CAMERA ERROR]", error)

        with state_lock:
            state["camera_error"] = str(error)
            state["message"] = "Terjadi kesalahan kamera."

    finally:

        camera.release()

        with state_lock:
            state["camera_ready"] = False

        print("[CAMERA] Camera stopped.")


# ==================================================
# 7. START APPLICATION
# ==================================================

def main():

    print("\n========================================")
    print(" FIRE DETECTION DASHBOARD + MQTT")
    print(" ROBOT LINE FOLLOWER")
    print("========================================")

    # Load YOLO
    print("[INFO] Loading YOLO model...")

    if not MODEL_PATH.exists():
        raise FileNotFoundError(MODEL_PATH)

    model = YOLO(str(MODEL_PATH))

    print("[SUCCESS] YOLO loaded!")
    print("[INFO] Classes:", model.names)

    fire_ids = [
        idx
        for idx, name in model.names.items()
        if "fire" in str(name).lower()
    ]

    if not fire_ids:
        raise RuntimeError("Kelas FIRE tidak ditemukan!")

    print("[SUCCESS] Fire class:", fire_ids)

    # MQTT setup
    mqtt_client = mqtt.Client(
        callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
        client_id="fire_detection_dashboard"
    )

    mqtt_client.on_connect = on_connect
    mqtt_client.on_disconnect = on_disconnect

    mqtt_client.reconnect_delay_set(
        min_delay=1,
        max_delay=5
    )

    print("[INFO] Connecting to MQTT broker...")

    mqtt_client.connect_async(
        MQTT_BROKER,
        MQTT_PORT,
        keepalive=60
    )

    mqtt_client.loop_start()

    # Start camera thread
    worker = threading.Thread(
        target=camera_worker,
        args=(model, fire_ids, mqtt_client),
        daemon=True
    )

    worker.start()

    print("\n========================================")
    print("[READY] Dashboard server starting...")
    print(f"[URL] http://{HOST}:{PORT}")
    print("[MQTT TOPIC]", MQTT_TOPIC)
    print("========================================\n")

    try:

        app.run(
            host=HOST,
            port=PORT,
            debug=False,
            threaded=True,
            use_reloader=False
        )

    finally:

        stop_event.set()

        mqtt_client.disconnect()
        mqtt_client.loop_stop()

        worker.join(timeout=3)


if __name__ == "__main__":

    main()
