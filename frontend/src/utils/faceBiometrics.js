import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

const MODEL_CACHE_NAME = 'vidyut-ml-models-v1';

function getModelsBaseUrl() {
  const configured = String(import.meta.env.VITE_MODELS_BASE_URL || '/models').trim();
  return configured.replace(/\/+$/, '') || '/models';
}

function modelAssetUrl(relativePath) {
  const cleanPath = String(relativePath || '').replace(/^\/+/, '');
  const base = getModelsBaseUrl();
  const full = `${base}/${cleanPath}`;
  if (/^https?:\/\//i.test(full)) return full;
  return new URL(full, window.location.origin).toString();
}

async function fetchCachedModelArrayBuffer(relativePath, errorMessage) {
  const url = modelAssetUrl(relativePath);
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        return cached.arrayBuffer();
      }
      const response = await fetch(url);
      if (!response.ok) throw new Error(errorMessage);
      cache.put(url, response.clone()).catch(() => {});
      return response.arrayBuffer();
    } catch (error) {
      if (error?.message === errorMessage) throw error;
    }
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(errorMessage);
  return response.arrayBuffer();
}

let landmarkerPromise;

async function loadFaceModel() {
  const buffer = await fetchCachedModelArrayBuffer(
    'face_landmarker.task',
    'The on-device face model could not be loaded.',
  );
  return new Uint8Array(buffer);
}

async function getFaceLandmarker() {
  if (!landmarkerPromise) {
    const loading = (async () => {
      const vision = await FilesetResolver.forVisionTasks(modelAssetUrl('wasm'));
      const modelAssetBuffer = await loadFaceModel();
      try {
        return await FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetBuffer: modelAssetBuffer.slice(),
            delegate: 'GPU'
          },
          runningMode: 'VIDEO',
          numFaces: 1,
          outputFaceBlendshapes: true
        });
      } catch (gpuError) {
        console.warn('GPU face processing is unavailable; using CPU:', gpuError);
        return FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetBuffer: modelAssetBuffer.slice(),
            delegate: 'CPU'
          },
          runningMode: 'VIDEO',
          numFaces: 1,
          outputFaceBlendshapes: true
        });
      }
    })();
    landmarkerPromise = loading.catch((error) => {
      landmarkerPromise = undefined;
      throw error;
    });
  }
  return landmarkerPromise;
}

export function prewarmFaceLandmarker() {
  return getFaceLandmarker().catch(() => null);
}

function loadFaceLandmarkerWithTimeout(signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, landmarker) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(landmarker);
    };
    const onAbort = () => finish(new DOMException('Face check cancelled.', 'AbortError'));
    const timeoutId = window.setTimeout(() => {
      finish(new Error('The on-device face model took too long to load. Check your connection and try again.'));
    }, 30000);

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    getFaceLandmarker().then(
      (landmarker) => finish(null, landmarker),
      (error) => finish(error)
    );
  });
}

export async function verifyLocalBlinkGesture(video, onStatus, signal) {
  onStatus('Loading the on-device face check…');
  const landmarker = await loadFaceLandmarkerWithTimeout(signal);
  const startedAt = performance.now();
  let eyesWereOpen = false;
  let blinkDetected = false;
  let lastVideoTime = -1;
  let prevNose = null;

  onStatus('Center your face and blink both eyes once');

  return new Promise((resolve, reject) => {
    let frameId;
    const cleanup = () => {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      signal?.removeEventListener('abort', handleAbort);
    };
    const handleAbort = () => {
      cleanup();
      reject(new DOMException('Face check cancelled.', 'AbortError'));
    };
    const finish = (error, result) => {
      cleanup();
      if (error) reject(error);
      else resolve(result);
    };
    const detect = () => {
      if (signal?.aborted) {
        handleAbort();
        return;
      }
      if (performance.now() - startedAt > 12000) {
        finish(new Error('Face check timed out. Keep your face in view and blink once.'));
        return;
      }
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        const result = landmarker.detectForVideo(video, performance.now());
        const categories = result.faceBlendshapes?.[0]?.categories || [];
        const leftBlink = categories.find((category) => category.categoryName === 'eyeBlinkLeft')?.score || 0;
        const rightBlink = categories.find((category) => category.categoryName === 'eyeBlinkRight')?.score || 0;
        const landmarks = result.faceLandmarks?.[0];
        if (landmarks?.length) {
          const nose = landmarks[1];
          const noseDelta = (nose && prevNose)
            ? Math.hypot(nose.x - prevNose.x, nose.y - prevNose.y)
            : 0;
          if (nose) prevNose = { x: nose.x, y: nose.y };

          if (noseDelta <= 0.03) {
            const eyesOpen = leftBlink < 0.32 && rightBlink < 0.32;
            const blinkAvg = (leftBlink + rightBlink) / 2;
            const blinkedNow = (leftBlink > 0.36 && rightBlink > 0.36) || blinkAvg > 0.38;
            if (!blinkDetected) {
              if (eyesOpen) eyesWereOpen = true;
              if (eyesWereOpen && blinkedNow) {
                blinkDetected = true;
                onStatus('Blink detected. Hold still with eyes open…');
              }
            } else if (eyesOpen) {
              finish(null, landmarks);
              return;
            }
          }
        } else {
          eyesWereOpen = false;
          prevNose = null;
        }
      }
      frameId = requestAnimationFrame(detect);
    };
    signal?.addEventListener('abort', handleAbort, { once: true });
    frameId = requestAnimationFrame(detect);
  });
}
