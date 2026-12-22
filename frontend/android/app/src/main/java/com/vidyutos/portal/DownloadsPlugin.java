package com.vidyutos.portal;

import android.Manifest;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.regex.Pattern;

@CapacitorPlugin(
    name = "Downloads",
    permissions = {
        @Permission(alias = "storage", strings = {Manifest.permission.WRITE_EXTERNAL_STORAGE})
    }
)
public class DownloadsPlugin extends Plugin {
    private static final int MAX_PDF_BYTES = 25 * 1024 * 1024;
    private static final Pattern SAFE_FILENAME = Pattern.compile("[^A-Za-z0-9._-]");

    @PluginMethod
    public void savePdfToDownloads(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !hasPermission("storage")) {
            requestPermissionForAlias("storage", call, "saveAfterPermission");
            return;
        }
        writePdf(call);
    }

    @PermissionCallback
    private void saveAfterPermission(PluginCall call) {
        if (!hasPermission("storage")) {
            call.reject("Storage permission is required to save this PDF.");
            return;
        }
        writePdf(call);
    }

    private void writePdf(PluginCall call) {
        String inputName = call.getString("filename");
        String encoded = call.getString("base64");
        if (inputName == null || encoded == null || encoded.isEmpty()) {
            call.reject("A PDF filename and content are required.");
            return;
        }

        String filename = SAFE_FILENAME.matcher(inputName).replaceAll("_");
        if (filename.isEmpty()) filename = "attendance.pdf";
        if (!filename.toLowerCase(java.util.Locale.ROOT).endsWith(".pdf")) filename += ".pdf";

        final byte[] contents;
        try {
            contents = Base64.decode(encoded, Base64.DEFAULT);
        } catch (IllegalArgumentException error) {
            call.reject("The PDF data is invalid.", error);
            return;
        }
        if (contents.length == 0 || contents.length > MAX_PDF_BYTES) {
            call.reject("The PDF must be smaller than 25 MB.");
            return;
        }

        Uri savedUri = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                values.put(MediaStore.Downloads.MIME_TYPE, "application/pdf");
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                savedUri = getContext().getContentResolver().insert(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (savedUri == null) throw new IllegalStateException("Could not create a Downloads entry.");
                try (OutputStream output = getContext().getContentResolver().openOutputStream(savedUri)) {
                    if (output == null) throw new IllegalStateException("Could not open the Downloads entry.");
                    output.write(contents);
                }
                ContentValues published = new ContentValues();
                published.put(MediaStore.Downloads.IS_PENDING, 0);
                if (getContext().getContentResolver().update(savedUri, published, null, null) != 1) {
                    throw new IllegalStateException("Could not publish the Downloads entry.");
                }
            } else {
                File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!downloads.exists() && !downloads.mkdirs()) {
                    throw new IllegalStateException("Could not create the Downloads directory.");
                }
                File outputFile = new File(downloads, filename);
                try (FileOutputStream output = new FileOutputStream(outputFile)) {
                    output.write(contents);
                }
                savedUri = Uri.fromFile(outputFile);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try {
                    Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                    viewIntent.setDataAndType(savedUri, "application/pdf");
                    viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(viewIntent);
                } catch (Exception ignored) {
                    // Opening a PDF viewer is best-effort; saving to Downloads already succeeded.
                }
            }
            JSObject result = new JSObject();
            result.put("uri", savedUri.toString());
            call.resolve(result);
        } catch (Exception error) {
            if (savedUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try {
                    getContext().getContentResolver().delete(savedUri, null, null);
                } catch (Exception cleanupError) {
                    android.util.Log.w("VidyutDownloads", "Could not remove incomplete PDF.", cleanupError);
                }
            }
            call.reject("Could not save the PDF to Downloads.", error);
        }
    }
}
