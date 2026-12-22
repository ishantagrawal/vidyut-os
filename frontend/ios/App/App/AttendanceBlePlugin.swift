import Capacitor
import CoreBluetooth
import CryptoKit
import Foundation
import Security
import UIKit

@objc(AttendanceBlePlugin)
public class AttendanceBlePlugin: CAPPlugin, CAPBridgedPlugin, CBPeripheralManagerDelegate {
    public let identifier = "AttendanceBlePlugin"
    public let jsName = "HardwareAuth"
    public let pluginMethods = [
        CAPPluginMethod(name: "startBleAdvertising", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopBleAdvertising", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "broadcastIosAttendanceProof", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "generateKeyPair", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signPayload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBleKeyAgreementPublicKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installBleHmacKey", returnType: CAPPluginReturnPromise)
    ]

    private static let signingKeyAccount = "com.vidyutos.portal.signing.p256"
    private static let bleAgreementKeyAccount = "com.vidyutos.portal.ble.agreement.p256"
    private static let bleHmacKeyAccount = "com.vidyutos.portal.ble.hmac"
    private static let bleKeyInfo = Data("vidyut-attendance-ble-key-v1".utf8)

    private var peripheralManager: CBPeripheralManager?
    private var pendingStartCall: CAPPluginCall?
    private var pendingServiceUUID: CBUUID?
    private var activeBroadcastCall: CAPPluginCall?
    private var activeBroadcastWorkItem: DispatchWorkItem?
    private var backgroundObserver: NSObjectProtocol?

