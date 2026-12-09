#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_idf_version.h>
#include <esp_task_wdt.h>
#include <freertos/FreeRTOS.h>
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

namespace {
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
constexpr int8_t kDefaultRssiThreshold = -78;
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
  uint32_t activeUntilMs = 0;
  bool active = false;
  bool reverseSigned = false;
};

ActiveSession session;
std::map<uint32_t, AttendanceRecord> records;
std::map<uint32_t, AttendanceRecord> pendingDumpRecords;
std::map<std::string, unsigned long> lastBleLogAt;
NimBLEScan *scanner = nullptr;
NimBLEServer *bleServer = nullptr;
NimBLECharacteristic *controlCharacteristic = nullptr;
NimBLECharacteristic *dumpCharacteristic = nullptr;
uint16_t activeBleConnectionHandle = 0xFFFF;
String controlInput;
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
SemaphoreHandle_t recordsMutex = nullptr;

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
  session = ActiveSession();
  clearRecords();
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
    const int rssi = device->getRSSI();
    if (payloadLen != 16 || bytes[0] != 0x56 || bytes[1] != 0x4f) {
      logBlePacket(addr, rssi, payloadLen, "--", "bad_len");
      return;
    }

    const String seenNonce = toHex(bytes + 2, 2);
    if (bytes[2] != session.nonceBytes[0] || bytes[3] != session.nonceBytes[1]) {
      char reason[48];
      snprintf(reason, sizeof(reason), "nonce_mismatch(exp=%02x%02x)",
          session.nonceBytes[0], session.nonceBytes[1]);
      logBlePacket(addr, rssi, payloadLen, seenNonce, reason);
      return;
    }

    const uint32_t rollId = (static_cast<uint32_t>(bytes[4]) << 24)
        | (static_cast<uint32_t>(bytes[5]) << 16)
        | (static_cast<uint32_t>(bytes[6]) << 8)
        | static_cast<uint32_t>(bytes[7]);
    if (!rollId) {
      logBlePacket(addr, rssi, payloadLen, seenNonce, "zero_roll_id");
      return;
    }
    if (rssi < session.minRssi) {
      char reason[48];
      snprintf(reason, sizeof(reason), "rssi_below_min(min=%d)", static_cast<int>(session.minRssi));
      logBlePacket(addr, rssi, payloadLen, seenNonce, reason);
      return;
    }

    if (recordsMutex) xSemaphoreTake(recordsMutex, portMAX_DELAY);
    if (records.size() >= kMaxStudents && records.find(rollId) == records.end()) {
      if (recordsMutex) xSemaphoreGive(recordsMutex);
      logBlePacket(addr, rssi, payloadLen, seenNonce, "queue_full");
      return;
    }
    const auto found = records.find(rollId);
    if (found != records.end() && found->second.rssi >= rssi) {
      if (recordsMutex) xSemaphoreGive(recordsMutex);
      logBlePacket(addr, rssi, payloadLen, seenNonce, "duplicate_weaker_rssi");
      return;
    }

    AttendanceRecord record;
    record.rollId = rollId;
    record.rssi = rssi;
    record.proof = toHex(bytes + 8, 8);
    record.nonce = session.nonce;
    record.capturedAt = isoEpoch(
        session.startedEpoch + static_cast<time_t>((millis() - session.activatedAtMs) / 1000U)
    );
    records[rollId] = record;
    if (recordsMutex) xSemaphoreGive(recordsMutex);

    char queuedText[40];
    snprintf(queuedText, sizeof(queuedText), "queued_roll=%lu", static_cast<unsigned long>(rollId));
    logBlePacket(addr, rssi, payloadLen, seenNonce, queuedText);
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
  String output;
  serializeJson(response, output);
  controlCharacteristic->setValue(output);
  controlCharacteristic->indicate();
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
  stopScanner();
  clearRecords();
  pendingDumpReady = false;
  pendingDumpStreaming = false;
  pendingDumpOffset = 0;
  pendingDumpJson = "";
  pendingDumpSignature = "";
  pendingDumpRecords.clear();
  session.id = String(command["session_id"] | "");
  session.nonce = String(command["ble_nonce"] | "");
  session.sessionNonce = String(command["session_nonce"] | "");
  session.roomCode = String(command["room_code"] | "");
  session.startedAt = String(command["started_at"] | "");
  session.expiresAt = String(command["expires_at"] | "");
  decodeHex(session.nonce, session.nonceBytes, sizeof(session.nonceBytes));
  session.startedEpoch = startedEpoch;
  session.activatedAtMs = millis();
  time_t elapsedBeforeActivation = 0;
  if (deviceEpoch >= 1700000000 && deviceEpoch > startedEpoch) {
    elapsedBeforeActivation = deviceEpoch - startedEpoch;
  }
  time_t remaining = expiresEpoch - startedEpoch - elapsedBeforeActivation;
  if (remaining < 0) remaining = 0;
  session.activeUntilMs = millis() + static_cast<uint32_t>(remaining) * 1000U;
  session.minRssi = -80;
  session.active = true;
  session.reverseSigned = true;
  startScanner();
  sendReverseControl("OK", nullptr, 0, "", session.id);
}

