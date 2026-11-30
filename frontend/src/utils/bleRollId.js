const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Compute a deterministic non-zero unsigned 32-bit BLE roll ID (1 .. 0xFFFFFFFF).
 * Matches backend `attendance_v2._compute_ble_roll_id`.
 */
export function computeBleRollId(rollNumber, explicitBleRollId = null) {
  if (explicitBleRollId !== null && explicitBleRollId !== undefined && typeof explicitBleRollId !== 'boolean') {
    const rawExplicit = String(explicitBleRollId).trim();
    if (/^\d+$/.test(rawExplicit)) {
      const parsed = Number(rawExplicit);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 0xffffffff) {
        return parsed;
      }
    }
  }

  const normalized = String(rollNumber ?? '').trim().toUpperCase();
  if (!normalized) {
    return null;
  }
  if (/^\d+$/.test(normalized)) {
    const parsed = Number(normalized);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 0xffffffff) {
      return parsed;
    }
  }
  return crc32Utf8(normalized) || 1;
}
