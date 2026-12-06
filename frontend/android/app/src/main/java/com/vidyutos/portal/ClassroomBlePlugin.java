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
                byte[] frame = null;
                if (result.getScanRecord() != null) {
                    SparseArray<byte[]> manufacturerData = result.getScanRecord().getManufacturerSpecificData();
                    for (int i = 0; i < manufacturerData.size() && frame == null; i++) {
                        frame = manufacturerData.valueAt(i);
                    }
                }
                JSObject beacon = parseBeacon(frame, result.getDevice().getAddress(), result.getRssi());
                if (beacon != null) {
                    synchronized (beacons) {
                        for (int i = 0; i < beacons.size(); i++) {
                            if (result.getDevice().getAddress().equals(beacons.get(i).optString("deviceAddress"))) {
                                beacons.set(i, beacon);
                                return;
                            }
                        }
                        beacons.add(beacon);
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
                int rssi = scanForAddress(scanner, address, 4000);
                if (rssi < minimumRssi) throw new IllegalStateException("Beacon signal is too weak (" + rssi + " dBm). Move closer.");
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
                    gatt.requestMtu("admin".equals(operation) ? 517 : 247);
                    state.mtuReady.await(4, TimeUnit.SECONDS);
                }

                if ("checkin".equals(operation)) {
                    performCheckIn(call, gatt, state, rssi);
                } else if ("admin".equals(operation)) {
                    performAdminCommand(call, gatt, state, rssi);
                } else {
                    performFacultyCommand(call, gatt, state, operation, rssi);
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

    private void performAdminCommand(PluginCall call, BluetoothGatt gatt, GattState state, int rssi) throws Exception {
        String signedPayload = call.getString("signedPayload", "");
        if (signedPayload.isEmpty() || signedPayload.getBytes(StandardCharsets.UTF_8).length > 500) {
            throw new IllegalArgumentException("A signed beacon admin payload is required.");
        }
        JSONObject command = new JSONObject(signedPayload);
        String operation = command.optString("op", "");
        String nonce = command.optString("nonce", "");
        if (!Arrays.asList("RESET_SESSION", "SET_ROOM_ID", "ROTATE_SECRET").contains(operation)
                || nonce.isEmpty() || command.optString("signature", "").isEmpty()) {
            throw new IllegalArgumentException("The signed beacon admin payload is incomplete.");
        }
        BluetoothGattCharacteristic characteristic = requiredCharacteristic(gatt, ADMIN_UUID);
        enableIndications(gatt, characteristic, state);
        writeCharacteristic(gatt, characteristic, signedPayload.getBytes(StandardCharsets.UTF_8), state);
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
        String ticket = call.getString("facultyTicket", "");
        String[] ticketSignatures = ticket.split(",", -1);
        boolean validTicket = ticketSignatures.length <= 2 && ticketSignatures.length > 0;
        for (String signature : ticketSignatures) {
            validTicket &= signature.matches("(?i)[0-9a-f]{64}");
        }
        if (facultyId.isEmpty() || expiresAt <= System.currentTimeMillis() / 1000L || !validTicket) {
            throw new IllegalArgumentException("A valid faculty identity, expiry, and offline HMAC ticket are required.");
        }
        String command;
        if ("start".equals(operation)) {
            String courseCode = call.getString("courseCode", "");
            command = "START_SESSION|" + facultyId + "|" + courseCode + "|" + sessionId + "|" + expiresAt + "|" + ticket;
        } else {
            command = "END_SESSION|" + facultyId + "|" + sessionId + "|" + expiresAt + "|" + ticket;
            BluetoothGattCharacteristic dump = requiredCharacteristic(gatt, DUMP_UUID);
            enableNotifications(gatt, dump, state);
            state.dumpEnabled = true;
        }
        writeCharacteristic(gatt, control, command.getBytes(StandardCharsets.UTF_8), state);
        if (!state.indication.await(10, TimeUnit.SECONDS) || state.indicationValue == null) {
            throw new IllegalStateException("The beacon did not confirm the faculty command.");
        }
        if ("start".equals(operation)) {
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
        String ack = "ACK_DUMP|" + facultyId + "|" + sessionId + "|" + expiresAt + "|" + ticket;
        state.indication = new CountDownLatch(1);
        state.indicationValue = null;
        writeCharacteristic(gatt, control, ack.getBytes(StandardCharsets.UTF_8), state);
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

    private int scanForAddress(BluetoothLeScanner scanner, String address, long timeoutMs) throws Exception {
        CountDownLatch found = new CountDownLatch(1);
        int[] resultRssi = {-127};
        ScanCallback callback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                if (address.equalsIgnoreCase(result.getDevice().getAddress())) {
                    resultRssi[0] = result.getRssi();
                    found.countDown();
                }
            }
        };
        scanner.startScan(callback);
        try {
            found.await(timeoutMs, TimeUnit.MILLISECONDS);
        } finally {
            scanner.stopScan(callback);
        }
        return resultRssi[0];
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
        volatile CountDownLatch indication = new CountDownLatch(1);
        final CountDownLatch dumpComplete = new CountDownLatch(1);
        final ByteArrayOutputStream dump = new ByteArrayOutputStream();
        volatile CountDownLatch writeReady = new CountDownLatch(0);
        volatile boolean connectionReady;
        volatile boolean servicesDiscovered;
        volatile boolean dumpEnabled;
        volatile int dumpExpected = -1;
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
