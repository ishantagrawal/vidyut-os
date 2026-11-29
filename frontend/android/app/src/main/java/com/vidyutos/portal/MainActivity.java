package com.vidyutos.portal;

import android.Manifest;
import android.content.pm.PackageManager;
import android.webkit.PermissionRequest;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;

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

    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(HardwareAuthPlugin.class);
        super.onCreate(savedInstanceState);
        if (bridge == null || bridge.getWebView() == null) {
            android.util.Log.e("VidyutOS", "Passkey support could not access the app WebView.");
            return;
        }
        bridge.getWebView().setWebChromeClient(new CameraPermissionWebChromeClient(bridge, this));
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            android.util.Log.e("VidyutOS", "Update Android System WebView to enable passkey support.");
            return;
        }
        WebSettingsCompat.setWebAuthenticationSupport(
                bridge.getWebView().getSettings(),
                WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
    }

}
