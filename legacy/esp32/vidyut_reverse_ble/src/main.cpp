#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_idf_version.h>
#include <esp_now.h>
#include <esp_task_wdt.h>
#include <esp_wifi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <mbedtls/md.h>
#include <algorithm>
#include <map>
#include <time.h>
#include <vector>

#if __has_include("secrets.h")
#include "secrets.h"
#else
#define VIDYUT_NODE_ID ""
#define VIDYUT_BEACON_ID ""
#define VIDYUT_TENANT_DOMAIN ""
#define VIDYUT_API_BASE_URL "https://api.svnitcampus.in"
#define VIDYUT_WIFI_SSID ""
#define VIDYUT_WIFI_PASSWORD ""
#define VIDYUT_SIGNING_SECRET_HEX ""
#define VIDYUT_API_ROOT_CA ""
#endif

// ── 3-Beacon ESP-NOW Daisy-Chain Configuration (Beacon 1 -> Beacon 2 -> Beacon 3) ──
// 1 = Front Master (BLE GATT + unified list), 2 = Mid Relay, 3 = Rear End
#ifndef NODE_ROLE
#define NODE_ROLE 1
#endif
#ifndef PREV_BEACON_MAC
#define PREV_BEACON_MAC {0x00, 0x00, 0x00, 0x00, 0x00, 0x00}
#endif
#ifndef NEXT_BEACON_MAC
#define NEXT_BEACON_MAC {0x00, 0x00, 0x00, 0x00, 0x00, 0x00}
#endif
#ifndef ESPNOW_WIFI_CHANNEL
#define ESPNOW_WIFI_CHANNEL 1
#endif

namespace {
static_assert(NODE_ROLE >= 1 && NODE_ROLE <= 3,
              "NODE_ROLE must be 1 (Front Master), 2 (Mid Relay), or 3 (Rear End).");

constexpr uint8_t kNodeRole = NODE_ROLE;
constexpr uint8_t kPrevBeaconMac[6] = PREV_BEACON_MAC;
constexpr uint8_t kNextBeaconMac[6] = NEXT_BEACON_MAC;
constexpr uint8_t kEspNowChannel = ESPNOW_WIFI_CHANNEL;
constexpr uint32_t kEspNowMagic = 0x56445954UL;  // "VDYT"
constexpr uint8_t kEspNowVersion = 1;
constexpr uint32_t kDefaultSessionDurationSec = 600;
constexpr uint32_t kChainStartRetryIntervalMs = 1000;
constexpr uint8_t kMaxChainStartRetries = 5;
constexpr uint32_t kBleCommandFlushTimeoutMs = 150;
constexpr size_t kRssiRingBufferSize = 7;
constexpr size_t kMaxTrackedRssiBuffers = 300;
constexpr uint32_t kScanInterval = 160;
constexpr uint32_t kScanWindow = 80;
constexpr uint32_t kSessionPollIntervalMs = 5000;
constexpr uint32_t kPollRetryIntervalMs = 15000;
constexpr uint32_t kUploadIntervalMs = 3000;
constexpr uint32_t kUploadRetryIntervalMs = 15000;
constexpr uint32_t kReconnectMinIntervalMs = 5000;
constexpr uint32_t kReconnectMaxIntervalMs = 60000;
constexpr uint32_t kInitialWifiWindowMs = 20000;
constexpr uint32_t kNtpRetryMinIntervalMs = 15000;
constexpr uint32_t kNtpRetryMaxIntervalMs = 120000;
constexpr uint32_t kNtpSyncIntervalMs = 3600000;
constexpr uint32_t kWatchdogTimeoutSeconds = 45;
constexpr size_t kMaxStudents = 150;
constexpr int8_t kDefaultRssiThreshold = -76;
constexpr size_t kMaxProvisioningPayload = 8192;
constexpr size_t kMaxRootCaPemLength = 12288;
constexpr char kDefaultRootCaPem[] = R"PEM(-----BEGIN CERTIFICATE-----
MIIDjjCCAnagAwIBAgIQAzrx5qcRqaC7KGSxHQn65TANBgkqhkiG9w0BAQsFADBh
MQswCQYDVQQGEwJVUzEVMBMGA1UEChMMRGlnaUNlcnQgSW5jMRkwFwYDVQQLExB3
d3cuZGlnaWNlcnQuY29tMSAwHgYDVQQDExdEaWdpQ2VydCBHbG9iYWwgUm9vdCBH
MjAeFw0xMzA4MDExMjAwMDBaFw0zODAxMTUxMjAwMDBaMGExCzAJBgNVBAYTAlVT
MRUwEwYDVQQKEwxEaWdpQ2VydCBJbmMxGTAXBgNVBAsTEHd3dy5kaWdpY2VydC5j
b20xIDAeBgNVBAMTF0RpZ2lDZXJ0IEdsb2JhbCBSb290IEcyMIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuzfNNNx7a8myaJCtSnX/RrohCgiN9RlUyfuI
2/Ou8jqJkTx65qsGGmvPrC3oXgkkRLpimn7Wo6h+4FR1IAWsULecYxpsMNzaHxmx
1x7e/dfgy5SDN67sH0NO3Xss0r0upS/kqbitOtSZpLYl6ZtrAGCSYP9PIUkY92eQ
q2EGnI/yuum06ZIya7XzV+hdG82MHauVBJVJ8zUtluNJbd134/tJS7SsVQepj5Wz
tCO7TG1F8PapspUwtP1MVYwnSlcUfIKdzXOS0xZKBgyMUNGPHgm+F6HmIcr9g+UQ
vIOlCsRnKPZzFBQ9RnbDhxSJITRNrw9FDKZJobq7nMWxM4MphQIDAQABo0IwQDAP
BgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBhjAdBgNVHQ4EFgQUTiJUIBiV
5uNu5g/6+rkS7QYXjzkwDQYJKoZIhvcNAQELBQADggEBAGBnKJRvDkhj6zHd6mcY
1Yl9PMWLSn/pvtsrF9+wX3N3KjITOYFnQoQj8kVnNeyIv/iPsGEMNKSuIEyExtv4
NeF22d+mQrvHRAiGfzZ0JFrabA0UWTW98kndth/Jsw1HKj2ZL7tcu7XUIOGZX1NG
Fdtom/DzMNU+MeKNhJ7jitralj41E6Vf8PlwUHBHQRFXGU7Aj64GxJUTFy8bJZ91
8rGOmaFvE7FBcf6IKshPECBV1/MUReXgRPTqh5Uykw7+U0b6LJ3/iyK5S9kJRaTe
pLiaWN0bfVKfjllDiIGknibVb63dDcY3fe0Dkhvld1927jyNxF1WW6LZZm6zNTfl
MrY=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIDrzCCApegAwIBAgIQCDvgVpBCRrGhdWrJWZHHSjANBgkqhkiG9w0BAQUFADBh
MQswCQYDVQQGEwJVUzEVMBMGA1UEChMMRGlnaUNlcnQgSW5jMRkwFwYDVQQLExB3
d3cuZGlnaWNlcnQuY29tMSAwHgYDVQQDExdEaWdpQ2VydCBHbG9iYWwgUm9vdCBD
QTAeFw0wNjExMTAwMDAwMDBaFw0zMTExMTAwMDAwMDBaMGExCzAJBgNVBAYTAlVT
MRUwEwYDVQQKEwxEaWdpQ2VydCBJbmMxGTAXBgNVBAsTEHd3dy5kaWdpY2VydC5j
b20xIDAeBgNVBAMTF0RpZ2lDZXJ0IEdsb2JhbCBSb290IENBMIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4jvhEXLeqKTTo1eqUKKPC3eQyaKl7hLOllsB
CSDMAZOnTjC3U/dDxGkAV53ijSLdhwZAAIEJzs4bg7/fzTtxRuLWZscFs3YnFo97
nh6Vfe63SKMI2tavegw5BmV/Sl0fvBf4q77uKNd0f3p4mVmFaG5cIzJLv07A6Fp
t43C/dxC//AH2hdmoRBBYMql1GNXRor5H4idq9Joz+EkIYIvUX7Q6hL+hqkpMfT7
PT19sdl6gSzeRntwi5m3OFBqOasv+zbMUZBfHWymeMr/y7vrTC0LUq7dBMtoM1O/
4gdW7jVg/tRvoSSiicNoxBN33shbyTApOB6jtSj1etX+jkMOvJwIDAQABo2MwYTAO
BgNVHQ8BAf8EBAMCAYYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUA95QNVbR
TLtm8KPiGxvDl7I90VUwHwYDVR0jBBgwFoAUA95QNVbRTLtm8KPiGxvDl7I90VUw
DQYJKoZIhvcNAQEFBQADggEBAMucN6pIExIK+t1EnE9SsPTfrgT1eXkIoyQY/Esr
hMAtudXH/vTBH1jLuG2cenTnmCmrEbXjcKChzUyImZOMkXDiqw8cvpOp/2PV5Adg
06O/nVsJ8dWO41P0jmP6P6fbtGbfYmbW0W5BjfIttep3Sp+dWOIrWcBAI+0tKIJ
FPnlUkiaY4IBIqDfv8NZ5YBberOgOzW6sRBc4L0na4UU+Krk2U886UAb3LujEV0l
sYSEY1QSteDwsOoBrp+uvFRTp2InBuThs4pFsiv9kuXclVzDAGySj4dzp30d8tbQ
kCAUw7C29C79Fv1C5qfPrmAESrciIxpg0X40KPMbp1ZWVbd4=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh
cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4
WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu
ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY
MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygc
h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+
0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6U
A5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sW
T8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyH
B5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UC
B5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUv
KBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0ahmbWn
OlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3SzynTn
jh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWBfEbwrbw
qHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13hef4Y53CI
rU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNV
HRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umbbjANBgkq
hkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILlaS/V9lZL
ubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+EgPbk6ZGQ
3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsisRcOj/KK
NFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHCgKQ5
ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7Ur
TkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwdC
jNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1NbdWhscdCb+ZAJzVc
oyi3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+wjChP4kqKOJ2qxq
4RgqsahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE44Za4rF2LN9d11TPA
mRGunUHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0j4r7g1SgEEzwxA57d
emyPxgcYxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh5Xos1AnX5iItreGCc=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIFVzCCAz+gAwIBAgINAgPlk28xsBNJiGuiFzANBgkqhkiG9w0BAQwFADBHMQsw
CQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEU
MBIGA1UEAxMLR1RTIFJvb3QgUjEwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAw
MDAwWjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZp
Y2VzIExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjEwggIiMA0GCSqGSIb3DQEBAQUA
A4ICDwAwggIKAoICAQC2EQKLHuOhd5s73L+UPreVp0A8of2C+X0yBoJx9vaMf/vo
27xqLpeXo4xL+Sv2sfnOhB2x+cWX3u+58qPpvBKJXqeqUqv4IyfLpLGcY9vXmX7w
Cl7raKb0xlpHDU0QM+NOsROjyBhsS+z8CZDfnWQpJSMHobTSPS5g4M/SCYe7zUjw
TcLCeoiKu7rPWRnWr4+wB7CeMfGCwcDfLqZtbBkOtdh+JhpFAz2weaSUKK0Pfybl
qAj+lug8aJRT7oM6iCsVlgmy4HqMLnXWnOunVmSPlk9orj2XwoSPwLxAwAtcvfaH
szVsrBhQf4TgTM2S0yDpM7xSma8ytSmzJSq0SPly4cpk9+aCEI3oncKKiPo4Zor8
Y/kB+Xj9e1x3+naH+uzfsQ55lVe0vSbv1gHR6xYKu44LtcXFilWr06zqkUspzBmk
MiVOKvFlRNACzqrOSbTqn3yDsEB750Orp2yjj32JgfpMpf/VjsPOS+C12LOORc92
wO1AK/1TD7Cn1TsNsYqiA94xrcx36m97PtbfkSIS5r762DL8EGMUUXLeXdYWk70p
aDPvOmbsB4om3xPXV2V4J95eSRQAogB/mqghtqmxlbCluQ0WEdrHbEg8QOB+DVrN
VjzRlwW5y0vtOUucxD/SVRNuJLDWcfr0wbrM7Rv1/oFB2ACYPTrIrnqYNxgFlQID
AQABo0IwQDAOBgNVHQ8BAf8EBAMCAYYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4E
FgQU5K8rJnEaK0gnhS9SZizv8IkTcT4wDQYJKoZIhvcNAQEMBQADggIBAJ+qQibb
C5u+/x6Wki4+omVKapi6Ist9wTrYggoGxval3sBOh2Z5ofmmWJyq+bXmYOfg6LEe
QkEzCzc9zolwFcq1JKjPa7XSQCGYzyI0zzvFIoTgxQ6KfF2I5DUkzps+GlQebtuy
h6f88/qBVRRiClmpIgUxPoLW7ttXNLwzldMXG+gnoot7TiYaelpkttGsN/H9oPM4
7HLwEXWdyzRSjeZ2axfG34arJ45JK3VmgRAhpuo+9K4l/3wV3s6MJT/KYnAK9y8J
ZgfIPxz88NtFMN9iiMG1D53Dn0reWVlHxYciNuaCp+0KueIHoI17eko8cdLiA6Ef
MgfdG+RCzgwARWGAtQsgWSl4vflVy2PFPEz0tv/bal8xa5meLMFrUKTX5hgUvYU/
Z6tGn6D/Qqc6f1zLXbBwHSs09dR2CQzreExZBfMzQsNhFRAbd03OIozUhfJFfbdT
6u9AWpQKXCBfTkBdYiJ23//OYb2MI3jSNwLgjt7RETeJ9r/tSQdirpLsQBqvFAnZ
0E6yove+7u7Y/9waLd64NnHi/Hm3lCXRSHNboTXns5lndcEZOitHTtNCjv0xyBZm
2tIMPNuzjsmhDYAPexZ3FL//2wmUspO8IFgV6dtxQ/PeEMMA3KgqlbbC1j+Qa3bb
bP6MvPJwNQzcmRk13NfIRmPVNnGuV/u3gm3c
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBQUjAKBggqhkjOPQQDAzBHMQswCQYD
VQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEUMBIG
A1UEAxMLR1RTIFJvb3QgUjQwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAwMDAw
WjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2Vz
IExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjQwdjAQBgcqhkjOPQIBBgUrgQQAIgNi
AATzdHOnaItgrkO4NcWBMHtLSZ37wWHO5t5GvWvVYRg1rkDdc/eJkTBa6zzuhXyi
QHY7qca4R9gq55KRanPpsXI5nymfopjTX15YhmUPoYRlBtHci8nHc8iMai/lxKvR
HYqjQjBAMA4GA1UdDwEB/wQEAwIBhjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQW
BBSATNbrdP9JNqPV2Py1PsVq8JQdjDAKBggqhkjOPQQDAwNpADBmAjEA6ED/g94D
9J+uHXqnLrmvT/aDHQ4thQEd0dlq7A/Cr8deVl5c1RxYIigL9zC2L7F8AjEA8GE8
p/SgguMh1YQdc4acLa/KNJvxn7kjNuK8YAOdgLOaVsjh4rsUecrNIdSUtUlD
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIB3DCCAYOgAwIBAgINAgPlfvU/k/2lCSGypjAKBggqhkjOPQQDAjBQMSQwIgYDVQQLExtHbG9i
YWxTaWduIEVDQyBSb290IENBIC0gUjQxEzARBgNVBAoTCkdsb2JhbFNpZ24xEzARBgNVBAMTCkds
b2JhbFNpZ24wHhcNMTIxMTEzMDAwMDAwWhcNMzgwMTE5MDMxNDA3WjBQMSQwIgYDVQQLExtHbG9i
YWxTaWduIEVDQyBSb290IENBIC0gUjQxEzARBgNVBAoTCkdsb2JhbFNpZ24xEzARBgNVBAMTCkds
b2JhbFNpZ24wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAS4xnnTj2wlDp8uORkcA6SumuU5BwkW
ymOxuYb4ilfBV85C+nOh92VC/x7BALJucw7/xyHlGKSq2XE/qNS5zowdo0IwQDAOBgNVHQ8BAf8E
BAMCAYYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUVLB7rUW44kB/+wpu+74zyTyjhNUwCgYI
KoZIzj0EAwIDRwAwRAIgIk90crlgr/HmnKAWBVBfw147bmF0774BxL4YSFlhgjICICadVGNA3jdg
UM/I2O2dgq43mLyjj0xMqTQrbO/7lZsm
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIF3TCCA8WgAwIBAgIIeyyb0xaAMpkwDQYJKoZIhvcNAQELBQAwfDELMAkGA1UE
BhMCVVMxDjAMBgNVBAgMBVRleGFzMRAwDgYDVQQHDAdIb3VzdG9uMRgwFgYDVQQK
DA9TU0wgQ29ycG9yYXRpb24xMTAvBgNVBAMMKFNTTC5jb20gUm9vdCBDZXJ0aWZp
Y2F0aW9uIEF1dGhvcml0eSBSU0EwHhcNMTYwMjEyMTczOTM5WhcNNDEwMjEyMTcz
OTM5WjB8MQswCQYDVQQGEwJVUzEOMAwGA1UECAwFVGV4YXMxEDAOBgNVBAcMB0hv
dXN0b24xGDAWBgNVBAoMD1NTTCBDb3Jwb3JhdGlvbjExMC8GA1UEAwwoU1NMLmNv
bSBSb290IENlcnRpZmljYXRpb24gQXV0aG9yaXR5IFJTQTCCAiIwDQYJKoZIhvcN
AQEBBQADggIPADCCAgoCggIBAPkP3aMrfcvQKv7sZ4Wm5y4bunfh4/WvpOz6Sl2R
xFdHaxh3a3by/ZPkPQ/CFp4LZsNWlJ4Xg4XOVu/yFv0AYvUiCVToZRdOQbngT0aX
qhvIuG5iXmmxX9sqAn78bMrzQdjt0Oj8P2FI7bADFB0QDksZ4LtO7IZl/zbzXmcC
C52GVWH9ejjt/uIZALdvoVBidXQ8oPrIJZK0bnoix/geoeOy3ZExqysdBP+lSgQ3
6YWkMyv94tZVNHwZpEpox7Ko07fKoZOI68GXvIz5HdkihCR0xwQ9aqkpk8zruFvh
/l8lqjRYyMEjVJ0bmBHDOJx+PYZspQ9AhnwC9FwCTyjLrnGfDzrIM/4RJTXq/LrF
YD3ZfBjVsqnTdXgDciLKOsMf7yzlLqn6niy2UUb9rwPW6mBo6oUWNmuF6R7As93E
JNyAKoFBbZQ+yODJgUEAnl6/f8UImKIYLEJAs/lvOCdLToD0PYFH4Ih86hzOtXVc
US4cK38acijnALXRdMbX5J+tB5O2UzU1/Dfkw/ZdFr4hc96SCvigY2q8lpJqPvi8
ZVWb3vUNiSYE/CUapiVpy8JtynziWV+XrOvvLsi81xtZPCvM8hnIk2snYxnP/Okm
+Mpxm3+T/jRnhE6Z6/yzeAkzcLpmpnbtG3PrGqUNxCITIJRWCk4sbE6x/c+cCbqi
M+2HAgMBAAGjYzBhMB0GA1UdDgQWBBTdBAkHovV6fVJTEpKV7jiAJQ2mWTAPBgNV
HRMBAf8EBTADAQH/MB8GA1UdIwQYMBaAFN0ECQei9Xp9UlMSkpXuOIAlDaZZMA4G
A1UdDwEB/wQEAwIBhjANBgkqhkiG9w0BAQsFAAOCAgEAIBgRlCn7Jp0cHh5wYfGV
cpNxJK1ok1iOMq8bs3AD/CUrdIWQPXhq9LmLpZc7tRiRux6n+UBbkflVma8eEdBc
Hadm47GUBwwyOabqG7B52B2ccETjit3E+ZUfijhDPwGFpUenPUayvOUiaPd7nNgs
PgohyC0zrL/FgZkxdMF1ccW+sfAjRfSda/wZY52jvATGGAslu1OJD7OAUN5F7kR/
q5R4ZJjT9ijdh9hwZXT7DrkT66cPYakylszeu+1jTBi7qUD3oFRuIIhxdRjqerQ0
cuAjJ3dctpDqhiVAq+8zD8ufgr6iIPv2tS0a5sKFsXQP+8hlAqRSAUfdSSLBv9jr
a6x+3uxjMxW3IwiPxg+NQVrdjsW5j+VFP3jbutIbQLH+cU0/4IGiul607BXgk90I
H37hVZkLId6Tngr75qNJvTYw/ud3sqB1l7UtgYgXZSD32pAAn8lSzDLKNXz1PQ/Y
K9f1JmzJBjSWFupwWRoyeXkLtoh/D1JIPb9s2KJELtFOt3JY04kTlf5Eq/jXixtu
nLwsoFvVagCvXzfh1foQC5ichucmj87w7G6KVwuA406ywKBjYZC6VWg3dGq2ktuf
oYYitmUnDuy2n0Jg5GfCtdpBC8TTi2EbvPofkSvXRAdeuims2cXp71NIWuuA8ShY
Ic2wBlX7Jz9TkHCpBB5XJ7k=
-----END CERTIFICATE-----

)PEM";

