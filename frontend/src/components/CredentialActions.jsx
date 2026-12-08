import React, { useState } from 'react';
import { openWhatsAppLink } from '../utils/externalLinks';

function getWhatsAppUrl(phone, message) {
  const digits = String(phone || '').replace(/\D/g, '');
  const nationalNumber = digits.startsWith('91') && digits.length === 12
    ? digits.slice(2)
    : digits.startsWith('0') && digits.length === 11
      ? digits.slice(1)
      : digits;
  if (!/^\d{10}$/.test(nationalNumber)) return '';
  return `https://wa.me/91${nationalNumber}?text=${encodeURIComponent(message)}`;
}

export default function CredentialActions({ item }) {
  const [status, setStatus] = useState('');
  const message = `Dear ${item.full_name || ''},\nYour Vidyut OS Campus Portal credentials are\nUser Id: ${item.user_id || ''}\nPassword: ${item.temporary_password || ''}`;
  const whatsappUrl = getWhatsAppUrl(item.phone, message);

  const copyMessage = async () => {
    setStatus('');
    try {
      await navigator.clipboard.writeText(message);
      setStatus('Credential message copied.');
    } catch {
      setStatus('Could not copy the credential message. Check clipboard permissions and try again.');
    }
  };

  const sendOnWhatsApp = async () => {
    setStatus('');
    try {
      await openWhatsAppLink(whatsappUrl);
      setStatus('WhatsApp opened. Review and send the message.');
    } catch {
      setStatus('Could not open WhatsApp. Copy the message and try again.');
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button
          type="button"
          className="av-primary"
          disabled={!whatsappUrl}
          onClick={() => void sendOnWhatsApp()}
        >
          Send on WhatsApp (Free)
        </button>
        <button type="button" className="av-secondary" onClick={() => void copyMessage()}>
          Copy Message
        </button>
      </div>
      {!whatsappUrl && <small className="av-subtitle">A valid 10-digit Indian phone number is required to open WhatsApp.</small>}
      {status && <small className="av-subtitle" role="status">{status}</small>}
    </div>
  );
}
