# ESP32 Classroom / Hostel Beacon

The beacon runs attendance over BLE, stores records in LittleFS, and keeps its
room, mode, and HMAC keys in ESP32 NVS. It disables Wi-Fi at startup and does
not require an Internet connection in the room.

## Firmware setup

1. Install Arduino IDE 2.x or Arduino CLI, the Espressif `esp32:esp32` core,
   **NimBLE-Arduino** by h2zero (2.x), and **ArduinoJson** 7.x.
2. Select an ESP32 board and a partition scheme that provides a LittleFS
   partition. Confirm the selected scheme exposes the `spiffs` data partition
   label used by the Arduino ESP32 LittleFS implementation. Leave sufficient
   space for the application and attendance records; fixed-size 64-byte records
   use approximately 1 MiB per 16,000 students.
3. Use the Beacon Manager USB console to flash the four generated images and
   provision the room/wing ID, mode, and tenant HMAC key. Do not define room IDs
   or production secrets as compile-time macros or commit them to source.
4. For offline ticket expiry, connect a battery-backed DS3231 RTC at I2C
   address `0x68` (default SDA GPIO 21, SCL GPIO 22) and set its clock to
   trusted UTC. Override the pins with `RTC_SDA_PIN` and `RTC_SCL_PIN` if
   required. The beacon rejects faculty tickets if the clock is unset or the
   RTC oscillator-stop flag is set.

The GitHub Actions workflow at `.github/workflows/build-esp32-firmware.yml`
compiles this sketch and publishes `bootloader.bin`, `partitions.bin`,
`boot_app0.bin`, `firmware.bin`, and `manifest.json` as a build artifact. If the
repository has the documented `R2_*` Actions secrets configured, it also
uploads the images to the `firmware/classroom/` prefix in R2.

## USB serial provisioning

Open the USB serial port at **115200 baud** and send one JSON object per line.
Each response is one JSON object terminated by a newline.

```json
{"cmd":"GET_INFO"}
{"cmd":"SET_CONFIG","room_id":"LHC-101","secret":"<tenant HMAC secret>","previous_secret":"<optional prior secret>","mode":"classroom"}
{"cmd":"RESET_SESSION"}
{"cmd":"FACTORY_RESET"}
```

`room_id` must be 1–12 ASCII letters, digits, dots, underscores, or hyphens.
`secret` must contain at least 32 characters. `mode` is `classroom` or
`hostel`. `GET_INFO` reports the MAC address, room, mode, state, session,
check-in count, firmware version, and whether the node is provisioned.
`RESET_SESSION` clears the current session and stored records but retains
configuration. `FACTORY_RESET` clears the session and all NVS configuration.

## BLE service

The service UUID is `4fafc201-1fb5-459e-8fcc-c5c9c331914b`:

| Characteristic | UUID | Properties |
| --- | --- | --- |
| Session control | `beb5483e-36e1-4688-b7f5-ea07361b26a8` | Write, Indicate |
| Student check-in | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` | Write, Indicate |
| Dump stream | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` | Notify |
| Admin control | `6e400004-b5a3-f393-e0a9-e50e24dcca9e` | Write, Indicate |

The BLE advertisement includes protocol version 1, state, room ID, session ID,
rolling nonce, and checked-in count. The 15-second nonce is not an
authentication secret; it prevents accepting stale student check-in packets.

Faculty control writes use pipe-delimited commands:

```text
START_SESSION|faculty_id|course_code|session_id_hex|expires_at_unix|faculty_hmac_ticket
END_SESSION|faculty_id|session_id_hex|expires_at_unix|faculty_hmac_ticket
ACK_DUMP|faculty_id|session_id_hex|expires_at_unix|faculty_hmac_ticket
```

The faculty ticket is an HMAC-SHA256 hex digest of `faculty_id:expires_at_unix`.
During key rotation, the active and previous tenant keys are both accepted until
the migration completes. The ESP32 validates expiry against the trusted RTC.

The student check-in packet is 44 bytes: padded `roll_no[16]`,
`device_key_hash[16]`, `session_id[8]`, and `rolling_nonce[4]`. The beacon
persists each accepted 64-byte record before indicating a 32-byte receipt. A
session record contains the 48-byte payload followed by the first 16 bytes of
its HMAC-SHA256 signature. Session metadata and records are recovered on boot;
the beacon retains them until a valid `ACK_DUMP`.

The admin characteristic accepts signed JSON commands for `RESET_SESSION`,
`SET_ROOM_ID`, and `ROTATE_SECRET`. Each signature authenticates
`ADMIN:<op>:<nonce>` using HMAC-SHA256. The short-lived nonce also binds the
command arguments and is rejected if expired or replayed. Obtain signed
commands only through the authenticated backend provisioning endpoint.
