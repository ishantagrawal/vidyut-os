import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { FACE_CHECK_PROMPT_COPY, FACE_VERIFIED_SENDING_COPY } from './faceCheckCopy.js';

const MODEL_CACHE_NAME = 'vidyut-ml-models-v1';
const FACE_CONFIDENCE_MIN = 0.85;
const MOTION_BLUR_NOSE_DELTA_MAX = 0.03;
const EYE_BLINK_THRESHOLD = 0.35;
const HEAD_TURN_YAW_MIN_DEGREES = 11;
const SMILE_AVERAGE_THRESHOLD = 0.35;

export { FACE_CHECK_PROMPT_COPY, FACE_VERIFIED_SENDING_COPY };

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
      const options = {
        runningMode: 'VIDEO',
        numFaces: 1,
        minFaceDetectionConfidence: FACE_CONFIDENCE_MIN,
        minFacePresenceConfidence: FACE_CONFIDENCE_MIN,
        minTrackingConfidence: FACE_CONFIDENCE_MIN,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      };
      try {
        return await FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetBuffer: modelAssetBuffer.slice(),
            delegate: 'GPU',
          },
          ...options,
        });
      } catch (gpuError) {
        console.warn('GPU face processing is unavailable; using CPU:', gpuError);
        return FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetBuffer: modelAssetBuffer.slice(),
            delegate: 'CPU',
          },
          ...options,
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
      (error) => finish(error),
    );
  });
}

function getBlendshapeScore(categories, name) {
  return categories.find((category) => category.categoryName === name)?.score || 0;
}

export function estimateHeadYawDegrees(result, landmarks) {
  const matData = result?.facialTransformationMatrixes?.[0]?.data;
  if (matData && matData.length >= 11) {
    const yawRad = Math.atan2(matData[8], matData[10]);
    if (Number.isFinite(yawRad)) {
      return yawRad * (180 / Math.PI);
    }
  }
  const leftEye = landmarks?.[33];
  const rightEye = landmarks?.[263];
  if (leftEye && rightEye) {
    const dx = Math.max(Math.abs(rightEye.x - leftEye.x), 1e-4);
    const dz = (rightEye.z || 0) - (leftEye.z || 0);
    return Math.atan2(dz, dx) * (180 / Math.PI);
  }
  return 0;
}

export function isFaceCenteredAndConfident(result, landmarks) {
  const nose = landmarks?.[1];
  const leftEye = landmarks?.[33];
  const rightEye = landmarks?.[263];
  if (!nose || !leftEye || !rightEye) return false;

  const explicitConfidence = typeof result?.faceConfidence === 'number'
    ? result.faceConfidence
    : typeof nose.presence === 'number'
      ? nose.presence
      : 1;
  if (explicitConfidence < FACE_CONFIDENCE_MIN) return false;

  const eyeDistance = Math.hypot(rightEye.x - leftEye.x, rightEye.y - leftEye.y);
  return (
    nose.x >= 0.18
    && nose.x <= 0.82
    && nose.y >= 0.18
    && nose.y <= 0.82
    && eyeDistance >= 0.08
  );
}

export function evaluateActiveLivenessFrame(result, state) {
  const landmarks = result?.faceLandmarks?.[0];
  const categories = result?.faceBlendshapes?.[0]?.categories || [];
  if (!landmarks?.length) {
    state.eyesWereOpen = false;
    state.prevNose = null;
    return { triggered: false, reason: 'no_face' };
  }

  const nose = landmarks[1];
  const noseDelta = (nose && state.prevNose)
    ? Math.hypot(nose.x - state.prevNose.x, nose.y - state.prevNose.y)
    : 0;
  if (nose) state.prevNose = { x: nose.x, y: nose.y };
  if (noseDelta > MOTION_BLUR_NOSE_DELTA_MAX) {
    return { triggered: false, reason: 'motion_blur' };
  }

  if (!isFaceCenteredAndConfident(result, landmarks)) {
    state.eyesWereOpen = false;
    return { triggered: false, reason: 'not_centered' };
  }

  const leftBlink = getBlendshapeScore(categories, 'eyeBlinkLeft');
  const rightBlink = getBlendshapeScore(categories, 'eyeBlinkRight');
  if (leftBlink <= EYE_BLINK_THRESHOLD && rightBlink <= EYE_BLINK_THRESHOLD) {
    state.eyesWereOpen = true;
  }
  const blinkTriggered = state.eyesWereOpen
    && (leftBlink > EYE_BLINK_THRESHOLD || rightBlink > EYE_BLINK_THRESHOLD);

  const yawDegrees = estimateHeadYawDegrees(result, landmarks);
  const headTurnTriggered = Math.abs(yawDegrees) >= HEAD_TURN_YAW_MIN_DEGREES;

  const smileAvg = (
    getBlendshapeScore(categories, 'mouthSmileLeft')
    + getBlendshapeScore(categories, 'mouthSmileRight')
  ) / 2;
  const smileTriggered = smileAvg > SMILE_AVERAGE_THRESHOLD;

  if (blinkTriggered || headTurnTriggered || smileTriggered) {
    return {
      triggered: true,
      gesture: blinkTriggered ? 'blink' : headTurnTriggered ? 'head_turn' : 'smile',
      landmarks,
    };
  }
  return { triggered: false, reason: 'waiting_for_gesture' };
}

export function encodeFaceCaptureFrame(video) {
  const srcWidth = Number(video?.videoWidth || 0);
  const srcHeight = Number(video?.videoHeight || 0);
  if (!srcWidth || !srcHeight) {
    throw new Error('The camera did not provide a usable face frame.');
  }
  const maxDimension = 400;
  const scale = Math.min(1, maxDimension / Math.max(srcWidth, srcHeight));
  const targetWidth = Math.max(160, Math.round(srcWidth * scale));
  const targetHeight = Math.max(160, Math.round(srcHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('The camera frame could not be prepared.');
  }
  context.drawImage(video, 0, 0, targetWidth, targetHeight);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
  canvas.width = 0;
  canvas.height = 0;
  return dataUrl;
}

export async function verifyActiveLiveness(video, onStatus, signal) {
  onStatus('Loading the on-device face check…');
  const landmarker = await loadFaceLandmarkerWithTimeout(signal);
  const startedAt = performance.now();
  const state = { eyesWereOpen: false, prevNose: null };
  let lastVideoTime = -1;

  onStatus(FACE_CHECK_PROMPT_COPY);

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
        finish(new Error('Face check timed out. Keep your face centered and blink, smile, or turn slightly.'));
        return;
      }
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        const result = landmarker.detectForVideo(video, performance.now());
        const outcome = evaluateActiveLivenessFrame(result, state);
        if (outcome.triggered) {
          onStatus(FACE_VERIFIED_SENDING_COPY);
          finish(null, outcome.landmarks);
          return;
        }
      }
      frameId = requestAnimationFrame(detect);
    };
    signal?.addEventListener('abort', handleAbort, { once: true });
    frameId = requestAnimationFrame(detect);
  });
}

export const verifyLocalBlinkGesture = verifyActiveLiveness;
