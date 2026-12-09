const FLASH_LAYOUT = [
  { key: 'bootloader', address: 0x1000 },
  { key: 'partitions', address: 0x8000 },
  { key: 'boot_app0', address: 0xe000 },
  { key: 'firmware', address: 0x10000 },
];

const SERIAL_BAUD_RATE = 115200;
const SERIAL_WRITE_CHUNK_BYTES = 64;
const SERIAL_CHUNK_PAUSE_MS = 10;
const SERIAL_BOOT_QUIET_MS = 100;
const SERIAL_BOOT_MAX_DRAIN_MS = 350;
const imageAddresses = new WeakMap();

function parseManifestAddresses(manifest) {
  const parsed = {};
  for (const { key } of FLASH_LAYOUT) {
    const rawAddress = manifest?.files?.[`${key}.bin`]?.address;
    if (typeof rawAddress === 'number' && Number.isFinite(rawAddress)) {
      parsed[key] = rawAddress;
    } else if (typeof rawAddress === 'string' && rawAddress.trim()) {
      const value = Number.parseInt(rawAddress.trim(), 0);
      if (Number.isFinite(value)) parsed[key] = value;
    }
  }
  return parsed;
}

async function validateImage(filename, data, manifest) {
  const metadata = manifest?.files?.[filename];
  if (!metadata || !/^[a-f0-9]{64}$/i.test(metadata.sha256 || '')) {
    throw new Error(`The firmware manifest does not contain a valid SHA-256 for ${filename}.`);
  }
  if (Number.isFinite(metadata.size_bytes) && metadata.size_bytes !== data.length) {
    throw new Error(`${filename} does not match the size recorded in the firmware manifest.`);
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const actualHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actualHash !== metadata.sha256.toLowerCase()) {
    throw new Error(`${filename} failed the firmware manifest SHA-256 check.`);
  }
}

function assertSerialSupport() {
  if (!navigator.serial) {
    throw new Error('Web Serial is unavailable. Use Chrome or Edge over HTTPS, or connect an Android device for BLE management.');
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

async function openSerialPort(port) {
  await port.open({ baudRate: SERIAL_BAUD_RATE });
  try {
    // Clear any latched ESP32-S3 USB-Serial/JTAG download flag and release EN/GPIO0.
    await port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await delay(100);
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch {
    // Some USB-CDC or virtual serial drivers do not support modem control signals.
  }
}

async function writeChunkedSerialBytes(writer, bytes) {
  for (let offset = 0; offset < bytes.length; offset += SERIAL_WRITE_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + SERIAL_WRITE_CHUNK_BYTES));
    await writer.write(chunk);
    if (offset + SERIAL_WRITE_CHUNK_BYTES < bytes.length) {
      await delay(SERIAL_CHUNK_PAUSE_MS);
    }
  }
}

async function sendSerialJson(port, command, {
  retryIntervalMs = 0,
  timeoutMs = 8000,
  downloadTimeoutMs = 12000,
  drainBootNoise = true,
  onLog = () => {},
} = {}) {
  if (!port.readable || !port.writable) throw new Error('The USB serial port is not open.');
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const payload = `${JSON.stringify(command)}\n`;
  const rawLines = [];
  let pending = '';
  let timer;
  let retryTimer;
  let settled = false;
  let writing = false;
  let acceptingResponses = false;
  let lastRxAt = 0;
  let downloadModeDetected = false;
  let response;
  let requestError;
  let resolveResponse;
  let rejectResponse;

  const responsePromise = new Promise((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });

  const recordRawLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    rawLines.push(trimmed);
    if (rawLines.length > 40) rawLines.shift();
  };

  const writeCommand = async (prefix = '') => {
    if (settled || writing) return;
    writing = true;
    try {
      const encoded = encoder.encode(`${prefix}${payload}`);
      await writeChunkedSerialBytes(writer, encoded);
    } finally {
      writing = false;
    }
  };

  const readerLoop = (async () => {
    try {
      while (!settled) {
        const { value, done } = await reader.read();
        if (done) {
          if (!settled && acceptingResponses) {
            rejectResponse(new Error('The ESP32 disconnected before responding.'));
          }
          break;
        }
        lastRxAt = Date.now();
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() || '';
        if (pending.length > 4096) {
          if (!acceptingResponses) {
            pending = '';
            continue;
          }
          rejectResponse(new Error('The ESP32 returned an oversized serial response.'));
          break;
        }
        for (const line of lines) {
          recordRawLine(line);
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (!downloadModeDetected && trimmed.toLowerCase().includes('waiting for download')) {
            downloadModeDetected = true;
            onLog('ESP32-S3 is still in bootloader mode — press the RST button once on the board...');
          }
          if (!acceptingResponses) continue;
          if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
            // Ignore non-JSON ESP-IDF boot or diagnostic log lines while waiting for JSON.
            continue;
          }
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (parsed.status === 'ERROR') {
            if (retryIntervalMs > 0 && parsed.error === 'Invalid JSON command.') {
              continue;
            }
            rejectResponse(new Error(parsed.error || 'The ESP32 rejected the serial command.'));
            return;
          }
          if (parsed.status === 'OK') {
            resolveResponse(parsed);
            return;
          }
        }
      }
    } catch (readError) {
      if (!settled && acceptingResponses) {
        rejectResponse(readError);
      }
    }
  })();

  try {
    if (drainBootNoise) {
      const drainStartedAt = Date.now();
      while (Date.now() - drainStartedAt < SERIAL_BOOT_MAX_DRAIN_MS) {
        await delay(SERIAL_BOOT_QUIET_MS);
        if (!lastRxAt || Date.now() - lastRxAt >= SERIAL_BOOT_QUIET_MS) {
          break;
        }
      }
      if (pending && !pending.trimStart().startsWith('{')) {
        recordRawLine(pending);
        pending = '';
      }
    }

    acceptingResponses = true;
    await writeCommand(retryIntervalMs > 0 ? '\n' : '');
    if (retryIntervalMs > 0) {
      retryTimer = window.setInterval(() => {
        writeCommand().catch(() => {});
      }, retryIntervalMs);
    }

    const timeoutPromise = new Promise((_, reject) => {
      const startedAt = Date.now();
      const scheduleTimeout = (waitMs) => {
        timer = window.setTimeout(() => {
          if (downloadModeDetected) {
            const elapsed = Date.now() - startedAt;
            if (elapsed < downloadTimeoutMs) {
              scheduleTimeout(downloadTimeoutMs - elapsed);
              return;
            }
          }
          if (pending.trim()) recordRawLine(pending);
          if (rawLines.length) {
            onLog('ESP32 serial output before timeout:');
            for (const rawLine of rawLines) {
              onLog(rawLine);
            }
          } else {
            onLog('No serial output was received from the ESP32 before timeout.');
          }
          reject(new Error('Timed out waiting for an ESP32 serial response.'));
        }, waitMs);
      };
      scheduleTimeout(timeoutMs);
    });

    response = await Promise.race([responsePromise, timeoutPromise]);
  } catch (error) {
    requestError = error;
  }
  settled = true;
  if (timer) window.clearTimeout(timer);
  if (retryTimer) window.clearInterval(retryTimer);
  let cleanupError;
  try {
    await reader.cancel();
  } catch (error) {
    if (error?.name !== 'InvalidStateError') cleanupError = error;
  }
  await Promise.race([readerLoop.catch(() => {}), delay(50)]);
  reader.releaseLock();
  writer.releaseLock();
  if (requestError) throw requestError;
  if (cleanupError) throw new Error(`Could not release the ESP32 serial reader: ${cleanupError.message}`);
  return response;
}

