#include <Arduino.h>
#include <WiFi.h>
#include <LittleFS.h>
#include <Wire.h>
#include <NimBLEDevice.h>
#include <mbedtls/md.h>
#include <esp_system.h>
#include <host/ble_hs.h>
#include <algorithm>
#include <time.h>
#include <vector>
#include <sys/time.h>

#ifndef ROOM_ID
#define ROOM_ID "LHC-101"
#endif

#ifndef BEACON_HMAC_SECRET
#define BEACON_HMAC_SECRET ""
#endif

#ifndef BEACON_COMPANY_ID
#define BEACON_COMPANY_ID 0xFFFF
#endif

#ifndef RTC_SDA_PIN
#define RTC_SDA_PIN 21
#endif

#ifndef RTC_SCL_PIN
#define RTC_SCL_PIN 22
#endif

static const char *SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
static const char *CTRL_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
static const char *CHECKIN_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
static const char *DUMP_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
static const char *RECORDS_PATH = "/session_records.bin";
static const char *STATE_PATH = "/session_state.txt";
static const uint32_t NONCE_ROTATION_MS = 15000;
static const uint8_t RECORD_BYTES = 64;

NimBLECharacteristic *controlCharacteristic;
NimBLECharacteristic *checkinCharacteristic;
NimBLECharacteristic *dumpCharacteristic;
bool activeSession = false;
bool dumpStreamed = false;
bool rtcReady = false;
String sessionId;
String facultyId;
uint64_t sessionStartedMs = 0;
uint32_t nonceStartedMs = 0;
uint8_t rollingNonce[4] = {0};
uint16_t checkedInCount = 0;
std::vector<String> seenRollNumbers;
std::vector<String> seenDeviceHashes;
uint32_t lastAdvertisementMs = 0;

String toHex(const uint8_t *bytes, size_t length) {
  static const char digits[] = "0123456789abcdef";
  String result;
  result.reserve(length * 2);
  for (size_t i = 0; i < length; ++i) {
    result += digits[bytes[i] >> 4];
    result += digits[bytes[i] & 0x0f];
  }
  return result;
}

bool fromHex(const String &value, uint8_t *output, size_t outputLength) {
  if (value.length() != outputLength * 2) return false;
  for (size_t i = 0; i < outputLength; ++i) {
    char pair[3] = {value[i * 2], value[i * 2 + 1], 0};
    char *end = nullptr;
    long parsed = strtol(pair, &end, 16);
    if (end == pair || *end != '\0') return false;
    output[i] = static_cast<uint8_t>(parsed);
  }
  return true;
}

bool hmacSha256(const uint8_t *data, size_t length, uint8_t output[32]) {
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!info || strlen(BEACON_HMAC_SECRET) < 32) return false;
  return mbedtls_md_hmac(info,
      reinterpret_cast<const uint8_t *>(BEACON_HMAC_SECRET),
      strlen(BEACON_HMAC_SECRET), data, length, output) == 0;
}

uint8_t bcdToDecimal(uint8_t value) {
  return static_cast<uint8_t>((value >> 4) * 10 + (value & 0x0f));
}

bool initializeTrustedClock() {
  Wire.begin(RTC_SDA_PIN, RTC_SCL_PIN);
  Wire.beginTransmission(0x68);
  Wire.write(0x0f);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(0x68, 1) != 1) return false;
  uint8_t status = Wire.read();
  if ((status & 0x80) != 0) return false;

  Wire.beginTransmission(0x68);
  Wire.write(0x00);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(0x68, 7) != 7) return false;
  uint8_t seconds = bcdToDecimal(Wire.read() & 0x7f);
  uint8_t minutes = bcdToDecimal(Wire.read() & 0x7f);
  uint8_t hours = bcdToDecimal(Wire.read() & 0x3f);
  Wire.read();
  uint8_t day = bcdToDecimal(Wire.read() & 0x3f);
  uint8_t month = bcdToDecimal(Wire.read() & 0x1f);
  uint8_t year = bcdToDecimal(Wire.read());
  if (year > 99 || month < 1 || month > 12 || day < 1 || day > 31
      || hours > 23 || minutes > 59 || seconds > 59) return false;

  setenv("TZ", "UTC0", 1);
  tzset();
  struct tm clockParts = {};
  clockParts.tm_year = 100 + year;
  clockParts.tm_mon = month - 1;
  clockParts.tm_mday = day;
  clockParts.tm_hour = hours;
  clockParts.tm_min = minutes;
  clockParts.tm_sec = seconds;
  time_t epoch = mktime(&clockParts);
  if (epoch < 1735689600) return false;
  struct timeval currentTime = {epoch, 0};
  if (settimeofday(&currentTime, nullptr) != 0) return false;
  return true;
}

