import { Capacitor, registerPlugin } from '@capacitor/core';

const Downloads = registerPlugin('Downloads');

export async function savePdfToDownloads(filename, blob) {
  if (!Capacitor.isNativePlatform()) return null;

  const platform = Capacitor.getPlatform();
  if (platform === 'android') {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Could not read the PDF data.'));
      reader.readAsDataURL(blob);
    });
    const base64 = String(dataUrl).split(',', 2)[1];
    if (!base64) throw new Error('The downloaded PDF data is invalid.');
    const result = await Downloads.savePdfToDownloads({ filename, base64 });
    return { mode: 'native', uri: result?.uri || '' };
  }

  if (platform === 'ios') {
    try {
      const pdfFile = new File([blob], filename, { type: 'application/pdf' });
      if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [pdfFile] })) {
        await navigator.share({ files: [pdfFile], title: filename });
        return { mode: 'share', uri: '' };
      }
    } catch (shareError) {
      if (shareError?.name === 'AbortError') {
        return { mode: 'share', uri: '' };
      }
    }
    const objectUrl = URL.createObjectURL(blob);
    window.open(objectUrl, '_blank', 'noopener');
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
    return { mode: 'native', uri: objectUrl };
  }

  return null;
}
