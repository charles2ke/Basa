/* basa - push notifications while the app is closed.
 * Registered only after someone turns reminders on. It never intercepts or
 * caches requests, so the dashboard itself loads exactly as it does without it. */

self.addEventListener('push', (event) => {
    let message = {};
    try {
        message = event.data ? event.data.json() : {};
    } catch (err) {
        /* Still show something: browsers require a visible notification per push. */
    }
    event.waitUntil(self.registration.showNotification(String(message.title || 'Basa'), {
        body: String(message.body || ''),
        tag: String(message.tag || 'basa'),
        icon: 'icon.svg'
    }));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
        const open = windows.find((client) => client.url.startsWith(self.registration.scope));
        return open ? open.focus() : self.clients.openWindow(self.registration.scope);
    }));
});