function verifySerialConfigResponse(result) {
  if (!result || result.status !== 'OK' || result.ok === false) {
    throw new Error(result?.error || 'The ESP32 did not confirm provisioning ("ok": true).');
  }
  return result;
}

function buildCombinedConfigureCommand(configuration) {
  const tenantHmacKey = configuration.tenant_hmac_key || configuration.secret || '';
  return {
    cmd: 'configure',
    room_id: configuration.room_id,
    mode: configuration.mode || 'classroom',
    tenant_hmac_key: tenantHmacKey,
    secret: tenantHmacKey,
    previous_secret: configuration.previous_secret || configuration.previous_tenant_hmac_key || '',
    ...(configuration.beacon_id ? { beacon_id: configuration.beacon_id } : {}),
    ...(configuration.beacon_code ? { beacon_code: configuration.beacon_code } : {}),
    ...(configuration.signing_secret ? { signing_secret: configuration.signing_secret } : {}),
    ...(Number.isFinite(Number(configuration.epoch_sec)) && Number(configuration.epoch_sec) >= 1700000000
      ? { epoch_sec: Math.floor(Number(configuration.epoch_sec)) }
      : { epoch_sec: Math.floor(Date.now() / 1000) }),
  };
}

export async function quickManageEsp32(command) {
  assertSerialSupport();
  const port = await navigator.serial.requestPort();
  try {
    await openSerialPort(port);
    await delay(1500);
    return await sendSerialJson(port, command, {
      retryIntervalMs: 800,
      timeoutMs: 8000,
    });
  } finally {
    if (port.readable || port.writable) await port.close();
  }
}

export async function provisionEsp32OverUsb({ getConfiguration, onLog = () => {} }) {
  assertSerialSupport();
  const port = await navigator.serial.requestPort();
  try {
    await openSerialPort(port);
    await delay(1500);
    onLog('Reading hardware MAC address from connected ESP32…');
    const info = await sendSerialJson(port, { cmd: 'GET_INFO' }, {
      retryIntervalMs: 800,
      timeoutMs: 8000,
      onLog,
    });
    const configuration = await getConfiguration(info);
    onLog('Writing combined room, beacon code, signing key, tenant HMAC key, and epoch_sec…');
    const result = await sendSerialJson(port, buildCombinedConfigureCommand(configuration), {
      retryIntervalMs: 1500,
      timeoutMs: 8000,
      onLog,
    });
    return verifySerialConfigResponse(result);
  } finally {
    if (port.readable || port.writable) await port.close();
  }
}

