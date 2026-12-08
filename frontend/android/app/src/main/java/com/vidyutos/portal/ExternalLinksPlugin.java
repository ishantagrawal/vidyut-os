package com.vidyutos.portal;

import android.content.Intent;
import android.net.Uri;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.regex.Pattern;

@CapacitorPlugin(name = "ExternalLinks")
public class ExternalLinksPlugin extends Plugin {
    private static final Pattern WHATSAPP_PATH = Pattern.compile("^/91[0-9]{10}$");

    @PluginMethod
    public void openWhatsApp(PluginCall call) {
        String link = call.getString("url");
        Uri uri = Uri.parse(link == null ? "" : link);
        if (!"https".equals(uri.getScheme())
                || !"wa.me".equals(uri.getHost())
                || !WHATSAPP_PATH.matcher(uri.getPath() == null ? "" : uri.getPath()).matches()) {
            call.reject("Only valid Indian WhatsApp credential links can be opened.");
            return;
        }

        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            getActivity().startActivity(Intent.createChooser(intent, "Open WhatsApp"));
            JSObject result = new JSObject();
            result.put("opened", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Could not open WhatsApp or a browser for this link.", error);
        }
    }
}