bool verifyFacultyTicket(const String &id, uint64_t expiresAt, const String &ticket) {
  if (!rtcReady || expiresAt <= static_cast<uint64_t>(time(nullptr))) return false;
  String message = id + ":" + String(static_cast<unsigned long>(expiresAt));
  uint8_t digest[32];
  uint8_t supplied[32];
  if (!hmacSha256(reinterpret_cast<const uint8_t *>(message.c_str()), message.length(), digest)
      || !fromHex(ticket, supplied, sizeof(supplied))) return false;
  return mbedtls_ct_memcmp(digest, supplied, sizeof(digest)) == 0;
}

void persistState() {
  File state = LittleFS.open(STATE_PATH, "w");
  if (!state) return;
  state.printf("%d\n%s\n%s\n%llu\n",
      activeSession ? 1 : 0,
      sessionId.c_str(),
      facultyId.c_str(),
      static_cast<unsigned long long>(sessionStartedMs));
  state.close();
}

void restoreSession() {
  bool restoredState = false;
  if (LittleFS.exists(STATE_PATH)) {
    File state = LittleFS.open(STATE_PATH, "r");
    if (state) {
      restoredState = true;
      activeSession = state.readStringUntil('\n').toInt() == 1;
      sessionId = state.readStringUntil('\n');
      facultyId = state.readStringUntil('\n');
      sessionStartedMs = strtoull(state.readStringUntil('\n').c_str(), nullptr, 10);
      state.close();
    }
  }
  seenRollNumbers.clear();
  seenDeviceHashes.clear();
  checkedInCount = 0;
  if (!LittleFS.exists(RECORDS_PATH)) return;
  File records = LittleFS.open(RECORDS_PATH, "r");
  if (!records) return;
  uint8_t record[RECORD_BYTES];
  while (records.read(record, RECORD_BYTES) == RECORD_BYTES) {
    char roll[17] = {0};
    memcpy(roll, record, 16);
    String rollNumber(roll);
    String deviceHash = toHex(record + 16, 16);
    if (rollNumber.length() && !rollNumber.startsWith("!")) {
      seenRollNumbers.push_back(rollNumber);
      seenDeviceHashes.push_back(deviceHash);
      ++checkedInCount;
      if (sessionId.isEmpty()) sessionId = toHex(record + 32, 8);
    }
  }
  records.close();
  if (!restoredState && sessionId.length() == 16 && LittleFS.exists(RECORDS_PATH)) {
    activeSession = true;
    persistState();
  }
  if (activeSession) sessionStartedMs = millis();
}

void rotateNonceIfNeeded() {
  uint32_t now = millis();
  if (now - nonceStartedMs < NONCE_ROTATION_MS) return;
  esp_fill_random(rollingNonce, sizeof(rollingNonce));
  nonceStartedMs = now;
}

void updateAdvertisingFrame() {
  NimBLEAdvertisementData scanResponse;
  std::vector<uint8_t> frame;
  String safeRoom = String(ROOM_ID).substring(0, 12);
  frame.push_back(static_cast<uint8_t>((0x01 << 6) | (activeSession ? 0x20 : 0x00) | safeRoom.length()));
  frame.insert(frame.end(), safeRoom.begin(), safeRoom.end());
  uint8_t sessionBytes[8] = {0};
  if (activeSession) fromHex(sessionId, sessionBytes, sizeof(sessionBytes));
  frame.insert(frame.end(), sessionBytes, sessionBytes + sizeof(sessionBytes));
  frame.insert(frame.end(), rollingNonce, rollingNonce + sizeof(rollingNonce));
  frame.push_back(static_cast<uint8_t>(checkedInCount & 0xff));
  frame.push_back(static_cast<uint8_t>((checkedInCount >> 8) & 0xff));
  std::vector<uint8_t> manufacturerData = {
    static_cast<uint8_t>(BEACON_COMPANY_ID & 0xff),
    static_cast<uint8_t>((BEACON_COMPANY_ID >> 8) & 0xff)
  };
  manufacturerData.insert(manufacturerData.end(), frame.begin(), frame.end());
  scanResponse.setManufacturerData(std::string(
      reinterpret_cast<const char *>(manufacturerData.data()), manufacturerData.size()));
  NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
  advertising->setScanResponseData(scanResponse);
  if (!advertising->isAdvertising()) advertising->start();
}

