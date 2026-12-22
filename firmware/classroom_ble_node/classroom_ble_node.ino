#include <Arduino.h>
#include <WiFi.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <Wire.h>
#include <NimBLEDevice.h>
#include <ArduinoJson.h>
#include <mbedtls/md.h>
extern "C" {
#include <mbedtls/constant_time.h>
}
#include <esp_system.h>
#include <esp_random.h>
#include <esp_mac.h>
#include <nvs_flash.h>
#include <algorithm>
#include <time.h>
#include <vector>
#include <sys/time.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

#ifndef BEACON_COMPANY_ID
#define BEACON_COMPANY_ID 0xFFFF
#endif

#if defined(CONFIG_IDF_TARGET_ESP32C3) || defined(CONFIG_IDF_TARGET_ESP32S3)
static const uint8_t DEFAULT_RTC_SDA_PIN = SDA;
static const uint8_t DEFAULT_RTC_SCL_PIN = SCL;
#else
static const uint8_t DEFAULT_RTC_SDA_PIN = 21;
static const uint8_t DEFAULT_RTC_SCL_PIN = 22;
#endif

#ifndef RTC_SDA_PIN
#define RTC_SDA_PIN DEFAULT_RTC_SDA_PIN
#endif

#ifndef RTC_SCL_PIN
#define RTC_SCL_PIN DEFAULT_RTC_SCL_PIN
#endif

static const char *SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
static const char *CTRL_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
static const char *CHECKIN_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
static const char *DUMP_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
static const char *ADMIN_UUID = "6e400004-b5a3-f393-e0a9-e50e24dcca9e";
static const char *TIME_SYNC_UUID = "6e400005-b5a3-f393-e0a9-e50e24dcca9e";
static const char *RECORDS_PATH = "/session_records.bin";
static const char *STATE_PATH = "/session_state.txt";
static const uint32_t NONCE_ROTATION_MS = 15000;
static const uint8_t RECORD_BYTES = 64;
static const size_t MAX_GATT_RX_BYTES = 2048;
static const char *FIRMWARE_VERSION = "1.3.0";
static constexpr size_t MAX_REVERSE_RECORDS = 250;
static constexpr int8_t REVERSE_DEFAULT_MIN_RSSI = -80;

struct ReverseAttendanceRecord {
  uint32_t rollId = 0;
  int8_t rssi = -127;
  String proof;
  String nonce;
  String capturedAt;
};

struct ReverseActiveSessionState {
  bool active = false;
  bool ready = false;
  String id;
  String roomCode;
  String sessionNonce;
  String bleNonce;
  String startedAt;
  String expiresAt;
  uint8_t nonceBytes[4] = {0, 0, 0, 0};
  time_t startedEpoch = 0;
  time_t expiresEpoch = 0;
  uint32_t activatedAtMs = 0;
  uint32_t activeUntilMs = 0;
  int8_t minRssi = REVERSE_DEFAULT_MIN_RSSI;
};

NimBLEServer *bleServerPtr = nullptr;
uint16_t activeBleConnHandle = 0xFFFF;
SemaphoreHandle_t reverseRecordsMutex = nullptr;
NimBLEScan *reverseScanner = nullptr;
bool reverseScanning = false;
bool reverseDumpReady = false;
bool reverseDumpStreaming = false;
size_t reverseDumpOffset = 0;
String reverseDumpJson;
String reverseDumpSignature;
ReverseActiveSessionState reverseSession;
std::vector<ReverseAttendanceRecord> reverseRecords;
std::vector<ReverseAttendanceRecord> reversePendingDumpRecords;

NimBLECharacteristic *controlCharacteristic;
NimBLECharacteristic *checkinCharacteristic;
NimBLECharacteristic *dumpCharacteristic;
NimBLECharacteristic *adminCharacteristic;
NimBLECharacteristic *timeSyncCharacteristic;
Preferences configPreferences;
String roomId;
String hmacSecret;
String previousHmacSecret;
String nodeMode = "classroom";
String legacyBeaconId;
String legacyNodeId;
String legacyBeaconCode;
String legacySigningSecret;
String legacyTenantDomain;
String legacyWifiSsid;
String legacyWifiPassword;
String legacyApiBaseUrl;
bool wifiNtpStarted = false;
bool wifiNtpCompleted = false;
uint32_t wifiNtpStartedMs = 0;
uint64_t syncedEpochBase = 0;
uint32_t syncedMillisBase = 0;
String ctrlRxBuffer;
uint32_t ctrlRxUpdatedMs = 0;
String adminRxBuffer;
uint32_t adminRxUpdatedMs = 0;
bool primaryAdvUsesIBeacon = false;
bool advertiseIBeaconPhase = false;
uint32_t lastPrimaryAdvSwitchMs = 0;
void updateAdvertisingFrame();
void updateTimeSyncCharacteristicValue();
bool activeSession = false;
bool dumpStreamed = false;
bool rtcReady = false;
bool filesystemReady = false;
bool bleReady = false;
String sessionId;
String facultyId;
uint64_t sessionStartedMs = 0;
uint32_t nonceStartedMs = 0;
uint8_t rollingNonce[4] = {0};
uint16_t checkedInCount = 0;
std::vector<String> seenRollNumbers;
std::vector<String> seenDeviceHashes;
String serialCommandLine;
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

bool hmacSha256Bytes(const uint8_t *key, size_t keyLen, const uint8_t *data,
                     size_t dataLen, uint8_t output[32]) {
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  return info && key && keyLen > 0
      && mbedtls_md_hmac(info, key, keyLen, data, dataLen, output) == 0;
}

bool hmacSha256(const uint8_t *data, size_t length, uint8_t output[32]) {
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!info || hmacSecret.length() < 32) return false;
  return mbedtls_md_hmac(info,
      reinterpret_cast<const uint8_t *>(hmacSecret.c_str()),
      hmacSecret.length(), data, length, output) == 0;
}

bool hmacSha256WithSecret(const String &secret, const String &message, uint8_t output[32]) {
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  return info && secret.length() >= 32
      && mbedtls_md_hmac(info,
          reinterpret_cast<const uint8_t *>(secret.c_str()), secret.length(),
          reinterpret_cast<const uint8_t *>(message.c_str()), message.length(), output) == 0;
}

bool validRoomId(const String &value) {
  if (!value.length() || value.length() > 12) return false;
  for (size_t i = 0; i < value.length(); ++i) {
    char ch = value[i];
    if (!isalnum(static_cast<unsigned char>(ch)) && ch != '-' && ch != '_' && ch != '.') return false;
  }
  return true;
}

bool validNodeMode(const String &value) {
  return value == "classroom" || value == "hostel";
}

bool isHexString(const String &value, size_t exactLength) {
  if (value.length() != exactLength) return false;
  for (size_t i = 0; i < value.length(); ++i) {
    if (!isxdigit(static_cast<unsigned char>(value[i]))) return false;
  }
  return true;
}

String extractBeaconCodeFromNodeId(const String &value) {
  String trimmed = value;
  trimmed.trim();
  String lower = trimmed;
  lower.toLowerCase();
  if (lower.startsWith("node-")) {
    String suffix = trimmed.substring(5);
    suffix.toUpperCase();
    if (isHexString(suffix, 8)) return suffix;
  }
  return "";
}

String deriveSafeRoomId(const String &preferred, const String &code, const String &beaconIdValue) {
  String candidate = preferred;
  candidate.trim();
  if (validRoomId(candidate)) return candidate;
  String codeCandidate = code;
  codeCandidate.trim();
  codeCandidate.toUpperCase();
  if (validRoomId(codeCandidate)) return codeCandidate;
  String sanitized;
  for (size_t i = 0; i < beaconIdValue.length() && sanitized.length() < 12; ++i) {
    char ch = beaconIdValue[i];
    if (isalnum(static_cast<unsigned char>(ch)) || ch == '-' || ch == '_' || ch == '.') {
      sanitized += ch;
    }
  }
  if (validRoomId(sanitized)) return sanitized;
  return "ROOM-NODE";
}

bool applyLegacyProvision(const String &newBeaconId, const String &newNodeId,
                          const String &newBeaconCode, const String &newSigningSecret,
                          const String &newTenantDomain, const String &newWifiSsid,
                          const String &newWifiPassword, const String &newApiBaseUrl,
                          const String &preferredRoomId, const String &preferredMode) {
  String cleanBeaconId = newBeaconId;
  cleanBeaconId.trim();
  String cleanNodeId = newNodeId;
  cleanNodeId.trim();
  String cleanBeaconCode = newBeaconCode;
  cleanBeaconCode.trim();
  cleanBeaconCode.toUpperCase();
  if (!cleanBeaconCode.length()) {
    cleanBeaconCode = extractBeaconCodeFromNodeId(cleanNodeId);
  }
  String cleanSecret = newSigningSecret;
  cleanSecret.trim();
  cleanSecret.toLowerCase();
  if (!isHexString(cleanSecret, 64)) return false;
  if (!cleanBeaconId.length() && !cleanBeaconCode.length() && !cleanNodeId.length()) return false;

  String resolvedRoomId = roomId;
  if (preferredRoomId.length()) {
    String cleanPreferred = preferredRoomId;
    cleanPreferred.trim();
    if (!validRoomId(cleanPreferred)) return false;
    resolvedRoomId = cleanPreferred;
  } else if (!validRoomId(resolvedRoomId)) {
    resolvedRoomId = deriveSafeRoomId("", cleanBeaconCode, cleanBeaconId);
  }
  String resolvedMode = preferredMode.length() ? preferredMode : nodeMode;
  resolvedMode.trim();
  resolvedMode.toLowerCase();
  if (!validNodeMode(resolvedMode)) resolvedMode = "classroom";

  if (configPreferences.putString("bcn_id", cleanBeaconId) != cleanBeaconId.length()
      || configPreferences.putString("node_id", cleanNodeId) != cleanNodeId.length()
      || configPreferences.putString("bcn_code", cleanBeaconCode) != cleanBeaconCode.length()
      || configPreferences.putString("sign_sec", cleanSecret) != cleanSecret.length()
      || configPreferences.putString("tenant_dom", newTenantDomain) != newTenantDomain.length()
      || configPreferences.putString("wifi_ssid", newWifiSsid) != newWifiSsid.length()
      || configPreferences.putString("wifi_pass", newWifiPassword) != newWifiPassword.length()
      || configPreferences.putString("api_url", newApiBaseUrl) != newApiBaseUrl.length()
      || configPreferences.putString("room_id", resolvedRoomId) != resolvedRoomId.length()
      || configPreferences.putString("mode", resolvedMode) != resolvedMode.length()) {
    return false;
  }

  if (configPreferences.getString("sign_sec", "") != cleanSecret
      || configPreferences.getString("bcn_id", "") != cleanBeaconId
      || configPreferences.getString("bcn_code", "") != cleanBeaconCode
      || configPreferences.getString("room_id", "") != resolvedRoomId) {
    return false;
  }

  legacyBeaconId = cleanBeaconId;
  legacyNodeId = cleanNodeId;
  legacyBeaconCode = cleanBeaconCode;
  legacySigningSecret = cleanSecret;
  legacyTenantDomain = newTenantDomain;
  legacyWifiSsid = newWifiSsid;
  legacyWifiPassword = newWifiPassword;
  legacyApiBaseUrl = newApiBaseUrl;
  roomId = resolvedRoomId;
  nodeMode = resolvedMode;
  wifiNtpStarted = false;
  wifiNtpCompleted = false;
  updateAdvertisingFrame();
  return true;
}