struct DeviceConfig {
  String nodeId = VIDYUT_NODE_ID;
  String beaconId = VIDYUT_BEACON_ID;
  String signingSecret = VIDYUT_SIGNING_SECRET_HEX;
  String tenantDomain = VIDYUT_TENANT_DOMAIN;
  String wifiSsid = VIDYUT_WIFI_SSID;
  String wifiPassword = VIDYUT_WIFI_PASSWORD;
  String apiBaseUrl = VIDYUT_API_BASE_URL;
  String rootCaPem = VIDYUT_API_ROOT_CA[0] != '\0'
      ? VIDYUT_API_ROOT_CA : kDefaultRootCaPem;
};

DeviceConfig config;

struct AttendanceRecord {
  uint32_t rollId = 0;
  int rssi = -127;
  String proof;
  String nonce;
  String capturedAt;
};

struct StudentRssiBuffer {
  int8_t samples[kRssiRingBufferSize] = {};
  uint8_t count = 0;
  uint8_t writeIdx = 0;
  int8_t medianRssi = -127;
  int8_t lastForwardedMedian = -127;
  bool accepted = false;
  bool lastForwardedValid = false;
  uint32_t lastSeenMs = 0;
};

struct NodeBestRecord {
  bool valid[3] = {false, false, false};
  int8_t medianRssi[3] = {-127, -127, -127};
  AttendanceRecord records[3];
};

struct ActiveSession {
  String id;
  String nonce;
  String sessionNonce;
  String roomCode;
  String startedAt;
  String expiresAt;
  uint8_t nonceBytes[4] = {0, 0, 0, 0};
  int8_t minRssi = kDefaultRssiThreshold;
  time_t startedEpoch = 0;
  uint32_t activatedAtMs = 0;
  uint32_t durationSec = kDefaultSessionDurationSec;
  uint32_t durationMs = kDefaultSessionDurationSec * 1000UL;
  uint8_t beaconsMask = 0;
  bool active = false;
  bool reverseSigned = false;
  bool filterByNonce = true;
  bool downstreamAcked = false;
};

enum class EspNowMsgType : uint8_t {
  CHAIN_START = 1,
  CHAIN_ACK = 2,
  STUDENT_RECORD = 3,
  CHAIN_STOP = 4,
};

struct __attribute__((packed)) EspNowHeader {
  uint32_t magic;
  uint8_t version;
  uint8_t type;
  uint8_t originRole;
  uint8_t senderRole;
  char sessionId[64];
};

struct __attribute__((packed)) EspNowStartPayload {
  char bleNonce[16];
  char sessionNonce[65];
  char roomCode[32];
  uint32_t durationSec;
  uint32_t startedEpoch;
  int8_t minRssi;
  uint8_t filterByNonce;
};

struct __attribute__((packed)) EspNowAckPayload {
  uint8_t ackRole;
};

struct __attribute__((packed)) EspNowRecordPayload {
  uint32_t rollId;
  int8_t medianRssi;
  uint8_t valid;
  uint8_t proofBytes[8];
  char seenNonce[16];
  uint32_t elapsedSec;
};

struct __attribute__((packed)) EspNowStopPayload {
  uint32_t reason;
};

struct __attribute__((packed)) EspNowPacket {
  EspNowHeader header;
  union {
    EspNowStartPayload start;
    EspNowAckPayload ack;
    EspNowRecordPayload record;
    EspNowStopPayload stop;
  } body;
};

static_assert(sizeof(EspNowPacket) <= 250, "EspNowPacket must fit in 250-byte ESP-NOW frame.");

struct EspNowRxItem {
  uint8_t srcMac[6];
  EspNowPacket packet;
};

struct EspNowTxItem {
  uint8_t dstMac[6];
  EspNowPacket packet;
};

