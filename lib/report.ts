import { Platform } from 'react-native';

// Sends unexpected web crashes to /api/errors (Vercel logs). Expected errors that the app
// already shows to the person, such as a failed save, are not reported.
const seen = new Set<string>();
const MAX_REPORTS_PER_PAGE = 10;

export function reportError(error: unknown, kind = 'error') {
  if (__DEV__ || Platform.OS !== 'web' || typeof window === 'undefined') return;
  const err = error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Unknown error');
  const key = `${kind}:${err.message}`;
  if (seen.has(key) || seen.size >= MAX_REPORTS_PER_PAGE) return;
  seen.add(key);
  try {
    void fetch('/api/errors', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, message: err.message.slice(0, 500), stack: (err.stack || '').slice(0, 4000), path: window.location.pathname }),
    }).catch(() => undefined);
  } catch { /* reporting must never break the app */ }
}

let installed = false;
export function installErrorReporting() {
  if (installed || __DEV__ || Platform.OS !== 'web' || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('error', event => reportError(event.error || event.message, 'error'));
  window.addEventListener('unhandledrejection', event => reportError(event.reason, 'unhandledrejection'));
}
