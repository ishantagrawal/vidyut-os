import { apiFetch } from '../api';

export async function probeServerHealth(apiUrl, timeoutMs = 2500) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { online: false, ts: null, reason: 'offline' };
  }
  const controller = new AbortController();
  const timerId = window.setTimeout(() => {
    controller.abort(new DOMException('Health probe timed out.', 'AbortError'));
  }, timeoutMs);
  try {
    const response = await apiFetch(`${apiUrl}/api/health`, {
      method: 'GET',
      signal: controller.signal,
      suppressNetworkErrorBanner: true,
    });
    const data = await response.json().catch(() => ({}));
    const ok = Boolean(response.ok && (data?.ok === true || data?.status === 'ok'));
    return { online: ok, ts: data?.ts || null, reason: ok ? '' : `http_${response.status}` };
  } catch (error) {
    return {
      online: false,
      ts: null,
      reason: error?.name === 'AbortError' ? 'timeout' : (error?.code || 'unreachable'),
    };
  } finally {
    window.clearTimeout(timerId);
  }
}