ActiveSession session;
std::map<uint32_t, AttendanceRecord> records;
std::map<uint32_t, StudentRssiBuffer> rssiBuffers;
std::map<uint32_t, NodeBestRecord> nodeBestRecords;
std::map<uint32_t, AttendanceRecord> pendingDumpRecords;
std::map<std::string, unsigned long> lastBleLogAt;
NimBLEScan *scanner = nullptr;
NimBLEServer *bleServer = nullptr;
NimBLECharacteristic *controlCharacteristic = nullptr;
NimBLECharacteristic *dumpCharacteristic = nullptr;
uint16_t activeBleConnectionHandle = 0xFFFF;
String controlInput;
uint32_t controlInputLastWriteMs = 0;
String pendingDumpJson;
String pendingDumpSignature;
bool pendingDumpReady = false;
bool pendingDumpStreaming = false;
size_t pendingDumpOffset = 0;
unsigned long lastPollAt = 0;
unsigned long lastUploadAt = 0;
unsigned long lastReconnectAt = 0;
unsigned long lastTimeSyncAt = 0;
uint32_t nextWifiRetryDelayMs = kReconnectMinIntervalMs;
uint32_t nextNtpRetryDelayMs = kNtpRetryMinIntervalMs;
uint8_t wifiFailureStreak = 0;
bool watchdogInitialized = false;
bool lastPollSucceeded = true;
bool lastUploadSucceeded = true;
bool scanning = false;
bool initialized = false;
bool espNowInitialized = false;
uint8_t chainStartRetriesRemaining = 0;
uint32_t lastChainStartTxMs = 0;
SemaphoreHandle_t recordsMutex = nullptr;
SemaphoreHandle_t controlMutex = nullptr;
QueueHandle_t espNowRxQueue = nullptr;
QueueHandle_t espNowTxQueue = nullptr;

void initWatchdog() {
  if (watchdogInitialized) return;
#if defined(ESP_IDF_VERSION) && ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 0, 0)
  esp_task_wdt_config_t twdtConfig = {
      .timeout_ms = kWatchdogTimeoutSeconds * 1000U,
      .idle_core_mask = 0,
      .trigger_panic = true,
  };
  const esp_err_t initErr = esp_task_wdt_init(&twdtConfig);
  if (initErr == ESP_ERR_INVALID_STATE) {
    esp_task_wdt_reconfigure(&twdtConfig);
  }
#else
  esp_task_wdt_init(kWatchdogTimeoutSeconds, true);
#endif
  esp_task_wdt_add(nullptr);
  watchdogInitialized = true;
  Serial.printf("[WDT] Hardware task watchdog armed (%lus).\n", static_cast<unsigned long>(kWatchdogTimeoutSeconds));
}

inline void feedWatchdog() {
  if (watchdogInitialized) {
    esp_task_wdt_reset();
  }
}

bool loadConfig() {
  Preferences preferences;
  if (!preferences.begin("vidyut", true)) return false;
  if (preferences.getBool("configured", false)) {
    config.nodeId = preferences.getString("node_id", config.nodeId);
    config.beaconId = preferences.getString("beacon_id", config.beaconId);
    config.signingSecret = preferences.getString("signing_secret", config.signingSecret);
    config.tenantDomain = preferences.getString("tenant_domain", config.tenantDomain);
    config.wifiSsid = preferences.getString("wifi_ssid", config.wifiSsid);
    config.wifiPassword = preferences.getString("wifi_password", "");
    config.apiBaseUrl = preferences.getString("api_base_url", config.apiBaseUrl);
    config.rootCaPem = preferences.getString("root_ca_pem", "");
    if (config.rootCaPem.isEmpty()) config.rootCaPem = kDefaultRootCaPem;
  }
  preferences.end();
  return true;
}

bool decodeHex(const String &value, uint8_t *output, size_t outputLength) {
  if (value.length() != outputLength * 2) return false;
  for (size_t i = 0; i < outputLength; ++i) {
    const char highChar = value[i * 2];
    const char lowChar = value[i * 2 + 1];
    const int high = highChar >= '0' && highChar <= '9' ? highChar - '0'
        : highChar >= 'a' && highChar <= 'f' ? highChar - 'a' + 10
        : highChar >= 'A' && highChar <= 'F' ? highChar - 'A' + 10 : -1;
    const int low = lowChar >= '0' && lowChar <= '9' ? lowChar - '0'
        : lowChar >= 'a' && lowChar <= 'f' ? lowChar - 'a' + 10
        : lowChar >= 'A' && lowChar <= 'F' ? lowChar - 'A' + 10 : -1;
    if (high < 0 || low < 0) return false;
    output[i] = static_cast<uint8_t>((high << 4) | low);
  }
  return true;
}

String toHex(const uint8_t *value, size_t length) {
  static const char digits[] = "0123456789abcdef";
  String output;
  output.reserve(length * 2);
  for (size_t i = 0; i < length; ++i) {
    output += digits[value[i] >> 4];
    output += digits[value[i] & 0x0f];
  }
  return output;
}

String compactUuid(const String &uuid) {
  String compact = uuid;
  compact.replace("-", "");
  compact.toLowerCase();
  return compact;
}

