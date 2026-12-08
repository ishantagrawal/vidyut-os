import { Capacitor, registerPlugin } from '@capacitor/core';

const Downloads = registerPlugin('Downloads');

export async function savePdfToDownloads(filename, blob) {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return false;

  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read the PDF data.'));
    reader.readAsDataURL(blob);
  });
  const base64 = String(dataUrl).split(',', 2)[1];
  if (!base64) throw new Error('The downloaded PDF data is invalid.');
  await Downloads.savePdfToDownloads({ filename, base64 });
  return true;
}
