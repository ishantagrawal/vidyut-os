package com.vidyutos.portal;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.os.ParcelUuid;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.SparseArray;

import org.json.JSONException;
import org.json.JSONObject;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.spec.ECGenParameterSpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import javax.crypto.SecretKey;

@CapacitorPlugin(
    name = "ClassroomBle",
    permissions = {
        @Permission(
            alias = "classroomBle",
            strings = {
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT
            }
        ),
        @Permission(
            alias = "classroomBleLegacy",
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION
            }
        )
    }
)
public class ClassroomBlePlugin extends Plugin {
    private static final UUID SERVICE_UUID = UUID.fromString("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
    private static final UUID CTRL_UUID = UUID.fromString("beb5483e-36e1-4688-b7f5-ea07361b26a8");
    private static final UUID CHECKIN_UUID = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e");
    private static final UUID DUMP_UUID = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dcca9e");
    private static final UUID ADMIN_UUID = UUID.fromString("6e400004-b5a3-f393-e0a9-e50e24dcca9e");
    private static final UUID TIME_SYNC_UUID = UUID.fromString("6e400005-b5a3-f393-e0a9-e50e24dcca9e");
    private static final ParcelUuid SERVICE_DATA_564F = ParcelUuid.fromString("0000564f-0000-1000-8000-00805f9b34fb");
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Object sessionMonitorLock = new Object();
    private BluetoothGatt sessionMonitorGatt;
    private String sessionMonitorAddress = "";

    @PluginMethod
    public void scanClassroomBeacons(PluginCall call) {
        if (!ensurePermissions(call, "startScanAfterPermission")) return;
        scanClassroomBeaconsNow(call);
    }

    @PermissionCallback
    private void startScanAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        scanClassroomBeaconsNow(call);
    }

    private void scanClassroomBeaconsNow(PluginCall call) {
        BluetoothLeScanner scanner = getScanner(call);
        if (scanner == null) return;
        int durationMs = Math.max(500, Math.min(30000, call.getInt("durationMs", 5000)));
        List<JSObject> beacons = new ArrayList<>();
        ScanCallback callback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                byte[] customFrame = null;
                byte[] ibeaconFrame = null;
                byte[] svcData = null;
                boolean hasServiceUuid = false;
                String deviceName = null;
                if (result.getScanRecord() != null) {
                    deviceName = result.getScanRecord().getDeviceName();
                    List<ParcelUuid> uuids = result.getScanRecord().getServiceUuids();
                    if (uuids != null) {
                        for (ParcelUuid pu : uuids) {
                            if (SERVICE_UUID.equals(pu.getUuid())) {
                                hasServiceUuid = true;
                                break;
                            }
                        }
                    }
                    svcData = result.getScanRecord().getServiceData(SERVICE_DATA_564F);
                    SparseArray<byte[]> manufacturerData = result.getScanRecord().getManufacturerSpecificData();
                    if (manufacturerData != null) {
                        byte[] vidyutFrame = manufacturerData.get(0xffff);
                        if (isValidVidyutFrame(vidyutFrame)) {
                            customFrame = vidyutFrame;
                        }
                        byte[] appleFrame = manufacturerData.get(0x004c);
                        if (isValidIBeaconFrame(appleFrame)) {
                            ibeaconFrame = appleFrame;
                        }
                        if (customFrame == null) {
                            for (int i = 0; i < manufacturerData.size(); i++) {
                                byte[] candidate = manufacturerData.valueAt(i);
                                if (isValidVidyutFrame(candidate)) {
                                    customFrame = candidate;
                                    break;
                                }
                            }
                        }
                    }
                }
                if (deviceName == null || deviceName.isEmpty()) {
                    deviceName = result.getDevice().getName();
                }
                boolean isRoom101 = isRoom101DeviceName(deviceName);
                if (customFrame == null && ibeaconFrame == null && !hasServiceUuid
                        && svcData == null && !isRoom101) {
                    return;
                }
                String address = result.getDevice().getAddress();
                JSObject parsedCustom = customFrame != null ? parseBeacon(customFrame, address, result.getRssi()) : null;
                String beaconCode = "";
                String ibeaconUuid = "";
                Boolean timeSynced = null;
                if (svcData != null && svcData.length >= 5) {
                    String hexCode = toHex(Arrays.copyOfRange(svcData, 0, 4)).toUpperCase(Locale.ROOT);
                    if (!"00000000".equals(hexCode)) beaconCode = hexCode;
                    timeSynced = (svcData[4] & 0x01) != 0;
                }
                if (ibeaconFrame != null && ibeaconFrame.length >= 23) {
                    ibeaconUuid = formatUuid(Arrays.copyOfRange(ibeaconFrame, 2, 18));
                    if (beaconCode.isEmpty()) {
                        beaconCode = toHex(Arrays.copyOfRange(ibeaconFrame, 2, 6)).toUpperCase(Locale.ROOT);
                    }
                }
                synchronized (beacons) {
                    JSObject existing = null;
                    int existingIdx = -1;
                    for (int i = 0; i < beacons.size(); i++) {
                        if (address.equals(beacons.get(i).optString("deviceAddress"))) {
                            existing = beacons.get(i);
                            existingIdx = i;
                            break;
                        }
                    }
                    JSObject merged = existing != null ? existing : new JSObject();
                    if (parsedCustom != null) {
                        merged.put("deviceAddress", address);
                        merged.put("room_id", parsedCustom.optString("room_id"));
                        merged.put("state", parsedCustom.optString("state"));
                        merged.put("sessionId", parsedCustom.optString("sessionId"));
                        merged.put("rollingNonce", parsedCustom.optString("rollingNonce"));
                        merged.put("checkedInCount", parsedCustom.optInt("checkedInCount", 0));
                    } else if (existing == null) {
                        merged.put("deviceAddress", address);
                        String roomName = normalizeRoomDeviceName(deviceName);
                        merged.put("room_id", !beaconCode.isEmpty() ? beaconCode
                            : (!roomName.isEmpty() ? roomName : address));
                        if (deviceName != null && !deviceName.isEmpty()) {
                            merged.put("deviceName", deviceName);
                        }
                        merged.put("state", "IDLE");
                        merged.put("sessionId", "0000000000000000");
                        merged.put("rollingNonce", "00000000");
                        merged.put("checkedInCount", 0);
                    }
                    int rssi = result.getRssi();
                    if (rssi > -127 && rssi <= 0) {
                        merged.put("rssi", rssi);
                    } else if (!merged.has("rssi")) {
                        merged.put("rssi", JSObject.NULL);
                    }
                    if (!beaconCode.isEmpty()) merged.put("beacon_code", beaconCode);
                    if (!ibeaconUuid.isEmpty()) merged.put("ibeaconUuid", ibeaconUuid);
                    if (timeSynced != null) merged.put("timeSynced", timeSynced);
                    if (existingIdx >= 0) {
                        beacons.set(existingIdx, merged);
                    } else {
                        beacons.add(merged);
                    }
                }
            }