bool hmacSha256(const uint8_t *key, size_t keyLength, const uint8_t *message,
                size_t messageLength, uint8_t output[32]) {
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  return info && mbedtls_md_hmac(info, key, keyLength, message, messageLength, output) == 0;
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
  const char *zone = value.c_str() + 19;
  if (*zone == '+' || *zone == '-') {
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

bool signingKey(uint8_t key[32]);

bool validRoomActivation(const JsonDocument &activation, time_t &startedEpoch,
                         time_t &expiresEpoch, String &errorOut) {
  const String sessionId = activation["session_id"] | "";
  const String reqBeaconId = activation["beacon_id"] | "";
  const String roomCode = activation["room_code"] | "";
  const String sessionNonce = activation["session_nonce"] | "";
  const String bleNonce = activation["ble_nonce"] | "";
  const String startedAt = activation["started_at"] | "";
  const String expiresAt = activation["expires_at"] | "";
  const String roomSignature = activation["room_sig"] | "";
  uint8_t nonceBytes[4];
  if (sessionId.isEmpty() || roomCode.isEmpty() || sessionNonce.length() < 16
      || !decodeHex(bleNonce, nonceBytes, sizeof(nonceBytes))
      || startedAt.isEmpty() || expiresAt.isEmpty() || roomSignature.length() != 64) {
    errorOut = "ERR:BAD_FIELDS: The room activation fields are missing or malformed.";
    return false;
  }
  if (!parseIsoEpoch(startedAt, startedEpoch) || !parseIsoEpoch(expiresAt, expiresEpoch)
      || expiresEpoch <= startedEpoch || expiresEpoch - startedEpoch > 86400) {
    errorOut = "ERR:CLOCK: The started_at or expires_at timestamp window is invalid.";
    return false;
  }
  if (!config.beaconId.isEmpty() && !reqBeaconId.isEmpty()
      && !reqBeaconId.equalsIgnoreCase(config.beaconId)
      && !roomCode.equalsIgnoreCase(config.beaconId)) {
    errorOut = "ERR:BEACON_MISMATCH: Activation beacon_id does not match this board's provisioned beacon.";
    return false;
  }

  JsonDocument canonical;
  canonical["ble_nonce"] = bleNonce;
  canonical["expires_at"] = expiresAt;
  canonical["room_code"] = roomCode;
  canonical["session_id"] = sessionId;
  canonical["session_nonce"] = sessionNonce;
  canonical["started_at"] = startedAt;
  String message;
  serializeJson(canonical, message);

  uint8_t key[32], expected[32], supplied[32];
  if (!signingKey(key)) {
    memset(key, 0, sizeof(key));
    errorOut = "ERR:NO_SECRET: ESP32 device secret is not provisioned or invalid.";
    return false;
  }
  if (!decodeHex(roomSignature, supplied, sizeof(supplied))
      || !hmacSha256(key, sizeof(key),
          reinterpret_cast<const uint8_t *>(message.c_str()), message.length(), expected)) {
    memset(key, 0, sizeof(key));
    errorOut = "ERR:BAD_SIG: The room activation signature could not be decoded.";
    return false;
  }
  memset(key, 0, sizeof(key));
  uint8_t difference = 0;
  for (size_t i = 0; i < sizeof(expected); ++i) difference |= expected[i] ^ supplied[i];
  memset(expected, 0, sizeof(expected));
  memset(supplied, 0, sizeof(supplied));
  if (difference != 0) {
    errorOut = "ERR:BAD_SIG: Room activation signature mismatch (check board provisioning secret).";
    return false;
  }
  return true;
}

bool signingKey(uint8_t key[32]) {
  return decodeHex(config.signingSecret, key, 32);
}

bool safeConfig() {
  if (config.nodeId.isEmpty() || config.beaconId.length() < 4
      || config.signingSecret.length() != 64) {
    Serial.println("Required device identity or room signing configuration is missing; attendance is disabled.");
    return false;
  }
  uint8_t key[32];
  if (!signingKey(key)) {
    Serial.println("The device signing secret must be 32 bytes of hexadecimal.");
    return false;
  }
  memset(key, 0, sizeof(key));
  return true;
}

bool onlineConfig() {
  return !config.wifiSsid.isEmpty() && !config.tenantDomain.isEmpty()
      && config.apiBaseUrl.indexOf("https://") == 0
      && config.apiBaseUrl.length() > 8 && !config.rootCaPem.isEmpty();
}

bool validProvisioningConfig(const JsonDocument &document, DeviceConfig &provisioned) {
  if (document["cmd"] != "PROVISION") return false;
  provisioned.nodeId = String(document["node_id"] | "");
  provisioned.beaconId = String(document["beacon_id"] | "");
  provisioned.signingSecret = String(document["signing_secret"] | "");
  provisioned.tenantDomain = String(document["tenant_domain"] | "");
  provisioned.wifiSsid = String(document["wifi_ssid"] | "");
  provisioned.wifiPassword = String(document["wifi_password"] | "");
  provisioned.apiBaseUrl = String(document["api_base_url"] | "");
  provisioned.rootCaPem = String(document["root_ca_pem"] | "");
  const bool validRootCa = provisioned.rootCaPem.isEmpty()
      || (provisioned.rootCaPem.length() <= kMaxRootCaPemLength
          && provisioned.rootCaPem.startsWith("-----BEGIN CERTIFICATE-----")
          && provisioned.rootCaPem.indexOf("-----END CERTIFICATE-----") >= 0);

  uint8_t key[32];
  const bool valid = !provisioned.nodeId.isEmpty() && provisioned.nodeId.length() <= 64
      && provisioned.beaconId.length() >= 4 && provisioned.beaconId.length() <= 100
      && provisioned.tenantDomain.length() <= 253 && !provisioned.tenantDomain.isEmpty()
      && provisioned.tenantDomain.indexOf('/') < 0
      && provisioned.tenantDomain.indexOf(' ') < 0
      && provisioned.wifiSsid.length() <= 32 && !provisioned.wifiSsid.isEmpty()
      && provisioned.wifiPassword.length() <= 64
      && provisioned.apiBaseUrl.length() <= 256
      && provisioned.apiBaseUrl.indexOf("https://") == 0
      && provisioned.apiBaseUrl.substring(8).indexOf('/') < 0
      && provisioned.apiBaseUrl.substring(8).indexOf(' ') < 0
      && provisioned.apiBaseUrl.substring(8).indexOf('?') < 0
      && validRootCa
      && decodeHex(provisioned.signingSecret, key, sizeof(key));
  memset(key, 0, sizeof(key));
  return valid;
}

bool saveConfig(const DeviceConfig &provisioned) {
  Preferences preferences;
  if (!preferences.begin("vidyut", false)) return false;
  const bool cleared = preferences.clear();
  const bool saved = cleared
      && preferences.putString("node_id", provisioned.nodeId) == provisioned.nodeId.length()
      && preferences.putString("beacon_id", provisioned.beaconId) == provisioned.beaconId.length()
      && preferences.putString("signing_secret", provisioned.signingSecret) == provisioned.signingSecret.length()
      && preferences.putString("tenant_domain", provisioned.tenantDomain) == provisioned.tenantDomain.length()
      && preferences.putString("wifi_ssid", provisioned.wifiSsid) == provisioned.wifiSsid.length()
      && (provisioned.wifiPassword.isEmpty()
          || preferences.putString("wifi_password", provisioned.wifiPassword) == provisioned.wifiPassword.length())
      && preferences.putString("api_base_url", provisioned.apiBaseUrl) == provisioned.apiBaseUrl.length()
      && (provisioned.rootCaPem.isEmpty()
          || preferences.putString("root_ca_pem", provisioned.rootCaPem) == provisioned.rootCaPem.length());
  const bool markedConfigured = saved && preferences.putBool("configured", true);
  preferences.end();
  return markedConfigured;
}

void sendSerialStatus(const char *status, const String &beaconId = "",
                      const char *error = nullptr) {
  JsonDocument response;
  response["ok"] = strcmp(status, "OK") == 0;
  response["status"] = status;
  if (!beaconId.isEmpty()) response["beacon_id"] = beaconId;
  if (!config.nodeId.isEmpty()) response["room_id"] = config.nodeId;
  response["mode"] = "classroom";
  response["mac_address"] = WiFi.macAddress();
  if (error) response["error"] = error;
  serializeJson(response, Serial);
  Serial.println();
  Serial.flush();
}

bool processProvisioningPayload(const String &payload) {
  JsonDocument document;
  const DeserializationError parseError = deserializeJson(document, payload);
  if (parseError) {
    String error = "Invalid JSON payload: ";
    error += parseError.c_str();
    if (document.overflowed()) error += " (JSON document overflowed).";
    sendSerialStatus("ERROR", "", error.c_str());
    return false;
  }

  String op = String(document["cmd"] | "");
  op.trim();
  op.toUpperCase();
  if (op == "GET_INFO") {
    sendSerialStatus("OK", config.beaconId);
    return true;
  }
  if (op == "CONFIGURE" || op == "SET_CONFIG") {
    DeviceConfig provisioned = config;
    const String roomIdVal = String(document["room_id"] | "");
    const String beaconIdVal = String(document["beacon_id"] | "");
    const String beaconCodeVal = String(document["beacon_code"] | "");
    const String signingSecVal = String(document["signing_secret"] | "");
    if (!roomIdVal.isEmpty()) provisioned.nodeId = roomIdVal;
    if (!beaconIdVal.isEmpty()) provisioned.beaconId = beaconIdVal;
    else if (!beaconCodeVal.isEmpty() && provisioned.beaconId.isEmpty()) provisioned.beaconId = beaconCodeVal;
    else if (provisioned.beaconId.isEmpty()) provisioned.beaconId = provisioned.nodeId;
    if (!signingSecVal.isEmpty()) provisioned.signingSecret = signingSecVal;
    uint8_t key[32];
    if (provisioned.nodeId.isEmpty() || provisioned.beaconId.length() < 4
        || !decodeHex(provisioned.signingSecret, key, sizeof(key))) {
      memset(key, 0, sizeof(key));
      sendSerialStatus("ERROR", "", "Missing or invalid room_id, beacon_id, or 64-hex signing_secret.");
      return false;
    }
    memset(key, 0, sizeof(key));
    if (!saveConfig(provisioned)) {
      sendSerialStatus("ERROR", "", "Could not save USB configuration to NVS.");
      return false;
    }
    config = provisioned;
    sendSerialStatus("OK", provisioned.beaconId);
    delay(400);
    ESP.restart();
    return true;
  }

  DeviceConfig provisioned;
  if (!validProvisioningConfig(document, provisioned)) {
    sendSerialStatus("ERROR", "", "Missing or invalid provisioning fields.");
    return false;
  }
  if (!saveConfig(provisioned)) {
    sendSerialStatus("ERROR", "", "Could not save configuration to NVS.");
    return false;
  }

  sendSerialStatus("OK", provisioned.beaconId);
  Serial.flush();
  delay(500);
  ESP.restart();
  return true;
}

void processSerialProvisioning() {
  static String payload;
  while (Serial.available()) {
    const char next = static_cast<char>(Serial.read());
    if (next == '\n') {
      payload.trim();
      if (!payload.isEmpty()) {
        const int jsonStart = payload.indexOf('{');
        const int jsonEnd = payload.lastIndexOf('}');
        if (jsonStart >= 0 && jsonEnd >= jsonStart) {
          processProvisioningPayload(payload.substring(jsonStart, jsonEnd + 1));
        } else {
          processProvisioningPayload(payload);
        }
      }
      payload = "";
    } else if (payload.length() < kMaxProvisioningPayload) {
      payload += next;
    } else {
      payload = "";
      sendSerialStatus("ERROR", "", "Provisioning payload exceeds the size limit.");
    }
  }
}

std::map<uint32_t, AttendanceRecord> recordSnapshot() {
  std::map<uint32_t, AttendanceRecord> snapshot;
  if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
  snapshot = records;
  if (recordsMutex) xSemaphoreGive(recordsMutex);
  return snapshot;
}

String serializeRecords(const std::map<uint32_t, AttendanceRecord> &snapshot) {
  JsonDocument document;
  JsonArray array = document.to<JsonArray>();
  for (const auto &entry : snapshot) {
    JsonObject item = array.add<JsonObject>();
    item["student_roll_id"] = entry.second.rollId;
    item["rssi"] = entry.second.rssi;
    item["proof"] = entry.second.proof;
    item["session_nonce"] = entry.second.nonce;
  }
  String output;
  serializeJson(document, output);
  return output;
}

void clearRecords() {
  if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
  records.clear();
  rssiBuffers.clear();
  nodeBestRecords.clear();
  lastBleLogAt.clear();
  if (recordsMutex) xSemaphoreGive(recordsMutex);
}

size_t clearUploadedRecords(const std::map<uint32_t, AttendanceRecord> &uploaded) {
  size_t cleared = 0;
  if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
  for (const auto &entry : uploaded) {
    const auto current = records.find(entry.first);
    if (current != records.end()
        && current->second.rssi == entry.second.rssi
        && current->second.proof == entry.second.proof
        && current->second.nonce == entry.second.nonce) {
      records.erase(current);
      nodeBestRecords.erase(entry.first);
      ++cleared;
    }
  }
  if (recordsMutex) xSemaphoreGive(recordsMutex);
  return cleared;
}

void stopScanner() {
  if (scanner && scanning) scanner->stop();
  scanning = false;
}

void resetSession() {
  stopScanner();
  chainStartRetriesRemaining = 0;
  session = ActiveSession();
  clearRecords();
}

bool isValidPeerMac(const uint8_t mac[6]) {
  bool anyNonZero = false;
  bool allBroadcast = true;
  for (size_t i = 0; i < 6; ++i) {
    if (mac[i] != 0x00) anyNonZero = true;
    if (mac[i] != 0xFF) allBroadcast = false;
  }
  return anyNonZero && !allBroadcast;
}

bool macEquals(const uint8_t a[6], const uint8_t b[6]) {
  return memcmp(a, b, 6) == 0;
}

void copyCString(char *dst, size_t dstSize, const String &src) {
  if (dstSize == 0) return;
  const size_t copyLen = std::min(src.length(), dstSize - 1);
  if (copyLen > 0) memcpy(dst, src.c_str(), copyLen);
  dst[copyLen] = '\0';
}

int8_t computeMedianRssi(const int8_t *samples, uint8_t count) {
  if (count == 0) return -127;
  int8_t sorted[kRssiRingBufferSize];
  const uint8_t n = count > kRssiRingBufferSize ? kRssiRingBufferSize : count;
  for (uint8_t i = 0; i < n; ++i) {
    sorted[i] = samples[i];
  }
  std::sort(sorted, sorted + n);
  if ((n & 1U) != 0U) {
    return sorted[n / 2U];
  }
  const int sum = static_cast<int>(sorted[n / 2U - 1U]) + static_cast<int>(sorted[n / 2U]);
  return static_cast<int8_t>(sum < 0 ? (sum - 1) / 2 : sum / 2);
}

bool enqueueEspNowPacket(const uint8_t dstMac[6], const EspNowPacket &packet) {
  if (!espNowInitialized || !espNowTxQueue || !isValidPeerMac(dstMac)) return false;
  EspNowTxItem item = {};
  memcpy(item.dstMac, dstMac, 6);
  memcpy(&item.packet, &packet, sizeof(EspNowPacket));
  return xQueueSend(espNowTxQueue, &item, 0) == pdTRUE;
}

bool sendEspNowImmediate(const uint8_t dstMac[6], const EspNowPacket &packet) {
  if (!espNowInitialized || !isValidPeerMac(dstMac)) return false;
  const esp_err_t err = esp_now_send(
      dstMac, reinterpret_cast<const uint8_t *>(&packet), sizeof(EspNowPacket));
  if (err != ESP_OK) {
    Serial.printf("[ESPNOW] Immediate send failed (err=%d).\n", static_cast<int>(err));
    return false;
  }
  return true;
}

EspNowPacket buildChainStartPacket() {
  EspNowPacket pkt = {};
  pkt.header.magic = kEspNowMagic;
  pkt.header.version = kEspNowVersion;
  pkt.header.type = static_cast<uint8_t>(EspNowMsgType::CHAIN_START);
  pkt.header.originRole = 1;
  pkt.header.senderRole = kNodeRole;
  copyCString(pkt.header.sessionId, sizeof(pkt.header.sessionId), session.id);
  copyCString(pkt.body.start.bleNonce, sizeof(pkt.body.start.bleNonce), session.nonce);
  copyCString(pkt.body.start.sessionNonce, sizeof(pkt.body.start.sessionNonce), session.sessionNonce);
  copyCString(pkt.body.start.roomCode, sizeof(pkt.body.start.roomCode), session.roomCode);
  pkt.body.start.durationSec = session.durationSec;
  pkt.body.start.startedEpoch = static_cast<uint32_t>(session.startedEpoch > 0 ? session.startedEpoch : 0);
  pkt.body.start.minRssi = session.minRssi;
  pkt.body.start.filterByNonce = session.filterByNonce ? 1 : 0;
  return pkt;
}

EspNowPacket buildChainAckPacket(uint8_t ackRole) {
  EspNowPacket pkt = {};
  pkt.header.magic = kEspNowMagic;
  pkt.header.version = kEspNowVersion;
  pkt.header.type = static_cast<uint8_t>(EspNowMsgType::CHAIN_ACK);
  pkt.header.originRole = ackRole;
  pkt.header.senderRole = kNodeRole;
  copyCString(pkt.header.sessionId, sizeof(pkt.header.sessionId), session.id);
  pkt.body.ack.ackRole = ackRole;
  return pkt;
}

EspNowPacket buildChainStopPacket(const String &sessionId, uint32_t reason = 0) {
  EspNowPacket pkt = {};
  pkt.header.magic = kEspNowMagic;
  pkt.header.version = kEspNowVersion;
  pkt.header.type = static_cast<uint8_t>(EspNowMsgType::CHAIN_STOP);
  pkt.header.originRole = 1;
  pkt.header.senderRole = kNodeRole;
  copyCString(pkt.header.sessionId, sizeof(pkt.header.sessionId), sessionId);
  pkt.body.stop.reason = reason;
  return pkt;
}

// Recompute Beacon 1's unified deduplicated record for `rollId` across nodes 1..3.
// Caller must hold `recordsMutex`.
void recomputeUnifiedRecordLocked(uint32_t rollId) {
  const auto nodeIt = nodeBestRecords.find(rollId);
  if (nodeIt == nodeBestRecords.end()) {
    records.erase(rollId);
    return;
  }
  int bestIdx = -1;
  int8_t bestRssi = -127;
  for (int i = 0; i < 3; ++i) {
    if (nodeIt->second.valid[i] && nodeIt->second.medianRssi[i] >= session.minRssi) {
      if (bestIdx < 0 || nodeIt->second.medianRssi[i] > bestRssi) {
        bestIdx = i;
        bestRssi = nodeIt->second.medianRssi[i];
      }
    }
  }
  if (bestIdx < 0) {
    records.erase(rollId);
    return;
  }
  if (records.size() >= kMaxStudents && records.find(rollId) == records.end()) {
    return;
  }
  records[rollId] = nodeIt->second.records[bestIdx];
}

String apiUrl(const char *path) {
  String base = config.apiBaseUrl;
  while (base.endsWith("/")) base.remove(base.length() - 1);
  return base + path;
}

String encodeQueryValue(const String &value) {
  static const char hex[] = "0123456789ABCDEF";
  String result;
  for (size_t i = 0; i < value.length(); ++i) {
    const unsigned char ch = static_cast<unsigned char>(value[i]);
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
        || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || ch == '.') {
      result += static_cast<char>(ch);
    } else {
      result += '%';
      result += hex[ch >> 4];
      result += hex[ch & 0x0f];
    }
  }
  return result;
}

bool syncClock() {
  lastTimeSyncAt = millis();
  feedWatchdog();
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  const unsigned long deadline = millis() + 15000;
  while (time(nullptr) < 1700000000 && millis() < deadline) {
    feedWatchdog();
    processSerialProvisioning();
    delay(250);
  }
  const time_t currentEpoch = time(nullptr);
  if (currentEpoch < 1700000000) {
    nextNtpRetryDelayMs = min(nextNtpRetryDelayMs * 2U, kNtpRetryMaxIntervalMs);
    Serial.printf("[NTP] Time sync timed out; next retry in %lus.\n",
        static_cast<unsigned long>(nextNtpRetryDelayMs / 1000U));
    return false;
  }
  lastTimeSyncAt = millis();
  nextNtpRetryDelayMs = kNtpRetryMinIntervalMs;
  Serial.printf("[NTP] Time synced (epoch=%ld)\n", static_cast<long>(currentEpoch));
  return true;
}

void startScanner() {
  if (!session.active || !scanner || scanning) return;
  scanner->setActiveScan(false);
  scanner->setInterval(kScanInterval);
  scanner->setWindow(kScanWindow);
  scanner->setDuplicateFilter(false);
  if (scanner->start(0, false, false)) {
    scanning = true;
    Serial.printf("Scanning for session %s.\n", session.id.c_str());
  } else {
    Serial.println("Could not start passive BLE scanning.");
  }
}

class AttendanceScanCallbacks final : public NimBLEScanCallbacks {
  bool shouldLogSender(const std::string &addr) {
    const unsigned long now = millis();
    if (lastBleLogAt.size() >= 64 && lastBleLogAt.find(addr) == lastBleLogAt.end()) {
      lastBleLogAt.clear();
    }
    const auto it = lastBleLogAt.find(addr);
    if (it != lastBleLogAt.end() && (now - it->second) < 1000) {
      return false;
    }
    lastBleLogAt[addr] = now;
    return true;
  }

  void logBlePacket(const std::string &addr, int rssi, size_t payloadLen,
                    const String &seenNonce, const char *statusText) {
    if (!shouldLogSender(addr)) return;
    Serial.printf("[BLE] Seen 0x564F addr=%s rssi=%d len=%u nonce=%s status=%s\n",
        addr.c_str(), rssi, static_cast<unsigned>(payloadLen), seenNonce.c_str(), statusText);
  }

  void processCandidateBytes(const NimBLEAdvertisedDevice *device, const uint8_t *bytes,
                             size_t payloadLen) {
    const std::string addr = device->getAddress().toString();
    const int rawRssi = device->getRSSI();
    if (payloadLen != 16 || bytes[0] != 0x56 || bytes[1] != 0x4f) {
      logBlePacket(addr, rawRssi, payloadLen, "--", "bad_len");
      return;
    }

    const String seenNonce = toHex(bytes + 2, 2);
    if (session.filterByNonce
        && (bytes[2] != session.nonceBytes[0] || bytes[3] != session.nonceBytes[1])) {
      char reason[48];
      snprintf(reason, sizeof(reason), "nonce_mismatch(exp=%02x%02x)",
          session.nonceBytes[0], session.nonceBytes[1]);
      logBlePacket(addr, rawRssi, payloadLen, seenNonce, reason);
      return;
    }

    const uint32_t rollId = (static_cast<uint32_t>(bytes[4]) << 24)
        | (static_cast<uint32_t>(bytes[5]) << 16)
        | (static_cast<uint32_t>(bytes[6]) << 8)
        | static_cast<uint32_t>(bytes[7]);
    if (!rollId) {
      logBlePacket(addr, rawRssi, payloadLen, seenNonce, "zero_roll_id");
      return;
    }

    const int clampedRssi = std::max(-127, std::min(0, rawRssi));
    const int8_t rssiSample = static_cast<int8_t>(clampedRssi);
    const uint32_t nowMs = static_cast<uint32_t>(millis());
    const uint32_t elapsedSec = (nowMs - session.activatedAtMs) / 1000U;
    const String recordNonce = !session.nonce.isEmpty() ? session.nonce : seenNonce;
    const String recordProof = toHex(bytes + 8, 8);
    const String recordCapturedAt = isoEpoch(
        session.startedEpoch + static_cast<time_t>(elapsedSec));

    bool isAccepted = false;
    int8_t medianRssi = -127;
    bool shouldForwardUpstream = false;
    bool queueFull = false;

    if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);

    auto bufIt = rssiBuffers.find(rollId);
    if (bufIt == rssiBuffers.end() && rssiBuffers.size() >= kMaxTrackedRssiBuffers) {
      // Evict the stalest non-accepted corridor tracker so weak passersby cannot exhaust RAM.
      auto victimIt = rssiBuffers.end();
      uint32_t oldestMs = 0;
      for (auto it = rssiBuffers.begin(); it != rssiBuffers.end(); ++it) {
        if (!it->second.accepted
            && (victimIt == rssiBuffers.end()
                || static_cast<int32_t>(it->second.lastSeenMs - oldestMs) < 0)) {
          victimIt = it;
          oldestMs = it->second.lastSeenMs;
        }
      }
      if (victimIt != rssiBuffers.end()) {
        rssiBuffers.erase(victimIt);
      }
    }

    if (bufIt == rssiBuffers.end() && rssiBuffers.size() >= kMaxTrackedRssiBuffers) {
      if (recordsMutex) xSemaphoreGive(recordsMutex);
      logBlePacket(addr, rawRssi, payloadLen, seenNonce, "tracker_full");
      return;
    }

    StudentRssiBuffer &buf = rssiBuffers[rollId];
    buf.samples[buf.writeIdx] = rssiSample;
    buf.writeIdx = static_cast<uint8_t>((buf.writeIdx + 1U) % kRssiRingBufferSize);
    if (buf.count < kRssiRingBufferSize) {
      ++buf.count;
    }
    buf.lastSeenMs = nowMs;
    medianRssi = computeMedianRssi(buf.samples, buf.count);
    buf.medianRssi = medianRssi;
    isAccepted = medianRssi >= session.minRssi;

    if (isAccepted) {
      if (records.size() >= kMaxStudents && records.find(rollId) == records.end()) {
        queueFull = true;
      } else {
        AttendanceRecord record;
        record.rollId = rollId;
        record.rssi = medianRssi;
        record.proof = recordProof;
        record.nonce = recordNonce;
        record.capturedAt = recordCapturedAt;

        if (kNodeRole == 1) {
          NodeBestRecord &nodeEntry = nodeBestRecords[rollId];
          nodeEntry.valid[0] = true;
          nodeEntry.medianRssi[0] = medianRssi;
          nodeEntry.records[0] = record;
          recomputeUnifiedRecordLocked(rollId);
        } else {
          records[rollId] = record;
        }
      }
    } else {
      if (kNodeRole == 1) {
        auto nodeIt = nodeBestRecords.find(rollId);
        if (nodeIt != nodeBestRecords.end()) {
          nodeIt->second.valid[0] = false;
          nodeIt->second.medianRssi[0] = -127;
          recomputeUnifiedRecordLocked(rollId);
        }
      } else {
        records.erase(rollId);
      }
    }

    buf.accepted = isAccepted && !queueFull;

    if (kNodeRole > 1 && !queueFull) {
      if (buf.accepted) {
        if (!buf.lastForwardedValid || buf.lastForwardedMedian != medianRssi) {
          shouldForwardUpstream = true;
          buf.lastForwardedValid = true;
          buf.lastForwardedMedian = medianRssi;
        }
      } else if (buf.lastForwardedValid) {
        // Retract if subsequent ring-buffer samples pushed median below -76 dBm.
        shouldForwardUpstream = true;
        buf.lastForwardedValid = false;
        buf.lastForwardedMedian = medianRssi;
      }
    }

    if (recordsMutex) xSemaphoreGive(recordsMutex);

    if (queueFull) {
      logBlePacket(addr, rawRssi, payloadLen, seenNonce, "queue_full");
      return;
    }

    if (shouldForwardUpstream) {
      EspNowPacket pkt = {};
      pkt.header.magic = kEspNowMagic;
      pkt.header.version = kEspNowVersion;
      pkt.header.type = static_cast<uint8_t>(EspNowMsgType::STUDENT_RECORD);
      pkt.header.originRole = kNodeRole;
      pkt.header.senderRole = kNodeRole;
      copyCString(pkt.header.sessionId, sizeof(pkt.header.sessionId), session.id);
      pkt.body.record.rollId = rollId;
      pkt.body.record.medianRssi = medianRssi;
      pkt.body.record.valid = isAccepted ? 1 : 0;
      memcpy(pkt.body.record.proofBytes, bytes + 8, 8);
      copyCString(pkt.body.record.seenNonce, sizeof(pkt.body.record.seenNonce), recordNonce);
      pkt.body.record.elapsedSec = elapsedSec;
      enqueueEspNowPacket(kPrevBeaconMac, pkt);
    }

    if (!isAccepted) {
      char reason[64];
      snprintf(reason, sizeof(reason), "median_below_min(med=%d,min=%d)",
          static_cast<int>(medianRssi), static_cast<int>(session.minRssi));
      logBlePacket(addr, rawRssi, payloadLen, seenNonce, reason);
      return;
    }

    char queuedText[56];
    snprintf(queuedText, sizeof(queuedText), "queued_roll=%lu(med=%d)",
        static_cast<unsigned long>(rollId), static_cast<int>(medianRssi));
    logBlePacket(addr, rawRssi, payloadLen, seenNonce, queuedText);
  }

  void onResult(const NimBLEAdvertisedDevice *device) override {
    if (!session.active || device == nullptr) return;

    // 1. Check all 128-bit Service UUIDs starting with 0x564F.
    const uint8_t uuidCount = device->getServiceUUIDCount();
    for (uint8_t i = 0; i < uuidCount; ++i) {
      const String compact = compactUuid(String(device->getServiceUUID(i).toString().c_str()));
      if (compact.substring(0, 4) != "564f") continue;
      if (compact.length() != 32) {
        logBlePacket(device->getAddress().toString(), device->getRSSI(),
            compact.length() / 2, "--", "bad_len");
        continue;
      }
      uint8_t bytes[16];
      if (!decodeHex(compact, bytes, sizeof(bytes))) {
        logBlePacket(device->getAddress().toString(), device->getRSSI(), 16, "--", "bad_hex");
        continue;
      }
      processCandidateBytes(device, bytes, sizeof(bytes));
      return;
    }

    // 2. Fallback: check 16-bit Service Data under UUID 0x564F (14-byte or 16-byte payload).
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
      logBlePacket(device->getAddress().toString(), device->getRSSI(), data.size(), "--", "bad_len");
      return;
    }
  }
};