void prepareReverseBatch(const JsonDocument &command) {
  if (!session.reverseSigned || String(command["session_id"] | "") != session.id
      || String(command["session_nonce"] | "") != session.sessionNonce) {
    sendReverseControl("ERROR", "The requested reverse-beacon session is not active.");
    return;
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
  JsonDocument command;
  if (deserializeJson(command, message)) {
    sendReverseControl("ERROR", "ERR:JSON_PARSE: Invalid control JSON.");
    return;
  }
  const String action = command["cmd"] | "";
  if (action == "ACTIVATE_SESSION") {
    activateReverseSession(command);
  } else if (action == "DUMP_BATCH") {
    prepareReverseBatch(command);
  } else if (action == "CONTINUE_BATCH") {
    streamReverseBatch();
  } else if (action == "ACK_BATCH") {
    acknowledgeReverseBatch(command);
  } else {
    sendReverseControl("ERROR", "ERR:BAD_CMD: Unsupported room control command.");
  }
}

class ReverseControlCallbacks final : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *characteristic, NimBLEConnInfo &) override {
    const std::string incoming = characteristic->getValue();
    for (const char value : incoming) {
      if (value == '\0' || value == '\r') {
        continue;
      }
      if (value == '\n') {
        controlInput.trim();
        if (!controlInput.isEmpty()) processReverseControlMessage(controlInput);
        controlInput = "";
      } else if (controlInput.length() < 4096) {
        controlInput += value;
      } else {
        controlInput = "";
        sendReverseControl("ERROR", "ERR:PAYLOAD_TOO_LARGE: Control payload exceeds the size limit.");
      }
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
      NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::INDICATE);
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
  session.activeUntilMs = millis() + remainingSeconds * 1000U;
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
}  // namespace

void setup() {
  Serial.setRxBufferSize(4096);
  Serial.begin(115200);
  WiFi.mode(WIFI_OFF);
  Serial.println("[WiFi] Disabled; reverse attendance runs over BLE only.");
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
  Serial.printf("[Config] api_base_url=%s\n", config.apiBaseUrl.c_str());
  Serial.printf("[Config] tenant_domain=%s\n", config.tenantDomain.c_str());
  Serial.printf("[Config] beacon_id=%s\n", config.beaconId.c_str());
  if (!safeConfig()) return;
  recordsMutex = xSemaphoreCreateMutex();
  if (recordsMutex == nullptr) {
    Serial.println("Could not initialize the attendance data lock.");
    return;
  }

  initWatchdog();
  NimBLEDevice::init(reverseBleDeviceName().c_str());
  NimBLEDevice::setMTU(517);
  scanner = NimBLEDevice::getScan();
  scanner->setScanCallbacks(&scanCallbacks, false);
  startReverseBleServer();
  initialized = true;

}

void loop() {
  feedWatchdog();
  processSerialProvisioning();
  if (!initialized) {
    delay(10);
    return;
  }

  const unsigned long now = millis();
  if (session.active && session.activeUntilMs
      && static_cast<int32_t>(now - session.activeUntilMs) >= 0) {
    stopScanner();
    session.active = false;
    Serial.println("The signed attendance session expired; stored detections remain available for sync.");
  }

  if (session.active && !scanning) startScanner();

  feedWatchdog();
  delay(10);
}