bool applyConfiguration(const String &newRoomId, const String &newSecret,
                        const String &newPreviousSecret, const String &newMode) {
  String cleanRoomId = newRoomId;
  cleanRoomId.trim();
  if (!validRoomId(cleanRoomId) || newSecret.length() < 32
      || (newPreviousSecret.length() && newPreviousSecret.length() < 32)
      || !validNodeMode(newMode)) return false;
  if (configPreferences.putString("room_id", cleanRoomId) != cleanRoomId.length()
      || configPreferences.putString("secret", newSecret) != newSecret.length()
      || configPreferences.putString("prev_secret", newPreviousSecret) != newPreviousSecret.length()
      || configPreferences.putString("mode", newMode) != newMode.length()) return false;
  if (configPreferences.getString("room_id", "") != cleanRoomId
      || configPreferences.getString("secret", "") != newSecret
      || configPreferences.getString("prev_secret", "") != newPreviousSecret
      || configPreferences.getString("mode", "") != newMode) return false;
  roomId = cleanRoomId;
  hmacSecret = newSecret;
  previousHmacSecret = newPreviousSecret;
  nodeMode = newMode;
  updateAdvertisingFrame();
  return true;
}

bool removeSessionFiles() {
  if (!filesystemReady) return false;
  if (LittleFS.exists(RECORDS_PATH) && !LittleFS.remove(RECORDS_PATH)) return false;
  if (LittleFS.exists(STATE_PATH) && !LittleFS.remove(STATE_PATH)) return false;
  return true;
}

bool fromHex(const String &hex, uint8_t *out, size_t expectedLength);
uint64_t currentEpochSec();
bool isClockSynced();
bool syncInternalClock(uint64_t epochSec);

void saveReverseSessionToNvs() {
  configPreferences.putBool("rev_active", reverseSession.active);
  configPreferences.putBool("rev_ready", reverseSession.ready);
  configPreferences.putString("rev_sid", reverseSession.id);
  configPreferences.putString("rev_room", reverseSession.roomCode);
  configPreferences.putString("rev_snonce", reverseSession.sessionNonce);
  configPreferences.putString("rev_bnonce", reverseSession.bleNonce);
  configPreferences.putString("rev_start", reverseSession.startedAt);
  configPreferences.putString("rev_exp", reverseSession.expiresAt);
  configPreferences.putLong64("rev_start_ep", static_cast<int64_t>(reverseSession.startedEpoch));
  configPreferences.putLong64("rev_exp_ts", static_cast<int64_t>(reverseSession.expiresEpoch));
  configPreferences.putInt("rev_rssi", static_cast<int32_t>(reverseSession.minRssi));
}

void clearReverseSessionNvs() {
  reverseSession.active = false;
  reverseSession.ready = false;
  reverseSession.id = "";
  reverseSession.roomCode = "";
  reverseSession.sessionNonce = "";
  reverseSession.bleNonce = "";
  reverseSession.startedAt = "";
  reverseSession.expiresAt = "";
  reverseSession.startedEpoch = 0;
  reverseSession.expiresEpoch = 0;
  reverseSession.activatedAtMs = 0;
  reverseSession.activeUntilMs = 0;
  configPreferences.putBool("rev_active", false);
  configPreferences.putBool("rev_ready", false);
  configPreferences.remove("rev_sid");
  configPreferences.remove("rev_room");
  configPreferences.remove("rev_snonce");
  configPreferences.remove("rev_bnonce");
  configPreferences.remove("rev_start");
  configPreferences.remove("rev_exp");
  configPreferences.remove("rev_start_ep");
  configPreferences.remove("rev_exp_ts");
  configPreferences.remove("rev_rssi");
}

void restoreReverseSessionFromNvs() {
  const bool savedReady = configPreferences.getBool("rev_ready", false);
  const bool savedActive = configPreferences.getBool("rev_active", false);
  if (!savedReady && !savedActive) return;
  const String savedId = configPreferences.getString("rev_sid", "");
  const String savedRoom = configPreferences.getString("rev_room", "");
  const String savedSessionNonce = configPreferences.getString("rev_snonce", "");
  const String savedBleNonce = configPreferences.getString("rev_bnonce", "");
  uint8_t nonceBytes[4] = {0};
  if (savedId.isEmpty() || savedRoom.isEmpty() || savedSessionNonce.length() < 16
      || !fromHex(savedBleNonce, nonceBytes, sizeof(nonceBytes))) {
    clearReverseSessionNvs();
    return;
  }
  const time_t savedStartedEp = static_cast<time_t>(configPreferences.getLong64("rev_start_ep", 0));
  const time_t savedExpTs = static_cast<time_t>(configPreferences.getLong64("rev_exp_ts", 0));
  const uint64_t nowEpoch = currentEpochSec();
  if (savedExpTs > 0 && nowEpoch >= 1700000000ULL && static_cast<time_t>(nowEpoch) > savedExpTs + 3600) {
    clearReverseSessionNvs();
    return;
  }
  reverseSession.id = savedId;
  reverseSession.roomCode = savedRoom;
  reverseSession.sessionNonce = savedSessionNonce;
  reverseSession.bleNonce = savedBleNonce;
  reverseSession.startedAt = configPreferences.getString("rev_start", "");
  reverseSession.expiresAt = configPreferences.getString("rev_exp", "");
  memcpy(reverseSession.nonceBytes, nonceBytes, sizeof(reverseSession.nonceBytes));
  reverseSession.startedEpoch = savedStartedEp;
  reverseSession.expiresEpoch = savedExpTs;
  reverseSession.minRssi = static_cast<int8_t>(configPreferences.getInt("rev_rssi", REVERSE_DEFAULT_MIN_RSSI));
  reverseSession.ready = true;
  reverseSession.activatedAtMs = millis();

  bool stillWithinWindow = savedActive;
  time_t remaining = 600;
  if (savedExpTs > 0) {
    if (nowEpoch >= 1700000000ULL) {
      remaining = savedExpTs - static_cast<time_t>(nowEpoch);
      if (remaining <= 0) {
        stillWithinWindow = false;
        remaining = 0;
      }
    } else if (savedStartedEp > 0 && savedExpTs > savedStartedEp) {
      remaining = savedExpTs - savedStartedEp;
    }
  }
  if (remaining > 86400) remaining = 86400;
  reverseSession.active = stillWithinWindow && remaining > 0;
  reverseSession.activeUntilMs = reverseSession.active ? static_cast<uint32_t>(remaining) * 1000U : 0;
  Serial.printf("[ReverseBLE] Restored session %s from NVS (active=%d, ready=%d).\n",
      reverseSession.id.c_str(), reverseSession.active ? 1 : 0, reverseSession.ready ? 1 : 0);
}

bool resetSessionState() {
  if (!removeSessionFiles()) return false;
  clearReverseSessionNvs();
  activeSession = false;
  dumpStreamed = false;
  sessionId = "";
  facultyId = "";
  sessionStartedMs = 0;
  checkedInCount = 0;
  seenRollNumbers.clear();
  seenDeviceHashes.clear();
  updateAdvertisingFrame();
  return true;
}

String readHardwareMacAddress() {
  uint8_t mac[6] = {0};
  if (esp_read_mac(mac, ESP_MAC_BT) != ESP_OK && esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK) {
    return WiFi.macAddress();
  }
  char formatted[18] = {0};
  snprintf(formatted, sizeof(formatted), "%02X:%02X:%02X:%02X:%02X:%02X",
      mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  return String(formatted);
}

uint64_t currentEpochSec() {
  time_t sysNow = time(nullptr);
  if (sysNow >= 1700000000) return static_cast<uint64_t>(sysNow);
  if (syncedEpochBase >= 1700000000ULL) {
    return syncedEpochBase + static_cast<uint64_t>((millis() - syncedMillisBase) / 1000UL);
  }
  return 0;
}

bool isClockSynced() {
  return rtcReady || currentEpochSec() >= 1700000000ULL;
}

bool syncInternalClock(uint64_t epochSec) {
  if (epochSec < 1700000000ULL || epochSec > 4102444800ULL) return false;
  syncedEpochBase = epochSec;
  syncedMillisBase = millis();
  struct timeval currentTime = { static_cast<time_t>(epochSec), 0 };
  settimeofday(&currentTime, nullptr);
  rtcReady = true;
  updateTimeSyncCharacteristicValue();
  updateAdvertisingFrame();
  return true;
}

void updateTimeSyncCharacteristicValue() {
  if (!timeSyncCharacteristic) return;
  JsonDocument status;
  status["epoch_sec"] = currentEpochSec();
  status["time_synced"] = isClockSynced();
  status["room_id"] = roomId;
  status["beacon_code"] = legacyBeaconCode;
  String serialized;
  serializeJson(status, serialized);
  timeSyncCharacteristic->setValue(
      reinterpret_cast<const uint8_t *>(serialized.c_str()), serialized.length());
}

void emitSerialInfo(const char *status = "OK", const char *error = nullptr) {
  JsonDocument response;
  response["ok"] = strcmp(status, "OK") == 0;
  response["status"] = status;
  if (error) response["error"] = error;
  response["room_id"] = roomId;
  response["mode"] = nodeMode;
  response["state"] = activeSession ? "ACTIVE" : "IDLE";
  response["session_id"] = sessionId;
  response["checked_in_count"] = checkedInCount;
  response["firmware_version"] = FIRMWARE_VERSION;
  response["mac_address"] = readHardwareMacAddress();
  response["epoch_sec"] = currentEpochSec();
  response["time_synced"] = isClockSynced();
  response["beacon_code"] = legacyBeaconCode;
  if (legacyBeaconId.length()) response["beacon_id"] = legacyBeaconId;
  if (legacyNodeId.length()) response["node_id"] = legacyNodeId;
  bool offlineProvisioned = validRoomId(roomId) && hmacSecret.length() >= 32;
  bool onlineProvisioned = legacySigningSecret.length() == 64
      && (legacyBeaconCode.length() > 0 || legacyBeaconId.length() > 0 || legacyNodeId.length() > 0);
  response["provisioned"] = offlineProvisioned || onlineProvisioned;
  String serialized;
  serializeJson(response, serialized);
  Serial.println(serialized);
  Serial.flush();
}

String payloadDigest(const String &op, const String &parameter) {
  String input = op + ":" + parameter;
  uint8_t digest[32];
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!info || mbedtls_md(info, reinterpret_cast<const uint8_t *>(input.c_str()), input.length(), digest) != 0) {
    return "";
  }
  return toHex(digest, 8);
}