AttendanceScanCallbacks scanCallbacks;

String serializeReverseBatch(const std::map<uint32_t, AttendanceRecord> &snapshot,
                             const String &roomCode, const String &sessionNonce,
                             String &signature) {
  std::vector<AttendanceRecord> ordered;
  ordered.reserve(snapshot.size());
  for (const auto &entry : snapshot) ordered.push_back(entry.second);
  std::sort(ordered.begin(), ordered.end(), [](const AttendanceRecord &left, const AttendanceRecord &right) {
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
  canonical["session_nonce"] = sessionNonce;
  String canonicalJson;
  serializeJson(canonical, canonicalJson);

  uint8_t key[32], digest[32];
  if (!signingKey(key) || !hmacSha256(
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
  response["session_nonce"] = sessionNonce;
  response["beacons_mask"] = session.beaconsMask;
  String output;
  serializeJson(response, output);
  return output;
}

void sendReverseControl(const char *status, const char *error = nullptr,
                        size_t byteLength = 0, const String &signature = "",
                        const String &sessionId = "") {
  if (!controlCharacteristic) return;
  JsonDocument response;
  response["status"] = status;
  if (error) response["error"] = error;
  if (byteLength) response["byte_length"] = byteLength;
  if (!signature.isEmpty()) response["esp_batch_sig"] = signature;
  if (!sessionId.isEmpty()) response["session_id"] = sessionId;
  if (session.beaconsMask != 0) response["beacons_mask"] = session.beaconsMask;
  String output;
  serializeJson(response, output);
  controlCharacteristic->setValue(output);
  if (!controlCharacteristic->indicate()) {
    controlCharacteristic->notify();
  }
}

void emitChainStatusNotification() {
  if (!controlCharacteristic || !bleServer || bleServer->getConnectedCount() == 0) {
    return;
  }
  JsonDocument eventDoc;
  eventDoc["event"] = "CHAIN_STATUS";
  eventDoc["session_id"] = session.id;
  eventDoc["beacons_mask"] = session.beaconsMask;
  String output;
  serializeJson(eventDoc, output);
  controlCharacteristic->setValue(output);
  if (!controlCharacteristic->notify()) {
    controlCharacteristic->indicate();
  }
}

void emitBatchReadyNotification() {
  size_t recordCount = 0;
  if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
  recordCount = records.size();
  if (recordsMutex) xSemaphoreGive(recordsMutex);

  JsonDocument eventDoc;
  eventDoc["event"] = "BATCH_READY";
  eventDoc["session_id"] = session.id;
  eventDoc["beacons_mask"] = session.beaconsMask;
  eventDoc["record_count"] = recordCount;
  String output;
  serializeJson(eventDoc, output);
  Serial.printf("[BLE] %s\n", output.c_str());
  if (!controlCharacteristic || !bleServer || bleServer->getConnectedCount() == 0) {
    return;
  }
  controlCharacteristic->setValue(output);
  if (!controlCharacteristic->notify()) {
    controlCharacteristic->indicate();
  }
}

void propagateChainStart() {
  if (kNodeRole >= 3 || !isValidPeerMac(kNextBeaconMac)) return;
  const EspNowPacket pkt = buildChainStartPacket();
  if (sendEspNowImmediate(kNextBeaconMac, pkt)) {
    Serial.printf("[CHAIN] Sent CHAIN_START to downstream Beacon %u (session=%s, dur=%lus).\n",
        static_cast<unsigned>(kNodeRole + 1),
        session.id.c_str(),
        static_cast<unsigned long>(session.durationSec));
  }
}

void propagateChainStop(const String &sessionId, uint32_t reason = 0) {
  if (kNodeRole >= 3 || !isValidPeerMac(kNextBeaconMac)) return;
  const EspNowPacket pkt = buildChainStopPacket(sessionId, reason);
  if (sendEspNowImmediate(kNextBeaconMac, pkt)) {
    Serial.printf("[CHAIN] Sent CHAIN_STOP to downstream Beacon %u (session=%s).\n",
        static_cast<unsigned>(kNodeRole + 1), sessionId.c_str());
  }
}

void startChainSession(const String &sessionId, uint32_t durationSec,
                       const String &bleNonce, const String &sessionNonce,
                       const String &roomCode, time_t startedEpoch,
                       int8_t minRssi, bool filterByNonce, bool reverseSigned) {
  stopScanner();
  clearRecords();
  pendingDumpReady = false;
  pendingDumpStreaming = false;
  pendingDumpOffset = 0;
  pendingDumpJson = "";
  pendingDumpSignature = "";
  pendingDumpRecords.clear();

  const uint32_t clampedDurationSec =
      (durationSec == 0 || durationSec > 86400U) ? kDefaultSessionDurationSec : durationSec;

  session = ActiveSession();
  session.id = sessionId;
  session.nonce = bleNonce;
  session.sessionNonce = !sessionNonce.isEmpty() ? sessionNonce : sessionId;
  session.roomCode = !roomCode.isEmpty()
      ? roomCode
      : (!config.beaconId.isEmpty() ? config.beaconId : config.nodeId);
  session.startedEpoch = startedEpoch;
  session.startedAt = startedEpoch > 0 ? isoEpoch(startedEpoch) : "";
  session.expiresAt = startedEpoch > 0 ? isoEpoch(startedEpoch + clampedDurationSec) : "";
  session.activatedAtMs = static_cast<uint32_t>(millis());
  session.durationSec = clampedDurationSec;
  session.durationMs = clampedDurationSec * 1000UL;
  session.minRssi = minRssi;
  session.filterByNonce = filterByNonce;
  memset(session.nonceBytes, 0, sizeof(session.nonceBytes));
  if (filterByNonce) {
    decodeHex(session.nonce, session.nonceBytes, sizeof(session.nonceBytes));
  }
  session.beaconsMask = static_cast<uint8_t>(1U << (kNodeRole - 1U));
  session.downstreamAcked = false;
  session.active = true;
  session.reverseSigned = reverseSigned;

  startScanner();

  if (kNodeRole < 3 && isValidPeerMac(kNextBeaconMac)) {
    chainStartRetriesRemaining = kMaxChainStartRetries;
    lastChainStartTxMs = static_cast<uint32_t>(millis());
    propagateChainStart();
  } else {
    chainStartRetriesRemaining = 0;
  }
}

void activateReverseSession(const JsonDocument &command) {
  time_t startedEpoch, expiresEpoch;
  String validationError;
  if (!validRoomActivation(command, startedEpoch, expiresEpoch, validationError)) {
    sendReverseControl("ERROR", validationError.c_str());
    return;
  }
  const time_t deviceEpoch = time(nullptr);
  if (deviceEpoch >= 1700000000 && (deviceEpoch >= expiresEpoch || startedEpoch > deviceEpoch + 300)) {
    sendReverseControl("ERROR", "ERR:CLOCK: The signed attendance session has expired or board clock is out of range.");
    return;
  }
  time_t elapsedBeforeActivation = 0;
  if (deviceEpoch >= 1700000000 && deviceEpoch > startedEpoch) {
    elapsedBeforeActivation = deviceEpoch - startedEpoch;
  }
  time_t remaining = expiresEpoch - startedEpoch - elapsedBeforeActivation;
  if (remaining <= 0) remaining = 1;
  const uint32_t durationSec = static_cast<uint32_t>(
      std::min<time_t>(remaining, 86400));

  startChainSession(
      String(command["session_id"] | ""),
      durationSec,
      String(command["ble_nonce"] | ""),
      String(command["session_nonce"] | ""),
      String(command["room_code"] | ""),
      startedEpoch,
      kDefaultRssiThreshold,
      true,
      true);
  session.startedAt = String(command["started_at"] | "");
  session.expiresAt = String(command["expires_at"] | "");
  sendReverseControl("OK", nullptr, 0, "", session.id);
}

void startPipeDelimitedSession(const String &message) {
  // Format: START|<session_id>|<duration_sec>[|<ble_nonce>]
  const int firstSep = message.indexOf('|');
  if (firstSep < 0) {
    sendReverseControl("ERROR", "ERR:BAD_CMD: Malformed START command.");
    return;
  }
  const int secondSep = message.indexOf('|', firstSep + 1);
  String sessionId = secondSep >= 0
      ? message.substring(firstSep + 1, secondSep)
      : message.substring(firstSep + 1);
  sessionId.trim();
  if (sessionId.isEmpty() || sessionId.length() >= 64) {
    sendReverseControl("ERROR", "ERR:BAD_SESSION: Missing or oversized session_id in START command.");
    return;
  }

  uint32_t durationSec = kDefaultSessionDurationSec;
  String optionalNonce;
  if (secondSep >= 0) {
    const int thirdSep = message.indexOf('|', secondSep + 1);
    String durationStr = thirdSep >= 0
        ? message.substring(secondSep + 1, thirdSep)
        : message.substring(secondSep + 1);
    durationStr.trim();
    if (!durationStr.isEmpty()) {
      char *endPtr = nullptr;
      const unsigned long parsed = strtoul(durationStr.c_str(), &endPtr, 10);
      if (endPtr == durationStr.c_str() || *endPtr != '\0' || parsed == 0 || parsed > 86400UL) {
        sendReverseControl("ERROR", "ERR:BAD_DURATION: duration_sec must be 1..86400.");
        return;
      }
      durationSec = static_cast<uint32_t>(parsed);
    }
    if (thirdSep >= 0) {
      optionalNonce = message.substring(thirdSep + 1);
      optionalNonce.trim();
    }
  }

  uint8_t nonceBytes[4] = {};
  const bool hasValidNonce = optionalNonce.length() == 8
      && decodeHex(optionalNonce, nonceBytes, sizeof(nonceBytes));
  const time_t nowEpoch = time(nullptr);
  startChainSession(
      sessionId,
      durationSec,
      hasValidNonce ? optionalNonce : "",
      sessionId,
      !config.beaconId.isEmpty() ? config.beaconId : config.nodeId,
      nowEpoch >= 1700000000 ? nowEpoch : 0,
      kDefaultRssiThreshold,
      hasValidNonce,
      true);
  sendReverseControl("OK", nullptr, 0, "", session.id);
}

void prepareReverseBatch(const JsonDocument &command) {
  if (!session.reverseSigned || String(command["session_id"] | "") != session.id
      || String(command["session_nonce"] | "") != session.sessionNonce) {
    sendReverseControl("ERROR", "The requested reverse-beacon session is not active.");
    return;
  }
  if ((command["stop_chain"] | false) && session.active) {
    stopScanner();
    session.active = false;
    chainStartRetriesRemaining = 0;
    propagateChainStop(session.id, 1);
  }
  pendingDumpRecords = recordSnapshot();
  pendingDumpSignature = "";
  pendingDumpJson = serializeReverseBatch(
      pendingDumpRecords, session.roomCode, session.sessionNonce, pendingDumpSignature);
  if (pendingDumpJson.isEmpty() || pendingDumpSignature.isEmpty()) {
    sendReverseControl("ERROR", "Could not create the signed attendance batch.");
    return;
  }
  pendingDumpReady = true;
  pendingDumpStreaming = false;
  pendingDumpOffset = 0;
  sendReverseControl("STREAM", nullptr, pendingDumpJson.length(), pendingDumpSignature);
}

void sendNextReverseDumpChunk() {
  if (!pendingDumpReady || !pendingDumpStreaming || !dumpCharacteristic
      || activeBleConnectionHandle == 0xFFFF || !bleServer) {
    pendingDumpStreaming = false;
    sendReverseControl("ERROR", "The room BLE connection ended during batch transfer.");
    return;
  }
  if (pendingDumpOffset >= pendingDumpJson.length()) {
    pendingDumpStreaming = false;
    sendReverseControl("DONE", nullptr, pendingDumpJson.length());
    return;
  }

  const uint16_t negotiatedMtu = bleServer->getPeerMTU(activeBleConnectionHandle);
  const size_t maxPayload = negotiatedMtu > 3 ? negotiatedMtu - 3 : 20;
  const size_t chunkSize = std::min<size_t>(180, maxPayload);
  const size_t length = std::min(chunkSize, pendingDumpJson.length() - pendingDumpOffset);
  const bool sent = dumpCharacteristic->indicate(
      reinterpret_cast<const uint8_t *>(pendingDumpJson.c_str() + pendingDumpOffset),
      length,
      activeBleConnectionHandle);
  if (!sent) {
    pendingDumpStreaming = false;
    sendReverseControl("ERROR", "The room BLE batch chunk could not be sent.");
    return;
  }
  pendingDumpOffset += length;
}

void streamReverseBatch() {
  if (!pendingDumpReady || pendingDumpStreaming || !dumpCharacteristic) {
    sendReverseControl("ERROR", "There is no prepared attendance batch to transfer.");
    return;
  }
  pendingDumpStreaming = true;
  pendingDumpOffset = 0;
  sendNextReverseDumpChunk();
}

void acknowledgeReverseBatch(const JsonDocument &command) {
  const String suppliedSignature = String(command["esp_batch_sig"] | "");
  if (!pendingDumpReady || String(command["session_id"] | "") != session.id
      || String(command["session_nonce"] | "") != session.sessionNonce
      || suppliedSignature != pendingDumpSignature) {
    sendReverseControl("ERROR", "The attendance batch acknowledgement did not match.");
    return;
  }
  const size_t clearedCount = clearUploadedRecords(pendingDumpRecords);
  pendingDumpRecords.clear();
  pendingDumpJson = "";
  pendingDumpSignature = "";
  pendingDumpReady = false;
  pendingDumpOffset = 0;
  JsonDocument response;
  response["status"] = "OK";
  response["cleared_count"] = clearedCount;
  String output;
  serializeJson(response, output);
  controlCharacteristic->setValue(output);
  controlCharacteristic->indicate();
}

void processReverseControlMessage(const String &message) {
  if (message.startsWith("START|")) {
    startPipeDelimitedSession(message);
    return;
  }
  JsonDocument command;
  if (deserializeJson(command, message)) {
    sendReverseControl("ERROR", "ERR:JSON_PARSE: Invalid control JSON.");
    return;
  }
  const String action = command["cmd"] | "";
  if (action == "ACTIVATE_SESSION") {
    activateReverseSession(command);
  } else if (action == "STOP_SESSION") {
    if (session.id.isEmpty() || String(command["session_id"] | "") != session.id) {
      sendReverseControl("ERROR", "The requested reverse-beacon session is not active.");
      return;
    }
    stopScanner();
    session.active = false;
    chainStartRetriesRemaining = 0;
    propagateChainStop(session.id, 1);
    sendReverseControl("OK", nullptr, 0, "", session.id);
  } else if (action == "DUMP_BATCH") {
    prepareReverseBatch(command);
  } else if (action == "CONTINUE_BATCH") {
    streamReverseBatch();
  } else if (action == "ACK_BATCH") {
    acknowledgeReverseBatch(command);
  } else if (action == "GET_STATUS") {
    JsonDocument response;
    response["status"] = "OK";
    response["node_role"] = kNodeRole;
    response["active"] = session.active;
    response["session_id"] = session.id;
    response["beacons_mask"] = session.beaconsMask;
    response["mac_address"] = WiFi.macAddress();
    if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
    response["record_count"] = records.size();
    if (recordsMutex) xSemaphoreGive(recordsMutex);
    String output;
    serializeJson(response, output);
    controlCharacteristic->setValue(output);
    if (!controlCharacteristic->indicate()) {
      controlCharacteristic->notify();
    }
  } else {
    sendReverseControl("ERROR", "ERR:BAD_CMD: Unsupported room control command.");
  }
}

class ReverseControlCallbacks final : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &) override {
    const std::string incoming = characteristic->getValue();
    std::vector<String> readyCommands;
    bool payloadTooLarge = false;

    if (controlMutex) xSemaphoreTake(controlMutex, portMAX_DELAY);
    controlInputLastWriteMs = static_cast<uint32_t>(millis());
    for (const char value : incoming) {
      if (value == '\0' || value == '\r') {
        continue;
      }
      if (value == '\n') {
        controlInput.trim();
        if (!controlInput.isEmpty()) {
          readyCommands.push_back(controlInput);
        }
        controlInput = "";
      } else if (controlInput.length() < 4096) {
        controlInput += value;
      } else {
        controlInput = "";
        payloadTooLarge = true;
        break;
      }
    }
    if (controlMutex) xSemaphoreGive(controlMutex);

    if (payloadTooLarge) {
      sendReverseControl("ERROR", "ERR:PAYLOAD_TOO_LARGE: Control payload exceeds the size limit.");
      return;
    }
    for (const String &cmd : readyCommands) {
      processReverseControlMessage(cmd);
    }
  }
};

class ReverseDumpCallbacks final : public NimBLECharacteristicCallbacks {
  void onStatus(NimBLECharacteristic *, NimBLEConnInfo &, int code) override {
    if (!pendingDumpStreaming) return;
    if (code != BLE_HS_EDONE) {
      pendingDumpStreaming = false;
      sendReverseControl("ERROR", "The Faculty APK did not acknowledge a batch chunk.");
      return;
    }
    sendNextReverseDumpChunk();
  }
};

class ReverseBleServerCallbacks final : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *, NimBLEConnInfo &connInfo) override {
    activeBleConnectionHandle = connInfo.getConnHandle();
  }

  void onDisconnect(NimBLEServer *, NimBLEConnInfo &connInfo, int) override {
    if (activeBleConnectionHandle == connInfo.getConnHandle()) {
      activeBleConnectionHandle = 0xFFFF;
      pendingDumpStreaming = false;
      pendingDumpOffset = 0;
    }
    NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
    if (advertising != nullptr && !advertising->isAdvertising()) {
      if (advertising->start()) {
        Serial.println("[BLE] Advertising restarted after disconnect.");
      } else {
        Serial.println("[BLE] Could not restart advertising after disconnect.");
      }
    }
  }
};

