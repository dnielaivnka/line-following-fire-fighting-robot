# Line-Following Fire-Fighting Robot

Team robotics project at Universitas Pendidikan Indonesia, Purwakarta. An ESP32-S2 line-following robot that finds and extinguishes a flame autonomously, with a web dashboard for live telemetry, PID tuning and camera-based fire verification over MQTT.

**Result:** full mission (start, extinguish, return) in about 19 seconds in the recorded demo run. Second-best robot in the cohort at the course demonstration, 2026.

![Line-following fire-fighting robot](media/robot-top.jpg)

## Demo

[![Demo run: approach, flame found, flame out, return](media/demo-run.jpg)](media/demo-run.mp4)

[Watch the demo video](media/demo-run.mp4) (20 s)

## Mission flow

| Phase | What happens |
|---|---|
| 1. Standby | The webcam watches the arena. When a flame stays detected for 2 seconds, the dashboard sends `START_FIRE_MISSION` over MQTT. |
| 2. Search and extinguish | The robot follows the line, locates the flame with five digital flame sensors, stops and turns on the fan. |
| 3. Return | The robot reports `FIRE_EXTINGUISHED`, follows the line back and reports `COMPLETE`. |

## Components

| Folder | Content |
|---|---|
| `web-dashboard/` | Web control panel: live telemetry, line-sensor and error charts, PID tuning (Kp, Ki, Kd), manual drive, five-sensor flame panel, webcam fire detection with multi-layer filtering, MQTT over WebSocket (HiveMQ) |
| `fire-detection-yolo/` | Flask service that runs a YOLO fire-detection model on the camera stream, confirms a detection twice, and publishes the mission command over MQTT |

ESP32 firmware is maintained separately and is not part of this repository.

## My contribution

- Developed and tuned the PID line-following control (Kp, Ki, Kd) to improve stability and reduce overshoot.
- Programmed and integrated the ESP32-S2 firmware for sensor acquisition, motor control and the autonomous fire-fighting sequence.
- Integrated MQTT (HiveMQ) for real-time telemetry between the ESP32 and the web dashboard.
- Built the webcam fire detection used to verify a flame before a mission starts.
- Tested, debugged and tuned parameters to improve overall robot performance.

## Tech stack

ESP32-S2 · Arduino IDE · C/C++ · PID control · MQTT (HiveMQ, Mosquitto) · JavaScript · HTML/CSS · Python · Flask · OpenCV · YOLO (Ultralytics)

## Dashboard

Screenshots taken in the dashboard's simulation mode, without the robot connected.

| Mission control | PID tuning |
|---|---|
| ![Mission control page](media/dashboard-mission.jpg) | ![PID tuning page](media/dashboard-pid.jpg) |

**Fire detection page:** webcam view, confidence threshold and two-step confirmation before the MQTT trigger is sent.

![Fire detection page](media/dashboard-fire-detection.jpg)

## Hardware

| Front: 8-channel line sensor, 5-way flame sensor, fan | Assembly and wiring |
|---|---|
| ![Robot front](media/robot-front.jpg) | ![Robot assembly](media/robot-assembly.jpg) |