bool wasAdminNonceUsed(const String &nonce) {
  for (uint8_t index = 0; index < 32; ++index) {
    String key = "admin_" + String(index);
    if (configPreferences.isKey(key.c_str())
        && configPreferences.getString(key.c_str(), "") == nonce) return true;
  }
  return false;
}

void rememberAdminNonce(const String &nonce) {
  uint8_t index = configPreferences.isKey("admin_idx")
      ? (configPreferences.getUChar("admin_idx", 0) % 32)
      : 0;
  configPreferences.putString(("admin_" + String(index)).c_str(), nonce);
  configPreferences.putUChar("admin_idx", (index + 1) % 32);
}

bool verifyAdminSignature(const String &op, const String &nonce,
                          const String &parameter, const String &signatures) {
  int firstDot = nonce.indexOf('.');
  int secondDot = nonce.indexOf('.', firstDot + 1);
  if (firstDot <= 0 || secondDot <= firstDot + 1
      || nonce.indexOf('.', secondDot + 1) >= 0) return false;
  uint64_t expiresAt = strtoull(nonce.substring(0, firstDot).c_str(), nullptr, 10);
  String randomPart = nonce.substring(firstDot + 1, secondDot);
  String signedDigest = nonce.substring(secondDot + 1);
  uint8_t randomBytes[8];
  uint64_t now = currentEpochSec();
  if (!isClockSynced() || expiresAt <= now || expiresAt > now + 300
      || !fromHex(randomPart, randomBytes, sizeof(randomBytes))
      || signedDigest != payloadDigest(op, parameter)
      || wasAdminNonceUsed(nonce)) return false;
  String message = "ADMIN:" + op + ":" + nonce;
  String candidateKeys[2] = {hmacSecret, previousHmacSecret};
  int signatureStart = 0;
  while (signatureStart < signatures.length()) {
    int separator = signatures.indexOf(',', signatureStart);
    String suppliedHex = signatures.substring(
        signatureStart, separator < 0 ? signatures.length() : separator);
    uint8_t supplied[32];
    if (fromHex(suppliedHex, supplied, sizeof(supplied))) {
      for (const String &key : candidateKeys) {
        uint8_t digest[32];
        if (hmacSha256WithSecret(key, message, digest)
            && mbedtls_ct_memcmp(digest, supplied, sizeof(digest)) == 0) return true;
      }
    }
    if (separator < 0) break;
    signatureStart = separator + 1;
  }
  return false;
}

uint8_t bcdToDecimal(uint8_t value) {
  return static_cast<uint8_t>((value >> 4) * 10 + (value & 0x0f));
}

bool initializeTrustedClock() {
  pinMode(RTC_SDA_PIN, INPUT_PULLUP);
  pinMode(RTC_SCL_PIN, INPUT_PULLUP);
  delay(5);
  if (digitalRead(RTC_SDA_PIN) == LOW || digitalRead(RTC_SCL_PIN) == LOW) {
    return false;
  }

  Wire.begin(RTC_SDA_PIN, RTC_SCL_PIN);
  Wire.setTimeOut(50);
  Wire.beginTransmission(0x68);
  if (Wire.endTransmission(true) != 0) {
    Wire.end();
    return false;
  }

  Wire.beginTransmission(0x68);
  Wire.write(0x0f);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(0x68, 1) != 1) {
    Wire.end();
    return false;
  }
  uint8_t status = Wire.read();
  if ((status & 0x80) != 0) {
    Wire.end();
    return false;
  }

  Wire.beginTransmission(0x68);
  Wire.write(0x00);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(0x68, 7) != 7) {
    Wire.end();
    return false;
  }
  uint8_t seconds = bcdToDecimal(Wire.read() & 0x7f);
  uint8_t minutes = bcdToDecimal(Wire.read() & 0x7f);
  uint8_t hours = bcdToDecimal(Wire.read() & 0x3f);
  Wire.read();
  uint8_t day = bcdToDecimal(Wire.read() & 0x3f);
  uint8_t month = bcdToDecimal(Wire.read() & 0x1f);
  uint8_t year = bcdToDecimal(Wire.read());
  Wire.end();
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
  uint64_t now = currentEpochSec();
  if (!isClockSynced() || expiresAt <= now) return false;
  String message = id + ":" + String(static_cast<unsigned long>(expiresAt));
  String candidateKeys[2] = {hmacSecret, previousHmacSecret};
  int signatureStart = 0;
  while (signatureStart < ticket.length()) {
    int separator = ticket.indexOf(',', signatureStart);
    String suppliedHex = ticket.substring(
        signatureStart, separator < 0 ? ticket.length() : separator);
    uint8_t supplied[32];
    if (fromHex(suppliedHex, supplied, sizeof(supplied))) {
      for (const String &key : candidateKeys) {
        uint8_t digest[32];
        if (hmacSha256WithSecret(key, message, digest)
            && mbedtls_ct_memcmp(digest, supplied, sizeof(digest)) == 0) return true;
      }
    }
    if (separator < 0) break;
    signatureStart = separator + 1;
  }
  return false;
}

bool persistState() {
  if (!filesystemReady) return false;
  File state = LittleFS.open(STATE_PATH, "w");
  if (!state) return false;
  String content = String(activeSession ? 1 : 0) + "\n" + sessionId + "\n" + facultyId + "\n"
      + String(static_cast<unsigned long>(sessionStartedMs)) + "\n";
  size_t written = state.print(content);
  state.flush();
  state.close();
  return written == content.length();
}

void restoreSession() {
  if (!filesystemReady) return;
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

bool hasLegacyIBeaconReady() {
  return (legacyBeaconCode.length() == 8 && legacySigningSecret.length() == 64)
      || validRoomId(roomId)
      || legacyBeaconCode.length() == 8;
}

bool buildRotatingIBeaconData(NimBLEAdvertisementData &advData) {
  uint8_t code[4] = {0};
  bool haveCode = (legacyBeaconCode.length() == 8 && fromHex(legacyBeaconCode, code, sizeof(code)));
  if (!haveCode) {
    if (!validRoomId(roomId)) return false;
    uint8_t roomDigest[32] = {0};
    const mbedtls_md_info_t *shaInfo = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!shaInfo || mbedtls_md(
                        shaInfo,
                        reinterpret_cast<const unsigned char *>(roomId.c_str()),
                        roomId.length(), roomDigest) != 0) {
      return false;
    }
    memcpy(code, roomDigest, sizeof(code));
  }

  uint8_t manufacturerData[25] = {
      0x4c, 0x00, 0x02, 0x15,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x00, 0x01, 0x00, 0x01, 0xc5};
  memcpy(manufacturerData + 4, code, sizeof(code));

  uint64_t now = currentEpochSec();
  uint8_t secretBytes[32] = {0};
  if (isClockSynced() && legacyBeaconCode.length() == 8
      && legacySigningSecret.length() == 64
      && fromHex(legacySigningSecret, secretBytes, sizeof(secretBytes))) {
    uint32_t slot = static_cast<uint32_t>(now / 30);
    String upperCode = legacyBeaconCode;
    upperCode.toUpperCase();
    char message[32];
    int messageLength = snprintf(
        message, sizeof(message), "%s:%lu", upperCode.c_str(), static_cast<unsigned long>(slot));
    uint8_t digest[32] = {0};
    const mbedtls_md_info_t *mdInfo = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!mdInfo || mbedtls_md_hmac(
                       mdInfo, secretBytes, sizeof(secretBytes),
                       reinterpret_cast<const unsigned char *>(message),
                       static_cast<size_t>(messageLength), digest) != 0) {
      return false;
    }
    manufacturerData[8] = static_cast<uint8_t>(slot >> 24);
    manufacturerData[9] = static_cast<uint8_t>(slot >> 16);
    manufacturerData[10] = static_cast<uint8_t>(slot >> 8);
    manufacturerData[11] = static_cast<uint8_t>(slot);
    memcpy(manufacturerData + 12, digest, 8);
  } else {
    // Valid fallback iBeacon frame before clock sync (slot 0 + room marker)
    manufacturerData[12] = activeSession ? 0x01 : 0x00;
  }

  advData.setFlags(0x06);
  advData.setManufacturerData(std::string(
      reinterpret_cast<const char *>(manufacturerData), sizeof(manufacturerData)));
  return true;
}

void updateAdvertisingFrame() {
  if (!bleReady || activeBleConnHandle != 0xFFFF) return;
  NimBLEAdvertisementData scanResponse;
  std::vector<uint8_t> frame;
  String safeRoom = roomId.substring(0, 12);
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
  if (!advertising) return;

  bool alternateOnline = hasLegacyIBeaconReady();
  uint32_t nowMs = millis();
  if ((alternateOnline && nowMs - lastPrimaryAdvSwitchMs >= 500)
      || (!alternateOnline && primaryAdvUsesIBeacon)
      || lastPrimaryAdvSwitchMs == 0) {
    NimBLEAdvertisementData primaryAdv;
    bool nextIsIBeacon = alternateOnline && advertiseIBeaconPhase;
    bool built = nextIsIBeacon ? buildRotatingIBeaconData(primaryAdv) : false;
    if (!built) {
      primaryAdv.setFlags(0x06);
      primaryAdv.setCompleteServices(NimBLEUUID(SERVICE_UUID));
      uint8_t svcMeta[5] = {0};
      if (legacyBeaconCode.length() == 8) {
        fromHex(legacyBeaconCode, svcMeta, 4);
      }
      svcMeta[4] = static_cast<uint8_t>((isClockSynced() ? 0x01 : 0x00) | (activeSession ? 0x02 : 0x00));
      primaryAdv.setServiceData(
          NimBLEUUID(static_cast<uint16_t>(0x564F)),
          std::string(reinterpret_cast<const char *>(svcMeta), sizeof(svcMeta)));
      nextIsIBeacon = false;
    }
    if (advertising->isAdvertising()) advertising->stop();
    advertising->setAdvertisementData(primaryAdv);
    primaryAdvUsesIBeacon = nextIsIBeacon;
    advertiseIBeaconPhase = !advertiseIBeaconPhase;
    lastPrimaryAdvSwitchMs = nowMs;
  }

  advertising->setScanResponseData(scanResponse);
  if (!advertising->isAdvertising()) NimBLEDevice::startAdvertising();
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

String compactUuid(const String &uuid) {
  String compact = uuid;
  compact.replace("-", "");
  compact.toLowerCase();
  return compact;
}

bool parseIsoEpoch(const String &value, time_t &epoch) {
  int year, month, day, hour, minute, second;
  if (sscanf(value.c_str(), "%d-%d-%dT%d:%d:%d",
             &year, &month, &day, &hour, &minute, &second) != 6) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31
      || hour > 23 || minute > 59 || second > 60) return false;
  year -= month <= 2;
  const int era = (year >= 0 ? year : year - 399) / 400;
  const unsigned yearOfEra = static_cast<unsigned>(year - era * 400);
  const unsigned adjustedMonth = static_cast<unsigned>(month + (month > 2 ? -3 : 9));
  const unsigned dayOfYear = (153 * adjustedMonth + 2) / 5 + static_cast<unsigned>(day - 1);
  const unsigned dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear;
  const int64_t daysSinceEpoch = static_cast<int64_t>(era) * 146097 + dayOfEra - 719468;
  epoch = static_cast<time_t>(daysSinceEpoch * 86400 + hour * 3600 + minute * 60 + second);
  const char *zone = strpbrk(value.c_str() + 19, "+-Z");
  if (zone && (*zone == '+' || *zone == '-')) {
    int zoneHours = 0, zoneMinutes = 0;
    if (sscanf(zone + 1, "%d:%d", &zoneHours, &zoneMinutes) == 2) {
      const time_t offset = static_cast<time_t>(zoneHours * 3600 + zoneMinutes * 60);
      epoch += *zone == '+' ? -offset : offset;
    }
  }
  return epoch > 0;
}