String reverseBleDeviceName() {
  if (config.nodeId.substring(0, 7).equalsIgnoreCase("Vidyut-")) {
    return config.nodeId;
  }
  return "Vidyut-" + config.nodeId;
}

void startReverseBleServer() {
  bleServer = NimBLEDevice::createServer();
  static ReverseBleServerCallbacks serverCallbacks;
  bleServer->setCallbacks(&serverCallbacks);
  NimBLEService *service = bleServer->createService(
      NimBLEUUID("4fafc201-1fb5-459e-8fcc-c5c9c331914b"));
  controlCharacteristic = service->createCharacteristic(
      NimBLEUUID("beb5483e-36e1-4688-b7f5-ea07361b26a8"),
      NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY | NIMBLE_PROPERTY::INDICATE);
  dumpCharacteristic = service->createCharacteristic(
      NimBLEUUID("6e400003-b5a3-f393-e0a9-e50e24dcca9e"),
      NIMBLE_PROPERTY::INDICATE);
  static ReverseControlCallbacks controlCallbacks;
  static ReverseDumpCallbacks dumpCallbacks;
  controlCharacteristic->setCallbacks(&controlCallbacks);
  dumpCharacteristic->setCallbacks(&dumpCallbacks);
  bleServer->start();
  NimBLEAdvertising *advertising = NimBLEDevice::getAdvertising();
  advertising->addServiceUUID(service->getUUID());
  advertising->enableScanResponse(true);
  advertising->setName(reverseBleDeviceName().c_str());
  if (advertising->start()) {
    Serial.printf("[BLE] Reverse service advertising started as %s.\n",
        reverseBleDeviceName().c_str());
  } else {
    Serial.println("[BLE] Failed to start reverse service advertising.");
  }
}

