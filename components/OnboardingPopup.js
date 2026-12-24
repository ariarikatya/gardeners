'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import { CLIENT_VERSION } from '@/lib/pwa-env';

const SHOWN_KEY = 'onboarding_popup_shown';

function isStandalone() {
  if (typeof window === 'undefined') return false;
  const standaloneQuery = window.matchMedia ? window.matchMedia('(display-mode: standalone)') : null;
  const displayStandalone = Boolean(standaloneQuery && standaloneQuery.matches);
  const navStandalone = typeof navigator !== 'undefined' && navigator.standalone === true;
  return displayStandalone || navStandalone;
}

function isIos() {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent);
}

function isAndroid() {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent);
}

function isDesktopChromeOrEdge() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod|Android/.test(ua)) return false;
  return /Edg\/|Chrome\//.test(ua);
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export default function OnboardingPopup() {
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        if (sessionStorage.getItem(SHOWN_KEY)) {
          setStatus('hidden');
          return;
        }

        const res = await apiFetch('/api/auth/me');
        if (cancelled) return;
        if (!res.ok) return;

        const data = await res.json();
        if (cancelled) return;

        const user = data?.user;
        if (!user) return;

        if (!isStandalone()) {
          sessionStorage.setItem(SHOWN_KEY, '1');
          setStatus('install');
          return;
        }

        if (user.notificationsEnabled !== true) {
          sessionStorage.setItem(SHOWN_KEY, '1');
          setStatus('notifications');
          return;
        }

        setStatus('hidden');
      } catch (e) {
        if (!cancelled) setStatus('hidden');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const dismiss = () => {
    sessionStorage.setItem(SHOWN_KEY, '1');
    setStatus('hidden');
  };

  const handleEnable = async () => {
    setError('');
    setEnabling(true);
    try {
      if (typeof Notification === 'undefined') {
        throw new Error('Уведомления не поддерживаются в этом браузере.');
      }

      let permission = Notification.permission;
      if (permission !== 'granted') {
        permission = await Notification.requestPermission();
      }
      if (permission !== 'granted') {
        throw new Error('Браузер не разрешил уведомления. Разрешите их в настройках сайта и повторите.');
      }

      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        throw new Error('Push-уведомления не поддерживаются на этом устройстве.');
      }

      const vapidRes = await apiFetch('/api/push/vapid-public-key');
      const vapidData = await vapidRes.json().catch(() => ({}));
      if (!vapidData?.key) {
        throw new Error('Публичный ключ VAPID не настроен на сервере.');
      }

      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidData.key),
      });

      const subRes = await apiFetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subscription: subscription.toJSON(),
          clientVersion: CLIENT_VERSION,
        }),
      });
      if (!subRes.ok) {
        throw new Error('Не удалось сохранить подписку на уведомления.');
      }

      const meRes = await apiFetch('/api/auth/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notificationsEnabled: true,
          chatNotificationsEnabled: true,
        }),
      });
      if (!meRes.ok) {
        throw new Error('Не удалось сохранить настройки уведомлений.');
      }

      sessionStorage.setItem(SHOWN_KEY, '1');
      setStatus('hidden');
    } catch (err) {
      setError(err?.message || 'Не удалось включить уведомления. Попробуйте снова.');
    } finally {
      setEnabling(false);
    }
  };

  if (status === 'loading' || status === 'hidden') return null;

  const installText = isIos()
    ? 'Чтобы получать уведомления, добавьте Anemon Agro на главный экран: нажмите «Поделиться» (квадрат со стрелкой) → «На экран „Домой“». Затем откройте приложение с иконки на домашнем экране и нажмите «Включить уведомления».'
    : isAndroid()
      ? 'Чтобы получать уведомления, добавьте Anemon Agro на главный экран: меню ⋮ → «Добавить на главный экран» или «Установить приложение». Затем откройте приложение и нажмите «Включить уведомления».'
      : isDesktopChromeOrEdge()
        ? 'Чтобы получать уведомления, установите Anemon Agro: в Chrome или Edge нажмите значок установки в адресной строке или меню → «Установить…». Затем откройте приложение и нажмите «Включить уведомления».'
        : 'Чтобы получать уведомления, добавьте Anemon Agro на главный экран через меню браузера («Добавить на главный экран» или «Установить приложение»). Затем откройте приложение и нажмите «Включить уведомления».';

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
      <div role="dialog" aria-modal="true" className="bg-white rounded-2xl max-w-sm w-full p-6 shadow-2xl border border-slate-200 text-center">
        <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-700 shadow-inner">
          <svg className="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
            <path d="M13.73 21a2 2 0 0 1-3.46 0" />
          </svg>
        </div>

        {status === 'install' ? (
          <>
            <h3 className="text-lg font-bold text-slate-900 mb-2">Добавьте приложение на главный экран</h3>
            <p className="text-sm text-slate-600 mb-6 leading-relaxed">{installText}</p>
            <button
              type="button"
              onClick={dismiss}
              className="w-full py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-xl text-xs transition-colors cursor-pointer"
            >
              Понятно, позже
            </button>
          </>
        ) : (
          <>
            <h3 className="text-lg font-bold text-slate-900 mb-2">Уведомления</h3>
            <p className="text-sm text-slate-600 mb-6 leading-relaxed">
              Уведомления нужны, чтобы получать сообщения по заказам и в чате, даже когда приложение свёрнуто
            </p>
            {error && (
              <div role="alert" className="text-xs text-rose-700 bg-rose-50 p-3 rounded-xl border border-rose-200 mb-4 text-left leading-relaxed">
                {error}
              </div>
            )}
            <div className="space-y-2">
              <button
                type="button"
                disabled={enabling}
                onClick={handleEnable}
                className="w-full py-3 px-4 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-bold rounded-xl text-sm shadow-md transition-all disabled:opacity-50 cursor-pointer"
              >
                {enabling ? 'Включение...' : 'Включить уведомления'}
              </button>
              <button
                type="button"
                onClick={dismiss}
                className="w-full py-2.5 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-xl text-xs transition-colors cursor-pointer"
              >
                Позже
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}