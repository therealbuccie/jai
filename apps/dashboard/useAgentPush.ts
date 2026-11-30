import { useEffect, useRef, useState } from 'react';
import { supabase } from './supabaseClient';
// Temporary diagnostics: endpoint UTF-8, keys decoded from base64url; SHA-256/128-bit display.
async function subscriptionFingerprints(endpoint: string, p256dh: string, auth: string) {
  const decode = (value: string) => {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    return Uint8Array.from(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)), c => c.charCodeAt(0));
  };
  const hash = async (bytes: Uint8Array) => {
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  };
  const [endpoint_fingerprint, p256dh_fingerprint, auth_fingerprint] = await Promise.all([
    hash(new TextEncoder().encode(endpoint)), hash(decode(p256dh)), hash(decode(auth))
  ]);
  return { endpoint_fingerprint, p256dh_fingerprint, auth_fingerprint };
}
const storageKey = 'jai-agent-push-v1';
type Binding = { userId: string; id: string; endpoint: string };
function binding(): Binding | null {
  try { return JSON.parse(localStorage.getItem(storageKey) || 'null'); } catch { return null; }
}
function supported() { return window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window; }
async function bounded<T>(promise: PromiseLike<T>, ms = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([Promise.resolve(promise), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error()), ms); })]); }
  finally { clearTimeout(timer); }
}
export function useAgentPush(userId: string | undefined) {
  const [state, setState] = useState('default');
  const busy = useRef(false), generation = useRef(0);
  const current = useRef(userId); current.current = userId;
  useEffect(() => {
    ++generation.current; busy.current = false;
    setState(!supported() ? 'unsupported' : Notification.permission === 'denied' ? 'denied' : 'default');
    const resume = () => {
      if (document.visibilityState === 'visible' && userId && supported()) {
        if (Notification.permission === 'granted') void enable(false);
        else setState(Notification.permission);
      }
    };
    if (userId && supported() && Notification.permission === 'granted') void enable(false);
    document.addEventListener('visibilitychange', resume);
    return () => { ++generation.current; document.removeEventListener('visibilitychange', resume); };
  }, [userId]);
  async function enable(requestPermission = true) {
    if (!userId || !supabase || busy.current) return;
    if (!supported()) { setState('unsupported'); return; }
    const version = generation.current;
    const valid = () => current.current === userId && generation.current === version;
    busy.current = true; setState(previous => previous === 'enabled' && !requestPermission ? previous : 'enabling');
    try {
      const publicKey = import.meta.env.VITE_WEB_PUSH_VAPID_PUBLIC_KEY;
      if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(publicKey)) throw new Error();
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0));
      if (key.length !== 65 || key[0] !== 4) throw new Error();
      // Non-blocking diagnostic; preserve synchronous user-gesture permission flow.
      void crypto.subtle.digest('SHA-256', key).then(digest => {
        if (valid()) console.info(JSON.stringify({ event:'jai_vapid_browser',
          public_fingerprint:Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('').slice(0,32) }));
      }).catch(() => {});
      // Start registration and permission synchronously in the explicit click,
      // without losing the browser's user-activation permission requirement.
      const registrationPromise = navigator.serviceWorker.register('/sw.js');
      const permissionPromise = Notification.permission === 'default' && requestPermission
        ? Notification.requestPermission() : Promise.resolve(Notification.permission);
      const [registration, permission] = await bounded(Promise.all([registrationPromise, permissionPromise]));
      if (!valid()) return;
      if (permission !== 'granted') { setState(permission); return; }
      await bounded(navigator.serviceWorker.ready);
      if (!valid()) return;
      let subscription = await bounded(registration.pushManager.getSubscription());
      const previous = binding();
      if (subscription && (previous?.userId !== userId || previous.endpoint !== subscription.endpoint ||
        !subscription.options.applicationServerKey || new Uint8Array(subscription.options.applicationServerKey).some((byte, i) => byte !== key[i]))) {
        await bounded(subscription.unsubscribe()); subscription = null;
      }
      if (!valid()) return;
      subscription ??= await bounded(registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      if (!valid()) { await bounded(subscription.unsubscribe()).catch(() => {}); return; }
      // Read current material only; diagnostics cannot block or fail registration.
      const diagnosticKeys = subscription.toJSON().keys;
      if (diagnosticKeys?.p256dh && diagnosticKeys.auth) {
        void subscriptionFingerprints(subscription.endpoint, diagnosticKeys.p256dh, diagnosticKeys.auth)
          .then(fields => { if (valid()) console.info(JSON.stringify({ event:'jai_push_subscription', ...fields })); })
          .catch(() => {});
      }
      const session = await supabase.auth.getSession();
      if (!valid() || session.data.session?.user.id !== userId) throw new Error();
      const json = subscription.toJSON();
      const { data, error } = await supabase.rpc('register_agent_web_push', {
        p_endpoint: subscription.endpoint, p_p256dh: json.keys?.p256dh,
        p_auth: json.keys?.auth, p_vapid_key_version: 'v1',
      }).abortSignal(AbortSignal.timeout(10000));
      if (error || typeof data !== 'string') throw new Error();
      if (!valid()) { await bounded(subscription.unsubscribe()).catch(() => {}); return; }
      localStorage.setItem(storageKey, JSON.stringify({ userId, id: data, endpoint: subscription.endpoint }));
      setState('enabled');
    } catch { if (valid()) setState('error'); }
    finally { if (valid()) busy.current = false; }
  }
  async function cleanup() {
    ++generation.current; busy.current = false;
    const previous = binding();
    await Promise.allSettled([
      (async () => {
        if (previous && previous.userId === userId && supabase) await supabase.rpc('deactivate_agent_web_push', { p_subscription_id: previous.id }).abortSignal(AbortSignal.timeout(1500));
      })(),
      (async () => {
        if (!supported()) return;
        const registration = await bounded(navigator.serviceWorker.getRegistration('/sw.js'), 1500);
        const subscription = await bounded(Promise.resolve(registration?.pushManager.getSubscription()), 1500);
        if (subscription) await bounded(subscription.unsubscribe(), 1500);
      })(),
    ]);
    // Retain ownership metadata so failed cleanup cannot silently rebind an endpoint.
  }
  return { state, enable, cleanup };
}