String isoEpoch(time_t epoch) {
  struct tm utc = {};
  if (!gmtime_r(&epoch, &utc)) return "";
  char formatted[25];
  if (strftime(formatted, sizeof(formatted), "%Y-%m-%dT%H:%M:%SZ", &utc) == 0) return "";
  return String(formatted);
}

bool activeRoomSigningKey(uint8_t key[32]) {
  return legacySigningSecret.length() == 64 && fromHex(legacySigningSecret, key, 32);
}

void sendReverseControl(const char *status, const char *error = nullptr,
                        size_t byteLength = 0, const String &signature = "",
                        const String &sessionIdValue = "") {
  if (!controlCharacteristic) return;
  JsonDocument response;
  response["status"] = status;
  if (error) response["error"] = error;
  if (byteLength) response["byte_length"] = byteLength;
  if (!signature.isEmpty()) response["esp_batch_sig"] = signature;
  if (!sessionIdValue.isEmpty()) response["session_id"] = sessionIdValue;
  String output;
  serializeJson(response, output);
  controlCharacteristic->setValue(output);
  controlCharacteristic->indicate();
}

void clearReverseRecords() {
  if (reverseRecordsMutex) xSemaphoreTake(reverseRecordsMutex, portMAX_DELAY);
  reverseRecords.clear();
  if (reverseRecordsMutex) xSemaphoreGive(reverseRecordsMutex);
}

std::vector<ReverseAttendanceRecord> reverseRecordSnapshot() {
  std::vector<ReverseAttendanceRecord> snapshot;
  if (reverseRecordsMutex) xSemaphoreTake(reverseRecordsMutex, portMAX_DELAY);
  snapshot = reverseRecords;
  if (reverseRecordsMutex) xSemaphoreGive(reverseRecordsMutex);
  return snapshot;
}

size_t clearUploadedReverseRecords(const std::vector<ReverseAttendanceRecord> &uploaded) {
  size_t cleared = 0;
  if (reverseRecordsMutex) xSemaphoreTake(reverseRecordsMutex, portMAX_DELAY);
  for (const auto &entry : uploaded) {
    for (size_t i = 0; i < reverseRecords.size(); ++i) {
      if (reverseRecords[i].rollId == entry.rollId
          && reverseRecords[i].rssi == entry.rssi
          && reverseRecords[i].proof == entry.proof
          && reverseRecords[i].nonce == entry.nonce) {
        reverseRecords.erase(reverseRecords.begin() + i);
        ++cleared;
        break;
      }
    }
  }
  if (reverseRecordsMutex) xSemaphoreGive(reverseRecordsMutex);
  return cleared;
}

void stopReverseScanner() {
  if (reverseScanner && reverseScanning) reverseScanner->stop();
  reverseScanning = false;
}

void startReverseScanner() {
  if (!reverseSession.active || !reverseScanner || reverseScanning) return;
  reverseScanner->setActiveScan(false);
  reverseScanner->setInterval(100);
  reverseScanner->setWindow(90);
  reverseScanner->setDuplicateFilter(false);
  if (reverseScanner->start(0, false, false)) {
    reverseScanning = true;
    Serial.printf("[ReverseBLE] Scanning for session %s in room %s.\n",
        reverseSession.id.c_str(), reverseSession.roomCode.c_str());
  } else {
    Serial.println("[ReverseBLE] Could not start passive BLE scanning.");
  }
}

class ReverseAttendanceScanCallbacks final : public NimBLEScanCallbacks {
  void processCandidateBytes(const NimBLEAdvertisedDevice *device, const uint8_t *bytes,
                             size_t payloadLen) {
    const int rssi = device->getRSSI();
    if (payloadLen != 16 || bytes[0] != 0x56 || bytes[1] != 0x4f) return;
    if (bytes[2] != reverseSession.nonceBytes[0] || bytes[3] != reverseSession.nonceBytes[1]) return;
    const uint32_t rollId = (static_cast<uint32_t>(bytes[4]) << 24)
        | (static_cast<uint32_t>(bytes[5]) << 16)
        | (static_cast<uint32_t>(bytes[6]) << 8)
        | static_cast<uint32_t>(bytes[7]);
    if (!rollId || rssi < reverseSession.minRssi) return;

    if (reverseRecordsMutex) xSemaphoreTake(reverseRecordsMutex, portMAX_DELAY);
    int existingIdx = -1;
    for (size_t i = 0; i < reverseRecords.size(); ++i) {
      if (reverseRecords[i].rollId == rollId) {
        existingIdx = static_cast<int>(i);
        break;
      }
    }
    if (existingIdx < 0 && reverseRecords.size() >= MAX_REVERSE_RECORDS) {
      if (reverseRecordsMutex) xSemaphoreGive(reverseRecordsMutex);
      return;
    }
    if (existingIdx >= 0 && reverseRecords[existingIdx].rssi >= rssi) {
      if (reverseRecordsMutex) xSemaphoreGive(reverseRecordsMutex);
      return;
    }
    ReverseAttendanceRecord record;
    record.rollId = rollId;
    record.rssi = static_cast<int8_t>(rssi);
    record.proof = toHex(bytes + 8, 8);
    record.nonce = reverseSession.bleNonce;
    record.capturedAt = isoEpoch(
        reverseSession.startedEpoch + static_cast<time_t>((millis() - reverseSession.activatedAtMs) / 1000U)
    );
    if (existingIdx >= 0) {
      reverseRecords[existingIdx] = record;
    } else {
      reverseRecords.push_back(record);
    }
    if (reverseRecordsMutex) xSemaphoreGive(reverseRecordsMutex);
  }

  void onResult(const NimBLEAdvertisedDevice *device) override {
    if (!reverseSession.active || device == nullptr) return;
    const uint8_t uuidCount = device->getServiceUUIDCount();
    for (uint8_t i = 0; i < uuidCount; ++i) {
      const String compact = compactUuid(String(device->getServiceUUID(i).toString().c_str()));
      if (compact.substring(0, 4) != "564f" || compact.length() != 32) continue;
      uint8_t bytes[16];
      if (!fromHex(compact, bytes, sizeof(bytes))) continue;
      processCandidateBytes(device, bytes, sizeof(bytes));
      return;
    }
    const NimBLEUUID vidyutSvcUuid(static_cast<uint16_t>(0x564F));
    const uint8_t svcDataCount = device->getServiceDataCount();
    for (uint8_t i = 0; i < svcDataCount; ++i) {
      if (device->getServiceDataUUID(i) != vidyutSvcUuid) continue;
      const std::string data = device->getServiceData(i);
      if (data.size() == 16) {
        processCandidateBytes(device, reinterpret_cast<const uint8_t *>(data.data()), 16);
        return;
      }
      if (data.size() == 14) {
        uint8_t bytes[16];
        bytes[0] = 0x56;
        bytes[1] = 0x4f;
        memcpy(bytes + 2, data.data(), 14);
        processCandidateBytes(device, bytes, 16);
        return;
      }
    }
  }
};

ReverseAttendanceScanCallbacks reverseScanCallbacks;

String serializeReverseBatch(const std::vector<ReverseAttendanceRecord> &snapshot,
                             const String &roomCode, const String &sesNonce,
                             String &signature) {
  std::vector<ReverseAttendanceRecord> ordered = snapshot;
  std::sort(ordered.begin(), ordered.end(),
      [](const ReverseAttendanceRecord &left, const ReverseAttendanceRecord &right) {
        return String(left.rollId) < String(right.rollId);
      });

  JsonDocument canonical;
  JsonArray detections = canonical["detections"].to<JsonArray>();
  for (const auto &record : ordered) {
    JsonObject item = detections.add<JsonObject>();
    item["ble_nonce"] = record.nonce;
    item["ble_proof"] = record.proof;
    item["ble_roll_id"] = record.rollId;
    item["captured_at"] = record.capturedAt;
    item["device_sig"] = "";
    item["roll_no"] = "";
    item["rssi"] = record.rssi;
    item["student_id"] = "";
  }
  canonical["room_code"] = roomCode;
  canonical["session_nonce"] = sesNonce;
  String canonicalJson;
  serializeJson(canonical, canonicalJson);

  uint8_t key[32], digest[32];
  if (!activeRoomSigningKey(key) || !hmacSha256Bytes(
          key, sizeof(key), reinterpret_cast<const uint8_t *>(canonicalJson.c_str()),
          canonicalJson.length(), digest)) {
    memset(key, 0, sizeof(key));
    signature = "";
    return "";
  }
  memset(key, 0, sizeof(key));
  signature = toHex(digest, sizeof(digest));
  memset(digest, 0, sizeof(digest));

  JsonDocument response;
  JsonArray responseDetections = response["detections"].to<JsonArray>();
  for (const auto &record : ordered) {
    JsonObject item = responseDetections.add<JsonObject>();
    item["ble_roll_id"] = record.rollId;
    item["ble_nonce"] = record.nonce;
    item["ble_proof"] = record.proof;
    item["rssi"] = record.rssi;
    item["device_sig"] = "";
    item["captured_at"] = record.capturedAt;
  }
  response["esp_batch_sig"] = signature;
  response["room_code"] = roomCode;
  response["session_nonce"] = sesNonce;
  String output;
  serializeJson(response, output);
  return output;
}