void sendIndication(NimBLECharacteristic *characteristic, const uint8_t *bytes, size_t length) {
  characteristic->setValue(bytes, length);
  characteristic->indicate();
}

void sendTextIndication(NimBLECharacteristic *characteristic, const String &text) {
  sendIndication(characteristic,
      reinterpret_cast<const uint8_t *>(text.c_str()), text.length());
}

bool sessionMatches(const uint8_t *bytes) {
  uint8_t expected[8];
  return sessionId.length() == 16 && fromHex(sessionId, expected, sizeof(expected))
      && memcmp(bytes, expected, sizeof(expected)) == 0;
}

class ControlCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    String command = characteristic->getValue().c_str();
    std::vector<String> fields;
    int start = 0;
    while (true) {
      int separator = command.indexOf('|', start);
      fields.push_back(command.substring(start, separator < 0 ? command.length() : separator));
      if (separator < 0) break;
      start = separator + 1;
    }

    if (fields.size() == 6 && fields[0] == "START_SESSION") {
      uint64_t expires = strtoull(fields[4].c_str(), nullptr, 10);
      uint8_t session[8];
      bool recordsPending = LittleFS.exists(RECORDS_PATH);
      if (activeSession || recordsPending || !fromHex(fields[3], session, sizeof(session))
          || !verifyFacultyTicket(fields[1], expires, fields[5])) {
        sendTextIndication(characteristic, "ERR");
        return;
      }
      sessionId = fields[3];
      facultyId = fields[1];
      sessionStartedMs = millis();
      activeSession = true;
      dumpStreamed = false;
      checkedInCount = 0;
      seenRollNumbers.clear();
      seenDeviceHashes.clear();
      File records = LittleFS.open(RECORDS_PATH, "w");
      if (records) records.close();
      persistState();
      sendTextIndication(characteristic, "OK");
      updateAdvertisingFrame();
      return;
    }

    if (fields.size() == 5 && fields[0] == "END_SESSION") {
      uint64_t expires = strtoull(fields[3].c_str(), nullptr, 10);
      if (fields[2] != sessionId || !LittleFS.exists(RECORDS_PATH)
          || !verifyFacultyTicket(fields[1], expires, fields[4])) {
        sendTextIndication(characteristic, "ERR");
        return;
      }
      activeSession = false;
      dumpStreamed = false;
      persistState();
      uint16_t count = 0;
      bool streamOk = false;
      if (LittleFS.exists(RECORDS_PATH)) {
        File records = LittleFS.open(RECORDS_PATH, "r");
        if (records) {
          size_t bytes = records.size();
          streamOk = (bytes % RECORD_BYTES) == 0 && bytes / RECORD_BYTES <= 65535;
          count = static_cast<uint16_t>(bytes / RECORD_BYTES);
          uint8_t record[RECORD_BYTES];
          while (streamOk && records.read(record, RECORD_BYTES) == RECORD_BYTES) {
            dumpCharacteristic->setValue(record, RECORD_BYTES);
            dumpCharacteristic->notify();
            delay(25);
          }
          streamOk = streamOk && records.available() == 0;
          records.close();
        }
      }
      if (!streamOk) {
        sendTextIndication(characteristic, "ERR");
        return;
      }
      dumpStreamed = true;
      uint8_t countBytes[2] = {
        static_cast<uint8_t>(count & 0xff),
        static_cast<uint8_t>((count >> 8) & 0xff)
      };
      sendIndication(characteristic, countBytes, sizeof(countBytes));
      updateAdvertisingFrame();
      return;
    }

    if (fields.size() == 5 && fields[0] == "ACK_DUMP") {
      uint64_t expires = strtoull(fields[3].c_str(), nullptr, 10);
      if (activeSession || !dumpStreamed || fields[2] != sessionId
          || !verifyFacultyTicket(fields[1], expires, fields[4])) {
        sendTextIndication(characteristic, "ERR");
        return;
      }
      if (LittleFS.exists(RECORDS_PATH)) LittleFS.remove(RECORDS_PATH);
      if (LittleFS.exists(STATE_PATH)) LittleFS.remove(STATE_PATH);
      activeSession = false;
      dumpStreamed = false;
      sessionId = "";
      facultyId = "";
      sessionStartedMs = 0;
      checkedInCount = 0;
      seenRollNumbers.clear();
      seenDeviceHashes.clear();
      sendTextIndication(characteristic, "ACK");
      updateAdvertisingFrame();
      return;
    }
    sendTextIndication(characteristic, "ERR");
  }
};

class CheckInCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    std::string input = characteristic->getValue();
    if (!activeSession || input.size() != 44) {
      sendIndication(characteristic, reinterpret_cast<const uint8_t *>("REJECTED"), 8);
      return;
    }
    rotateNonceIfNeeded();
    const uint8_t *packet = reinterpret_cast<const uint8_t *>(input.data());
    if (!sessionMatches(packet + 32) || memcmp(packet + 40, rollingNonce, 4) != 0) {
      sendIndication(characteristic, reinterpret_cast<const uint8_t *>("STALE"), 5);
      return;
    }
    char roll[17] = {0};
    memcpy(roll, packet, 16);
    String rollNumber(roll);
    String deviceHash = toHex(packet + 16, 16);
    if (!rollNumber.length() || seenRollNumbers.end() != std::find(seenRollNumbers.begin(), seenRollNumbers.end(), rollNumber)
        || seenDeviceHashes.end() != std::find(seenDeviceHashes.begin(), seenDeviceHashes.end(), deviceHash)) {
      sendIndication(characteristic, reinterpret_cast<const uint8_t *>("DUPLICATE"), 9);
      return;
    }

    uint8_t record[RECORD_BYTES] = {0};
    memcpy(record, packet, 44);
    uint16_t offsetSeconds = static_cast<uint16_t>((millis() - sessionStartedMs) / 1000);
    record[44] = static_cast<uint8_t>(offsetSeconds & 0xff);
    record[45] = static_cast<uint8_t>((offsetSeconds >> 8) & 0xff);
    int8_t peerRssi = -127;
    ble_hs_conn_rssi(info.getConnHandle(), &peerRssi);
    record[46] = static_cast<uint8_t>(peerRssi);
    record[47] = 0;
    uint8_t digest[32];
    if (!hmacSha256(record, 48, digest)) {
      sendIndication(characteristic, reinterpret_cast<const uint8_t *>("ERROR"), 5);
      return;
    }
    memcpy(record + 48, digest, 16);
    File records = LittleFS.open(RECORDS_PATH, "a");
    if (!records || records.write(record, sizeof(record)) != sizeof(record)) {
      if (records) records.close();
      sendIndication(characteristic, reinterpret_cast<const uint8_t *>("ERROR"), 5);
      return;
    }
    records.flush();
    records.close();
    seenRollNumbers.push_back(rollNumber);
    seenDeviceHashes.push_back(deviceHash);
    ++checkedInCount;
    persistState();
    updateAdvertisingFrame();

    uint8_t receipt[32];
    if (hmacSha256(record, sizeof(record), receipt)) {
      sendIndication(characteristic, receipt, sizeof(receipt));
    }
  }
};

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_OFF);
  if (strlen(ROOM_ID) == 0 || strlen(ROOM_ID) > 12 || strlen(BEACON_HMAC_SECRET) < 32) {
    Serial.println("Set ROOM_ID (1..12 bytes) and BEACON_HMAC_SECRET (at least 32 bytes).");
    while (true) delay(1000);
  }
  if (!LittleFS.begin(true)) {
    Serial.println("LittleFS mount failed.");
    while (true) delay(1000);
  }
  rtcReady = initializeTrustedClock();
  if (!rtcReady) Serial.println("Trusted DS3231 UTC clock is missing or unset; faculty tickets will be rejected.");
  restoreSession();
  esp_fill_random(rollingNonce, sizeof(rollingNonce));
  nonceStartedMs = millis();
  NimBLEDevice::init("Classroom Beacon");
  NimBLEServer *server = NimBLEDevice::createServer();
  NimBLEService *service = server->createService(SERVICE_UUID);
  controlCharacteristic = service->createCharacteristic(
      CTRL_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::INDICATE);
  checkinCharacteristic = service->createCharacteristic(
      CHECKIN_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::INDICATE);
  dumpCharacteristic = service->createCharacteristic(
      DUMP_UUID, NIMBLE_PROPERTY::NOTIFY);
  controlCharacteristic->setCallbacks(new ControlCallbacks());
  checkinCharacteristic->setCallbacks(new CheckInCallbacks());
  service->start();
  NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
  advertising->addServiceUUID(SERVICE_UUID);
  advertising->setMinInterval(800);
  advertising->setMaxInterval(800);
  updateAdvertisingFrame();
}

void loop() {
  rotateNonceIfNeeded();
  if (millis() - lastAdvertisementMs >= 500) {
    lastAdvertisementMs = millis();
    updateAdvertisingFrame();
  }
  delay(20);
}
