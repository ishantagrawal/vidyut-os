package com.vidyutos.portal;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.CacheControl;
import okhttp3.Dns;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.dnsoverhttps.DnsOverHttps;
import okhttp3.internal.http.HttpMethod;

/**
 * Native HTTP bridge backed by OkHttp + Cloudflare DNS-over-HTTPS (1.1.1.1)
 * with IPv4-first address sorting so Indian carrier DNS / broken IPv6 NAT64
 * cannot stall API requests inside Android WebView.
 */
@CapacitorPlugin(name = "VidyutHttp")
public class VidyutHttpPlugin extends Plugin {
    private static final String DOH_URL = "https://1.1.1.1/dns-query";
    private static final int DEFAULT_TIMEOUT_MS = 10000;
    private static final ExecutorService EXECUTOR = Executors.newCachedThreadPool();
    private static volatile OkHttpClient sharedClient;

    private static List<InetAddress> sortIpv4First(List<InetAddress> addresses) {
        List<InetAddress> ipv4 = new ArrayList<>();
        List<InetAddress> ipv6 = new ArrayList<>();
        for (InetAddress address : addresses) {
            if (address instanceof Inet4Address) {
                ipv4.add(address);
            } else {
                ipv6.add(address);
            }
        }
        List<InetAddress> ordered = new ArrayList<>(ipv4.size() + ipv6.size());
        ordered.addAll(ipv4);
        ordered.addAll(ipv6);
        return ordered;
    }

    private static OkHttpClient getSharedClient() {
        OkHttpClient existing = sharedClient;
        if (existing != null) {
            return existing;
        }
        synchronized (VidyutHttpPlugin.class) {
            if (sharedClient != null) {
                return sharedClient;
            }
            OkHttpClient bootstrapClient = new OkHttpClient.Builder()
                    .connectTimeout(4, TimeUnit.SECONDS)
                    .readTimeout(10, TimeUnit.SECONDS)
                    .writeTimeout(10, TimeUnit.SECONDS)
                    .callTimeout(15, TimeUnit.SECONDS)
                    .build();

            Dns customDns;
            try {
                DnsOverHttps dohDns = new DnsOverHttps.Builder()
                        .client(bootstrapClient)
                        .url(HttpUrl.get(DOH_URL))
                        .bootstrapDnsHosts(
                                InetAddress.getByName("1.1.1.1"),
                                InetAddress.getByName("1.0.0.1"),
                                InetAddress.getByName("8.8.8.8")
                        )
                        .build();

                customDns = hostname -> {
                    List<InetAddress> resolved = null;
                    try {
                        resolved = dohDns.lookup(hostname);
                    } catch (UnknownHostException ignored) {
                        // Fall back to system resolver when DoH cannot resolve (e.g. local/captive host).
                    }
                    if (resolved == null || resolved.isEmpty()) {
                        resolved = Dns.SYSTEM.lookup(hostname);
                    }
                    return sortIpv4First(resolved);
                };
            } catch (Exception ignored) {
                customDns = hostname -> sortIpv4First(Dns.SYSTEM.lookup(hostname));
            }

            sharedClient = bootstrapClient.newBuilder()
                    .dns(customDns)
                    .retryOnConnectionFailure(true)
                    .build();
            return sharedClient;
        }
    }

    @PluginMethod
    public void request(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Missing request url.", "INVALID_URL");
            return;
        }

        String method = call.getString("method", "GET").toUpperCase(Locale.ROOT);
        int timeoutMs = Math.max(1000, call.getInt("timeoutMs", DEFAULT_TIMEOUT_MS));
        JSObject headersObj = call.getObject("headers", new JSObject());
        String bodyStr = call.getString("body");
        String bodyEncoding = call.getString("bodyEncoding", "none");

        EXECUTOR.execute(() -> {
            try {
                Request.Builder requestBuilder = new Request.Builder()
                        .url(url)
                        .cacheControl(CacheControl.FORCE_NETWORK);

                String contentTypeHeader = null;
                if (headersObj != null) {
                    Iterator<String> keys = headersObj.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        String value = headersObj.getString(key);
                        if (value != null) {
                            requestBuilder.header(key, value);
                            if ("content-type".equalsIgnoreCase(key)) {
                                contentTypeHeader = value;
                            }
                        }
                    }
                }

                RequestBody requestBody = null;
                if (HttpMethod.permitsRequestBody(method)) {
                    byte[] bodyBytes = new byte[0];
                    if (bodyStr != null) {
                        if ("base64".equalsIgnoreCase(bodyEncoding)) {
                            bodyBytes = Base64.decode(bodyStr, Base64.DEFAULT);
                        } else if (!"none".equalsIgnoreCase(bodyEncoding)) {
                            bodyBytes = bodyStr.getBytes(StandardCharsets.UTF_8);
                        }
                    }
                    MediaType mediaType = contentTypeHeader != null
                            ? MediaType.parse(contentTypeHeader)
                            : null;
                    if (bodyStr != null || HttpMethod.requiresRequestBody(method)) {
                        requestBody = RequestBody.create(bodyBytes, mediaType);
                    }
                }

                requestBuilder.method(method, requestBody);

                OkHttpClient callClient = getSharedClient().newBuilder()
                        .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                        .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                        .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                        .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                        .build();

                try (Response response = callClient.newCall(requestBuilder.build()).execute()) {
                    ResponseBody responseBody = response.body();
                    byte[] bytes = responseBody != null ? responseBody.bytes() : new byte[0];

                    JSObject respHeaders = new JSObject();
                    for (int i = 0; i < response.headers().size(); i++) {
                        String name = response.headers().name(i);
                        String val = response.headers().value(i);
                        String existing = respHeaders.getString(name);
                        respHeaders.put(name, existing == null ? val : existing + ", " + val);
                    }

                    JSObject result = new JSObject();
                    result.put("status", response.code());
                    result.put("statusText", response.message());
                    result.put("url", response.request().url().toString());
                    result.put("headers", respHeaders);
                    result.put("bodyBase64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                    call.resolve(result);
                }
            } catch (InterruptedIOException timeoutError) {
                call.reject("Request timed out.", "TIMEOUT", timeoutError);
            } catch (UnknownHostException dnsError) {
                call.reject("DNS lookup failed.", "DNS_ERROR", dnsError);
            } catch (IOException networkError) {
                call.reject(
                        networkError.getMessage() != null
                                ? networkError.getMessage()
                                : "Network request failed.",
                        "NETWORK_ERROR",
                        networkError
                );
            } catch (Exception unexpectedError) {
                call.reject(
                        unexpectedError.getMessage() != null
                                ? unexpectedError.getMessage()
                                : "Unexpected HTTP bridge error.",
                        "NETWORK_ERROR",
                        unexpectedError
                );
            }
        });
    }
}