    override public func load() {
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.stopAdvertisingForBackground()
        }
    }

    deinit {
        if let backgroundObserver {
            NotificationCenter.default.removeObserver(backgroundObserver)
        }
        activeBroadcastWorkItem?.cancel()
        peripheralManager?.stopAdvertising()
    }

    // MARK: - Device Keychain & CryptoKit P-256

    @objc public func generateKeyPair(_ call: CAPPluginCall) {
        do {
            let privateKey = try loadOrCreateSigningKey()
            call.resolve([
                "public_key": privateKey.publicKey.derRepresentation.base64EncodedString()
            ])
        } catch {
            call.reject("Hardware-backed signing key could not be created.", nil, error)
        }
    }

    @objc public func signPayload(_ call: CAPPluginCall) {
        guard let payload = call.getString("payload"), !payload.isEmpty else {
            call.reject("A payload is required.")
            return
        }
        do {
            guard let rawKey = loadKeychainData(account: Self.signingKeyAccount) else {
                call.reject("The hardware signing key is not enrolled.")
                return
            }
            let privateKey = try P256.Signing.PrivateKey(rawRepresentation: rawKey)
            let signature = try privateKey.signature(for: Data(payload.utf8))
            call.resolve([
                "signature": signature.derRepresentation.base64EncodedString()
            ])
        } catch {
            call.reject("The attendance payload could not be signed.", nil, error)
        }
    }

    @objc public func getBleKeyAgreementPublicKey(_ call: CAPPluginCall) {
        do {
            let privateKey = try loadOrCreateBleAgreementKey()
            call.resolve([
                "public_key": privateKey.publicKey.derRepresentation.base64EncodedString()
            ])
        } catch {
            call.reject("A BLE key-agreement key could not be created.", nil, error)
        }
    }

    @objc public func installBleHmacKey(_ call: CAPPluginCall) {
        do {
            guard
                let peerB64 = call.getString("ephemeral_public_key"),
                let peerData = Data(base64Encoded: peerB64),
                let saltB64 = call.getString("salt"),
                let saltData = Data(base64Encoded: saltB64),
                let nonceB64 = call.getString("nonce"),
                let nonceData = Data(base64Encoded: nonceB64),
                let cipherB64 = call.getString("ciphertext"),
                let cipherData = Data(base64Encoded: cipherB64)
            else {
                call.reject("Missing encrypted BLE key fields.")
                return
            }
            guard saltData.count == 16, nonceData.count == 12, cipherData.count == 48 else {
                call.reject("The encrypted BLE key payload has invalid lengths.")
                return
            }
            let privateKey = try loadOrCreateBleAgreementKey()
            let peerPublicKey = try P256.KeyAgreement.PublicKey(derRepresentation: peerData)
            let sharedSecret = try privateKey.sharedSecretFromKeyAgreement(with: peerPublicKey)
            let wrappingKey = sharedSecret.hkdfDerivedSymmetricKey(
                using: SHA256.self,
                salt: saltData,
                sharedInfo: Self.bleKeyInfo,
                outputByteCount: 32
            )
            let nonce = try AES.GCM.Nonce(data: nonceData)
            let ciphertextOnly = cipherData.prefix(cipherData.count - 16)
            let tag = cipherData.suffix(16)
            let sealedBox = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertextOnly, tag: tag)
            var bleKey = try AES.GCM.open(sealedBox, using: wrappingKey, authenticating: Self.bleKeyInfo)
            defer {
                if !bleKey.isEmpty {
                    bleKey.resetBytes(in: 0..<bleKey.count)
                }
            }
            guard bleKey.count == 32 else {
                call.reject("The decrypted BLE device key has an invalid length.")
                return
            }
            try saveKeychainData(bleKey, account: Self.bleHmacKeyAccount)
            call.resolve()
        } catch {
            call.reject("The BLE device key could not be installed in Keychain.", nil, error)
        }
    }

    // MARK: - BLE Advertising

    @objc public func broadcastIosAttendanceProof(_ call: CAPPluginCall) {
        guard let nonceHex = call.getString("sessionNonce"), let nonceBytes = decodeHex(nonceHex, expectedBytes: 4) else {
            call.reject("A 4-byte attendance sessionNonce is required.")
            return
        }
        guard let tokenHex = call.getString("attendanceToken"), let tokenBytes = decodeHex(tokenHex, expectedBytes: 8) else {
            call.reject("An 8-byte attendanceToken is required.")
            return
        }
        let rollValue = call.getInt("rollId") ?? -1
        guard rollValue >= 0 else {
            call.reject("A valid unsigned 32-bit rollId is required.")
            return
        }
        let rollId = UInt32(truncatingIfNeeded: rollValue)
        let jitterMs = max(0, min(10_000, call.getInt("jitterMs") ?? 3_500))
        let durationMs = max(500, min(15_000, call.getInt("durationMs") ?? 5_000))

        var bigEndianRoll = rollId.bigEndian
        var packet = Data([0x56, 0x4F, nonceBytes[0], nonceBytes[1]])
        withUnsafeBytes(of: &bigEndianRoll) { packet.append(contentsOf: $0) }
        packet.append(tokenBytes)
        let serviceUUID = CBUUID(data: packet)
        packet.resetBytes(in: 0..<packet.count)

        let delayMs = jitterMs > 0 ? Int.random(in: 0...jitterMs) : 0

        DispatchQueue.main.async {
            self.cancelActiveBroadcast(reason: "Attendance advertising was replaced by a newer request.")
            self.activeBroadcastCall = call

            var startWorkItem: DispatchWorkItem?
            startWorkItem = DispatchWorkItem { [weak self] in
                guard let self, let workItem = startWorkItem, !workItem.isCancelled else { return }
                self.pendingStartCall = call
                self.pendingServiceUUID = serviceUUID

                if self.peripheralManager == nil {
                    self.peripheralManager = CBPeripheralManager(
                        delegate: self,
                        queue: .main,
                        options: [CBPeripheralManagerOptionShowPowerAlertKey: true]
                    )
                } else if self.peripheralManager?.state == .poweredOn {
                    self.beginAdvertising()
                } else {
                    self.rejectIfBluetoothUnavailable()
                }
            }
            self.activeBroadcastWorkItem = startWorkItem

            if delayMs > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: startWorkItem!)
            } else {
                startWorkItem!.perform()
            }
            // Capture duration for post-start timer inside peripheralManagerDidStartAdvertising
            call.keepAlive = true
            call.setValue(durationMs, forKey: "__vidyutDurationMs")
        }
    }

    @objc public func startBleAdvertising(_ call: CAPPluginCall) {
        guard let value = call.getString("uuid"), let uuid = UUID(uuidString: value) else {
            call.reject("A valid 128-bit attendance service UUID is required.")
            return
        }

        DispatchQueue.main.async {
            self.cancelActiveBroadcast(reason: "Attendance advertising was replaced by a newer request.")
            self.pendingStartCall = call
            self.pendingServiceUUID = CBUUID(string: uuid.uuidString)

            if self.peripheralManager == nil {
                self.peripheralManager = CBPeripheralManager(
                    delegate: self,
                    queue: .main,
                    options: [CBPeripheralManagerOptionShowPowerAlertKey: true]
                )
            } else if self.peripheralManager?.state == .poweredOn {
                self.beginAdvertising()
            } else {
                self.rejectIfBluetoothUnavailable()
            }
        }
    }

    @objc public func stopBleAdvertising(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.cancelActiveBroadcast(reason: "Attendance advertising was stopped.")
            call.resolve(["advertising": false])
        }
    }

    public func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        if peripheral.state == .poweredOn {
            if pendingStartCall != nil {
                beginAdvertising()
            }
        } else {
            rejectIfBluetoothUnavailable()
        }
    }

    public func peripheralManagerDidStartAdvertising(
        _ peripheral: CBPeripheralManager,
        error: Error?
    ) {
        guard let call = pendingStartCall else { return }
        pendingStartCall = nil

        if let error {
            pendingServiceUUID = nil
            if activeBroadcastCall === call {
                activeBroadcastCall = nil
            }
            call.reject("The attendance service UUID could not be advertised.", nil, error)
            return
        }

        if activeBroadcastCall === call {
            let durationMs = max(500, min(15_000, call.getInt("__vidyutDurationMs") ?? 5_000))
            let stopWork = DispatchWorkItem { [weak self] in
                guard let self, self.activeBroadcastCall === call else { return }
                self.peripheralManager?.stopAdvertising()
                self.pendingServiceUUID = nil
                self.activeBroadcastCall = nil
                self.activeBroadcastWorkItem = nil
                call.resolve([
                    "started": true,
                    "completed": true
                ])
            }
            activeBroadcastWorkItem = stopWork
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(durationMs), execute: stopWork)
            return
        }

        call.resolve(["advertising": true])
    }

    private func beginAdvertising() {
        guard let peripheralManager, let serviceUUID = pendingServiceUUID else {
            pendingStartCall?.reject("The attendance service UUID is unavailable.")
            pendingStartCall = nil
            activeBroadcastCall = nil
            return
        }
        guard peripheralManager.state == .poweredOn else {
            rejectIfBluetoothUnavailable()
            return
        }

        peripheralManager.stopAdvertising()
        peripheralManager.startAdvertising([
            CBAdvertisementDataServiceUUIDsKey: [serviceUUID]
        ])
    }

    private func cancelActiveBroadcast(reason: String) {
        activeBroadcastWorkItem?.cancel()
        activeBroadcastWorkItem = nil
        peripheralManager?.stopAdvertising()
        pendingServiceUUID = nil
        if let pending = pendingStartCall {
            pendingStartCall = nil
            if pending === activeBroadcastCall {
                activeBroadcastCall = nil
            }
            pending.reject(reason)
        }
        if let active = activeBroadcastCall {
            activeBroadcastCall = nil
            active.reject(reason)
        }
    }

    private func rejectIfBluetoothUnavailable() {
        guard let call = pendingStartCall, let peripheralManager else { return }
        switch peripheralManager.state {
        case .unauthorized:
            call.reject("Bluetooth permission is denied. Allow Bluetooth access in Settings.")
        case .unsupported:
            call.reject("This iPhone does not support Bluetooth peripheral advertising.")
        case .poweredOff:
            call.reject("Turn on Bluetooth to advertise attendance.")
        case .resetting, .unknown:
            return
        @unknown default:
            call.reject("Bluetooth is unavailable.")
        }
        if peripheralManager.state != .resetting && peripheralManager.state != .unknown {
            pendingStartCall = nil
            pendingServiceUUID = nil
            if activeBroadcastCall === call {
                activeBroadcastCall = nil
            }
        }
    }

    private func stopAdvertisingForBackground() {
        cancelActiveBroadcast(reason: "Attendance advertising requires the app to remain in the foreground.")
    }

    // MARK: - Keychain & Hex Helpers

    private func decodeHex(_ hex: String, expectedBytes: Int) -> Data? {
        let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == expectedBytes * 2 else { return nil }
        var data = Data(capacity: expectedBytes)
        var idx = trimmed.startIndex
        for _ in 0..<expectedBytes {
            let nextIdx = trimmed.index(idx, offsetBy: 2)
            guard let byte = UInt8(trimmed[idx..<nextIdx], radix: 16) else { return nil }
            data.append(byte)
            idx = nextIdx
        }
        return data
    }

    private func loadOrCreateSigningKey() throws -> P256.Signing.PrivateKey {
        if let existing = loadKeychainData(account: Self.signingKeyAccount) {
            return try P256.Signing.PrivateKey(rawRepresentation: existing)
        }
        let created = P256.Signing.PrivateKey()
        try saveKeychainData(created.rawRepresentation, account: Self.signingKeyAccount)
        return created
    }

    private func loadOrCreateBleAgreementKey() throws -> P256.KeyAgreement.PrivateKey {
        if let existing = loadKeychainData(account: Self.bleAgreementKeyAccount) {
            return try P256.KeyAgreement.PrivateKey(rawRepresentation: existing)
        }
        let created = P256.KeyAgreement.PrivateKey()
        try saveKeychainData(created.rawRepresentation, account: Self.bleAgreementKeyAccount)
        return created
    }

    private func loadKeychainData(account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.vidyutos.portal.hardwareauth",
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else { return nil }
        return result as? Data
    }

    private func saveKeychainData(_ data: Data, account: String) throws {
        let deleteQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.vidyutos.portal.hardwareauth",
            kSecAttrAccount as String: account
        ]
        SecItemDelete(deleteQuery as CFDictionary)

        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.vidyutos.portal.hardwareauth",
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data
        ]
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }
}

class AttendanceBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(AttendanceBlePlugin())
    }
}
