import { Capacitor } from '@capacitor/core';
import { apiFetch, API_URL } from '../api';

let registeredForUserKey = '';
let listenersBound = false;

export async function registerNativePushNotifications(user) {
  if (!Capacitor.isNativePlatform?.() || !user?.user_id) {
    return { supported: false };
  }

  const userKey = `${String(user.college_id || 'SVNIT').toUpperCase()}:${String(user.user_id).toUpperCase()}`;
  if (registeredForUserKey === userKey) {
    return { supported: true, alreadyRegistered: true };
  }

  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    if (!PushNotifications) {
      return { supported: false };
    }

    if (!listenersBound) {
      listenersBound = true;

      await PushNotifications.addListener('registration', async (token) => {
        try {
          if (!token?.value) return;
          await apiFetch(`${API_URL}/api/devices/push-token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: token.value,
              platform: Capacitor.getPlatform?.() || 'android',
            }),
          });
        } catch (uploadError) {
          console.warn('Could not register push token with backend:', uploadError);
        }
      });

      await PushNotifications.addListener('registrationError', (error) => {
        console.warn('Push notification registration error:', error);
      });

      await PushNotifications.addListener('pushNotificationReceived', (notification) => {
        try {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('vidyut-push-received', { detail: notification }));
          }
        } catch (eventError) {
          console.warn('Push foreground handler error:', eventError);
        }
      });

      await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        try {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('vidyut-push-action', { detail: action }));
          }
        } catch (actionError) {
          console.warn('Push tap handler error:', actionError);
        }
      });
    }

    let permStatus = await PushNotifications.checkPermissions();
    if (permStatus?.receive === 'prompt' || permStatus?.receive === 'prompt-with-rationale') {
      permStatus = await PushNotifications.requestPermissions();
    }
    if (permStatus?.receive !== 'granted') {
      return { supported: true, granted: false };
    }

    await PushNotifications.register();
    registeredForUserKey = userKey;
    return { supported: true, granted: true };
  } catch (error) {
    console.warn('Push notifications unavailable on this build/device:', error);
    return { supported: false, error };
  }
}

export function resetPushRegistrationState() {
  registeredForUserKey = '';
}
