# Building DEFENX ESP32 firmware

The repository includes a PlatformIO build for the ESP32 DevKit:

```powershell
Copy-Item firmware/esp32_rover/config.example.h firmware/esp32_rover/config.h
python -m pip install platformio
pio run -e esp32dev
# Connect the ESP32 over USB, identify its port, then replace COM5 as needed:
pio run -e esp32dev -t upload --upload-port COM5
pio device monitor -b 115200 --port COM5
```

The example configuration is only for compilation. Fill in Wi-Fi credentials, the Worker hostname, the registered device secret, and the trusted CA PEM in a local `config.h` before use. Never commit `config.h`.

## First connection

1. Sign in to the DEFENX dashboard as an administrator and open **DEVICES**.
2. In **ESP32 DEVICE PROVISIONING**, register the device ID you will use (for example `ROVER-01`) with role **Rover**.
3. Copy its generated secret immediately; the backend shows it only once. The **COPY DEVICE SETTINGS** button formats the device ID, secret, hostname, and TLS settings for the local configuration.
4. From the repository root, copy `firmware/esp32_rover/config.example.h` to `firmware/esp32_rover/config.h`. Paste the copied settings into it and set `WIFI_SSID`, `WIFI_PASSWORD`, and `TLS_ROOT_CA`.
5. `TLS_ROOT_CA` must contain the trusted PEM CA certificate validating the deployed Cloudflare Worker certificate chain. Certificate verification is required; do not disable it. Keep `config.h` local and untracked.
6. Build with `pio run -e esp32dev`. Connect the ESP32 over USB and upload with `pio run -e esp32dev -t upload --upload-port COM5`, replacing `COM5` with the port shown for your board.
7. Open the serial monitor at 115200 baud. Allow Wi-Fi and NTP to connect; then check **DEVICES** for a fresh heartbeat and **ONLINE** status.

If it stays offline, check the device ID and key match, Wi-Fi credentials, TLS CA, network access to the Worker, and NTP clock. Confirm the Worker has `FLEET_MASTER_SECRET` set. If a key was lost or rotated, update `DEVICE_SECRET` in `config.h` and flash again.

Every pull request that changes the firmware runs the same compile in GitHub Actions. A successful compile does not verify wiring, sensor calibration, TLS connectivity, rover motion, or safety behavior on physical hardware.
