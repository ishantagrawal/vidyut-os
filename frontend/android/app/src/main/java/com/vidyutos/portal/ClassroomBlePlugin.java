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
    private static final String DEVICE_KEY_ALIAS = "hms-attendance-signing-key-v1";
    private final Handler handler = new Handler(Looper.getMainLooper());

    @PluginMethod
    public void scanClassroomBeacons(PluginCall call) {
        if (!ensurePermissions(call, "startScanAfterPermission")) return;
        scanClassroomBeaconsNow(call);
    }

    @PermissionCallback
    private void startScanAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            call.reject("Bluetooth scan and connect permissions were not granted.");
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
                if (result.getScanRecord() != null) {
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
                if (customFrame == null && ibeaconFrame == null && !hasServiceUuid && svcData == null) {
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
                        String fallbackName = result.getDevice().getName();
                        merged.put("room_id", !beaconCode.isEmpty() ? beaconCode : (fallbackName != null && !fallbackName.isEmpty() ? fallbackName : address));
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
            scanner.startScan(callback);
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
            call.reject("Bluetooth scan and connect permissions were not granted.");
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
            call.reject("Bluetooth scan and connect permissions were not granted.");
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
    public void sendAdminBeaconCommand(PluginCall call) {
        if (!ensurePermissions(call, "adminCommandAfterPermission")) return;
        executeGatt(call, "admin");
    }

    @PluginMethod
    public void syncBeaconClock(PluginCall call) {
        if (!ensurePermissions(call, "syncClockAfterPermission")) return;
        executeGatt(call, "timesync");
    }

    @PermissionCallback
    private void syncClockAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            call.reject("Bluetooth scan and connect permissions were not granted.");
            return;
        }
        executeGatt(call, "timesync");
    }

    @PermissionCallback
    private void endSessionAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            call.reject("Bluetooth scan and connect permissions were not granted.");
            return;
        }
        executeGatt(call, "end");
    }

    @PermissionCallback
    private void adminCommandAfterPermission(PluginCall call) {
        if (!hasPermissions()) {
            call.reject("Bluetooth scan and connect permissions were not granted.");
            return;
        }
        executeGatt(call, "admin");
    }

    private boolean ensurePermissions(PluginCall call, String callback) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || hasPermissions()) return true;
        requestPermissionForAlias("classroomBle", call, callback);
        return false;
    }

    private boolean hasPermissions() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        Context context = getContext();
        return ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN)
                == PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
    }

    private BluetoothLeScanner getScanner(PluginCall call) {
        BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            call.reject("Bluetooth is unavailable or turned off.");
            return null;
        }
        BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) call.reject("BLE scanning is unavailable on this device.");
        return scanner;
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
            try {
                BluetoothLeScanner scanner = getScanner(call);
                if (scanner == null) return;
                String address = call.getString("deviceAddress", "");
                if (address.isEmpty()) throw new IllegalArgumentException("deviceAddress is required.");
                int minimumRssi = call.getInt("minRssi", "checkin".equals(operation) ? -80 : -68);
                Integer scannedRssi = "timesync".equals(operation) ? null : scanForAddress(scanner, address, 3500);
                if (scannedRssi != null && scannedRssi < minimumRssi) {
                    throw new IllegalStateException("Beacon signal is too weak (" + scannedRssi + " dBm). Move closer.");
                }
                BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
                BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
                if (adapter == null) throw new IllegalStateException("Bluetooth adapter is unavailable.");
                BluetoothDevice device = adapter.getRemoteDevice(address);
                GattState state = new GattState(operation);
                gatt = device.connectGatt(getContext(), false, state, BluetoothDevice.TRANSPORT_LE);
                state.gatt = gatt;
                if (!state.connected.await(12, TimeUnit.SECONDS) || !state.connectionReady) {
                    throw new IllegalStateException("Could not connect to classroom beacon.");
                }
                if (!gatt.discoverServices() || !state.servicesReady.await(8, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Classroom BLE service discovery failed.");
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    gatt.requestMtu("admin".equals(operation) || "start".equals(operation) ? 517 : 247);
                    state.mtuReady.await(4, TimeUnit.SECONDS);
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
                } else {
                    performFacultyCommand(call, gatt, state, operation, effectiveRssi);
                }
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "Classroom BLE operation failed." : error.getMessage(), error);
            } finally {
                if (gatt != null) {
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
        byte[] deviceHash = getHardwareKeyHash();
        byte[] session = decodeHexRequired(call.getString("sessionId", ""), 8, "sessionId");
        byte[] nonce = decodeHexRequired(call.getString("rollingNonce", ""), 4, "rollingNonce");
        byte[] roll = call.getString("rollNo", "").trim().getBytes(StandardCharsets.US_ASCII);
        if (roll.length == 0 || roll.length > 16) throw new IllegalArgumentException("rollNo must be 1 to 16 ASCII bytes.");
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
        JSONObject acknowledgement = new JSONObject(
            new String(state.indicationValue, StandardCharsets.UTF_8)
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

    private void writePayloadChunked(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] payload, GattState state) throws Exception {
        final int chunkSize = 180;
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

    private byte[] getHardwareKeyHash() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(DEVICE_KEY_ALIAS)) {
            KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(
                DEVICE_KEY_ALIAS, KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(false)
                .build());
            generator.generateKeyPair();
            store.load(null);
        }
        byte[] publicKey = store.getCertificate(DEVICE_KEY_ALIAS).getPublicKey().getEncoded();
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

    private static class GattState extends BluetoothGattCallback {
        final String operation;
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
        volatile int remoteRssi = -127;
        volatile byte[] indicationValue;
        volatile BluetoothGatt gatt;

        GattState(String operation) { this.operation = operation; }

        @Override
        public void onConnectionStateChange(BluetoothGatt callbackGatt, int status, int newState) {
            connectionReady = status == BluetoothGatt.GATT_SUCCESS && newState == BluetoothProfile.STATE_CONNECTED;
            if (!connectionReady && newState == BluetoothProfile.STATE_DISCONNECTED) {
                connected.countDown();
                servicesReady.countDown();
                indication.countDown();
                dumpComplete.countDown();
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
        public void onMtuChanged(BluetoothGatt callbackGatt, int mtu, int status) { mtuReady.countDown(); }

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
                indicationValue = value.clone();
                indication.countDown();
            } else if (CHECKIN_UUID.equals(uuid)) {
                indicationValue = value.clone();
                indication.countDown();
            } else if (DUMP_UUID.equals(uuid) && dumpEnabled && value.length == 64) {
                synchronized (dump) {
                    dump.write(value, 0, value.length);
                }
                if (dumpExpected >= 0 && dump.size() / 64 >= dumpExpected) dumpComplete.countDown();
            }
        }
    }
}