            @Override
            public void onScanFailed(int errorCode) {
                call.reject("Classroom beacon scan failed with code " + errorCode + ".");
            }
        };
        try {
            ScanSettings settings = new ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                .build();
            scanner.startScan(null, settings, callback);
            handler.postDelayed(() -> {
                try {
                    scanner.stopScan(callback);
                } catch (SecurityException error) {
                    call.reject("Bluetooth scan permission was revoked.", error);
                    return;
                }
                JSArray results = new JSArray();
                synchronized (beacons) {
                    for (JSObject beacon : beacons) results.put(beacon);
                }
                JSObject result = new JSObject();
                result.put("beacons", results);
                call.resolve(result);
            }, durationMs);
        } catch (SecurityException error) {
            call.reject("Bluetooth scan permission is required.", error);
        }
    }

    @PluginMethod
    public void startClassroomSession(PluginCall call) {
        if (!ensurePermissions(call, "startSessionAfterPermission")) return;
        executeGatt(call, "start");
    }

    @PermissionCallback
    private void startSessionAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "start");
    }

    @PluginMethod
    public void submitStudentCheckIn(PluginCall call) {
        if (!ensurePermissions(call, "checkInAfterPermission")) return;
        executeGatt(call, "checkin");
    }

    @PermissionCallback
    private void checkInAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "checkin");
    }

    @PluginMethod
    public void endAndDumpClassroomSession(PluginCall call) {
        if (!ensurePermissions(call, "endSessionAfterPermission")) return;
        executeGatt(call, "end");
    }

    @PluginMethod
    public void writeReverseBeaconActivation(PluginCall call) {
        if (!ensurePermissions(call, "reverseActivationAfterPermission")) return;
        executeGatt(call, "reverse_activate");
    }

    @PluginMethod
    public void readReverseBeaconBatch(PluginCall call) {
        if (!ensurePermissions(call, "reverseBatchAfterPermission")) return;
        executeGatt(call, "reverse_dump");
    }

    @PluginMethod
    public void acknowledgeReverseBeaconBatch(PluginCall call) {
        if (!ensurePermissions(call, "reverseAckAfterPermission")) return;
        executeGatt(call, "reverse_ack");
    }

    @PluginMethod
    public void sendAdminBeaconCommand(PluginCall call) {
        if (!ensurePermissions(call, "adminCommandAfterPermission")) return;
        executeGatt(call, "admin");
    }

    @PluginMethod
    public void syncBeaconClock(PluginCall call) {
        if (!ensurePermissions(call, "syncClockAfterPermission")) return;
        executeGatt(call, "timesync");
    }

    @PluginMethod
    public void startBatchReadyListener(PluginCall call) {
        if (!ensurePermissions(call, "startBatchListenerAfterPermission")) return;
        executeGatt(call, "reverse_listen");
    }

    @PluginMethod
    public void stopBatchReadyListener(PluginCall call) {
        closeSessionMonitorGatt();
        JSObject result = new JSObject();
        result.put("stopped", true);
        call.resolve(result);
    }

    @PermissionCallback
    private void startBatchListenerAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "reverse_listen");
    }

    @Override
    protected void handleOnDestroy() {
        closeSessionMonitorGatt();
        super.handleOnDestroy();
    }

    private void closeSessionMonitorGatt() {
        BluetoothGatt toClose;
        synchronized (sessionMonitorLock) {
            toClose = sessionMonitorGatt;
            sessionMonitorGatt = null;
            sessionMonitorAddress = "";
        }
        if (toClose != null) {
            try {
                toClose.disconnect();
                toClose.close();
            } catch (SecurityException ignored) {
                android.util.Log.w("ClassroomBle", "BLE disconnect permission was revoked.");
            }
        }
    }

    private void handOffSessionMonitor(String address, BluetoothGatt gatt) {
        BluetoothGatt previous;
        synchronized (sessionMonitorLock) {
            previous = sessionMonitorGatt;
            sessionMonitorGatt = gatt;
            sessionMonitorAddress = address == null ? "" : address;
        }
        if (previous != null && previous != gatt) {
            try {
                previous.disconnect();
                previous.close();
            } catch (SecurityException ignored) {
                android.util.Log.w("ClassroomBle", "BLE disconnect permission was revoked.");
            }
        }
    }

    private void handleControlEventJson(String deviceAddress, String rawText) {
        if (rawText == null || !rawText.startsWith("{")) return;
        try {
            JSONObject json = new JSONObject(rawText);
            String eventName = json.optString("event", "");
            if ("BATCH_READY".equals(eventName)) {
                JSObject payload = new JSObject();
                payload.put("event", "BATCH_READY");
                payload.put("session_id", json.optString("session_id", ""));
                payload.put("beacons_mask", json.optInt("beacons_mask", 1));
                payload.put("record_count", json.optInt("record_count", 0));
                payload.put("deviceAddress", deviceAddress == null ? "" : deviceAddress);
                notifyListeners("batchReady", payload);
            } else if ("CHAIN_STATUS".equals(eventName)) {
                JSObject payload = new JSObject();
                payload.put("event", "CHAIN_STATUS");
                payload.put("session_id", json.optString("session_id", ""));
                payload.put("beacons_mask", json.optInt("beacons_mask", 1));
                payload.put("deviceAddress", deviceAddress == null ? "" : deviceAddress);
                notifyListeners("chainStatus", payload);
            }
        } catch (JSONException ignored) {
            // Non-event control payload handled by normal indication latch.
        }
    }

    @PermissionCallback
    private void syncClockAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "timesync");
    }

    @PermissionCallback
    private void endSessionAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "end");
    }

    @PermissionCallback
    private void reverseActivationAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "reverse_activate");
    }

    @PermissionCallback
    private void reverseBatchAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "reverse_dump");
    }

    @PermissionCallback
    private void reverseAckAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "reverse_ack");
    }

    @PermissionCallback
    private void adminCommandAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            rejectMissingPermissions(call);
            return;
        }
        executeGatt(call, "admin");
    }

    private boolean ensurePermissions(PluginCall call, String callback) {
        if (hasPermissions()) return true;
        String alias = Build.VERSION.SDK_INT <= Build.VERSION_CODES.R
            ? "classroomBleLegacy"
            : "classroomBle";
        requestPermissionForAlias(alias, call, callback);
        return false;
    }

    private boolean hasPermissions() {
        Context context = getContext();
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.M
                || ContextCompat.checkSelfPermission(
                    context, Manifest.permission.ACCESS_FINE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN)
                == PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void rejectMissingPermissions(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            call.reject("Nearby devices permission was denied. Allow Nearby devices access to scan and connect to room beacons.");
        } else {
            call.reject("Location permission was denied. Android 11 and older require it for BLE scanning.");
        }
    }

    private BluetoothLeScanner getScanner(PluginCall call) {
        BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
        if (adapter == null) {
            call.reject("Bluetooth is unavailable on this device.");
            return null;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off. Turn on Bluetooth in Android Quick Settings and try again.");
            return null;
        }
        BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) call.reject("BLE scanning is unavailable on this device.");
        return scanner;
    }

    private static boolean isRoom101DeviceName(String deviceName) {
        return "Room-101".equalsIgnoreCase(normalizeRoomDeviceName(deviceName));
    }

    private static String normalizeRoomDeviceName(String deviceName) {
        if (deviceName == null) return "";
        String normalized = deviceName.trim();
        if (normalized.regionMatches(true, 0, "Vidyut-", 0, 7)) {
            normalized = normalized.substring(7).trim();
        }
        return normalized;
    }

    private static boolean isValidVidyutFrame(byte[] frame) {
        if (frame == null || frame.length < 15) return false;
        int header = frame[0] & 0xff;
        if ((header >>> 6) != 1) return false;
        int roomLength = header & 0x0f;
        return roomLength <= 12 && frame.length == 15 + roomLength;
    }

    private static boolean isValidIBeaconFrame(byte[] frame) {
        return frame != null && frame.length >= 23 && (frame[0] & 0xff) == 0x02 && (frame[1] & 0xff) == 0x15;
    }

    private static String formatUuid(byte[] bytes) {
        String hex = toHex(bytes);
        return hex.substring(0, 8) + "-" + hex.substring(8, 12) + "-" + hex.substring(12, 16) + "-"
                + hex.substring(16, 20) + "-" + hex.substring(20, 32);
    }

    private JSObject parseBeacon(byte[] frame, String address, int rssi) {
        if (frame == null || frame.length < 15) return null;
        int header = frame[0] & 0xff;
        if ((header >>> 6) != 1) return null;
        int roomLength = header & 0x0f;
        int expectedLength = 15 + roomLength;
        if (roomLength > 12 || frame.length != expectedLength) return null;
        int sessionOffset = 1 + roomLength;
        int nonceOffset = sessionOffset + 8;
        int countOffset = nonceOffset + 4;
        String room = new String(frame, 1, roomLength, StandardCharsets.UTF_8);
        JSObject result = new JSObject();
        result.put("deviceAddress", address);
        result.put("room_id", room);
        result.put("state", (header & 0x20) != 0 ? "ACTIVE" : "IDLE");
        result.put("sessionId", toHex(Arrays.copyOfRange(frame, sessionOffset, nonceOffset)));
        result.put("rollingNonce", toHex(Arrays.copyOfRange(frame, nonceOffset, countOffset)));
        result.put("checkedInCount", ByteBuffer.wrap(frame, countOffset, 2)
            .order(ByteOrder.LITTLE_ENDIAN).getShort() & 0xffff);
        result.put("rssi", rssi);
        return result;
    }

    private void executeGatt(PluginCall call, String operation) {
        new Thread(() -> {
            BluetoothGatt gatt = null;
            boolean keepGattOpen = false;
            try {
                BluetoothLeScanner scanner = getScanner(call);
                if (scanner == null) return;
                String address = call.getString("deviceAddress", "");
                if (address.isEmpty()) throw new IllegalArgumentException("deviceAddress is required.");
                if (operation.startsWith("reverse_")) {
                    closeSessionMonitorGatt();
                }
                int minimumRssi = call.getInt(
                    "minRssi",
                    ("checkin".equals(operation) || operation.startsWith("reverse_")) ? -80 : -68
                );
                Integer scannedRssi = "timesync".equals(operation) || operation.startsWith("reverse_")
                    ? null : scanForAddress(scanner, address, 3500);
                if (scannedRssi != null && scannedRssi < minimumRssi) {
                    throw new IllegalStateException("Beacon signal is too weak (" + scannedRssi + " dBm). Move closer.");
                }
                BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
                BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
                if (adapter == null) throw new IllegalStateException("Bluetooth adapter is unavailable.");
                BluetoothDevice device = adapter.getRemoteDevice(address);
                GattState state = new GattState(operation, value -> {
                    String cleaned = decodeUtf8Trimmed(value);
                    handleControlEventJson(address, cleaned);
                }, () -> {
                    synchronized (sessionMonitorLock) {
                        if (sessionMonitorGatt != null && address.equals(sessionMonitorAddress)) {
                            sessionMonitorGatt = null;
                            sessionMonitorAddress = "";
                        }
                    }
                });
                gatt = device.connectGatt(getContext(), false, state, BluetoothDevice.TRANSPORT_LE);
                state.gatt = gatt;
                if (!state.connected.await(12, TimeUnit.SECONDS) || !state.connectionReady) {
                    throw new IllegalStateException("Could not connect to classroom beacon.");
                }
                if (!gatt.discoverServices() || !state.servicesReady.await(8, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Classroom BLE service discovery failed.");
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    boolean mtuRequested = gatt.requestMtu(
                        "admin".equals(operation) || "start".equals(operation)
                            || operation.startsWith("reverse_") ? 512 : 247
                    );
                    if (mtuRequested) {
                        state.mtuReady.await(4, TimeUnit.SECONDS);
                    }
                }
                int effectiveRssi = scannedRssi != null ? scannedRssi : -127;
                if (scannedRssi == null && !"timesync".equals(operation) && gatt.readRemoteRssi()) {
                    if (state.rssiReady.await(2, TimeUnit.SECONDS) && state.remoteRssi > -127 && state.remoteRssi <= 0) {
                        effectiveRssi = state.remoteRssi;
                        if (effectiveRssi < minimumRssi) {
                            throw new IllegalStateException("Beacon signal is too weak (" + effectiveRssi + " dBm). Move closer.");
                        }
                    }
                }

                if ("timesync".equals(operation)) {
                    performTimeSync(call, gatt, state);
                } else if ("checkin".equals(operation)) {
                    performCheckIn(call, gatt, state, effectiveRssi);
                } else if ("admin".equals(operation)) {
                    performAdminCommand(call, gatt, state, effectiveRssi);
                } else if ("reverse_activate".equals(operation)) {
                    keepGattOpen = performReverseActivation(call, address, gatt, state, effectiveRssi);
                } else if ("reverse_listen".equals(operation)) {
                    keepGattOpen = performReverseListen(call, address, gatt, state);
                } else if ("reverse_dump".equals(operation)) {
                    performReverseBatchDump(call, gatt, state, effectiveRssi);
                } else if ("reverse_ack".equals(operation)) {
                    performReverseBatchAck(call, gatt, state);
                } else {
                    performFacultyCommand(call, gatt, state, operation, effectiveRssi);
                }
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "Classroom BLE operation failed." : error.getMessage(), error);
            } finally {
                if (gatt != null && !keepGattOpen) {
                    try {
                        gatt.disconnect();
                        gatt.close();
                    } catch (SecurityException ignored) {
                        android.util.Log.w("ClassroomBle", "BLE disconnect permission was revoked.");
                    }
                }
            }
        }, "classroom-ble-" + operation).start();
    }

    private void performCheckIn(PluginCall call, BluetoothGatt gatt, GattState state, int rssi) throws Exception {
        BluetoothGattCharacteristic characteristic = requiredCharacteristic(gatt, CHECKIN_UUID);
        enableIndications(gatt, characteristic, state);
        byte[] session = decodeHexRequired(call.getString("sessionId", ""), 8, "sessionId");
        byte[] nonce = decodeHexRequired(call.getString("rollingNonce", ""), 4, "rollingNonce");
        String rollNo = call.getString("rollNo", "").trim();
        byte[] roll = rollNo.getBytes(StandardCharsets.US_ASCII);
        if (roll.length == 0 || roll.length > 16) throw new IllegalArgumentException("rollNo must be 1 to 16 ASCII bytes.");
        byte[] deviceHash = getHardwareKeyHash(rollNo);
        ByteBuffer packet = ByteBuffer.allocate(44).order(ByteOrder.BIG_ENDIAN);
        packet.put(Arrays.copyOf(roll, 16));
        packet.put(deviceHash);
        packet.put(session);
        packet.put(nonce);
        writeCharacteristic(gatt, characteristic, packet.array(), state);
        if (!state.indication.await(8, TimeUnit.SECONDS) || state.indicationValue == null || state.indicationValue.length != 32) {
            throw new IllegalStateException("The beacon did not return a valid 32-byte signed attendance receipt.");
        }
        JSObject result = new JSObject();
        result.put("receipt", Base64.encodeToString(state.indicationValue, Base64.NO_WRAP));
        result.put("device_key_hash", toHex(deviceHash));
        result.put("rssi", rssi);
        call.resolve(result);
    }

    private void performTimeSync(PluginCall call, BluetoothGatt gatt, GattState state) throws Exception {
        long epochSec = call.getLong("epochSec", System.currentTimeMillis() / 1000L);
        byte[] payload = ("{\"epoch_sec\":" + epochSec + "}").getBytes(StandardCharsets.UTF_8);
        android.bluetooth.BluetoothGattService service = gatt.getService(SERVICE_UUID);
        BluetoothGattCharacteristic timeChar = service == null ? null : service.getCharacteristic(TIME_SYNC_UUID);
        if (timeChar != null) {
            writeCharacteristic(gatt, timeChar, payload, state);
        } else {
            BluetoothGattCharacteristic control = requiredCharacteristic(gatt, CTRL_UUID);
            byte[] ctrlPayload = ("{\"cmd\":\"TIME_SYNC\",\"epoch_sec\":" + epochSec + "}\n").getBytes(StandardCharsets.UTF_8);
            writeCharacteristic(gatt, control, ctrlPayload, state);
        }
        JSObject result = new JSObject();
        result.put("ok", true);
        result.put("epoch_sec", epochSec);
        call.resolve(result);
    }

    private void performAdminCommand(PluginCall call, BluetoothGatt gatt, GattState state, int rssi) throws Exception {
        String signedPayload = call.getString("signedPayload", "");
        if (signedPayload.isEmpty() || signedPayload.getBytes(StandardCharsets.UTF_8).length > 2048) {
            throw new IllegalArgumentException("A signed beacon admin payload is required.");
        }
        JSONObject command = new JSONObject(signedPayload);
        if (!command.has("epoch_sec")) {
            command.put("epoch_sec", System.currentTimeMillis() / 1000L);
            signedPayload = command.toString();
        }
        String operation = command.optString("op", "");
        String nonce = command.optString("nonce", "");
        if (!Arrays.asList("RESET_SESSION", "SET_ROOM_ID", "ROTATE_SECRET").contains(operation)
                || nonce.isEmpty() || command.optString("signature", "").isEmpty()) {
            throw new IllegalArgumentException("The signed beacon admin payload is incomplete.");
        }
        BluetoothGattCharacteristic characteristic = requiredCharacteristic(gatt, ADMIN_UUID);
        enableIndications(gatt, characteristic, state);
        writePayloadChunked(gatt, characteristic, (signedPayload + "\n").getBytes(StandardCharsets.UTF_8), state);
        if (!state.indication.await(12, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The beacon did not confirm the admin command.");
        }
        JSONObject acknowledgement = parseEspJsonResponse(
            state.indicationValue,
            "admin command",
            "verify the board is in proximity and provisioned with a valid device secret"
        );
        if (!"OK".equals(acknowledgement.optString("status"))
                || !operation.equals(acknowledgement.optString("op"))
                || !nonce.equals(acknowledgement.optString("nonce"))) {
            throw new IllegalStateException(acknowledgement.optString(
                "error", "The beacon rejected the admin command."
            ));
        }
        JSObject result = new JSObject();
        result.put("confirmed", true);
        result.put("op", operation);
        result.put("room_id", acknowledgement.optString("room_id"));
        result.put("state", acknowledgement.optString("state"));
        result.put("deviceAddress", call.getString("deviceAddress", ""));
        result.put("rssi", rssi);
        call.resolve(result);
    }

    private boolean performReverseActivation(PluginCall call, String address, BluetoothGatt gatt, GattState state, int rssi) throws Exception {
        String activationPayload = call.getString("activationPayload", "");
        if (activationPayload.isEmpty() || activationPayload.getBytes(StandardCharsets.UTF_8).length > 2048) {
            throw new IllegalArgumentException("A signed reverse-beacon activation payload is required.");
        }
        JSONObject rawCommand;
        try {
            rawCommand = new JSONObject(activationPayload);
        } catch (JSONException ex) {
            throw new IllegalArgumentException("The signed room activation JSON is invalid.", ex);
        }
        String sessionId = rawCommand.optString("session_id").trim();
        String beaconId = rawCommand.optString("beacon_id").trim();
        String roomCode = rawCommand.optString("room_code").trim();
        String sessionNonce = rawCommand.optString("session_nonce").trim();
        String bleNonce = rawCommand.optString("ble_nonce").trim();
        String startedAt = rawCommand.optString("started_at").trim();
        String expiresAt = rawCommand.optString("expires_at").trim();
        String roomSig = rawCommand.optString("room_sig").trim();
        if (sessionId.isEmpty()
                || roomCode.isEmpty()
                || sessionNonce.isEmpty()
                || bleNonce.isEmpty()
                || startedAt.isEmpty()
                || expiresAt.isEmpty()
                || roomSig.isEmpty()) {
            throw new IllegalArgumentException("The signed room activation is incomplete.");
        }
        JSONObject command = new JSONObject();
        command.put("cmd", "ACTIVATE_SESSION");
        command.put("session_id", sessionId);
        if (!beaconId.isEmpty()) {
            command.put("beacon_id", beaconId);
        }
        command.put("room_code", roomCode);
        command.put("session_nonce", sessionNonce);
        command.put("ble_nonce", bleNonce);
        command.put("started_at", startedAt);
        command.put("expires_at", expiresAt);
        command.put("room_sig", roomSig);
        command.put("epoch_sec", System.currentTimeMillis() / 1000L);
        BluetoothGattCharacteristic control = requiredCharacteristic(gatt, CTRL_UUID);
        enableIndications(gatt, control, state);
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;
        writePayloadChunked(
            gatt, control,
            (command.toString() + "\n").getBytes(StandardCharsets.UTF_8),
            state
        );
        if (!state.indication.await(10, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The room ESP32 did not confirm the signed activation.");
        }
        JSONObject acknowledgement = parseEspJsonResponse(
            state.indicationValue,
            "activation",
            "verify the board is provisioned with this room's live secret"
        );
        if (!"OK".equals(acknowledgement.optString("status"))
                || !sessionId.equals(acknowledgement.optString("session_id"))) {
            throw new IllegalStateException(acknowledgement.optString(
                "error", "The room ESP32 rejected the signed activation."
            ));
        }
        handOffSessionMonitor(address, gatt);
        JSObject result = new JSObject();
        result.put("confirmed", true);
        result.put("session_id", sessionId);
        result.put("room_code", command.optString("room_code"));
        result.put("beacons_mask", acknowledgement.optInt("beacons_mask", 1));
        result.put("rssi", rssi);
        call.resolve(result);
        return true;
    }

    private boolean performReverseListen(PluginCall call, String address, BluetoothGatt gatt, GattState state) throws Exception {
        BluetoothGattCharacteristic control = requiredCharacteristic(gatt, CTRL_UUID);
        enableIndications(gatt, control, state);
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;
        JSONObject statusCmd = new JSONObject();
        statusCmd.put("cmd", "GET_STATUS");
        writePayloadChunked(
            gatt, control,
            (statusCmd.toString() + "\n").getBytes(StandardCharsets.UTF_8),
            state
        );
        int beaconsMask = 1;
        if (state.indication.await(5, TimeUnit.SECONDS) && state.indicationValue != null) {
            try {
                JSONObject statusResp = parseEspJsonResponse(
                    state.indicationValue,
                    "status",
                    "verify the classroom ESP32 is running"
                );
                beaconsMask = statusResp.optInt("beacons_mask", 1);
            } catch (Exception ignored) {
                // Keep default mask if status response was malformed.
            }
        }
        handOffSessionMonitor(address, gatt);
        JSObject result = new JSObject();
        result.put("listening", true);
        result.put("beacons_mask", beaconsMask);
        call.resolve(result);
        return true;
    }

    private void performReverseBatchDump(PluginCall call, BluetoothGatt gatt, GattState state, int rssi) throws Exception {
        String sessionId = call.getString("sessionId", "");
        String sessionNonce = call.getString("sessionNonce", "");
        boolean stopChain = Boolean.TRUE.equals(call.getBoolean("stopChain", false));
        if (sessionId.isEmpty() || sessionNonce.isEmpty()) {
            throw new IllegalArgumentException("The active session ID and nonce are required.");
        }
        BluetoothGattCharacteristic control = requiredCharacteristic(gatt, CTRL_UUID);
        BluetoothGattCharacteristic dump = requiredCharacteristic(gatt, DUMP_UUID);
        enableIndications(gatt, control, state);
        enableIndications(gatt, dump, state);
        state.dumpEnabled = true;
        state.dump.reset();
        state.dumpExpectedBytes = -1;
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;

        JSONObject command = new JSONObject();
        command.put("cmd", "DUMP_BATCH");
        command.put("session_id", sessionId);
        command.put("session_nonce", sessionNonce);
        if (stopChain) {
            command.put("stop_chain", true);
        }
        writePayloadChunked(
            gatt, control,
            (command.toString() + "\n").getBytes(StandardCharsets.UTF_8),
            state
        );
        if (!state.indication.await(10, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The room ESP32 did not begin the attendance batch transfer.");
        }
        JSONObject header = parseEspJsonResponse(
            state.indicationValue,
            "batch offload start",
            "verify the classroom ESP32 has completed an active session"
        );
        if (!"STREAM".equals(header.optString("status"))) {
            throw new IllegalStateException(header.optString("error", "The room ESP32 rejected the batch request."));
        }
        int expectedBytes = header.optInt("byte_length", -1);
        if (expectedBytes < 2 || expectedBytes > 256000) {
            throw new IllegalStateException("The room ESP32 returned an invalid batch length.");
        }
        state.dumpExpectedBytes = expectedBytes;
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;
        JSONObject continueCommand = new JSONObject();
        continueCommand.put("cmd", "CONTINUE_BATCH");
        writePayloadChunked(
            gatt, control,
            (continueCommand.toString() + "\n").getBytes(StandardCharsets.UTF_8),
            state
        );
        if (!state.indication.await(120, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The room ESP32 batch transfer was incomplete.");
        }
        JSONObject trailer = parseEspJsonResponse(
            state.indicationValue,
            "batch offload trailer",
            "reconnect and retry syncing the classroom batch"
        );
        if (!"DONE".equals(trailer.optString("status"))
                || trailer.optInt("byte_length", -1) != expectedBytes) {
            throw new IllegalStateException("The room ESP32 did not finish the complete batch transfer.");
        }
        byte[] raw;
        synchronized (state.dump) {
            raw = state.dump.toByteArray();
        }
        if (raw.length != expectedBytes) {
            throw new IllegalStateException("The received ESP32 batch length did not match its signed header.");
        }
        String batchJson = decodeUtf8Trimmed(raw);
        JSONObject batch = parseEspJsonResponse(
            raw,
            "attendance batch payload",
            "reconnect and retry syncing the classroom batch"
        );
        if (!header.optString("esp_batch_sig").equalsIgnoreCase(batch.optString("esp_batch_sig"))
                || !sessionNonce.equals(batch.optString("session_nonce"))) {
            throw new IllegalStateException("The received ESP32 batch did not match its signed transfer header.");
        }
        int beaconsMask = batch.has("beacons_mask")
            ? batch.optInt("beacons_mask", 1)
            : header.optInt("beacons_mask", 1);
        JSObject result = new JSObject();
        result.put("batchJson", batchJson);
        result.put("beacons_mask", beaconsMask);
        result.put("rssi", rssi);
        call.resolve(result);
    }

    private void performReverseBatchAck(PluginCall call, BluetoothGatt gatt, GattState state) throws Exception {
        String sessionId = call.getString("sessionId", "");
        String sessionNonce = call.getString("sessionNonce", "");
        String batchAckSig = call.getString("batchAckSig", "");
        if (sessionId.isEmpty() || sessionNonce.isEmpty()
                || !batchAckSig.matches("(?i)[0-9a-f]{64}")) {
            throw new IllegalArgumentException("The room batch acknowledgement is incomplete.");
        }
        BluetoothGattCharacteristic control = requiredCharacteristic(gatt, CTRL_UUID);
        enableIndications(gatt, control, state);
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;
        JSONObject command = new JSONObject();
        command.put("cmd", "ACK_BATCH");
        command.put("session_id", sessionId);
        command.put("session_nonce", sessionNonce);
        command.put("esp_batch_sig", batchAckSig);
        writePayloadChunked(
            gatt, control,
            (command.toString() + "\n").getBytes(StandardCharsets.UTF_8),
            state
        );
        if (!state.indication.await(10, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The room ESP32 did not acknowledge the batch receipt.");
        }
        JSONObject acknowledgement = parseEspJsonResponse(
            state.indicationValue,
            "batch acknowledgement",
            "reconnect and retry syncing the classroom batch"
        );
        if (!"OK".equals(acknowledgement.optString("status"))) {
            throw new IllegalStateException(acknowledgement.optString(
                "error", "The room ESP32 rejected the batch acknowledgement."
            ));
        }
        JSObject result = new JSObject();
        result.put("cleared_count", acknowledgement.optInt("cleared_count", 0));
        call.resolve(result);
    }

    private void performFacultyCommand(PluginCall call, BluetoothGatt gatt, GattState state, String operation, int rssi) throws Exception {
        BluetoothGattCharacteristic control = requiredCharacteristic(gatt, CTRL_UUID);
        enableIndications(gatt, control, state);
        String sessionId = call.getString("sessionId", "").toLowerCase(Locale.ROOT);
        decodeHexRequired(sessionId, 8, "sessionId");
        String facultyId = call.getString("facultyId", "");
        long expiresAt = call.getLong("expiresAt", 0L);
        long nowEpoch = call.getLong("epochSec", System.currentTimeMillis() / 1000L);
        String ticket = call.getString("facultyTicket", "");
        String[] ticketSignatures = ticket.split(",", -1);
        boolean validTicket = ticketSignatures.length <= 2 && ticketSignatures.length > 0;
        for (String signature : ticketSignatures) {
            validTicket &= signature.matches("(?i)[0-9a-f]{64}");
        }
        if (facultyId.isEmpty() || expiresAt <= nowEpoch || !validTicket) {
            throw new IllegalArgumentException("A valid faculty identity, expiry, and offline HMAC ticket are required.");
        }
        String command;
        if ("start".equals(operation)) {
            String courseCode = call.getString("courseCode", "");
            command = "START_SESSION|" + facultyId + "|" + courseCode + "|" + sessionId + "|" + expiresAt + "|" + ticket + "|" + nowEpoch + "\n";
        } else {
            command = "END_SESSION|" + facultyId + "|" + sessionId + "|" + expiresAt + "|" + ticket + "|" + nowEpoch + "\n";
            BluetoothGattCharacteristic dump = requiredCharacteristic(gatt, DUMP_UUID);
            enableNotifications(gatt, dump, state);
            state.dumpEnabled = true;
        }
        writePayloadChunked(gatt, control, command.getBytes(StandardCharsets.UTF_8), state);
        if (!state.indication.await(10, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The beacon did not confirm the faculty command.");
        }
        if ("start".equals(operation)) {
            String ackText = new String(state.indicationValue, StandardCharsets.UTF_8).trim();
            if (!"OK".equals(ackText)) {
                throw new IllegalStateException("The beacon rejected the attendance start command (" + ackText + ").");
            }
            JSObject result = new JSObject();
            result.put("confirmed", true);
            result.put("rssi", rssi);
            call.resolve(result);
            return;
        }

        if (!state.dumpComplete.await(30, TimeUnit.SECONDS)) {
            throw new IllegalStateException("The attendance dump was incomplete; beacon storage was not acknowledged.");
        }
        byte[] raw = state.dump.toByteArray();
        if (raw.length % 64 != 0) throw new IllegalStateException("The beacon returned a corrupt attendance dump.");
        if (state.dumpExpected >= 0 && raw.length / 64 != state.dumpExpected) {
            throw new IllegalStateException("The attendance dump count does not match the beacon's indication.");
        }
        JSArray records = new JSArray();
        ByteArrayOutputStream normalized = new ByteArrayOutputStream();
        for (int offset = 0; offset < raw.length; offset += 64) {
            byte[] record = Arrays.copyOfRange(raw, offset, offset + 64);
            if (!Arrays.equals(Arrays.copyOfRange(record, 32, 40), decodeHexRequired(sessionId, 8, "sessionId"))) {
                throw new IllegalStateException("The attendance dump contains a mismatched session identifier.");
            }
            records.put(decodeRecord(record));
            normalized.write(record, 0, record.length);
        }
        String ack = "ACK_DUMP|" + facultyId + "|" + sessionId + "|" + expiresAt + "|" + ticket + "|" + nowEpoch + "\n";
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;
        writePayloadChunked(gatt, control, ack.getBytes(StandardCharsets.UTF_8), state);
        if (!state.indication.await(8, TimeUnit.SECONDS)) {
            throw new IllegalStateException("The beacon did not acknowledge the dump; its stored records were retained.");
        }
        JSObject result = new JSObject();
        result.put("sessionId", sessionId);
        result.put("count", records.length());
        result.put("records", records);
        result.put("rawPayload", toHex(normalized.toByteArray()));
        result.put("rssi", rssi);
        call.resolve(result);
    }

    private JSObject decodeRecord(byte[] record) throws Exception {
        byte[] roll = Arrays.copyOfRange(record, 0, 16);
        int length = 0;
        while (length < roll.length && roll[length] != 0) length++;
        JSObject result = new JSObject();
        result.put("roll_no", new String(roll, 0, length, StandardCharsets.US_ASCII));
        result.put("device_key_hash", toHex(Arrays.copyOfRange(record, 16, 32)));
        result.put("session_id", toHex(Arrays.copyOfRange(record, 32, 40)));
        result.put("rolling_nonce", toHex(Arrays.copyOfRange(record, 40, 44)));
        result.put("offset_sec", ByteBuffer.wrap(record, 44, 2).order(ByteOrder.LITTLE_ENDIAN).getShort() & 0xffff);
        result.put("rssi", (int) record[46]);
        result.put("flags", record[47] & 0xff);
        result.put("beacon_sig", toHex(Arrays.copyOfRange(record, 48, 64)));
        result.put("record_payload", toHex(Arrays.copyOfRange(record, 0, 48)));
        return result;
    }

    private Integer scanForAddress(BluetoothLeScanner scanner, String address, long timeoutMs) throws Exception {
        CountDownLatch found = new CountDownLatch(1);
        int[] resultRssi = {-127};
        boolean[] seen = {false};
        ScanCallback callback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                if (address.equalsIgnoreCase(result.getDevice().getAddress())) {
                    int rssi = result.getRssi();
                    if (rssi > -127 && rssi <= 0) {
                        resultRssi[0] = rssi;
                        seen[0] = true;
                        found.countDown();
                    }
                }
            }
        };
        scanner.startScan(callback);
        try {
            found.await(timeoutMs, TimeUnit.MILLISECONDS);
        } finally {
            scanner.stopScan(callback);
        }
        return seen[0] ? resultRssi[0] : null;
    }

    private String decodeUtf8Trimmed(byte[] bytes) {
        if (bytes == null || bytes.length == 0) {
            return "";
        }
        return new String(bytes, StandardCharsets.UTF_8).replace("\u0000", "").trim();
    }

    private JSONObject parseEspJsonResponse(byte[] bytes, String contextLabel, String hint) {
        String cleaned = decodeUtf8Trimmed(bytes);
        if (cleaned.isEmpty()) {
            throw new IllegalStateException("ESP32 returned an empty " + contextLabel + " response: " + hint);
        }
        if (cleaned.toUpperCase(Locale.US).startsWith("ERR") || !cleaned.startsWith("{")) {
            throw new IllegalStateException("ESP32 rejected " + contextLabel + " (" + cleaned + "): " + hint);
        }
        try {
            return new JSONObject(cleaned);
        } catch (JSONException ex) {
            String preview = cleaned.length() > 160 ? cleaned.substring(0, 160) + "..." : cleaned;
            throw new IllegalStateException(
                "ESP32 returned malformed JSON during " + contextLabel + " (" + preview + "): " + ex.getMessage(),
                ex
            );
        }
    }

    private void writePayloadChunked(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] payload, GattState state) throws Exception {
        int mtu = state != null ? state.negotiatedMtu : 23;
        final int chunkSize = Math.max(20, Math.min(480, mtu - 3));
        if (payload.length <= chunkSize) {
            writeCharacteristic(gatt, characteristic, payload, state);
            return;
        }
        for (int offset = 0; offset < payload.length; offset += chunkSize) {
            byte[] slice = Arrays.copyOfRange(payload, offset, Math.min(payload.length, offset + chunkSize));
            writeCharacteristic(gatt, characteristic, slice, state);
        }
    }

    private BluetoothGattCharacteristic requiredCharacteristic(BluetoothGatt gatt, UUID uuid) {
        android.bluetooth.BluetoothGattService service = gatt.getService(SERVICE_UUID);
        BluetoothGattCharacteristic characteristic = service == null ? null : service.getCharacteristic(uuid);
        if (characteristic == null) throw new IllegalStateException("A required classroom BLE characteristic is missing.");
        return characteristic;
    }

    private void enableIndications(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, GattState state) throws Exception {
        enableCccd(gatt, characteristic, state, BluetoothGattDescriptor.ENABLE_INDICATION_VALUE);
    }

    private void enableNotifications(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, GattState state) throws Exception {
        enableCccd(gatt, characteristic, state, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
    }

    private void enableCccd(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, GattState state, byte[] value) throws Exception {
        BluetoothGattDescriptor descriptor = characteristic.getDescriptor(CCCD_UUID);
        if (descriptor == null || !gatt.setCharacteristicNotification(characteristic, true)) {
            throw new IllegalStateException("Could not subscribe to the classroom BLE characteristic.");
        }
        state.writeReady = new CountDownLatch(1);
        if (Build.VERSION.SDK_INT >= 33) {
            if (gatt.writeDescriptor(descriptor, value) != BluetoothGatt.GATT_SUCCESS) {
                throw new IllegalStateException("Could not configure classroom BLE indications.");
            }
        } else {
            descriptor.setValue(value);
            if (!gatt.writeDescriptor(descriptor)) throw new IllegalStateException("Could not configure classroom BLE indications.");
        }
        if (!state.writeReady.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out configuring BLE indications.");
    }

    private void writeCharacteristic(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value, GattState state) throws Exception {
        state.writeReady = new CountDownLatch(1);
        if (Build.VERSION.SDK_INT >= 33) {
            int status = gatt.writeCharacteristic(characteristic, value, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
            if (status != BluetoothGatt.GATT_SUCCESS) throw new IllegalStateException("Could not write classroom BLE data.");
        } else {
            characteristic.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
            characteristic.setValue(value);
            if (!gatt.writeCharacteristic(characteristic)) throw new IllegalStateException("Could not write classroom BLE data.");
        }
        if (!state.writeReady.await(8, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out writing classroom BLE data.");
    }

    private byte[] getHardwareKeyHash(String rollNo) throws Exception {
        String normalizedRoll = rollNo.trim().toUpperCase(Locale.ROOT);
        if (!normalizedRoll.matches("[A-Z0-9_-]{1,16}")) {
            throw new IllegalArgumentException("rollNo must contain only ASCII letters, digits, underscores, or hyphens.");
        }
        String alias = "vidyut-checkin-" + normalizedRoll;
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(alias)) {
            KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(
                alias, KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(false)
                .build());
            generator.generateKeyPair();
            store.load(null);
        }
        byte[] publicKey = store.getCertificate(alias).getPublicKey().getEncoded();
        return Arrays.copyOf(MessageDigest.getInstance("SHA-256").digest(publicKey), 16);
    }

    private static byte[] decodeHexRequired(String value, int expectedBytes, String label) {
        if (value == null || !value.matches("(?i)[0-9a-f]{" + (expectedBytes * 2) + "}")) {
            throw new IllegalArgumentException(label + " must be " + expectedBytes + " bytes of hexadecimal data.");
        }
        byte[] result = new byte[expectedBytes];
        for (int i = 0; i < expectedBytes; i++) result[i] = (byte) Integer.parseInt(value.substring(i * 2, i * 2 + 2), 16);
        return result;
    }

    private static String toHex(byte[] value) {
        StringBuilder result = new StringBuilder(value.length * 2);
        for (byte item : value) result.append(String.format(Locale.ROOT, "%02x", item & 0xff));
        return result.toString();
    }

    private interface ControlEventConsumer {
        void onControlEvent(byte[] value);
    }

    private static class GattState extends BluetoothGattCallback {
        final String operation;
        final ControlEventConsumer controlEventConsumer;
        final Runnable onDisconnectCallback;
        final CountDownLatch connected = new CountDownLatch(1);
        final CountDownLatch servicesReady = new CountDownLatch(1);
        final CountDownLatch mtuReady = new CountDownLatch(1);
        final CountDownLatch rssiReady = new CountDownLatch(1);
        volatile CountDownLatch indication = new CountDownLatch(1);
        final CountDownLatch dumpComplete = new CountDownLatch(1);
        final ByteArrayOutputStream dump = new ByteArrayOutputStream();
        volatile CountDownLatch writeReady = new CountDownLatch(0);
        volatile boolean connectionReady;
        volatile boolean servicesDiscovered;
        volatile boolean dumpEnabled;
        volatile int dumpExpected = -1;
        volatile int dumpExpectedBytes = -1;
        volatile int remoteRssi = -127;
        volatile byte[] indicationValue;
        volatile BluetoothGatt gatt;
        volatile int negotiatedMtu = 23;

        GattState(String operation) {
            this(operation, null, null);
        }

        GattState(String operation, ControlEventConsumer controlEventConsumer, Runnable onDisconnectCallback) {
            this.operation = operation;
            this.controlEventConsumer = controlEventConsumer;
            this.onDisconnectCallback = onDisconnectCallback;
        }

        @Override
        public void onConnectionStateChange(BluetoothGatt callbackGatt, int status, int newState) {
            connectionReady = status == BluetoothGatt.GATT_SUCCESS && newState == BluetoothProfile.STATE_CONNECTED;
            if (!connectionReady && newState == BluetoothProfile.STATE_DISCONNECTED) {
                connected.countDown();
                servicesReady.countDown();
                mtuReady.countDown();
                rssiReady.countDown();
                writeReady.countDown();
                indication.countDown();
                dumpComplete.countDown();
                if (onDisconnectCallback != null) {
                    onDisconnectCallback.run();
                }
            } else if (connectionReady) {
                connected.countDown();
            }
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt callbackGatt, int status) {
            servicesDiscovered = status == BluetoothGatt.GATT_SUCCESS;
            servicesReady.countDown();
        }

        @Override
        public void onMtuChanged(BluetoothGatt callbackGatt, int mtu, int status) {
            if (status == BluetoothGatt.GATT_SUCCESS && mtu >= 23) {
                negotiatedMtu = mtu;
            }
            mtuReady.countDown();
        }

        @Override
        public void onReadRemoteRssi(BluetoothGatt callbackGatt, int rssi, int status) {
            if (status == BluetoothGatt.GATT_SUCCESS) {
                remoteRssi = rssi;
            }
            rssiReady.countDown();
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt callbackGatt, BluetoothGattDescriptor descriptor, int status) {
            writeReady.countDown();
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt callbackGatt, BluetoothGattCharacteristic characteristic, int status) {
            writeReady.countDown();
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt callbackGatt, BluetoothGattCharacteristic characteristic) {
            acceptValue(characteristic.getUuid(), characteristic.getValue());
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt callbackGatt, BluetoothGattCharacteristic characteristic, byte[] value) {
            acceptValue(characteristic.getUuid(), value);
        }

        private void acceptValue(UUID uuid, byte[] value) {
            if (CTRL_UUID.equals(uuid) || ADMIN_UUID.equals(uuid)) {
                if ("end".equals(operation) && value.length == 2 && dumpExpected < 0) {
                    dumpExpected = (value[0] & 0xff) | ((value[1] & 0xff) << 8);
                    if (dumpExpected == 0) dumpComplete.countDown();
                    synchronized (dump) {
                        if (dump.size() / 64 >= dumpExpected) dumpComplete.countDown();
                    }
                }
                if (CTRL_UUID.equals(uuid) && value != null && value.length > 0) {
                    String text = new String(value, StandardCharsets.UTF_8).replace("\u0000", "").trim();
                    if (text.startsWith("{") && text.contains("\"event\"")) {
                        if (controlEventConsumer != null) {
                            controlEventConsumer.onControlEvent(value.clone());
                        }
                        return;
                    }
                }
                indicationValue = value.clone();
                indication.countDown();
            } else if (CHECKIN_UUID.equals(uuid)) {
                indicationValue = value.clone();
                indication.countDown();
            } else if (DUMP_UUID.equals(uuid) && dumpEnabled
                    && ("reverse_dump".equals(operation) || value.length == 64)) {
                synchronized (dump) {
                    dump.write(value, 0, value.length);
                }
                if ("end".equals(operation) && dumpExpected >= 0 && dump.size() / 64 >= dumpExpected) {
                    dumpComplete.countDown();
                }
            }
        }
    }
}