export async function flashAndConfigureEsp32({
  images,
  configuration,
  onProgress = () => {},
  onLog = () => {},
}) {
  assertSerialSupport();
  const manifestAddresses = imageAddresses.get(images);
  const files = FLASH_LAYOUT.map(({ key, address }) => {
    const data = images?.[key];
    if (!(data instanceof Uint8Array) || data.length === 0) {
      throw new Error(`Missing or invalid firmware image: ${key}.bin`);
    }
    return {
      key,
      address: Number.isFinite(manifestAddresses?.[key]) ? manifestAddresses[key] : address,
      data,
    };
  });
  const totalBytes = files.reduce((total, file) => total + file.data.length, 0);
  const port = await navigator.serial.requestPort();
  let transport;
  let loader;
  try {
    onLog('Connecting to ESP32 ROM bootloader…');
    const { ESPLoader, Transport } = await import('esptool-js');
    transport = new Transport(port);
    loader = new ESPLoader({
      transport,
      baudrate: 460800,
      debugLogging: false,
      terminal: {
        clean: () => {},
        write: (text) => onLog(String(text)),
        writeLine: (text) => onLog(String(text)),
      },
    });
    const chip = await loader.main();
    onLog(`Connected to ${chip}. Erasing and flashing firmware…`);
    let completedBytes = 0;
    await loader.writeFlash({
      fileArray: files.map(({ data, address }) => ({ data, address })),
      flashMode: 'dio',
      flashFreq: '40m',
      flashSize: 'detect',
      eraseAll: true,
      compress: true,
      reportProgress: (fileIndex, written) => {
        const precedingBytes = files
          .slice(0, fileIndex)
          .reduce((total, file) => total + file.data.length, 0);
        completedBytes = Math.max(completedBytes, precedingBytes + written);
        onProgress(Math.min(100, Math.round((completedBytes / totalBytes) * 100)));
      },
    });
    await loader.after();
    try {
      await transport.disconnect();
    } catch (disconnectError) {
      onLog(`Serial loader disconnected: ${disconnectError.message}`);
    }
    if (port.readable || port.writable) await port.close();
    await delay(300);
    await openSerialPort(port);
    onLog('Waiting 2s for ESP32 LittleFS and BLE startup…');
    await delay(2000);
    let resolvedConfiguration = configuration;
    if (typeof configuration === 'function') {
      onLog('Reading hardware MAC address from flashed ESP32…');
      const info = await sendSerialJson(port, { cmd: 'GET_INFO' }, {
        retryIntervalMs: 800,
        timeoutMs: 8000,
        onLog,
      });
      resolvedConfiguration = await configuration(info);
    }
    onLog('Firmware flashed. Applying combined room, beacon credentials, tenant HMAC key, and clock sync…');
    const result = await sendSerialJson(port, buildCombinedConfigureCommand(resolvedConfiguration), {
      retryIntervalMs: 1500,
      timeoutMs: 8000,
      onLog,
    });
    verifySerialConfigResponse(result);
    onProgress(100);
    onLog(`Provisioned ${result.room_id} (${result.mode}), beacon code ${result.beacon_code || 'pending'}, firmware ${result.firmware_version}.`);
    return result;
  } finally {
    try {
      await transport?.disconnect();
    } catch {
      // The loader may already have disconnected the port during reset.
    }
    if (port.readable || port.writable) await port.close();
  }
}

export async function fetchFirmwareImages(firmware) {
  if (!firmware?.available || !firmware.images) {
    throw new Error('No published firmware images are available. Load the four .bin files from the latest ESP32 firmware build artifact.');
  }
  const entries = await Promise.all(FLASH_LAYOUT.map(async ({ key }) => {
    const image = firmware.images[key];
    if (!image?.url) throw new Error(`The firmware manifest is missing ${key}.bin.`);
    const response = await fetch(image.url);
    if (!response.ok) throw new Error(`Could not download ${key}.bin (${response.status}).`);
    const data = new Uint8Array(await response.arrayBuffer());
    await validateImage(image.filename, data, firmware);
    return [key, data];
  }));
  const imagesObject = Object.fromEntries(entries);
  imageAddresses.set(imagesObject, parseManifestAddresses(firmware));
  return imagesObject;
}

export function firmwareImagesFromFiles(files) {
  const byName = new Map(Array.from(files || []).map((file) => [file.name.toLowerCase(), file]));
  const manifestFile = byName.get('manifest.json');
  if (!manifestFile) throw new Error('Select manifest.json from the same ESP32 firmware build as the four .bin images.');
  return manifestFile.text().then(async (text) => {
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      throw new Error('manifest.json is not valid JSON.');
    }
    const imageEntries = await Promise.all(FLASH_LAYOUT.map(async ({ key }) => {
      const filename = `${key}.bin`;
      const file = byName.get(filename);
      if (!file) throw new Error(`Select all four firmware files, including ${filename}.`);
      const data = new Uint8Array(await file.arrayBuffer());
      await validateImage(filename, data, manifest);
      return [key, data];
    }));
    const imagesObject = Object.fromEntries(imageEntries);
    imageAddresses.set(imagesObject, parseManifestAddresses(manifest));
    return imagesObject;
  });
}
