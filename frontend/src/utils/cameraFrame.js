const MAX_FRAME_BYTES = 20 * 1024;
const TARGET_SIZE = 160;

function canvasBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Could not compress the camera frame.'));
    }, 'image/jpeg', quality);
  });
}

export async function compressCameraFrame(video) {
  const srcWidth = Number(video?.videoWidth || 0);
  const srcHeight = Number(video?.videoHeight || 0);
  if (!srcWidth || !srcHeight) {
    throw new Error('The camera is not ready yet.');
  }

  const cropSize = Math.min(srcWidth, srcHeight);
  const cropX = Math.max(0, Math.floor((srcWidth - cropSize) / 2));
  const cropY = Math.max(0, Math.floor((srcHeight - cropSize) / 2));

  const canvas = document.createElement('canvas');
  canvas.width = TARGET_SIZE;
  canvas.height = TARGET_SIZE;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Could not prepare the camera frame.');

  context.drawImage(
    video,
    cropX,
    cropY,
    cropSize,
    cropSize,
    0,
    0,
    TARGET_SIZE,
    TARGET_SIZE,
  );
  let blob;
  for (let quality = 0.72; quality >= 0.35; quality -= 0.05) {
    blob = await canvasBlob(canvas, quality);
    if (blob.size <= MAX_FRAME_BYTES) break;
  }
  canvas.width = 0;
  canvas.height = 0;
  if (!blob || blob.size > MAX_FRAME_BYTES) {
    throw new Error('The camera frame could not be compressed below 20 KB.');
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export async function compressVideoTo160JpegDataUrl(video) {
  const base64 = await compressCameraFrame(video);
  return `data:image/jpeg;base64,${base64}`;
}