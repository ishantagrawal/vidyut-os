import { Capacitor, registerPlugin } from '@capacitor/core';

const ExternalLinks = registerPlugin('ExternalLinks');

export async function openWhatsAppLink(url) {
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    await ExternalLinks.openWhatsApp({ url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