void sendNextReverseDumpChunk() {
  if (!reverseDumpReady || !reverseDumpStreaming || !dumpCharacteristic
      || activeBleConnHandle == 0xFFFF || !bleServerPtr) {
    reverseDumpStreaming = false;
    sendReverseControl("ERROR", "ERR:BLE_DISCONNECTED: Room BLE connection ended during batch transfer.");
    return;
  }
  if (reverseDumpOffset >= reverseDumpJson.length()) {
    reverseDumpStreaming = false;
    sendReverseControl("DONE", nullptr, reverseDumpJson.length());
    return;
  }
  const uint16_t negotiatedMtu = bleServerPtr->getPeerMTU(activeBleConnHandle);
  const size_t maxPayload = negotiatedMtu > 3 ? negotiatedMtu - 3 : 20;
  const size_t chunkSize = std::min<size_t>(180, maxPayload);
  const size_t length = std::min(chunkSize, reverseDumpJson.length() - reverseDumpOffset);
  const bool sent = dumpCharacteristic->indicate(
      reinterpret_cast<const uint8_t *>(reverseDumpJson.c_str() + reverseDumpOffset),
      length,
      activeBleConnHandle);
  if (!sent) {
    reverseDumpStreaming = false;
    sendReverseControl("ERROR", "ERR:BATCH_STREAM_FAILED: Room BLE batch chunk indication failed.");
    return;
  }
  reverseDumpOffset += length;
}

void activateReverseSession(const JsonDocument &doc) {
  const String reqSessionId = String(doc["session_id"] | "");
  const String reqBeaconId = String(doc["beacon_id"] | "");
  const String reqRoomCode = String(doc["room_code"] | "");
  const String reqSessionNonce = String(doc["session_nonce"] | "");
  const String reqBleNonce = String(doc["ble_nonce"] | "");
  const String reqStartedAt = String(doc["started_at"] | "");
  const String reqExpiresAt = String(doc["expires_at"] | "");
  const String reqRoomSig = String(doc["room_sig"] | "");
  uint8_t nonceBytes[4] = {0};
  if (reqSessionId.isEmpty() || reqRoomCode.isEmpty() || reqSessionNonce.length() < 16
      || !fromHex(reqBleNonce, nonceBytes, sizeof(nonceBytes))
      || reqStartedAt.isEmpty() || reqExpiresAt.isEmpty() || reqRoomSig.length() != 64) {
    sendReverseControl("ERROR", "ERR:BAD_FIELDS: Required activation fields are missing or malformed.");
    return;
  }
  time_t startedEpoch = 0, expiresEpoch = 0;
  const uint64_t expTs = doc["exp_ts"] | 0ULL;
  const bool parsedStarted = parseIsoEpoch(reqStartedAt, startedEpoch);
  const bool parsedExpires = parseIsoEpoch(reqExpiresAt, expiresEpoch)
      || (expTs >= 1700000000ULL && ((expiresEpoch = static_cast<time_t>(expTs)) > 0));
  if (!parsedStarted || !parsedExpires || expiresEpoch <= startedEpoch || expiresEpoch - startedEpoch > 86400) {
    sendReverseControl("ERROR", "ERR:CLOCK: Invalid started_at or expires_at timestamp window.");
    return;
  }
  if ((legacyBeaconId.length() && reqBeaconId.length() && !reqBeaconId.equalsIgnoreCase(legacyBeaconId))
      || (roomId.length() && !reqRoomCode.equalsIgnoreCase(roomId)
          && (!legacyBeaconCode.length() || !reqRoomCode.equalsIgnoreCase(legacyBeaconCode)))) {
    sendReverseControl("ERROR", "ERR:BEACON_MISMATCH: Activation room or beacon identity does not match board NVS.");
    return;
  }
  uint8_t key[32], expected[32], supplied[32];
  if (!activeRoomSigningKey(key)) {
    memset(key, 0, sizeof(key));
    sendReverseControl("ERROR", "ERR:NO_SECRET: Board signing_secret is not provisioned in NVS; reprovision via USB.");
    return;
  }
  JsonDocument canonical;
  canonical["ble_nonce"] = reqBleNonce;
  canonical["expires_at"] = reqExpiresAt;
  canonical["room_code"] = reqRoomCode;
  canonical["session_id"] = reqSessionId;
  canonical["session_nonce"] = reqSessionNonce;
  canonical["started_at"] = reqStartedAt;
  String message;
  serializeJson(canonical, message);
  const bool sigDecoded = fromHex(reqRoomSig, supplied, sizeof(supplied));
  const bool sigComputed = sigDecoded && hmacSha256Bytes(
      key, sizeof(key), reinterpret_cast<const uint8_t *>(message.c_str()), message.length(), expected);
  memset(key, 0, sizeof(key));
  const bool sigValid = sigComputed && mbedtls_ct_memcmp(expected, supplied, sizeof(expected)) == 0;
  memset(expected, 0, sizeof(expected));
  memset(supplied, 0, sizeof(supplied));
  if (!sigValid) {
    sendReverseControl("ERROR", "ERR:BAD_SIG: Activation HMAC signature does not match board signing_secret.");
    return;
  }
  if (!isClockSynced()) {
    uint64_t syncEpoch = doc["now_ts"] | 0ULL;
    if (syncEpoch < 1700000000ULL) {
      syncEpoch = doc["epoch_sec"] | 0ULL;
    }
    if (syncEpoch < 1700000000ULL && startedEpoch >= 1700000000L) {
      syncEpoch = static_cast<uint64_t>(startedEpoch);
    }
    if (syncEpoch >= 1700000000ULL) {
      syncInternalClock(syncEpoch);
    }
  }
  uint64_t nowEpoch = currentEpochSec();
  if (nowEpoch >= 1700000000ULL
      && (static_cast<time_t>(nowEpoch) >= expiresEpoch || startedEpoch > static_cast<time_t>(nowEpoch) + 300)) {
    sendReverseControl("ERROR", "ERR:CLOCK: Signed activation has expired or board clock is out of range.");
    return;
  }

  stopReverseScanner();
  clearReverseRecords();
  reverseDumpReady = false;
  reverseDumpStreaming = false;
  reverseDumpOffset = 0;
  reverseDumpJson = "";
  reverseDumpSignature = "";
  reversePendingDumpRecords.clear();
  if (activeSession) {
    resetSessionState();
  }
  reverseSession.id = reqSessionId;
  reverseSession.roomCode = reqRoomCode;
  reverseSession.sessionNonce = reqSessionNonce;
  reverseSession.bleNonce = reqBleNonce;
  reverseSession.startedAt = reqStartedAt;
  reverseSession.expiresAt = reqExpiresAt;
  memcpy(reverseSession.nonceBytes, nonceBytes, sizeof(reverseSession.nonceBytes));
  reverseSession.startedEpoch = startedEpoch;
  reverseSession.expiresEpoch = expiresEpoch;
  reverseSession.activatedAtMs = millis();
  time_t elapsedBeforeActivation = 0;
  if (nowEpoch >= 1700000000ULL && static_cast<time_t>(nowEpoch) > startedEpoch) {
    elapsedBeforeActivation = static_cast<time_t>(nowEpoch) - startedEpoch;
  }
  time_t remaining = expiresEpoch - startedEpoch - elapsedBeforeActivation;
  if (remaining < 0) remaining = 0;
  reverseSession.activeUntilMs = static_cast<uint32_t>(remaining) * 1000U;
  reverseSession.minRssi = REVERSE_DEFAULT_MIN_RSSI;
  reverseSession.ready = true;
  reverseSession.active = true;
  saveReverseSessionToNvs();
  startReverseScanner();
  sendReverseControl("OK", nullptr, 0, "", reverseSession.id);
}

void prepareReverseBatch(const JsonDocument &doc) {
  if (!reverseSession.ready || String(doc["session_id"] | "") != reverseSession.id
      || String(doc["session_nonce"] | "") != reverseSession.sessionNonce) {
    sendReverseControl("ERROR", "ERR:SESSION_NOT_ACTIVE: Requested reverse-BLE session is not active on this board.");
    return;
  }
  reversePendingDumpRecords = reverseRecordSnapshot();
  reverseDumpSignature = "";
  reverseDumpJson = serializeReverseBatch(
      reversePendingDumpRecords, reverseSession.roomCode, reverseSession.sessionNonce, reverseDumpSignature);
  if (reverseDumpJson.isEmpty() || reverseDumpSignature.isEmpty()) {
    sendReverseControl("ERROR", "ERR:NO_SECRET: Could not sign attendance batch with board signing_secret.");
    return;
  }
  reverseDumpReady = true;
  reverseDumpStreaming = false;
  reverseDumpOffset = 0;
  sendReverseControl("STREAM", nullptr, reverseDumpJson.length(), reverseDumpSignature);
}

void streamReverseBatch() {
  if (!reverseDumpReady || reverseDumpStreaming || !dumpCharacteristic) {
    sendReverseControl("ERROR", "ERR:BATCH_NOT_READY: No prepared reverse-BLE batch to transfer.");
    return;
  }
  reverseDumpStreaming = true;
  reverseDumpOffset = 0;
  sendNextReverseDumpChunk();
}

void acknowledgeReverseBatch(const JsonDocument &doc) {
  const String suppliedSig = String(doc["esp_batch_sig"] | "");
  if (!reverseDumpReady || String(doc["session_id"] | "") != reverseSession.id
      || String(doc["session_nonce"] | "") != reverseSession.sessionNonce
      || !suppliedSig.equalsIgnoreCase(reverseDumpSignature)) {
    sendReverseControl("ERROR", "ERR:ACK_MISMATCH: Attendance batch acknowledgement does not match.");
    return;
  }
  const size_t clearedCount = clearUploadedReverseRecords(reversePendingDumpRecords);
  reversePendingDumpRecords.clear();
  reverseDumpJson = "";
  reverseDumpSignature = "";
  reverseDumpReady = false;
  reverseDumpOffset = 0;
  clearReverseSessionNvs();
  JsonDocument response;
  response["status"] = "OK";
  response["cleared_count"] = clearedCount;
  String output;
  serializeJson(response, output);
  controlCharacteristic->setValue(output);
  controlCharacteristic->indicate();
}

