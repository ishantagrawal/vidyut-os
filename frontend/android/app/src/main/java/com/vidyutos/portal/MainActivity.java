package com.vidyutos.portal;

import android.Manifest;
import android.content.pm.PackageManager;
import android.webkit.PermissionRequest;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;

public class MainActivity extends BridgeActivity {
    private static class CameraPermissionWebChromeClient extends BridgeWebChromeClient {
        private final MainActivity activity;

        CameraPermissionWebChromeClient(Bridge bridge, MainActivity activity) {
            super(bridge);
            this.activity = activity;
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            boolean requestsVideoCapture = java.util.Arrays.asList(request.getResources())
                    .contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
            if (requestsVideoCapture
                    && ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA)
                    == PackageManager.PERMISSION_GRANTED) {
                request.grant(request.getResources());
                return;
            }
            super.onPermissionRequest(request);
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
