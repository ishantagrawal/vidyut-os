import React, { useEffect, useState } from 'react';
import { getOfflineQueueCount, replayOfflineQueue } from '../utils/offlineQueue';

export default function OfflineSyncBanner() {
  const [pendingCount, setPendingCount] = useState(0);
  const [toastMessage, setToastMessage] = useState('');
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    let active = true;
    void getOfflineQueueCount().then((count) => {
      if (active) setPendingCount(count);
    });

    const handleQueueChanged = (event) => {
      if (!active) return;
      const nextCount = Number(event?.detail?.count ?? 0);
      setPendingCount(nextCount);
    };
    const handleQueued = (event) => {
      if (!active) return;
      setPendingCount(Number(event?.detail?.count ?? 1));
      setToastMessage(event?.detail?.message || 'Saved offline — will auto-sync');
    };
    const handleSynced = (event) => {
      if (!active) return;
      const synced = Number(event?.detail?.synced ?? 0);
      const remaining = Number(event?.detail?.remaining ?? 0);
      setPendingCount(remaining);
      if (synced > 0) {
        setToastMessage(`Synced ${synced} offline update${synced === 1 ? '' : 's'}.`);
      }
    };

    window.addEventListener('vidyut-offline-queue-changed', handleQueueChanged);
    window.addEventListener('vidyut-offline-queued', handleQueued);
    window.addEventListener('vidyut-offline-synced', handleSynced);
    return () => {
      active = false;
      window.removeEventListener('vidyut-offline-queue-changed', handleQueueChanged);
      window.removeEventListener('vidyut-offline-queued', handleQueued);
      window.removeEventListener('vidyut-offline-synced', handleSynced);
    };
  }, []);

  useEffect(() => {
    if (!toastMessage) return undefined;
    const timer = window.setTimeout(() => setToastMessage(''), 6000);
    return () => window.clearTimeout(timer);
  }, [toastMessage]);

  if (pendingCount === 0 && !toastMessage) return null;

  const handleManualSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const result = await replayOfflineQueue();
      setPendingCount(result.remaining);
      if (result.remaining === 0 && result.synced === 0) {
        setToastMessage('');
      }
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div
      className="ptm-sync-note"
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        marginBottom: '12px',
        background: pendingCount > 0 ? '#FEF3C7' : '#ECFDF5',
        borderColor: pendingCount > 0 ? '#FCD34D' : '#A7F3D0',
        color: pendingCount > 0 ? '#92400E' : '#065F46',
      }}
    >
      <span>
        {pendingCount > 0
          ? `Saved offline — will auto-sync (${pendingCount} pending)`
          : toastMessage}
      </span>
      {pendingCount > 0 && (
        <button
          type="button"
          className="ptm-sync-retry"
          disabled={syncing}
          onClick={handleManualSync}
        >
          {syncing ? 'Syncing…' : 'Sync now'}
        </button>
      )}
    </div>
  );
}
