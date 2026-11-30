self.addEventListener('install', event => { event.waitUntil(self.skipWaiting()); });
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()); });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Temporary diagnostics: only fixed states and one-way identifiers reach logs.
async function fingerprint(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const diagnostic = { event: 'jai_push_worker' };
    const log = (stage, result) => console.info(JSON.stringify({ ...diagnostic, stage, result }));
    log('received', 'yes');
    // Read-only; never register, update or unsubscribe during diagnostics.
    const subscriptionDiagnostic = self.registration.pushManager.getSubscription().then(async subscription => {
      if (subscription) diagnostic.subscription_fingerprint = await fingerprint(subscription.endpoint);
      log('subscription', subscription ? 'present' : 'absent');
    }).catch(() => log('subscription', 'unavailable'));
    let data;
    try {
      if (!event.data) { log('parse', 'no_data'); await subscriptionDiagnostic; return; }
      if (event.data.text().length > 2048) { log('parse', 'too_large'); await subscriptionDiagnostic; return; }
      data = event.data.json();
    } catch { log('parse', 'invalid_json'); await subscriptionDiagnostic; return; }
    log('parse', 'passed');
    if (!data || data.title !== 'JAI Support' || typeof data.body !== 'string' || data.body.length > 200 ||
      !uuid.test(data.notificationId) || !uuid.test(data.conversationId) ||
      data.url !== `/#inbox?conversation=${data.conversationId}`) {
      log('validation', 'rejected'); await subscriptionDiagnostic; return;
    }
    log('validation', 'passed');
    // Old queued payloads may omit the field. Invalid badge metadata never hides an alert.
    if (Number.isInteger(data.unreadTotal) && data.unreadTotal >= 0 && data.unreadTotal <= 1000000) {
      try {
        if (data.unreadTotal > 0 && typeof self.navigator.setAppBadge === 'function') await self.navigator.setAppBadge(data.unreadTotal);
        else if (data.unreadTotal === 0 && typeof self.navigator.clearAppBadge === 'function') await self.navigator.clearAppBadge();
      } catch { /* Unsupported device policy must not suppress the notification. */ }
    }
    const notificationDiagnostic = fingerprint(data.notificationId).then(value => {
      diagnostic.notification_fingerprint = value;
      log('correlation', 'ready');
    }).catch(() => log('correlation', 'unavailable'));
    log('showNotification', 'called');
    try {
      await self.registration.showNotification('JAI Support', {
        body: data.body, tag: `jai:${data.notificationId}`, renotify: false,
        data: { conversationId: data.conversationId }
      });
      log('showNotification', 'fulfilled');
    } catch (error) {
      const allowed = ['NotAllowedError', 'TypeError', 'InvalidStateError', 'NotSupportedError', 'AbortError', 'SecurityError'];
      log('showNotification', allowed.includes(error?.name) ? error.name : 'OTHER');
      // Do not rethrow a raw browser error into production logs.
    } finally {
      await Promise.all([subscriptionDiagnostic, notificationDiagnostic]);
      log('trace', 'complete');
    }
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const id = event.notification.data?.conversationId;
    if (typeof id !== 'string' || !uuid.test(id)) return;
    const url = new URL(`/#inbox?conversation=${id}`, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) { const navigated = await existing.navigate(url); if (navigated) { await navigated.focus(); return; } }
    await self.clients.openWindow(url);
  })());
});
