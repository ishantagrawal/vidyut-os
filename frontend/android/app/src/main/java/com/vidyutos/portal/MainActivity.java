package com.vidyutos.portal;

import android.Manifest;
import android.content.pm.PackageManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;

import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.security.KeyPair;

import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends BridgeActivity {
    private PermissionRequest pendingCameraRequest;

    private final ActivityResultLauncher<String> cameraPermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), isGranted -> {
                PermissionRequest pending = pendingCameraRequest;
                pendingCameraRequest = null;
                if (pending == null) {
                    return;
                }
                if (isGranted) {
                    pending.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    pending.deny();
                }
            });

    private void handleWebViewPermissionRequest(PermissionRequest request, CameraPermissionWebChromeClient fallback) {
        boolean requestsVideoCapture = java.util.Arrays.asList(request.getResources())
                .contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
        if (!requestsVideoCapture) {
            fallback.superOnPermissionRequest(request);
            return;
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            return;
        }
        if (pendingCameraRequest != null) {
            pendingCameraRequest.deny();
        }
        pendingCameraRequest = request;
        cameraPermissionLauncher.launch(Manifest.permission.CAMERA);
    }

    private static class CameraPermissionWebChromeClient extends BridgeWebChromeClient {
        private final MainActivity activity;

        CameraPermissionWebChromeClient(Bridge bridge, MainActivity activity) {
            super(bridge);
            this.activity = activity;
        }

        void superOnPermissionRequest(PermissionRequest request) {
            super.onPermissionRequest(request);
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            activity.runOnUiThread(() -> activity.handleWebViewPermissionRequest(request, this));
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            activity.runOnUiThread(() -> {
                if (activity.pendingCameraRequest == request) {
                    activity.pendingCameraRequest = null;
                }
                super.onPermissionRequestCanceled(request);
            });
        }
    }

    // ── VidyutDeviceKey – Android Keystore-backed ECDSA P-256 bridge ──────────

    /**
     * Exposed to the WebView as window.VidyutDeviceKey.
     * All keys are hardware-backed, non-exportable, and scoped to this app.
     */
    public class VidyutDeviceKey {
        private static final String KEYSTORE = "AndroidKeyStore";
        private static final String KEY_ALIAS_PREFIX = "vidyut_dk_";

        private String keystoreAlias(String alias) {
            // Sanitise the alias so it is safe as an Android KeyStore entry name.
            String safeAlias = (alias == null ? "" : alias).replaceAll("[^a-zA-Z0-9_\\-]", "_");
            if (safeAlias.matches("(?i)^vidyut-checkin-[a-z0-9_-]+$")) {
                return safeAlias;
            }
            return KEY_ALIAS_PREFIX + safeAlias;
        }

        private boolean isTrustedWebOrigin() {
            final AtomicBoolean trusted = new AtomicBoolean(false);
            final CountDownLatch latch = new CountDownLatch(1);
            MainActivity.this.runOnUiThread(() -> {
                try {
                    if (bridge == null || bridge.getWebView() == null) {
                        return;
                    }
                    String currentUrl = bridge.getWebView().getUrl();
                    if (currentUrl == null) {
                        return;
                    }
                    Uri uri = Uri.parse(currentUrl);
                    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
                    String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
                    boolean isLocalApp = ("https".equals(scheme) || "http".equals(scheme) || "capacitor".equals(scheme))
                            && "localhost".equals(host);
                    boolean isCampusWeb = "https".equals(scheme)
                            && ("svnitcampus.in".equals(host) || "www.svnitcampus.in".equals(host));
                    trusted.set(isLocalApp || isCampusWeb);
                } finally {
                    latch.countDown();
                }
            });
            try {
                latch.await(1, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
            return trusted.get();
        }

        /**
         * Generate a new hardware-backed ECDSA secp256r1 key pair for `alias`.
         * Returns a JSON string: { "keyId": "<sha256-hex-prefix>", "publicKeySpkiB64": "<base64>" }
         */
        @JavascriptInterface
        public String enrollKey(String alias) {
            if (!isTrustedWebOrigin()) {
                return "{\"error\":\"Untrusted origin\"}";
            }
            try {
                String ksAlias = keystoreAlias(alias);
                KeyPairGenerator kpg = KeyPairGenerator.getInstance(
                        KeyProperties.KEY_ALGORITHM_EC, KEYSTORE);
                kpg.initialize(
                        new KeyGenParameterSpec.Builder(
                                ksAlias,
                                KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                                .setDigests(KeyProperties.DIGEST_SHA256)
                                .setUserAuthenticationRequired(false)
                                .build());
                KeyPair kp = kpg.generateKeyPair();
                PublicKey pub = kp.getPublic();
                byte[] spki = pub.getEncoded(); // X.509 DER SPKI
                String spkiB64 = Base64.encodeToString(spki, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);

                // Derive a stable keyId from the first 16 bytes of SHA-256(SPKI).
                java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
                byte[] digest = md.digest(spki);
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < 16; i++) sb.append(String.format("%02x", digest[i]));
                String keyId = sb.toString();

                return "{\"keyId\":\"" + keyId + "\",\"publicKeySpkiB64\":\"" + spkiB64 + "\"}";
            } catch (Exception e) {
                android.util.Log.e("VidyutDeviceKey", "enrollKey failed", e);
                return "{\"error\":\"" + e.getMessage() + "\"}";
            }
        }

        @JavascriptInterface
        public String getKeyMetadata(String alias) {
            if (!isTrustedWebOrigin()) {
                return "{\"error\":\"Untrusted origin\"}";
            }
            try {
                String ksAlias = keystoreAlias(alias);
                KeyStore ks = KeyStore.getInstance(KEYSTORE);
                ks.load(null);
                if (!ks.containsAlias(ksAlias)) {
                    return "{\"exists\":false}";
                }
                byte[] spki = ks.getCertificate(ksAlias).getPublicKey().getEncoded();
                byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(spki);
                StringBuilder keyId = new StringBuilder();
                for (int i = 0; i < 16; i++) keyId.append(String.format("%02x", digest[i]));
                String publicKeySpkiB64 = Base64.encodeToString(
                        spki, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
                return "{\"exists\":true,\"keyId\":\"" + keyId
                        + "\",\"publicKeySpkiB64\":\"" + publicKeySpkiB64 + "\"}";
            } catch (Exception e) {
                android.util.Log.e("VidyutDeviceKey", "getKeyMetadata failed", e);
                return "{\"error\":\"Device-key metadata could not be read.\"}";
            }
        }

        /**
         * Sign `challengeB64` (base64url) with the private key stored under `alias`.
         * Returns a JSON string: { "signature": "<base64url ASN.1 DER sig>" }
         */
        @JavascriptInterface
        public String signChallenge(String alias, String challengeB64) {
            if (!isTrustedWebOrigin()) {
                return "{\"error\":\"Untrusted origin\"}";
            }
            try {
                String ksAlias = keystoreAlias(alias);
                KeyStore ks = KeyStore.getInstance(KEYSTORE);
                ks.load(null);
                if (!ks.containsAlias(ksAlias)) {
                    return "{\"error\":\"Key not found for alias: " + alias + "\"}";
                }
                PrivateKey privateKey = (PrivateKey) ks.getKey(ksAlias, null);

                // Sign the exact UTF-8 bytes of the challenge string.
                byte[] challengeBytes = challengeB64.getBytes(StandardCharsets.UTF_8);

                Signature sig = Signature.getInstance("SHA256withECDSA");
                sig.initSign(privateKey);
                sig.update(challengeBytes);
                byte[] derSig = sig.sign(); // ASN.1 DER format

                // Encode as URL-safe Base64 without padding or line wraps.
                String sigB64url = Base64.encodeToString(derSig, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
                return "{\"signature\":\"" + sigB64url + "\"}";
            } catch (Exception e) {
                android.util.Log.e("VidyutDeviceKey", "signChallenge failed", e);
                return "{\"error\":\"" + e.getMessage() + "\"}";
            }
        }

        /**
         * Returns { "exists": true/false } for `alias`.
         */
        @JavascriptInterface
        public String hasKey(String alias) {
            if (!isTrustedWebOrigin()) {
                return "{\"exists\":false}";
            }
            try {
                String ksAlias = keystoreAlias(alias);
                KeyStore ks = KeyStore.getInstance(KEYSTORE);
                ks.load(null);
                return "{\"exists\":" + ks.containsAlias(ksAlias) + "}";
            } catch (Exception e) {
                android.util.Log.e("VidyutDeviceKey", "hasKey failed", e);
                return "{\"exists\":false}";
            }
        }
    }

    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(HardwareAuthPlugin.class);
        registerPlugin(ClassroomBlePlugin.class);
        registerPlugin(VidyutHttpPlugin.class);
        registerPlugin(DownloadsPlugin.class);
        registerPlugin(ExternalLinksPlugin.class);
        super.onCreate(savedInstanceState);
        if (bridge == null || bridge.getWebView() == null) {
            android.util.Log.e("VidyutOS", "Device key bridge could not access the app WebView.");
            return;
        }
        // Inject the hardware-backed ECDSA key bridge into the WebView.
        bridge.getWebView().addJavascriptInterface(new VidyutDeviceKey(), "VidyutDeviceKey");
        bridge.getWebView().setWebChromeClient(new CameraPermissionWebChromeClient(bridge, this));
        // Retain WebAuthentication support for any legacy path that might still use it.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            WebSettingsCompat.setWebAuthenticationSupport(
                    bridge.getWebView().getSettings(),
                    WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        }
    }

}