void configureTlsTrust(WiFiClientSecure &client, String &caBundle) {
  if (config.rootCaPem.isEmpty() || config.rootCaPem == kDefaultRootCaPem) {
    client.setCACert(kDefaultRootCaPem);
    return;
  }
  caBundle = config.rootCaPem;
  if (!caBundle.endsWith("\n")) caBundle += '\n';
  caBundle += kDefaultRootCaPem;
  client.setCACert(caBundle.c_str());
}

bool isTransientHttpStatus(int status) {
  return status < 0 || status == 408 || status == 425 || status == 429 || status >= 500;
}

bool refreshActiveSession() {
  if (WiFi.status() != WL_CONNECTED) return false;
  const time_t now = time(nullptr);
  if (now < 1700000000) return false;

  uint8_t key[32], digest[32];
  if (!signingKey(key)) {
    Serial.println("The ESP32 signing secret could not be decoded.");
    return false;
  }
  const String timestamp = String(static_cast<uint32_t>(now));
  const String signedMessage = config.beaconId + "|" + timestamp;
  const bool signedOk = hmacSha256(
      key, sizeof(key),
      reinterpret_cast<const uint8_t *>(signedMessage.c_str()),
      signedMessage.length(), digest);
  memset(key, 0, sizeof(key));
  if (!signedOk) return false;

  WiFiClientSecure client;
  String caBundle;
  configureTlsTrust(client, caBundle);
  HTTPClient http;
  const String url = apiUrl("/api/attendance/esp32-active-session?beacon_id=")
      + encodeQueryValue(config.beaconId);
  if (!http.begin(client, url)) {
    memset(digest, 0, sizeof(digest));
    Serial.println("Could not initialize the active-session poll.");
    return false;
  }
  http.setConnectTimeout(15000);
  http.setTimeout(25000);

  http.addHeader("Accept", "application/json");
  http.addHeader("X-Campus-Domain", config.tenantDomain);
  http.addHeader("X-Vidyut-Timestamp", timestamp);
  http.addHeader("X-Vidyut-Signature", toHex(digest, sizeof(digest)));
  memset(digest, 0, sizeof(digest));

  const int status = http.GET();
  if (status >= 0) {
    Serial.printf("[HTTP] GET /api/attendance/esp32-active-session -> HTTP %d\n", status);
  }
  if (status != HTTP_CODE_OK) {
    if (status < 0) {
      char errBuf[256] = {};
      const int lastError = client.lastError(errBuf, sizeof(errBuf));
      Serial.printf("Active-session poll failed: %s; TLS/socket error (%d): %s\n",
          http.errorToString(status).c_str(), lastError, errBuf);
    } else {
      Serial.printf("Active-session API returned HTTP %d.\n", status);
    }
    if (!isTransientHttpStatus(status)) resetSession();
    http.end();
    return false;
  }
  JsonDocument payload;
  const DeserializationError parseError = deserializeJson(payload, http.getString());
  http.end();
  if (parseError) {
    Serial.println("The active-session response was not valid JSON.");
    resetSession();
    return false;
  }
  if (!(payload["active"] | false)) {
    if (session.active) {
      Serial.println("The attendance session is no longer active.");
      resetSession();
    }
    return true;
  }

  const String sessionId = String(payload["session_id"] | "");
  const String nonce = String(payload["ble_nonce"] | payload["session_nonce"] | "");
  const int minRssi = payload["min_rssi"] | static_cast<int>(kDefaultRssiThreshold);
  const uint32_t expiresAt = payload["expires_at"] | 0U;
  uint8_t nonceBytes[4];
  if (sessionId.isEmpty() || !decodeHex(nonce, nonceBytes, sizeof(nonceBytes))
      || minRssi < -100 || minRssi > 0 || expiresAt <= static_cast<uint32_t>(now)) {
    Serial.println("The active-session response contains invalid fields.");
    resetSession();
    return false;
  }

  if (session.active && session.id == sessionId && session.nonce == nonce) {
    session.minRssi = static_cast<int8_t>(minRssi);
    return true;
  }

  stopScanner();
  clearRecords();
  session.id = sessionId;
  session.nonce = nonce;
  session.sessionNonce = String(payload["session_nonce"] | nonce);
  session.roomCode = config.beaconId;
  session.startedEpoch = now;
  session.activatedAtMs = millis();
  const uint32_t remainingSeconds = expiresAt > static_cast<uint32_t>(now)
      ? expiresAt - static_cast<uint32_t>(now) : 0U;
  session.durationSec = remainingSeconds > 0 ? remainingSeconds : kDefaultSessionDurationSec;
  session.durationMs = session.durationSec * 1000UL;
  session.filterByNonce = true;
  session.beaconsMask = static_cast<uint8_t>(1U << (kNodeRole - 1U));
  session.startedAt = isoEpoch(now);
  session.expiresAt = String(expiresAt);
  memcpy(session.nonceBytes, nonceBytes, sizeof(session.nonceBytes));
  session.minRssi = static_cast<int8_t>(minRssi);
  session.active = true;
  session.reverseSigned = false;
  lastUploadSucceeded = true;
  lastUploadAt = millis();
  startScanner();
  Serial.printf("Online attendance session started: %s.\n", session.id.c_str());
  return true;
}

String newBatchId() {
  uint8_t randomBytes[8];
  const uint32_t first = esp_random();
  const uint32_t second = esp_random();
  memcpy(randomBytes, &first, sizeof(first));
  memcpy(randomBytes + sizeof(first), &second, sizeof(second));
  const String suffix = toHex(randomBytes, sizeof(randomBytes));
  memset(randomBytes, 0, sizeof(randomBytes));
  return String("VNODE-") + config.nodeId + "-" + suffix;
}

bool uploadBatch() {
  if (WiFi.status() != WL_CONNECTED || !session.active) return false;
  const auto snapshot = recordSnapshot();
  if (snapshot.empty()) return true;

  const String rawRecords = serializeRecords(snapshot);
  uint8_t key[32], digest[32];
  if (!signingKey(key) || !hmacSha256(
          key, sizeof(key), reinterpret_cast<const uint8_t *>(rawRecords.c_str()),
          rawRecords.length(), digest)) {
    memset(key, 0, sizeof(key));
    Serial.println("Could not sign the attendance batch.");
    resetSession();
    return false;
  }
  JsonDocument payload;
  payload["batch_id"] = newBatchId();
  payload["session_id"] = session.id;
  payload["beacon_id"] = config.beaconId;
  payload["raw_records_json"] = rawRecords;
  payload["esp32_batch_signature"] = toHex(digest, sizeof(digest));
  String body;
  serializeJson(payload, body);
  memset(key, 0, sizeof(key));
  memset(digest, 0, sizeof(digest));

  WiFiClientSecure client;
  String caBundle;
  configureTlsTrust(client, caBundle);
  HTTPClient http;
  if (!http.begin(client, apiUrl("/api/attendance/esp32-batch"))) {
    Serial.println("Could not initialize the attendance batch upload.");
    resetSession();
    return false;
  }
  http.setConnectTimeout(15000);
  http.setTimeout(25000);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Campus-Domain", config.tenantDomain);
  feedWatchdog();
  const int status = http.POST(body);
  feedWatchdog();
  const bool uploaded = status >= 200 && status < 300;
  if (status >= 0) {
    Serial.printf("[HTTP] POST /api/attendance/esp32-batch -> HTTP %d (%u records)\n",
        status, static_cast<unsigned>(snapshot.size()));
  }
  if (status < 0) {
    char errBuf[256] = {};
    const int lastError = client.lastError(errBuf, sizeof(errBuf));
    Serial.printf("Attendance batch upload failed: %s; TLS/socket error (%d): %s\n",
        http.errorToString(status).c_str(), lastError, errBuf);
  } else if (!uploaded) {
    Serial.printf("Attendance API returned HTTP %d.\n", status);
  }
  http.end();
  if (uploaded) clearUploadedRecords(snapshot);
  else if (!isTransientHttpStatus(status)) resetSession();
  return uploaded;
}

void connectCampusWifi() {
  lastReconnectAt = millis();
  WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE, IPAddress(8, 8, 8, 8), IPAddress(1, 1, 1, 1));
  WiFi.begin(config.wifiSsid.c_str(), config.wifiPassword.c_str());
  const unsigned long deadline = millis() + kInitialWifiWindowMs;
  while (WiFi.status() != WL_CONNECTED && millis() < deadline) {
    feedWatchdog();
    processSerialProvisioning();
    delay(10);
  }
  if (WiFi.status() == WL_CONNECTED) {
    wifiFailureStreak = 0;
    nextWifiRetryDelayMs = kReconnectMinIntervalMs;
    Serial.printf("Connected to campus Wi-Fi; IP=%s RSSI=%d dBm.\n",
        WiFi.localIP().toString().c_str(), static_cast<int>(WiFi.RSSI()));
    processSerialProvisioning();
    syncClock();
  } else {
    wifiFailureStreak = 1;
    nextWifiRetryDelayMs = min(kReconnectMinIntervalMs * 2U, kReconnectMaxIntervalMs);
    Serial.printf("Initial Wi-Fi connection window expired; backing off %lus.\n",
        static_cast<unsigned long>(nextWifiRetryDelayMs / 1000U));
  }
}

void retryCampusWifi() {
  feedWatchdog();
  if (wifiFailureStreak < 255) ++wifiFailureStreak;
  const bool hardResetSta = (wifiFailureStreak % 4U) == 0;
  Serial.printf("[WiFi] Retrying saved network (attempt=%u%s); status=%d.\n",
      static_cast<unsigned>(wifiFailureStreak),
      hardResetSta ? ", full STA cycle" : "",
      WiFi.status());
  WiFi.disconnect(false, hardResetSta);
  delay(100);
  WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE, IPAddress(8, 8, 8, 8), IPAddress(1, 1, 1, 1));
  WiFi.begin(config.wifiSsid.c_str(), config.wifiPassword.c_str());
  nextWifiRetryDelayMs = min(nextWifiRetryDelayMs * 2U, kReconnectMaxIntervalMs);
}

#if defined(ESP_IDF_VERSION) && ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 5, 0)
void onEspNowSent(const wifi_tx_info_t *txInfo, esp_now_send_status_t status) {
  (void)txInfo;
  (void)status;
}
#else
void onEspNowSent(const uint8_t *macAddr, esp_now_send_status_t status) {
  (void)macAddr;
  (void)status;
}
#endif

