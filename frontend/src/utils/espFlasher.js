const FLASH_LAYOUT = [
  { key: 'bootloader', address: 0x1000 },
  { key: 'partitions', address: 0x8000 },
  { key: 'boot_app0', address: 0xe000 },
  { key: 'firmware', address: 0x10000 },
];

const SERIAL_BAUD_RATE = 115200;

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

async function sendSerialJson(port, command) {
  if (!port.readable || !port.writable) throw new Error('The USB serial port is not open.');
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  const decoder = new TextDecoder();
  let pending = '';
  let timer;
  let response;
  let requestError;
  try {
    await writer.write(new TextEncoder().encode(`${JSON.stringify(command)}\n`));
    response = await Promise.race([
      (async () => {
        while (true) {
          const { value, done } = await reader.read();
          if (done) throw new Error('The ESP32 disconnected before responding.');
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split(/\r?\n/);
          pending = lines.pop() || '';
          if (pending.length > 4096) throw new Error('The ESP32 returned an oversized serial response.');
          for (const line of lines) {
            if (!line.trim()) continue;
            let response;
            try {
              response = JSON.parse(line);
            } catch {
              continue;
            }
            if (response.status === 'ERROR') {
              throw new Error(response.error || 'The ESP32 rejected the serial command.');
            }
            if (response.status === 'OK') return response;
          }
        }
      })(),
      new Promise((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Timed out waiting for an ESP32 serial response.')), 10000);
      }),
    ]);
  } catch (error) {
    requestError = error;
  }
  if (timer) window.clearTimeout(timer);
  let cleanupError;
  try {
    await reader.cancel();
  } catch (error) {
    if (error?.name !== 'InvalidStateError') cleanupError = error;
  }
  reader.releaseLock();
  writer.releaseLock();
  if (requestError) throw requestError;
  if (cleanupError) throw new Error(`Could not release the ESP32 serial reader: ${cleanupError.message}`);
  return response;
}

export async function quickManageEsp32(command) {
  assertSerialSupport();
  const port = await navigator.serial.requestPort();
  try {
    await port.open({ baudRate: SERIAL_BAUD_RATE });
    await delay(1000);
    return await sendSerialJson(port, command);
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
  const files = FLASH_LAYOUT.map(({ key, address }) => {
    const data = images?.[key];
    if (!(data instanceof Uint8Array) || data.length === 0) {
      throw new Error(`Missing or invalid firmware image: ${key}.bin`);
    }
    return { key, address, data };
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
    await delay(1200);
    await port.open({ baudRate: SERIAL_BAUD_RATE });
    await delay(900);
    onLog('Firmware flashed. Applying the room, mode, and tenant HMAC configuration…');
    const result = await sendSerialJson(port, {
      cmd: 'SET_CONFIG',
      room_id: configuration.room_id,
      secret: configuration.secret,
      previous_secret: configuration.previous_secret || '',
      mode: configuration.mode,
    });
    onProgress(100);
    onLog(`Provisioned ${result.room_id} (${result.mode}), firmware ${result.firmware_version}.`);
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
  return Object.fromEntries(entries);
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
    return Object.fromEntries(imageEntries);
  });
}
