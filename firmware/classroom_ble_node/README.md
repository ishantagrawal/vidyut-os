# Zero-Internet Classroom BLE Beacon

This ESP32 sketch runs attendance entirely over BLE and local LittleFS storage. It never uses Wi-Fi or an Internet service.

## Setup

1. Install Arduino IDE 2.x and the **NimBLE-Arduino** library by h2zero (2.x series) from Library Manager.
2. Select an ESP32 board supported by the installed NimBLE-Arduino release. Use the board's normal Arduino ESP32 core and upload `classroom_ble_node.ino`.
3. Configure the partition scheme to include LittleFS. The partition must leave space for the sketch and a LittleFS data partition large enough for the expected attendance volume. Records are fixed at 64 bytes; 1 MiB stores roughly 16,000 records.
4. Configure `ROOM_ID`, `BEACON_COMPANY_ID`, and `BEACON_HMAC_SECRET` as build-time definitions. `ROOM_ID` is 1-12 UTF-8 bytes. `BEACON_COMPANY_ID` must be your organization's Bluetooth SIG-assigned company identifier (the default `0xFFFF` is for local development only). `BEACON_HMAC_SECRET` must be at least 32 bytes and must exactly match the backend `CLASSROOM_BEACON_HMAC_SECRET`. Do not commit the production secret or distribute it with the mobile app.
5. Connect a battery-backed DS3231 RTC at I2C address `0x68` (default SDA GPIO 21, SCL GPIO 22) and set its clock to trusted UTC before use. Override the pins with `RTC_SDA_PIN` and `RTC_SCL_PIN` if needed. The firmware rejects faculty tickets if the RTC oscillator-stop flag is set or its clock is unset; without a battery-backed clock, a power flicker would make offline ticket-expiry checks unsafe.

For Arduino CLI, add the definitions to the build command, for example:

```powershell
arduino-cli compile --fqbn esp32:esp32:esp32 `
  --build-property "compiler.cpp.extra_flags=-DROOM_ID=\"LHC-101\" -DBEACON_COMPANY_ID=0xFFFF -DBEACON_HMAC_SECRET=\"replace-with-provisioned-secret\"" `
  firmware\classroom_ble_node
```

Provide the secret through a local, access-controlled build configuration rather than shell history in production. Every beacon provisioned with the same verification secret can sign attendance records for that deployment; protect beacon firmware and physical access accordingly.

## BLE protocol

The beacon exposes service `4fafc201-1fb5-459e-8fcc-c5c9c331914b`, control `beb5483e-36e1-4688-b7f5-ea07361b26a8`, check-in `6e400002-b5a3-f393-e0a9-e50e24dcca9e`, and dump `6e400003-b5a3-f393-e0a9-e50e24dcca9e`. The service UUID is advertised in the primary advertisement and the manufacturer-data frame is placed in the scan response. To fit the 31-byte legacy scan-response limit, the frame's first byte packs protocol version in bits 7-6 (`01` means version 1), state in bit 5, and room length in bits 3-0; bits 4 is reserved. The remainder is `[room_id][session_id:8][rolling_nonce:4][checked_in_count:uint16-le]`. The complete frame is `[packed_header:1][room_id:1..12][session_id:8][rolling_nonce:4][checked_in_count:2]`. The rolling nonce changes every 15 seconds.

Faculty control writes are UTF-8 pipe-delimited commands:

```text
START_SESSION|faculty_id|course_code|session_id_hex|expires_at_unix|faculty_hmac_ticket
END_SESSION|faculty_id|session_id_hex|expires_at_unix|faculty_hmac_ticket
ACK_DUMP|faculty_id|session_id_hex|expires_at_unix|faculty_hmac_ticket
```

`faculty_hmac_ticket` is the lowercase 64-character HMAC-SHA256 hex digest of `faculty_id:expires_at_unix`. The beacon checks the ticket and expiry offline. It returns an indication for each control command; END_SESSION first indicates a little-endian `uint16` record count, then notifies the stored records.

The check-in write is 44 bytes: padded `roll_no[16]`, `device_key_hash[16]`, `session_id[8]`, and `rolling_nonce[4]`. The stored 64-byte record is `roll_no[16]`, device hash `[16]`, session `[8]`, nonce `[4]`, elapsed seconds `[2]` little-endian, signed RSSI `[1]`, flags `[1]`, and `HMAC-SHA256(secret, first_48_bytes)[:16]`. The student receipt indication is the full 32-byte HMAC-SHA256 of the completed 64-byte record.

Each accepted record is flushed to `/session_records.bin` before the receipt is indicated. `/session_state.txt` preserves active/offload-pending session metadata. RAM deduplication sets are rebuilt from records at boot. The beacon retains both files until it validates the faculty ticket on ACK_DUMP; only then does it clear the session and return to IDLE.

