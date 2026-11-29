import { extractErrorMessage } from './errorParser.ts';

function isPermissionDeniedError(error) {
  const name = error && typeof error === 'object' ? error.name : '';
  return name === 'NotAllowedError' || name === 'PermissionDeniedError';
}

export function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== 'function') return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // Ignore track cleanup failures when tearing down camera streams.
    }
  });
}

export function stopVideoElementStream(videoElement) {
  if (!videoElement) return;
  stopMediaStream(videoElement.srcObject);
  if (videoElement.srcObject) {
    videoElement.srcObject = null;
  }
}

export async function acquireFrontCameraStream({ activeStream = null, videoElement = null } = {}) {
  stopMediaStream(activeStream);
  stopVideoElementStream(videoElement);

  if (!navigator.mediaDevices?.getUserMedia) {
    const error = new Error(
      window.isSecureContext === false
        ? 'Camera access requires a secure HTTPS connection or the Vidyut OS Android app.'
        : 'MediaDevices.getUserMedia is not available in this browser or WebView.'
    );
    error.name = window.isSecureContext === false ? 'SecurityError' : 'NotSupportedError';
    throw error;
  }

  let lastError;
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
  } catch (error) {
    lastError = error;
    if (isPermissionDeniedError(error)) throw error;
  }

  try {
    return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
  } catch (error) {
    lastError = error;
    if (isPermissionDeniedError(error)) throw error;
  }

  if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoInputs = devices.filter((device) => device.kind === 'videoinput' && device.deviceId);
    if (videoInputs.length > 0) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: videoInputs[0].deviceId } },
          audio: false
        });
      } catch (error) {
        lastError = error;
      }
    } else if (devices.every((device) => device.kind !== 'videoinput')) {
      const notFoundError = new Error('No videoinput camera device was detected.');
      notFoundError.name = 'NotFoundError';
      throw notFoundError;
    }
  }

  throw lastError;
}

export function formatCameraError(error) {
  const errName = error && typeof error === 'object' && typeof error.name === 'string'
    ? error.name.trim()
    : '';
  const rawMessage = error && typeof error === 'object' && typeof error.message === 'string'
    ? error.message.trim()
    : '';
  const constraint = error && typeof error === 'object' && typeof error.constraint === 'string'
    ? error.constraint.trim()
    : '';
  const extracted = extractErrorMessage(error, '').trim();
  const errMessage = rawMessage
    || (constraint ? `Camera constraint "${constraint}" could not be satisfied` : '')
    || extracted
    || 'Unable to access the camera.';

  const guidanceByName = {
    NotAllowedError: 'Allow camera permission in your browser site settings or Android App Settings -> Permissions -> Camera, then tap Retry.',
    PermissionDeniedError: 'Allow camera permission in your browser site settings or Android App Settings -> Permissions -> Camera, then tap Retry.',
    NotReadableError: 'Another app or browser tab may be using the camera. Close other camera apps, then tap Retry.',
    TrackStartError: 'Another app or browser tab may be using the camera. Close other camera apps, then tap Retry.',
    OverconstrainedError: 'The requested camera constraints are not supported by this device. Close other camera apps or try again with Retry.',
    ConstraintNotSatisfiedError: 'The requested camera constraints are not supported by this device. Close other camera apps or try again with Retry.',
    NotFoundError: 'No working camera was found on this device. Verify the device camera is enabled and tap Retry.',
    DevicesNotFoundError: 'No working camera was found on this device. Verify the device camera is enabled and tap Retry.',
    SecurityError: 'Camera access requires a secure HTTPS connection or the Vidyut OS Android app.',
    NotSupportedError: 'Open the campus portal in a supported browser or update Android System WebView.',
    AbortError: 'Camera startup was interrupted before the preview started. Tap Retry to open the camera again.'
  };

  const label = errName ? `${errName}: ${errMessage}` : errMessage;
  const action = guidanceByName[errName]
    || 'Check camera permissions in your browser or Android app settings, close any other app using the camera, and tap Retry.';
  return `${label}. ${action}`.replace(/\.\.+/g, '.');
}
