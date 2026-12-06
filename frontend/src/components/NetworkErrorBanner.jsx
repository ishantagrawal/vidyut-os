import React, { useState } from 'react';
import { getRouteDiagnostics } from '../api';

function stripRawUrls(text) {
  return String(text || '')
    .replace(/\s*\(Failed routes:[^)]*\)/gi, '')
    .replace(/https?:\/\/[^\s)]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function getCompactAlertMessage(failure) {
  if (!failure) return '';
  if (failure.code === 'CAPTIVE_PORTAL') {
    return 'Campus Wi-Fi sign-in required. Connect in a browser and retry.';
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return 'You appear to be offline. Showing saved campus data.';
  }
  const cleaned = stripRawUrls(failure.message);
  if (!cleaned || /Could not reach Vidyut servers/i.test(cleaned)) {
    return 'Server unreachable or restarting. Showing saved campus data.';
  }
  return cleaned;
}

export default function NetworkErrorBanner({
  failure,
  onSwitchRouteAndRetry,
  onRetry,
  switching = false,
  retrying = false,
  onDismiss,
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (!failure) return null;

  const diagnostics = getRouteDiagnostics();
  const failedRoutes = Array.isArray(failure.failedRoutes) ? failure.failedRoutes : [];
  const activeRoute = diagnostics.activeRoute;
  const hasDetails = failedRoutes.length > 0 || Boolean(activeRoute);
  const busy = switching || retrying;
  const compactMessage = getCompactAlertMessage(failure);

  return (
    <div className="ptm-alert-error v-net-banner" role="alert">
      <div className="v-net-banner__head">
        <div className="v-net-banner__title">Network / Route Unreachable</div>
        {onDismiss && (
          <button
            type="button"
            className="v-net-banner__dismiss"
            onClick={onDismiss}
            aria-label="Dismiss network error"
          >
            ×
          </button>
        )}
      </div>

      <p className="v-net-banner__body">{compactMessage}</p>

      {hasDetails && (
        <button
          type="button"
          className="v-net-banner__details-toggle"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {detailsOpen ? 'Hide details' : 'Details'}
        </button>
      )}

      {detailsOpen && hasDetails && (
        <div className="v-net-banner__details">
          {activeRoute && (
            <div className="v-net-banner__route-current">
              Current route: {stripRawUrls(activeRoute.label)}
            </div>
          )}
          {failedRoutes.length > 0 && (
            <ul className="v-net-banner__details-list">
              {failedRoutes.map((route, index) => (
                <li key={`${route.id || 'route'}-${index}`}>
                  <strong>{stripRawUrls(route.label || route.id)}</strong>: {stripRawUrls(route.reason)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {(onSwitchRouteAndRetry || onRetry) && (
        <div className="v-net-banner__actions">
          {onSwitchRouteAndRetry && (
            <button
              type="button"
              className="ptm-btn-secondary v-net-banner__btn"
              disabled={busy}
              onClick={onSwitchRouteAndRetry}
            >
              {switching ? 'Switching route…' : 'Switch Route & Retry'}
            </button>
          )}
          <button
            type="button"
            className="ptm-btn-secondary v-net-banner__btn"
            disabled={busy}
            onClick={onRetry || onSwitchRouteAndRetry}
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}
    </div>
  );
}