class ReverseDumpCallbacks final : public NimBLECharacteristicCallbacks {
  void onStatus(NimBLECharacteristic *, NimBLEConnInfo &, int code) override {
    if (!reverseDumpStreaming) return;
    if (code != BLE_HS_EDONE) {
      reverseDumpStreaming = false;
      sendReverseControl("ERROR", "ERR:BATCH_STREAM_FAILED: Faculty app did not acknowledge a batch chunk.");
      return;
    }
    sendNextReverseDumpChunk();
  }
};

ReverseDumpCallbacks reverseDumpCallbacks;

bool applyControlPayload(NimBLECharacteristic *characteristic, const String &rawCommand) {
  String command = rawCommand;
  command.trim();
  if (!command.length()) return false;

  // Support JSON commands (including Reverse-BLE and chunked payloads with epoch_sec)
  if (command.startsWith("{")) {
    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, command);
    if (err) {
      sendReverseControl("ERROR", "ERR:JSON_PARSE: Invalid control JSON payload.");
      return true;
    }
    String op = String(doc["cmd"] | (doc["op"] | ""));
    op.trim();
    op.toUpperCase();
    if (op == "ACTIVATE_SESSION") {
      activateReverseSession(doc);
      return true;
    }
    if (op == "DUMP_BATCH") {
      prepareReverseBatch(doc);
      return true;
    }
    if (op == "CONTINUE_BATCH") {
      streamReverseBatch();
      return true;
    }
    if (op == "ACK_BATCH") {
      acknowledgeReverseBatch(doc);
      return true;
    }
    uint64_t incomingEpoch = doc["epoch_sec"] | 0ULL;
    if (incomingEpoch >= 1700000000ULL) {
      syncInternalClock(incomingEpoch);
    }
    if (op == "INSPECT" || op == "TIME_SYNC") {
      JsonDocument infoDoc;
      infoDoc["ok"] = true;
      infoDoc["room_id"] = roomId;
      infoDoc["mode"] = nodeMode;
      infoDoc["state"] = activeSession ? "ACTIVE" : "IDLE";
      infoDoc["session_id"] = sessionId;
      infoDoc["checked_in_count"] = checkedInCount;
      infoDoc["epoch_sec"] = currentEpochSec();
      infoDoc["time_synced"] = isClockSynced();
      infoDoc["beacon_code"] = legacyBeaconCode;
      String out;
      serializeJson(infoDoc, out);
      sendTextIndication(characteristic, out);
      return true;
    }
    if (op == "START_SESSION") {
      String facId = String(doc["faculty_id"] | (doc["facultyId"] | ""));
      String sesId = String(doc["session_id"] | (doc["sessionId"] | ""));
      uint64_t expires = doc["expires_at"] | (doc["expiresAt"] | 0ULL);
      String ticket = String(doc["faculty_ticket"] | (doc["facultyTicket"] | ""));
      uint8_t session[8];
      bool recordsPending = filesystemReady && LittleFS.exists(RECORDS_PATH);
      if (!filesystemReady || activeSession || recordsPending
          || !fromHex(sesId, session, sizeof(session))
          || !verifyFacultyTicket(facId, expires, ticket)) {
        sendReverseControl("ERROR", "ERR:BAD_TICKET: Session start rejected (ticket, state, or filesystem).");
        return true;
      }
      File records = LittleFS.open(RECORDS_PATH, "w");
      if (!records) {
        sendReverseControl("ERROR", "ERR:FS_WRITE: Could not create session records file.");
        return true;
      }
      records.close();
      sessionId = sesId;
      facultyId = facId;
      sessionStartedMs = millis();
      activeSession = true;
      dumpStreamed = false;
      checkedInCount = 0;
      seenRollNumbers.clear();
      seenDeviceHashes.clear();
      if (!persistState()) {
        resetSessionState();
        sendReverseControl("ERROR", "ERR:STATE_SAVE: Could not persist session state.");
        return true;
      }
      sendTextIndication(characteristic, "OK");
      updateAdvertisingFrame();
      NimBLEDevice::startAdvertising();
      return true;
    }
    if (op == "END_SESSION") {
      String facId = String(doc["faculty_id"] | (doc["facultyId"] | ""));
      String sesId = String(doc["session_id"] | (doc["sessionId"] | ""));
      uint64_t expires = doc["expires_at"] | (doc["expiresAt"] | 0ULL);
      String ticket = String(doc["faculty_ticket"] | (doc["facultyTicket"] | ""));
      if (!filesystemReady || sesId != sessionId || !LittleFS.exists(RECORDS_PATH)
          || !verifyFacultyTicket(facId, expires, ticket)) {
        sendReverseControl("ERROR", "ERR:BAD_TICKET: Session end rejected.");
        return true;
      }
      activeSession = false;
      dumpStreamed = false;
      if (!persistState()) {
        activeSession = true;
        sendReverseControl("ERROR", "ERR:STATE_SAVE: Could not persist closed session state.");
        return true;
      }
      uint16_t count = 0;
      bool streamOk = false;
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
      if (!streamOk) {
        sendReverseControl("ERROR", "ERR:DUMP_STREAM: Failed reading session records.");
        return true;
      }
      dumpStreamed = true;
      uint8_t countBytes[2] = {
        static_cast<uint8_t>(count & 0xff),
        static_cast<uint8_t>((count >> 8) & 0xff)
      };
      sendIndication(characteristic, countBytes, sizeof(countBytes));
      updateAdvertisingFrame();
      NimBLEDevice::startAdvertising();
      return true;
    }
    if (op == "ACK_DUMP") {
      String facId = String(doc["faculty_id"] | (doc["facultyId"] | ""));
      String sesId = String(doc["session_id"] | (doc["sessionId"] | ""));
      uint64_t expires = doc["expires_at"] | (doc["expiresAt"] | 0ULL);
      String ticket = String(doc["faculty_ticket"] | (doc["facultyTicket"] | ""));
      if (!filesystemReady || activeSession || !dumpStreamed || sesId != sessionId
          || !verifyFacultyTicket(facId, expires, ticket)) {
        sendReverseControl("ERROR", "ERR:ACK_MISMATCH: Dump ack rejected.");
        return true;
      }
      if (!removeSessionFiles()) {
        sendReverseControl("ERROR", "ERR:FS_REMOVE: Could not remove uploaded session files.");
        return true;
      }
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
      NimBLEDevice::startAdvertising();
      return true;
    }
    sendReverseControl("ERROR", "ERR:UNSUPPORTED_CMD: Unsupported JSON control command.");
    return true;
  }

  std::vector<String> fields;
  int start = 0;
  while (true) {
    int separator = command.indexOf('|', start);
    fields.push_back(command.substring(start, separator < 0 ? command.length() : separator));
    if (separator < 0) break;
    start = separator + 1;
  }

  if ((fields.size() == 6 || fields.size() == 7) && fields[0] == "START_SESSION") {
    if (fields.size() == 7) {
      uint64_t incomingEpoch = strtoull(fields[6].c_str(), nullptr, 10);
      if (incomingEpoch >= 1700000000ULL) syncInternalClock(incomingEpoch);
    }
    uint64_t expires = strtoull(fields[4].c_str(), nullptr, 10);
    uint8_t session[8];
    bool recordsPending = filesystemReady && LittleFS.exists(RECORDS_PATH);
    if (!filesystemReady || activeSession || recordsPending
        || !fromHex(fields[3], session, sizeof(session))
        || !verifyFacultyTicket(fields[1], expires, fields[5])) {
      sendTextIndication(characteristic, "ERR:BAD_TICKET");
      return true;
    }
    File records = LittleFS.open(RECORDS_PATH, "w");
    if (!records) {
      sendTextIndication(characteristic, "ERR:FS_WRITE");
      return true;
    }
    records.close();
    sessionId = fields[3];
    facultyId = fields[1];
    sessionStartedMs = millis();
    activeSession = true;
    dumpStreamed = false;
    checkedInCount = 0;
    seenRollNumbers.clear();
    seenDeviceHashes.clear();
    if (!persistState()) {
      resetSessionState();
      sendTextIndication(characteristic, "ERR:STATE_SAVE");
      return true;
    }
    sendTextIndication(characteristic, "OK");
    updateAdvertisingFrame();
    NimBLEDevice::startAdvertising();
    return true;
  }

  if ((fields.size() == 5 || fields.size() == 6) && fields[0] == "END_SESSION") {
    if (fields.size() == 6) {
      uint64_t incomingEpoch = strtoull(fields[5].c_str(), nullptr, 10);
      if (incomingEpoch >= 1700000000ULL) syncInternalClock(incomingEpoch);
    }
    uint64_t expires = strtoull(fields[3].c_str(), nullptr, 10);
    if (!filesystemReady || fields[2] != sessionId || !LittleFS.exists(RECORDS_PATH)
        || !verifyFacultyTicket(fields[1], expires, fields[4])) {
      sendTextIndication(characteristic, "ERR:BAD_TICKET");
      return true;
    }
    activeSession = false;
    dumpStreamed = false;
    if (!persistState()) {
      activeSession = true;
      sendTextIndication(characteristic, "ERR:STATE_SAVE");
      return true;
    }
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
      sendTextIndication(characteristic, "ERR:DUMP_STREAM");
      return true;
    }
    dumpStreamed = true;
    uint8_t countBytes[2] = {
      static_cast<uint8_t>(count & 0xff),
      static_cast<uint8_t>((count >> 8) & 0xff)
    };
    sendIndication(characteristic, countBytes, sizeof(countBytes));
    updateAdvertisingFrame();
    NimBLEDevice::startAdvertising();
    return true;
  }

  if ((fields.size() == 5 || fields.size() == 6) && fields[0] == "ACK_DUMP") {
    if (fields.size() == 6) {
      uint64_t incomingEpoch = strtoull(fields[5].c_str(), nullptr, 10);
      if (incomingEpoch >= 1700000000ULL) syncInternalClock(incomingEpoch);
    }
    uint64_t expires = strtoull(fields[3].c_str(), nullptr, 10);
    if (!filesystemReady || activeSession || !dumpStreamed || fields[2] != sessionId
        || !verifyFacultyTicket(fields[1], expires, fields[4])) {
      sendTextIndication(characteristic, "ERR:ACK_MISMATCH");
      return true;
    }
    if (!removeSessionFiles()) {
      sendTextIndication(characteristic, "ERR:FS_REMOVE");
      return true;
    }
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
    NimBLEDevice::startAdvertising();
    return true;
  }
  sendTextIndication(characteristic, "ERR:UNSUPPORTED_CMD");
  return true;
}

class ControlCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    (void)info;
    std::string raw = characteristic->getValue();
    uint32_t nowMs = millis();
    if (ctrlRxBuffer.length() && (nowMs - ctrlRxUpdatedMs > 2000)) {
      ctrlRxBuffer = "";
    }
    if (ctrlRxBuffer.length() + raw.size() > MAX_GATT_RX_BYTES) {
      ctrlRxBuffer = "";
      sendReverseControl("ERROR", "ERR:PAYLOAD_TOO_LARGE: Control payload exceeds 2048 bytes.");
      return;
    }
    for (size_t i = 0; i < raw.size(); ++i) {
      char ch = raw[i];
      if (ch == '\0') continue;
      ctrlRxBuffer += ch;
    }
    ctrlRxUpdatedMs = nowMs;

    bool hasNewline = ctrlRxBuffer.endsWith("\n") || ctrlRxBuffer.endsWith("\r");
    if (hasNewline) {
      String payload = ctrlRxBuffer;
      ctrlRxBuffer = "";
      applyControlPayload(characteristic, payload);
      return;
    }
    // Complete JSON without trailing newline?
    if (ctrlRxBuffer.startsWith("{")) {
      JsonDocument probe;
      if (deserializeJson(probe, ctrlRxBuffer) == DeserializationError::Ok) {
        String payload = ctrlRxBuffer;
        ctrlRxBuffer = "";
        applyControlPayload(characteristic, payload);
      }
      return;
    }
    // Backward-compatible single-write pipe-delimited command without trailing newline
    if (ctrlRxBuffer.startsWith("START_SESSION|") || ctrlRxBuffer.startsWith("END_SESSION|")
        || ctrlRxBuffer.startsWith("ACK_DUMP|")) {
      // Check if it looks truncated (only wait if incomplete pipe field count)
      int pipeCount = 0;
      for (size_t i = 0; i < ctrlRxBuffer.length(); ++i) {
        if (ctrlRxBuffer[i] == '|') ++pipeCount;
      }
      int minPipes = ctrlRxBuffer.startsWith("START_SESSION|") ? 5 : 4;
      if (pipeCount >= minPipes) {
        int lastPipe = ctrlRxBuffer.lastIndexOf('|');
        String tail = ctrlRxBuffer.substring(lastPipe + 1);
        if (tail.length() >= 10 || pipeCount > minPipes) {
          String payload = ctrlRxBuffer;
          ctrlRxBuffer = "";
          applyControlPayload(characteristic, payload);
        }
      }
      return;
    }
    // Otherwise wait for more chunks or process immediately if short unrecognized command
    if (ctrlRxBuffer.length() < 64) {
      String payload = ctrlRxBuffer;
      ctrlRxBuffer = "";
      applyControlPayload(characteristic, payload);
    }
  }
};

class CheckInCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    std::string input = characteristic->getValue();
    if (!filesystemReady || !activeSession || input.size() != 44) {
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
    ble_gap_conn_rssi(info.getConnHandle(), &peerRssi);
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

void handleSerialCommand(const String &line) {
  String trimmedLine = line;
  trimmedLine.trim();
  if (!trimmedLine.length()) return;
  JsonDocument command;
  DeserializationError parseError = deserializeJson(command, trimmedLine);
  if (parseError) {
    emitSerialInfo("ERROR", "Invalid JSON command.");
    return;
  }
  String op = String(command["cmd"] | "");
  op.trim();
  String opUpper = op;
  opUpper.toUpperCase();
  if (opUpper == "GET_INFO") {
    emitSerialInfo();
    return;
  }
  if (opUpper == "RESET_SESSION") {
    if (!filesystemReady) {
      emitSerialInfo("ERROR", "LittleFS is unavailable; session data was not cleared.");
      return;
    }
    if (!resetSessionState()) {
      emitSerialInfo("ERROR", "LittleFS could not clear the session data.");
      return;
    }
    emitSerialInfo();
    return;
  }
  if (opUpper == "FACTORY_RESET") {
    if (!filesystemReady) {
      emitSerialInfo("ERROR", "LittleFS is unavailable; session data was not cleared.");
      return;
    }
    if (!resetSessionState()) {
      emitSerialInfo("ERROR", "LittleFS could not clear the session data.");
      return;
    }
    if (!configPreferences.clear()) {
      emitSerialInfo("ERROR", "NVS configuration could not be cleared.");
      return;
    }
    roomId = "";
    hmacSecret = "";
    previousHmacSecret = "";
    nodeMode = "classroom";
    legacyBeaconId = "";
    legacyNodeId = "";
    legacyBeaconCode = "";
    legacySigningSecret = "";
    legacyTenantDomain = "";
    legacyWifiSsid = "";
    legacyWifiPassword = "";
    legacyApiBaseUrl = "";
    wifiNtpStarted = false;
    wifiNtpCompleted = false;
    updateAdvertisingFrame();
    emitSerialInfo();
    return;
  }
  bool isCombinedConfig = opUpper == "SET_CONFIG" || opUpper == "CONFIGURE"
      || (opUpper == "PROVISION" && (command["tenant_hmac_key"].is<const char *>() || command["secret"].is<const char *>()))
      || (opUpper.isEmpty() && (command["tenant_hmac_key"].is<const char *>() || command["secret"].is<const char *>()) && command["room_id"].is<const char *>());
  if (isCombinedConfig) {
    String newSecret = command["tenant_hmac_key"] | (command["secret"] | "");
    String previousSecret = command["previous_tenant_hmac_key"] | (command["previous_secret"] | "");
    String newRoomId = command["room_id"] | "";
    String newMode = String(command["mode"] | "");
    if (!newMode.length()) newMode = nodeMode;
    String newBeaconId = command["beacon_id"] | "";
    String newNodeId = command["node_id"] | "";
    String newBeaconCode = command["beacon_code"] | (command["device_code"] | "");
    String newSigningSecret = command["signing_secret"] | "";
    String newTenantDomain = command["tenant_domain"] | "";
    String newWifiSsid = command["wifi_ssid"] | "";
    String newWifiPassword = command["wifi_password"] | "";
    String newApiBaseUrl = command["api_base_url"] | "";
    uint64_t newEpochSec = command["epoch_sec"] | 0ULL;
    if (activeSession && (newSecret != hmacSecret || previousSecret != previousHmacSecret
        || newRoomId != roomId || newMode != nodeMode)) {
      emitSerialInfo("ERROR", "End or reset the active session before changing beacon configuration.");
      return;
    }
    if (!applyConfiguration(newRoomId, newSecret, previousSecret, newMode)) {
      emitSerialInfo("ERROR", "room_id, tenant_hmac_key/secret, or mode is invalid, or NVS could not save the configuration.");
      return;
    }
    if (newSigningSecret.length() || newBeaconCode.length() || newBeaconId.length() || newNodeId.length()) {
      if (!applyLegacyProvision(
              newBeaconId, newNodeId, newBeaconCode, newSigningSecret,
              newTenantDomain, newWifiSsid, newWifiPassword, newApiBaseUrl,
              newRoomId, newMode)) {
        emitSerialInfo("ERROR", "Invalid beacon_code or signing_secret in provisioning payload.");
        return;
      }
    }
    if (newEpochSec >= 1700000000ULL) {
      syncInternalClock(newEpochSec);
    }
    emitSerialInfo();
    return;
  }
  bool isLegacyProvision = opUpper == "PROVISION"
      || (opUpper.isEmpty() && command["signing_secret"].is<const char *>()
          && (command["beacon_code"].is<const char *>() || command["device_code"].is<const char *>()
              || command["beacon_id"].is<const char *>() || command["node_id"].is<const char *>()));
  if (isLegacyProvision) {
    String newBeaconId = command["beacon_id"] | "";
    String newNodeId = command["node_id"] | "";
    String newBeaconCode = command["beacon_code"] | (command["device_code"] | "");
    String newSigningSecret = command["signing_secret"] | "";
    String newTenantDomain = command["tenant_domain"] | "";
    String newWifiSsid = command["wifi_ssid"] | "";
    String newWifiPassword = command["wifi_password"] | "";
    String newApiBaseUrl = command["api_base_url"] | "";
    String preferredRoomId = command["room_id"] | "";
    String preferredMode = command["mode"] | "";
    uint64_t newEpochSec = command["epoch_sec"] | 0ULL;
    if (activeSession) {
      emitSerialInfo("ERROR", "End or reset the active session before provisioning the beacon.");
      return;
    }
    if (!applyLegacyProvision(
            newBeaconId, newNodeId, newBeaconCode, newSigningSecret,
            newTenantDomain, newWifiSsid, newWifiPassword, newApiBaseUrl,
            preferredRoomId, preferredMode)) {
      emitSerialInfo("ERROR", "Invalid provisioning payload or NVS could not save credentials.");
      return;
    }
    if (newEpochSec >= 1700000000ULL) {
      syncInternalClock(newEpochSec);
    }
    emitSerialInfo();
    return;
  }
  emitSerialInfo("ERROR", "Unsupported serial command.");
}

class TimeSyncCallbacks : public NimBLECharacteristicCallbacks {
  void onRead(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    (void)info;
    updateTimeSyncCharacteristicValue();
  }

  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    (void)info;
    if (isClockSynced()) {
      return;
    }
    std::string raw = characteristic->getValue();
    uint64_t epochSec = 0;
    if (raw.size() == 4) {
      epochSec = static_cast<uint32_t>(static_cast<uint8_t>(raw[0]))
          | (static_cast<uint32_t>(static_cast<uint8_t>(raw[1])) << 8)
          | (static_cast<uint32_t>(static_cast<uint8_t>(raw[2])) << 16)
          | (static_cast<uint32_t>(static_cast<uint8_t>(raw[3])) << 24);
    } else if (raw.size() == 8) {
      for (int i = 0; i < 8; ++i) {
        epochSec |= (static_cast<uint64_t>(static_cast<uint8_t>(raw[i])) << (i * 8));
      }
    } else {
      String text(raw.c_str());
      text.trim();
      if (text.startsWith("{")) {
        JsonDocument doc;
        if (deserializeJson(doc, text) == DeserializationError::Ok) {
          epochSec = doc["epoch_sec"] | 0ULL;
        }
      } else {
        epochSec = strtoull(text.c_str(), nullptr, 10);
      }
    }
    syncInternalClock(epochSec);
  }
};

class AdminCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &info) override {
    (void)info;
    std::string raw = characteristic->getValue();
    uint32_t nowMs = millis();
    if (adminRxBuffer.length() && (nowMs - adminRxUpdatedMs > 2000)) {
      adminRxBuffer = "";
    }
    if (adminRxBuffer.length() + raw.size() > MAX_GATT_RX_BYTES) {
      adminRxBuffer = "";
      sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"Admin payload exceeds 2048 bytes.\"}");
      return;
    }
    adminRxBuffer += String(raw.c_str());
    adminRxUpdatedMs = nowMs;

    JsonDocument command;
    DeserializationError parseError = deserializeJson(command, adminRxBuffer);
    if (parseError == DeserializationError::IncompleteInput && !adminRxBuffer.endsWith("\n")) {
      return;
    }
    adminRxBuffer = "";

    uint64_t incomingEpoch = command["epoch_sec"] | 0ULL;
    if (incomingEpoch >= 1700000000ULL) {
      syncInternalClock(incomingEpoch);
    }
    String op = command["op"] | "";
    String nonce = command["nonce"] | "";
    String signatures = command["signature"] | "";
    String parameter;
    if (op == "RESET_SESSION") {
      parameter = "";
    } else if (op == "SET_ROOM_ID") {
      parameter = command["room_id"] | "";
      if (!validRoomId(parameter)) {
        sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"Invalid room_id.\"}");
        return;
      }
    } else if (op == "ROTATE_SECRET") {
      parameter = command["new_secret"] | "";
      if (activeSession || parameter.length() < 32) {
        sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"End the active session and provide a valid secret.\"}");
        return;
      }
    } else {
      sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"Unsupported admin command.\"}");
      return;
    }
    if (parseError || !verifyAdminSignature(op, nonce, parameter, signatures)) {
      sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"Admin signature is invalid, expired, or already used.\"}");
      return;
    }

    if (op == "RESET_SESSION") {
      if (!filesystemReady) {
        sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"LittleFS is unavailable; session data was not cleared.\"}");
        return;
      }
      if (!resetSessionState()) {
        sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"LittleFS could not clear the session data.\"}");
        return;
      }
    } else if (op == "SET_ROOM_ID") {
      configPreferences.putString("room_id", parameter);
      if (configPreferences.getString("room_id", "") != parameter) {
        sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"NVS could not save room_id.\"}");
        return;
      }
      roomId = parameter;
      updateAdvertisingFrame();
    } else {
      configPreferences.putString("prev_secret", hmacSecret);
      configPreferences.putString("secret", parameter);
      if (configPreferences.getString("prev_secret", "") != hmacSecret
          || configPreferences.getString("secret", "") != parameter) {
        sendTextIndication(characteristic, "{\"status\":\"ERROR\",\"error\":\"NVS could not save the rotated secret.\"}");
        return;
      }
      previousHmacSecret = hmacSecret;
      hmacSecret = parameter;
    }
    rememberAdminNonce(nonce);
    NimBLEDevice::startAdvertising();
    JsonDocument response;
    response["status"] = "OK";
    response["op"] = op;
    response["nonce"] = nonce;
    response["room_id"] = roomId;
    response["mode"] = nodeMode;
    response["state"] = activeSession ? "ACTIVE" : "IDLE";
    String serialized;
    serializeJson(response, serialized);
    sendTextIndication(characteristic, serialized);
  }
};

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *, NimBLEConnInfo &connInfo) override {
    activeBleConnHandle = connInfo.getConnHandle();
  }

  void onDisconnect(NimBLEServer *pServer, NimBLEConnInfo &connInfo, int reason) override {
    (void)pServer;
    (void)reason;
    if (activeBleConnHandle == connInfo.getConnHandle()) {
      activeBleConnHandle = 0xFFFF;
      reverseDumpStreaming = false;
      reverseDumpOffset = 0;
    }
    ctrlRxBuffer = "";
    adminRxBuffer = "";
    NimBLEDevice::startAdvertising();
  }
};

void processSerialInput() {
  while (Serial.available()) {
    char ch = static_cast<char>(Serial.read());
    if (ch == '\r') continue;
    if (ch == '\n') {
      serialCommandLine.trim();
      if (serialCommandLine.length()) handleSerialCommand(serialCommandLine);
      serialCommandLine = "";
    } else if (serialCommandLine.length() < 4096) {
      serialCommandLine += ch;
    } else {
      serialCommandLine = "";
      emitSerialInfo("ERROR", "Serial command exceeds 4096 bytes.");
    }
  }
}

void setup() {
  Serial.setRxBufferSize(2048);
  Serial.begin(115200);
  delay(500);
  Serial.println("[BOOT] 1-serial");
  WiFi.mode(WIFI_OFF);

  esp_err_t nvsErr = nvs_flash_init();
  if (nvsErr == ESP_ERR_NVS_NO_FREE_PAGES || nvsErr == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    if (nvs_flash_erase() == ESP_OK) {
      nvsErr = nvs_flash_init();
    }
  }
  if (nvsErr != ESP_OK) {
    Serial.println("[BOOT] nvs failed");
  }

  filesystemReady = LittleFS.begin(true);
  delay(10);
  if (!filesystemReady) {
    Serial.println("{\"status\":\"ERROR\",\"error\":\"LittleFS mount failed.\"}");
  }
  Serial.println("[BOOT] 2-fs");

  if (!configPreferences.begin("beacon", false)) {
    Serial.println("{\"status\":\"ERROR\",\"error\":\"NVS configuration could not be opened.\"}");
  } else {
    roomId = configPreferences.isKey("room_id") ? configPreferences.getString("room_id", "") : "";
    hmacSecret = configPreferences.isKey("secret") ? configPreferences.getString("secret", "") : "";
    previousHmacSecret = configPreferences.isKey("prev_secret")
        ? configPreferences.getString("prev_secret", "")
        : "";
    nodeMode = configPreferences.isKey("mode")
        ? configPreferences.getString("mode", "classroom")
        : "classroom";
    if (!validNodeMode(nodeMode)) nodeMode = "classroom";
    legacyBeaconId = configPreferences.isKey("bcn_id") ? configPreferences.getString("bcn_id", "") : "";
    legacyNodeId = configPreferences.isKey("node_id") ? configPreferences.getString("node_id", "") : "";
    legacyBeaconCode = configPreferences.isKey("bcn_code") ? configPreferences.getString("bcn_code", "") : "";
    legacySigningSecret = configPreferences.isKey("sign_sec") ? configPreferences.getString("sign_sec", "") : "";
    legacyTenantDomain = configPreferences.isKey("tenant_dom") ? configPreferences.getString("tenant_dom", "") : "";
    legacyWifiSsid = configPreferences.isKey("wifi_ssid") ? configPreferences.getString("wifi_ssid", "") : "";
    legacyWifiPassword = configPreferences.isKey("wifi_pass") ? configPreferences.getString("wifi_pass", "") : "";
    legacyApiBaseUrl = configPreferences.isKey("api_url") ? configPreferences.getString("api_url", "") : "";
  }

  rtcReady = initializeTrustedClock();
  reverseRecordsMutex = xSemaphoreCreateMutex();
  restoreSession();
  restoreReverseSessionFromNvs();
  esp_fill_random(rollingNonce, sizeof(rollingNonce));
  nonceStartedMs = millis();

  if (NimBLEDevice::init("Vidyut Beacon")) {
    // Cap TX power to +3 dBm (ESP_PWR_LVL_P3) to prevent USB brownout spikes on clone DevKits.
    NimBLEDevice::setPower(3);
    NimBLEDevice::setMTU(517);
    NimBLEServer *server = NimBLEDevice::createServer();
    bleServerPtr = server;
    if (server) {
      server->setCallbacks(new ServerCallbacks());
      server->advertiseOnDisconnect(true);
    }
    NimBLEService *service = server ? server->createService(SERVICE_UUID) : nullptr;
    if (server && service) {
      controlCharacteristic = service->createCharacteristic(
          CTRL_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::INDICATE);
      checkinCharacteristic = service->createCharacteristic(
          CHECKIN_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::INDICATE);
      dumpCharacteristic = service->createCharacteristic(
          DUMP_UUID, NIMBLE_PROPERTY::NOTIFY | NIMBLE_PROPERTY::INDICATE);
      adminCharacteristic = service->createCharacteristic(
          ADMIN_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::INDICATE);
      timeSyncCharacteristic = service->createCharacteristic(
          TIME_SYNC_UUID, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
      if (controlCharacteristic && checkinCharacteristic && dumpCharacteristic && adminCharacteristic && timeSyncCharacteristic) {
        controlCharacteristic->setCallbacks(new ControlCallbacks());
        checkinCharacteristic->setCallbacks(new CheckInCallbacks());
        dumpCharacteristic->setCallbacks(&reverseDumpCallbacks);
        adminCharacteristic->setCallbacks(new AdminCallbacks());
        timeSyncCharacteristic->setCallbacks(new TimeSyncCallbacks());
        reverseScanner = NimBLEDevice::getScan();
        if (reverseScanner) {
          reverseScanner->setScanCallbacks(&reverseScanCallbacks, false);
          if (reverseSession.active) {
            startReverseScanner();
          }
        }
        updateTimeSyncCharacteristicValue();
        server->start();
        NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
        if (advertising) {
          advertising->addServiceUUID(SERVICE_UUID);
          advertising->enableScanResponse(true);
          advertising->setMinInterval(160);
          advertising->setMaxInterval(240);
          bleReady = true;
          Serial.println("[BOOT] 3-ble");
          updateAdvertisingFrame();
        }
      }
    }
  }
  if (!bleReady) {
    Serial.println("[BOOT] 3-ble failed");
  }
  Serial.println("[BOOT] 4-ready");
}

void maintainLegacyWifiNtp() {
  if (wifiNtpCompleted || !legacyWifiSsid.length()) return;
  if (time(nullptr) >= 1700000000) {
    wifiNtpCompleted = true;
    rtcReady = true;
    if (wifiNtpStarted) {
      WiFi.disconnect(true);
      WiFi.mode(WIFI_OFF);
      wifiNtpStarted = false;
    }
    return;
  }
  uint32_t nowMs = millis();
  if (!wifiNtpStarted) {
    wifiNtpStarted = true;
    wifiNtpStartedMs = nowMs;
    WiFi.mode(WIFI_STA);
    WiFi.begin(legacyWifiSsid.c_str(), legacyWifiPassword.c_str());
    configTime(0, 0, "pool.ntp.org", "time.google.com");
    return;
  }
  if (nowMs - wifiNtpStartedMs >= 25000) {
    wifiNtpCompleted = true;
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    wifiNtpStarted = false;
  }
}

void loop() {
  processSerialInput();
  maintainLegacyWifiNtp();
  rotateNonceIfNeeded();
  if (reverseSession.active && reverseSession.activeUntilMs > 0
      && millis() - reverseSession.activatedAtMs >= reverseSession.activeUntilMs) {
    stopReverseScanner();
    reverseSession.active = false;
    configPreferences.putBool("rev_active", false);
    Serial.printf("[ReverseBLE] Scan window ended for session %s (%u detections queued).\n",
        reverseSession.id.c_str(), static_cast<unsigned>(reverseRecords.size()));
  }
  if (millis() - lastAdvertisementMs >= 500) {
    lastAdvertisementMs = millis();
    updateAdvertisingFrame();
  }
  delay(20);
}
