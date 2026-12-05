import React from 'react';
import { getRouteDiagnostics } from '../api';

export default function NetworkErrorBanner({
  failure,
  onSwitchRouteAndRetry,
  switching = false,
  onDismiss,
}) {
  if (!failure) return null;
  const diagnostics = getRouteDiagnostics();
  const failedRoutes = Array.isArray(failure.failedRoutes) ? failure.failedRoutes : [];
  const activeRoute = diagnostics.activeRoute;

  return (
    <div
      className="ptm-alert-error"
      role="alert"
      style={{
        display: 'grid',
        gap: '8px',
        marginBottom: '14px',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
        <div style={{ fontWeight: 700 }}>
          Network / Route Unreachable
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss network error"
            style={{
              border: 0,
              background: 'transparent',
              color: 'inherit',
              fontSize: '16px',
              fontWeight: 700,
              cursor: 'pointer',
              lineHeight: 1,
            }}
          >
            ×
          </button>
        )}
      </div>

      <div style={{ fontWeight: 500, fontSize: '12.5px', lineHeight: 1.45 }}>
        {failure.message}
      </div>

      {failedRoutes.length > 0 && (
        <ul
          style={{
            margin: 0,
            paddingLeft: '18px',
            fontSize: '12px',
            fontWeight: 500,
            color: '#991B1B',
            display: 'grid',
            gap: '2px',
          }}
        >
          {failedRoutes.map((route) => (
            <li key={`${route.id}-${route.baseUrl}`}>
              <strong>{route.label}</strong> ({route.baseUrl}): {route.reason}
            </li>
          ))}
        </ul>
      )}

      {activeRoute && (
        <div style={{ fontSize: '11.5px', fontWeight: 600, color: '#7F1D1D' }}>
          Current route: {activeRoute.label} ({activeRoute.baseUrl})
        </div>
      )}

      {onSwitchRouteAndRetry && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="ptm-btn-secondary"
            disabled={switching}
            onClick={onSwitchRouteAndRetry}
          >
            {switching ? 'Switching route…' : 'Switch Route & Retry'}
          </button>
        </div>
      )}
    </div>
  );
}