#if defined(ESP_IDF_VERSION) && ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 0, 0)
void onEspNowRecv(const esp_now_recv_info_t *recvInfo, const uint8_t *data, int dataLen) {
  if (!recvInfo || !data || dataLen != static_cast<int>(sizeof(EspNowPacket)) || !espNowRxQueue) {
    return;
  }
  EspNowRxItem item = {};
  memcpy(item.srcMac, recvInfo->src_addr, 6);
  memcpy(&item.packet, data, sizeof(EspNowPacket));
  if (item.packet.header.magic != kEspNowMagic || item.packet.header.version != kEspNowVersion) {
    return;
  }
  xQueueSend(espNowRxQueue, &item, 0);
}
#else
void onEspNowRecv(const uint8_t *macAddr, const uint8_t *data, int dataLen) {
  if (!macAddr || !data || dataLen != static_cast<int>(sizeof(EspNowPacket)) || !espNowRxQueue) {
    return;
  }
  EspNowRxItem item = {};
  memcpy(item.srcMac, macAddr, 6);
  memcpy(&item.packet, data, sizeof(EspNowPacket));
  if (item.packet.header.magic != kEspNowMagic || item.packet.header.version != kEspNowVersion) {
    return;
  }
  xQueueSend(espNowRxQueue, &item, 0);
}
#endif

bool registerEspNowPeer(const uint8_t mac[6], const char *label) {
  if (!isValidPeerMac(mac)) return false;
  if (esp_now_is_peer_exist(mac)) return true;
  esp_now_peer_info_t peerInfo = {};
  memcpy(peerInfo.peer_addr, mac, 6);
  peerInfo.channel = kEspNowChannel;
  peerInfo.encrypt = false;
  const esp_err_t err = esp_now_add_peer(&peerInfo);
  if (err != ESP_OK) {
    Serial.printf("[ESPNOW] Failed to add %s peer (%02X:%02X:%02X:%02X:%02X:%02X), err=%d\n",
        label, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], static_cast<int>(err));
    return false;
  }
  Serial.printf("[ESPNOW] Added %s peer %02X:%02X:%02X:%02X:%02X:%02X\n",
      label, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  return true;
}

void initEspNow() {
  espNowRxQueue = xQueueCreate(32, sizeof(EspNowRxItem));
  espNowTxQueue = xQueueCreate(64, sizeof(EspNowTxItem));
  if (!espNowRxQueue || !espNowTxQueue) {
    Serial.println("[ESPNOW] Could not allocate RX/TX queues.");
    return;
  }
  if (esp_now_init() != ESP_OK) {
    Serial.println("[ESPNOW] Initialization failed.");
    return;
  }
  esp_now_register_send_cb(onEspNowSent);
  esp_now_register_recv_cb(onEspNowRecv);
  if (kNodeRole > 1) registerEspNowPeer(kPrevBeaconMac, "upstream");
  if (kNodeRole < 3) registerEspNowPeer(kNextBeaconMac, "downstream");
  espNowInitialized = true;
  Serial.printf("[ESPNOW] Ready (role=%u, channel=%u, mac=%s)\n",
      static_cast<unsigned>(kNodeRole),
      static_cast<unsigned>(kEspNowChannel),
      WiFi.macAddress().c_str());
}

void handleEspNowPacket(const EspNowRxItem &rx) {
  const EspNowPacket &pkt = rx.packet;
  const EspNowMsgType type = static_cast<EspNowMsgType>(pkt.header.type);
  const String pktSessionId(pkt.header.sessionId);

  if (type == EspNowMsgType::CHAIN_START) {
    if (kNodeRole == 1) return;
    if (isValidPeerMac(kPrevBeaconMac) && !macEquals(rx.srcMac, kPrevBeaconMac)) return;

    const bool sameSession = session.active && session.id == pktSessionId;
    if (!sameSession) {
      startChainSession(
          pktSessionId,
          pkt.body.start.durationSec,
          String(pkt.body.start.bleNonce),
          String(pkt.body.start.sessionNonce),
          String(pkt.body.start.roomCode),
          static_cast<time_t>(pkt.body.start.startedEpoch),
          pkt.body.start.minRssi,
          pkt.body.start.filterByNonce != 0,
          true);
      Serial.printf("[CHAIN] Beacon %u started session %s (dur=%lus, minRssi=%d).\n",
          static_cast<unsigned>(kNodeRole),
          session.id.c_str(),
          static_cast<unsigned long>(session.durationSec),
          static_cast<int>(session.minRssi));
    }
    const EspNowPacket ackPkt = buildChainAckPacket(kNodeRole);
    enqueueEspNowPacket(kPrevBeaconMac, ackPkt);
    return;
  }

  if (type == EspNowMsgType::CHAIN_ACK) {
    if (kNodeRole == 3) return;
    if (isValidPeerMac(kNextBeaconMac) && !macEquals(rx.srcMac, kNextBeaconMac)) return;
    if (session.id.isEmpty() || pktSessionId != session.id) return;

    session.downstreamAcked = true;
    chainStartRetriesRemaining = 0;

    if (kNodeRole == 2) {
      EspNowPacket relay = pkt;
      relay.header.senderRole = kNodeRole;
      enqueueEspNowPacket(kPrevBeaconMac, relay);
    } else if (kNodeRole == 1) {
      const uint8_t ackRole = pkt.body.ack.ackRole;
      if (ackRole >= 1 && ackRole <= 3) {
        const uint8_t prevMask = session.beaconsMask;
        session.beaconsMask |= static_cast<uint8_t>(1U << (ackRole - 1U));
        Serial.printf("[CHAIN] CHAIN_ACK from Beacon %u; beacons_mask=0x%02x\n",
            static_cast<unsigned>(ackRole),
            static_cast<unsigned>(session.beaconsMask));
        if (session.beaconsMask != prevMask) {
          emitChainStatusNotification();
        }
      }
    }
    return;
  }

  if (type == EspNowMsgType::STUDENT_RECORD) {
    if (kNodeRole == 3) return;
    if (isValidPeerMac(kNextBeaconMac) && !macEquals(rx.srcMac, kNextBeaconMac)) return;
    if (!session.active || session.id.isEmpty() || pktSessionId != session.id) return;

    if (kNodeRole == 2) {
      EspNowPacket relay = pkt;
      relay.header.senderRole = kNodeRole;
      enqueueEspNowPacket(kPrevBeaconMac, relay);
      return;
    }

    // Beacon 1: merge upstream student record into unified classroom map.
    const uint8_t originRole = pkt.header.originRole;
    if (originRole < 2 || originRole > 3) return;
    const int roleIdx = static_cast<int>(originRole - 1U);
    const uint32_t rollId = pkt.body.record.rollId;
    if (!rollId) return;

    AttendanceRecord merged;
    merged.rollId = rollId;
    merged.rssi = pkt.body.record.medianRssi;
    merged.proof = toHex(pkt.body.record.proofBytes, sizeof(pkt.body.record.proofBytes));
    merged.nonce = !session.nonce.isEmpty() ? session.nonce : String(pkt.body.record.seenNonce);
    merged.capturedAt = isoEpoch(
        session.startedEpoch + static_cast<time_t>(pkt.body.record.elapsedSec));

    if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
    NodeBestRecord &nodeEntry = nodeBestRecords[rollId];
    nodeEntry.valid[roleIdx] = pkt.body.record.valid != 0;
    nodeEntry.medianRssi[roleIdx] = pkt.body.record.medianRssi;
    nodeEntry.records[roleIdx] = merged;
    recomputeUnifiedRecordLocked(rollId);
    if (recordsMutex) xSemaphoreGive(recordsMutex);

    Serial.printf("[CHAIN] Merged Beacon %u roll=%lu med=%d valid=%u\n",
        static_cast<unsigned>(originRole),
        static_cast<unsigned long>(rollId),
        static_cast<int>(pkt.body.record.medianRssi),
        static_cast<unsigned>(pkt.body.record.valid));
    return;
  }

  if (type == EspNowMsgType::CHAIN_STOP) {
    if (kNodeRole == 1) return;
    if (isValidPeerMac(kPrevBeaconMac) && !macEquals(rx.srcMac, kPrevBeaconMac)) return;
    if (session.id.isEmpty() || pktSessionId != session.id) return;

    stopScanner();
    session.active = false;
    chainStartRetriesRemaining = 0;
    Serial.printf("[CHAIN] Beacon %u stopped session %s via CHAIN_STOP.\n",
        static_cast<unsigned>(kNodeRole), session.id.c_str());
    if (kNodeRole == 2) {
      propagateChainStop(session.id, pkt.body.stop.reason);
    }
  }
}

void processEspNowQueues() {
  if (!espNowInitialized) return;
  EspNowRxItem rxItem;
  while (espNowRxQueue && xQueueReceive(espNowRxQueue, &rxItem, 0) == pdTRUE) {
    handleEspNowPacket(rxItem);
  }
  EspNowTxItem txItem;
  while (espNowTxQueue && xQueueReceive(espNowTxQueue, &txItem, 0) == pdTRUE) {
    sendEspNowImmediate(txItem.dstMac, txItem.packet);
  }
}
}  // namespace

void setup() {
  Serial.setRxBufferSize(4096);
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.disconnect(false, false);
  esp_wifi_set_channel(kEspNowChannel, WIFI_SECOND_CHAN_NONE);
  Serial.printf("[WiFi] STA idle on channel %u for ESP-NOW daisy-chain (BLE attendance active).\n",
      static_cast<unsigned>(kEspNowChannel));
  const unsigned long serialWaitDeadline = millis() + 5000;
  while (!Serial && millis() < serialWaitDeadline) {
    delay(10);
  }
  Serial.println("VIDYUT_BLE_READY");
  const unsigned long provisioningDeadline = millis() + 3000;
  while (millis() < provisioningDeadline) {
    processSerialProvisioning();
    delay(1);
  }
  processSerialProvisioning();

  if (!loadConfig()) {
    Serial.println("Could not read ESP32 NVS configuration.");
  }
  Serial.printf("[Config] node_role=%u mac=%s\n",
      static_cast<unsigned>(kNodeRole), WiFi.macAddress().c_str());
  Serial.printf("[Config] api_base_url=%s\n", config.apiBaseUrl.c_str());
  Serial.printf("[Config] tenant_domain=%s\n", config.tenantDomain.c_str());
  Serial.printf("[Config] beacon_id=%s\n", config.beaconId.c_str());
  if (!safeConfig()) return;
  recordsMutex = xSemaphoreCreateMutex();
  controlMutex = xSemaphoreCreateMutex();
  if (recordsMutex == nullptr || controlMutex == nullptr) {
    Serial.println("Could not initialize the attendance data lock.");
    return;
  }

  initWatchdog();
  initEspNow();
  NimBLEDevice::init(reverseBleDeviceName().c_str());
  NimBLEDevice::setMTU(517);
  scanner = NimBLEDevice::getScan();
  scanner->setScanCallbacks(&scanCallbacks, false);
  if (kNodeRole == 1) {
    startReverseBleServer();
  } else {
    Serial.printf("[BLE] Slave/Relay role %u initialized (scanner + ESP-NOW).\n",
        static_cast<unsigned>(kNodeRole));
  }
  initialized = true;
}

void loop() {
  feedWatchdog();
  processSerialProvisioning();
  if (!initialized) {
    delay(10);
    return;
  }

  const uint32_t now = static_cast<uint32_t>(millis());

  if (kNodeRole == 1) {
    String pendingStart;
    if (controlMutex) xSemaphoreTake(controlMutex, portMAX_DELAY);
    if (!controlInput.isEmpty()
        && (now - controlInputLastWriteMs) >= kBleCommandFlushTimeoutMs) {
      String trimmed = controlInput;
      trimmed.trim();
      if (trimmed.startsWith("START|")) {
        pendingStart = trimmed;
        controlInput = "";
      }
    }
    if (controlMutex) xSemaphoreGive(controlMutex);
    if (!pendingStart.isEmpty()) {
      processReverseControlMessage(pendingStart);
    }
  }

  processEspNowQueues();

  if (session.active && chainStartRetriesRemaining > 0 && !session.downstreamAcked
      && kNodeRole < 3 && isValidPeerMac(kNextBeaconMac)
      && (now - lastChainStartTxMs) >= kChainStartRetryIntervalMs) {
    --chainStartRetriesRemaining;
    lastChainStartTxMs = now;
    propagateChainStart();
  }

  if (session.active && session.durationMs > 0
      && (now - session.activatedAtMs) >= session.durationMs) {
    stopScanner();
    session.active = false;
    chainStartRetriesRemaining = 0;
    Serial.printf("[Session] Cutoff reached at %lus for %s.\n",
        static_cast<unsigned long>(session.durationSec), session.id.c_str());
    if (kNodeRole == 1) {
      propagateChainStop(session.id, 0);
      emitBatchReadyNotification();
    }
  }

  if (session.active && !scanning) startScanner();

  feedWatchdog();
  delay(10);
}
