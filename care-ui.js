/* basa - care circle tools: app lock, reminders, refills, reports, help
 * requests, wellness journal, encrypted backup and health file import.
 *
 * The rules live in care.js; this file only connects them to the page. app.js
 * passes its state and helpers to init(), so nothing here touches its internals.
 */
(function (root) {
    'use strict';

    const care = root.BasaCare;
    const doc = root.document;

    // Settings of this device only: never synced and never part of a backup
    const LOCK_KEY = 'basa-device-lock';
    const LOCK_FAILS_KEY = 'basa-device-lock-fails';
    const PERSON_KEY = 'basa-device-person';
    const NOTIFY_KEY = 'basa-notifications';
    const NOTIFIED_KEY = 'basa-notified';

    const LOCK_AFTER_HIDDEN_MS = 5 * 60 * 1000;
    const FREE_PIN_ATTEMPTS = 5;
    const HEALTH_CHUNK_BYTES = 4 * 1024 * 1024;
    const MAX_VITALS = 10;
    const MIN_PASSPHRASE = 8;

    let app = null; // helpers passed in by app.js
    let openReport = null; // 'doctor' | 'visit' | 'week'
    let serverContacts = null; // names that can receive missed-dose alerts, when a server is used
    let pendingBackup = null; // encrypted file waiting for its passphrase
    let escalationDirty = false;
    let hiddenAt = null;
    let lastDay = null;
    let subscriptionRefreshPromise = null;
    let subscriptionRefreshQueued = false;
    let notificationDisableGeneration = 0;

    const $ = (id) => doc.getElementById(id);

    function readLocal(key) {
        try {
            return JSON.parse(root.localStorage.getItem(key));
        } catch (err) {
            return null;
        }
    }

    function writeLocal(key, value) {
        try {
            if (value === null) root.localStorage.removeItem(key);
            else root.localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (err) {
            return false;
        }
    }

    // Translate a phrase and fill its %s placeholders in order
    function t(key) {
        const values = Array.prototype.slice.call(arguments, 1);
        const text = app ? app.translate(key) : key;
        return text.replace(/%s/g, () => String(values.shift()));
    }

    function isDomNode(value) {
        if (!value || typeof value !== 'object') return false;
        if (typeof root.Node !== 'undefined' && !(value instanceof root.Node)) return false;
        return value.ownerDocument === doc;
    }

    // Small DOM helper: text always goes through textContent, never through HTML
    function el(tag, className) {
        const node = doc.createElement(tag);
        if (className) node.className = className;
        Array.prototype.slice.call(arguments, 2).forEach((child) => {
            if (child === null || child === undefined || child === '') return;
            if (isDomNode(child)) {
                node.appendChild(child);
                return;
            }
            let text;
            try {
                text = String(child);
            } catch (err) {
                text = '[Invalid record]';
            }
            node.appendChild(doc.createTextNode(text));
        });
        return node;
    }

    function button(label, onClick, describedAs) {
        const node = el('button', 'px-3 py-1.5 bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 font-semibold rounded-lg text-xs transition', label);
        node.type = 'button';
        if (describedAs) node.setAttribute('aria-label', `${label}: ${describedAs}`);
        node.addEventListener('click', onClick);
        return node;
    }

    function fill(container, children, emptyText) {
        container.textContent = '';
        const safeChildren = Array.isArray(children) ? children : [];
        safeChildren.forEach((child) => {
            if (isDomNode(child)) container.appendChild(child);
            else container.appendChild(el('span', '', child));
        });
        if (safeChildren.length === 0 && emptyText) {
            container.appendChild(el(container.nodeName === 'UL' ? 'li' : 'p', 'text-xs text-gray-500', emptyText));
        }
    }

    function setStatus(id, message) {
        $(id).textContent = message;
    }

    function save() {
        app.saveState();
        app.updateUI();
    }

    function today() {
        return app.careToday();
    }

    function timeZone() {
        return app.getState().careSettings.timeZone;
    }

    function medicines() {
        return app.getState().routines.filter((routine) => isActiveRoutine(routine) && routine.category === 'medication');
    }

    function isActiveRoutine(routine) {
        return !!routine && !routine.archived && !routine.endDate;
    }

    function person() {
        const stored = readLocal(PERSON_KEY);
        if (typeof stored === 'string' && stored) return stored;
        const profile = app.getState().childProfile;
        return (profile && profile.name) || '';
    }

    function samePerson(a, b) {
        return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    }

    // Claims and alerts are only useful with a name attached
    function requirePerson() {
        const name = person();
        if (name) return name;
        app.showToast(t('Enter your name on this device first.'), 'warning');
        app.switchTab('circle');
        $('care-person').focus();
        return null;
    }

    // --- App lock ------------------------------------------------------------

    function isLocked() {
        return doc.body.classList.contains('app-locked');
    }

    function lock() {
        const record = readLocal(LOCK_KEY);
        if (!record) return;
        doc.body.classList.add('app-locked'); // hides everything else, see styles.css
        $('app-lock').classList.remove('hidden');
        $('unlock-pin').value = '';
        $('btn-unlock-biometric').classList.toggle('hidden', !record.credentialId);
        $('unlock-pin').focus();
    }

    function unlock() {
        writeLocal(LOCK_FAILS_KEY, null);
        doc.body.classList.remove('app-locked');
        $('app-lock').classList.add('hidden');
        setStatus('unlock-status', '');
        $('main-content').focus();
    }

    // Wrong attempts are counted across reloads; from the fifth one on each waits longer
    function verifyPin(pin) {
        const record = readLocal(LOCK_KEY);
        const fails = readLocal(LOCK_FAILS_KEY) || { count: 0, until: 0 };
        const wait = Math.ceil((fails.until - Date.now()) / 1000);
        if (wait > 0) return Promise.resolve(t('Too many attempts. Try again in %s seconds.', wait));
        return care.checkPin(pin, record).then((matches) => {
            if (matches) {
                writeLocal(LOCK_FAILS_KEY, null);
                return null;
            }
            const count = fails.count + 1;
            const delay = count < FREE_PIN_ATTEMPTS ? 0 : Math.min(30 * 2 ** (count - FREE_PIN_ATTEMPTS), 900) * 1000;
            writeLocal(LOCK_FAILS_KEY, { count, until: Date.now() + delay });
            return t('Wrong PIN.');
        }, () => t('This browser needs HTTPS for this feature.'));
    }

    function handleUnlock(event) {
        event.preventDefault();
        const pin = $('unlock-pin').value;
        $('unlock-pin').value = '';
        return verifyPin(pin).then((problem) => {
            if (problem) setStatus('unlock-status', problem);
            else unlock();
        });
    }

    function toBase64(buffer) {
        return root.btoa(String.fromCharCode.apply(null, new Uint8Array(buffer)));
    }

    function fromBase64(text) {
        return Uint8Array.from(root.atob(text), (char) => char.charCodeAt(0));
    }

    const randomBytes = (length) => root.crypto.getRandomValues(new Uint8Array(length));

    function biometricAvailable() {
        const api = root.PublicKeyCredential;
        if (!api || typeof api.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return Promise.resolve(false);
        return api.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
    }

    function addBiometric() {
        return root.navigator.credentials.create({
            publicKey: {
                challenge: randomBytes(32),
                rp: { name: 'Basa' },
                user: { id: randomBytes(16), name: 'basa', displayName: 'Basa' },
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' }
            }
        }).then((credential) => {
            const record = readLocal(LOCK_KEY);
            if (!record || !credential) return;
            writeLocal(LOCK_KEY, Object.assign(record, { credentialId: toBase64(credential.rawId) }));
            renderLock();
            setStatus('lock-status', t('Fingerprint or face unlock added.'));
        }).catch(() => setStatus('lock-status', t('Fingerprint or face unlock was not added.')));
    }

    function unlockWithBiometric() {
        const record = readLocal(LOCK_KEY);
        return root.navigator.credentials.get({
            publicKey: {
                challenge: randomBytes(32),
                userVerification: 'required',
                allowCredentials: [{ type: 'public-key', id: fromBase64(record.credentialId) }]
            }
        }).then((assertion) => {
            // Bit 2 of the flags byte: the device really verified the person
            const verified = (new Uint8Array(assertion.response.authenticatorData)[32] & 4) !== 0;
            if (!verified) throw new Error('not-verified');
            unlock();
        }).catch(() => setStatus('unlock-status', t('Not recognised. Use the PIN.')));
    }

    function renderLock() {
        const record = readLocal(LOCK_KEY);
        $('btn-lock-set').classList.toggle('hidden', !!record);
        $('lock-repeat-row').classList.toggle('hidden', !!record);
        $('btn-lock-remove').classList.toggle('hidden', !record);
        $('btn-lock-now').classList.toggle('hidden', !record);
        $('btn-lock-biometric').classList.add('hidden');
        if (record && !record.credentialId) {
            biometricAvailable().then((available) => {
                const current = readLocal(LOCK_KEY);
                $('btn-lock-biometric').classList.toggle('hidden', !(available && current && !current.credentialId));
            });
        }
        const number = app.getEmergencyNumbers().general;
        $('lock-emergency').textContent = number;
        $('lock-emergency').setAttribute('href', `tel:${number}`);
    }

    function handleLockForm(event) {
        event.preventDefault();
        const pin = $('lock-pin').value;
        const repeat = $('lock-pin-repeat').value;
        const clear = () => { $('lock-pin').value = ''; $('lock-pin-repeat').value = ''; };
        if (readLocal(LOCK_KEY)) {
            return verifyPin(pin).then((problem) => {
                clear();
                if (problem) return setStatus('lock-status', problem);
                writeLocal(LOCK_KEY, null);
                renderLock();
                return setStatus('lock-status', t('App lock is off.'));
            });
        }
        if (!/^\d{4,12}$/.test(pin)) return Promise.resolve(setStatus('lock-status', t('Use 4 to 12 digits.')));
        if (pin !== repeat) return Promise.resolve(setStatus('lock-status', t('The PINs do not match.')));
        return care.hashPin(pin).then((record) => {
            clear();
            const stored = writeLocal(LOCK_KEY, record);
            renderLock();
            setStatus('lock-status', stored ? t('App lock is on.') : t('This browser could not save the setting.'));
        }, () => setStatus('lock-status', t('This browser needs HTTPS for this feature.')));
    }

    // Lock before app.js draws any record
    function initLock() {
        $('unlock-form').addEventListener('submit', handleUnlock);
        $('btn-unlock-biometric').addEventListener('click', unlockWithBiometric);
        doc.addEventListener('visibilitychange', () => {
            if (doc.visibilityState === 'hidden') {
                hiddenAt = Date.now();
            } else {
                if (hiddenAt !== null && Date.now() - hiddenAt >= LOCK_AFTER_HIDDEN_MS) lock();
                hiddenAt = null;
                refreshSubscription();
            }
        });
        lock();
    }

    // --- Reminders -----------------------------------------------------------

    function notificationSettings() {
        return Object.assign({ mode: 'off', reminders: true, escalations: false, endpoint: null, pendingDeleteEndpoint: null, pendingDeleteEndpoints: [] }, readLocal(NOTIFY_KEY));
    }

    function pendingDeleteEndpoints(settings) {
        const values = Array.isArray(settings.pendingDeleteEndpoints) ? settings.pendingDeleteEndpoints.slice() : [];
        if (typeof settings.pendingDeleteEndpoint === 'string' && settings.pendingDeleteEndpoint) values.unshift(settings.pendingDeleteEndpoint);
        return Array.from(new Set(values.filter((endpoint) => typeof endpoint === 'string' && endpoint)));
    }

    function rememberPendingDelete(settings, endpoint) {
        if (typeof endpoint !== 'string' || !endpoint) return;
        const endpoints = pendingDeleteEndpoints(settings).concat(endpoint).filter((value, index, all) => all.indexOf(value) === index);
        settings.pendingDeleteEndpoints = endpoints;
        settings.pendingDeleteEndpoint = endpoints[0] || null;
        writeLocal(NOTIFY_KEY, settings);
    }

    function notificationsSupported() {
        return 'Notification' in root && 'serviceWorker' in root.navigator && root.isSecureContext !== false;
    }

    function api(path, options) {
        const database = root.BasaDB;
        return database && database.request ? database.request(path, options) : Promise.resolve(null);
    }

    function subscribe(registration, publicKey) {
        const base64 = publicKey.replace(/-/g, '+').replace(/_/g, '/');
        const options = { userVisibleOnly: true, applicationServerKey: fromBase64(base64) };
        const manager = registration.pushManager;
        return manager.subscribe(options).catch((err) => manager.getSubscription().then((old) => {
            // A subscription made for another server key has to be replaced
            if (!old) throw err;
            return old.unsubscribe().then(() => manager.subscribe(options));
        }));
    }

    // Resolves 'push' when the server will deliver reminders, 'page' when it
    // cannot, and 'offline' when the server could not be asked
    async function connectPush(settings, disableGeneration) {
        const response = await api('push');
        if (!response) return app.isServerSyncEnabled() ? 'offline' : 'page';
        if (!response.ok) return 'offline';
        const info = await response.json();
        serverContacts = Array.isArray(info.contacts) ? info.contacts : [];
        if (!info.publicKey || !('PushManager' in root)) return 'page';
        const registration = await root.navigator.serviceWorker.register('sw.js');
        await root.navigator.serviceWorker.ready;
        const subscription = await subscribe(registration, info.publicKey);
        const saved = await api('push/subscription', {
            method: 'PUT',
            body: {
                subscription: subscription.toJSON(),
                person: person(),
                language: app.getState().language,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
                reminders: settings.reminders,
                escalations: settings.escalations
            }
        });
        if (!saved) return 'offline';
        if (!saved.ok) return 'page';
        settings.endpoint = subscription.endpoint;
        const current = notificationSettings();
        if (typeof disableGeneration === 'number' && current.mode === 'off' && disableGeneration !== notificationDisableGeneration) {
            rememberPendingDelete(Object.assign({}, current, { mode: 'off', endpoint: subscription.endpoint }), subscription.endpoint);
        }
        return 'push';
    }

    async function enableNotifications() {
        if (!notificationsSupported()) return setStatus('notify-status', t('This browser cannot show notifications. On iPhone, add Basa to the home screen first.'));
        const disableGenerationAtStart = notificationDisableGeneration;
        const settings = notificationSettings();
        settings.reminders = $('notify-reminders').checked;
        settings.escalations = $('notify-escalations').checked;
        if (settings.escalations && !requirePerson()) return undefined;
        if (await root.Notification.requestPermission() !== 'granted') {
            return setStatus('notify-status', t('Notifications are blocked. Allow them in the browser settings.'));
        }
        let mode = 'page';
        try {
            mode = await connectPush(settings, disableGenerationAtStart);
            if (notificationDisableGeneration !== disableGenerationAtStart && notificationSettings().mode === 'off') {
                await disableNotifications();
                return undefined;
            }
            if (mode !== 'push') await root.navigator.serviceWorker.register('sw.js');
        } catch (err) {
            mode = 'page';
        }
        settings.mode = mode === 'push' ? 'push' : 'page';
        if (mode === 'push') {
            const fresh = notificationSettings();
            const endpoint = settings.endpoint;
            if (typeof endpoint === 'string' && endpoint) {
                const remaining = pendingDeleteEndpoints(fresh).filter((value) => value !== endpoint);
                fresh.pendingDeleteEndpoints = remaining;
                fresh.pendingDeleteEndpoint = remaining[0] || null;
            }
            fresh.endpoint = endpoint || fresh.endpoint || null;
            fresh.reminders = settings.reminders;
            fresh.escalations = settings.escalations;
            fresh.mode = 'push';
            writeLocal(NOTIFY_KEY, fresh);
        } else {
            writeLocal(NOTIFY_KEY, settings);
        }
        renderNotifications();
        setStatus('notify-status', mode === 'offline' ? t('The server could not be reached. Turn reminders on again later.') : t('Reminders are on.'));
        checkReminders();
        return undefined;
    }

    async function disableNotifications() {
        notificationDisableGeneration += 1;
        const settings = notificationSettings();
        const endpoints = pendingDeleteEndpoints(settings);
        if (typeof settings.endpoint === 'string' && settings.endpoint) {
            endpoints.push(settings.endpoint);
        }
        const uniqueEndpoints = Array.from(new Set(endpoints));
        const off = Object.assign({}, settings, {
            mode: 'off',
            pendingDeleteEndpoints: uniqueEndpoints,
            pendingDeleteEndpoint: uniqueEndpoints[0] || null
        });
        writeLocal(NOTIFY_KEY, off);
        renderNotifications();
        setStatus('notify-status', t('Reminders are off.'));
        try {
            for (const endpoint of uniqueEndpoints.slice()) {
                const removed = await api('push/subscription', { method: 'DELETE', body: { endpoint } });
                if (removed && removed.ok) {
                    const current = notificationSettings();
                    const remaining = (Array.isArray(current.pendingDeleteEndpoints) ? current.pendingDeleteEndpoints : [])
                        .filter((value) => value !== endpoint);
                    const endpointStillActive = current.mode === 'off' && current.endpoint === endpoint;
                    writeLocal(NOTIFY_KEY, Object.assign({}, current, {
                        endpoint: endpointStillActive ? null : current.endpoint,
                        pendingDeleteEndpoints: remaining,
                        pendingDeleteEndpoint: remaining[0] || null
                    }));
                }
            }
            if (notificationSettings().mode !== 'off') return;
            const registration = await root.navigator.serviceWorker.getRegistration();
            if (!registration) return;
            const subscription = registration.pushManager && await registration.pushManager.getSubscription();
            if (subscription) await subscription.unsubscribe();
            await registration.unregister();
        } catch (err) {
            /* The preference is already off; the push service drops dead subscriptions itself. */
        }
    }

    // Keep the server informed about the name, language and choices of this device
    function refreshSubscription() {
        const settings = notificationSettings();
        if (subscriptionRefreshPromise) {
            subscriptionRefreshQueued = true;
            return subscriptionRefreshPromise;
        }
        if (settings.mode === 'off' && pendingDeleteEndpoints(settings).length === 0) return Promise.resolve();
        subscriptionRefreshQueued = false;
        subscriptionRefreshPromise = (async () => {
            do {
                subscriptionRefreshQueued = false;
                let latest = notificationSettings();
                const pendingEndpoints = pendingDeleteEndpoints(latest);
                for (const endpoint of pendingEndpoints) {
                    const freshIntent = notificationSettings();
                    if (freshIntent.mode !== 'off' && freshIntent.endpoint === endpoint) {
                        const remaining = pendingDeleteEndpoints(freshIntent).filter((value) => value !== endpoint);
                        writeLocal(NOTIFY_KEY, Object.assign({}, freshIntent, {
                            pendingDeleteEndpoints: remaining,
                            pendingDeleteEndpoint: remaining[0] || null
                        }));
                        continue;
                    }
                    try {
                        const removed = await api('push/subscription', {
                            method: 'DELETE',
                            body: { endpoint }
                        });
                        if (removed && removed.ok) {
                            const fresh = notificationSettings();
                            const remaining = pendingDeleteEndpoints(fresh).filter((value) => value !== endpoint);
                            const currentEndpoint = fresh.mode === 'off' && fresh.endpoint === endpoint ? null : fresh.endpoint;
                            writeLocal(NOTIFY_KEY, Object.assign({}, fresh, {
                                endpoint: currentEndpoint,
                                pendingDeleteEndpoints: remaining,
                                pendingDeleteEndpoint: remaining[0] || null
                            }));
                        }
                    } catch (err) {
                        break;
                    }
                }
                latest = notificationSettings();
                if (latest.mode === 'off' || !notificationsSupported() || root.Notification.permission !== 'granted') break;
                try {
                    const mode = await connectPush(latest, notificationDisableGeneration);
                    if (mode === 'offline') break;
                    if (notificationSettings().mode === 'off') {
                        await disableNotifications();
                        break;
                    }
                    const fresh = notificationSettings();
                    if (fresh.mode === 'off') break;
                    fresh.mode = mode;
                    if (Object.prototype.hasOwnProperty.call(latest, 'endpoint')) fresh.endpoint = latest.endpoint;
                    writeLocal(NOTIFY_KEY, fresh);
                    renderNotifications();
                } catch (err) {
                    /* Keep the current mode and try again on reconnection or the next change. */
                }
            } while (subscriptionRefreshQueued);
        })();
        const promise = subscriptionRefreshPromise;
        promise.finally(() => {
            const retry = subscriptionRefreshQueued;
            subscriptionRefreshPromise = null;
            subscriptionRefreshQueued = false;
            if (retry) refreshSubscription();
        }).catch(() => {});
        return promise;
    }

    function changeNotificationChoice() {
        const settings = notificationSettings();
        if (settings.mode === 'off') return;
        if ($('notify-escalations').checked && !requirePerson()) $('notify-escalations').checked = false;
        settings.reminders = $('notify-reminders').checked;
        settings.escalations = $('notify-escalations').checked;
        writeLocal(NOTIFY_KEY, settings);
        refreshSubscription();
    }

    async function showNotification(message) {
        const options = { body: message.body, tag: message.tag, icon: 'icon.svg' };
        const registration = await root.navigator.serviceWorker.getRegistration();
        // Right after opting in the worker is still starting; Android only allows notifications through it
        if (registration) return (await root.navigator.serviceWorker.ready).showNotification(message.title, options);
        return new root.Notification(message.title, options);
    }

    async function testNotification() {
        const settings = notificationSettings();
        try {
            if (settings.mode === 'push') {
                const response = await api('push/test', { method: 'POST', body: { endpoint: settings.endpoint } });
                if (!response || !response.ok) throw new Error('not sent');
            } else {
                await showNotification({ title: 'Basa', body: t('Reminders are on.'), tag: 'basa-test' });
            }
            setStatus('notify-status', t('Test sent.'));
        } catch (err) {
            setStatus('notify-status', t('The test could not be sent.'));
        }
    }

    // Without a push server, reminders come from the open page itself
    function checkReminders(now) {
        const settings = notificationSettings();
        if (settings.mode !== 'page' || !notificationsSupported() || root.Notification.permission !== 'granted') return [];
        const reference = now || new Date();
        const state = app.getState();
        const rules = state.careSettings;
        const sent = readLocal(NOTIFIED_KEY) || {};
        const oldest = new Date(reference.getTime() - 7 * 86400000).toISOString();
        Object.keys(sent).forEach((key) => { if (sent[key] < oldest) delete sent[key]; });
        const due = care.dueNotifications({
            now: reference, timeZone: rules.timeZone, routines: state.routines.filter(isActiveRoutine), doseLog: state.doseLog,
            escalation: { enabled: rules.escalation, graceMinutes: rules.graceMinutes, contact: rules.contact }
        }).filter((item) => !sent[item.key] && (item.kind === 'reminder' ? settings.reminders
            : settings.escalations && samePerson(rules.contact, person())));
        due.forEach((item) => { sent[item.key] = reference.toISOString(); });
        // Without a record of what was sent, every check would repeat it
        if (!writeLocal(NOTIFIED_KEY, sent)) return [];
        due.forEach((item) => { showNotification(care.notificationText(item, state.language)).catch(() => {}); });
        return due;
    }

    function renderNotifications() {
        const settings = notificationSettings();
        const on = settings.mode !== 'off';
        $('btn-notify-on').classList.toggle('hidden', on);
        $('btn-notify-off').classList.toggle('hidden', !on);
        $('btn-notify-test').classList.toggle('hidden', !on);
        if (on) {
            $('notify-reminders').checked = settings.reminders;
            $('notify-escalations').checked = settings.escalations;
        }
        const text = {
            push: 'On: the Basa server sends reminders, also when Basa is closed.',
            page: 'On, but only while Basa stays open in this browser. For alarms with Basa closed, use a Basa server with push set up or the calendar file under Refills & Reports.',
            off: 'Off. Your browser will ask for permission. Reminders with Basa closed need a Basa server with push set up.'
        };
        setStatus('notify-mode', t(text[settings.mode]));
    }

    // --- Escalation settings ---------------------------------------------------

    function validTimeZone(zone) {
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: zone });
            return true;
        } catch (err) {
            return false;
        }
    }

    function renderEscalation() {
        const settings = app.getState().careSettings;
        if (!escalationDirty) {
            $('escalation-enabled').checked = !!settings.escalation;
            $('escalation-contact').value = settings.contact || '';
            $('escalation-grace').value = settings.graceMinutes || care.DEFAULT_GRACE_MINUTES;
            $('escalation-zone').value = settings.timeZone || '';
        }
        const names = new Set(app.getState().childProfiles.map((profile) => profile.name).concat(serverContacts || []).filter(Boolean));
        fill($('escalation-contacts'), Array.from(names).map((name) => {
            const option = el('option');
            option.value = name;
            return option;
        }));
    }

    async function handleEscalation(event) {
        event.preventDefault();
        const enabled = $('escalation-enabled').checked;
        const contact = $('escalation-contact').value.trim();
        const graceMinutes = Number($('escalation-grace').value);
        const zone = $('escalation-zone').value.trim();
        if (enabled && !contact) return app.showToast(t('Enter who should be told about missed doses.'), 'warning');
        if (!Number.isInteger(graceMinutes) || graceMinutes < 5 || graceMinutes > 720) return app.showToast(t('Use a grace period of 5 to 720 minutes.'), 'warning');
        if (zone && !validTimeZone(zone)) return app.showToast(t('Unknown time zone. Example: Asia/Kolkata'), 'warning');
        app.getState().careSettings = Object.assign({}, app.getState().careSettings, { escalation: enabled, contact, graceMinutes, timeZone: zone });
        escalationDirty = false;
        save();
        if (enabled) {
            const response = await api('push');
            const info = response && response.ok ? await response.json() : {};
            if (Array.isArray(info.contacts)) serverContacts = info.contacts;
        }
        if (enabled && !(serverContacts || []).some((name) => samePerson(name, contact))) {
            return app.showToast(t('Saved. %s will only be told after turning on missed-dose alerts under this name.', contact), 'warning');
        }
        return app.showToast(t('Escalation settings saved.'), 'success');
    }

    // --- Encrypted backup --------------------------------------------------------

    async function exportEncrypted(event) {
        event.preventDefault();
        const passphrase = $('backup-passphrase').value;
        if (passphrase.length < MIN_PASSPHRASE) return setStatus('restore-status', t('Use at least 8 characters.'));
        if (passphrase !== $('backup-passphrase-repeat').value) return setStatus('restore-status', t('The passphrases do not match.'));
        const backup = app.buildBackup();
        try {
            const file = await care.encryptBackup(backup, passphrase);
            const filename = `basa-backup-${new Date().toISOString().slice(0, 10)}.encrypted.json`;
            app.downloadFile(filename, JSON.stringify(file), 'application/json');
            $('encrypted-export-form').reset();
            setStatus('restore-status', t('Encrypted backup saved as %s', filename));
        } catch (err) {
            setStatus('restore-status', t('This browser needs HTTPS for this feature.'));
        }
        return undefined;
    }

    function readBlob(blob, method) {
        return new Promise((resolve, reject) => {
            const reader = new root.FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('unreadable'));
            reader[method](blob);
        });
    }

    // Called by the normal "Import Backup" button when the file is encrypted
    function openEncryptedBackup(backup) {
        pendingBackup = backup;
        app.switchTab('settings');
        setStatus('restore-status', t('This backup is encrypted. Enter its passphrase and choose Open Backup.'));
        $('restore-passphrase').focus();
    }

    async function restore(event) {
        event.preventDefault();
        const file = $('restore-file').files[0];
        let backup = pendingBackup;
        if (file) {
            try {
                backup = JSON.parse(await readBlob(file, 'readAsText'));
            } catch (err) {
                return setStatus('restore-status', t('That file is not a valid basa backup.'));
            }
        }
        if (!backup) return setStatus('restore-status', t('Choose a backup file first.'));
        if (care.isEncryptedBackup(backup)) {
            try {
                backup = await care.decryptBackup(backup, $('restore-passphrase').value);
            } catch (err) {
                const reasons = {
                    'wrong-passphrase': 'Wrong passphrase, or the file is damaged. Nothing was changed.',
                    'crypto-unavailable': 'This browser needs HTTPS for this feature.'
                };
                return setStatus('restore-status', t(reasons[err.message] || 'That file is not a valid basa backup.'));
            }
        }
        const restored = $('restore-merge').checked ? app.mergeBackup(backup) : app.applyBackup(backup);
        if (!restored) return setStatus('restore-status', t('That file is not a valid basa backup.'));
        pendingBackup = null;
        $('restore-form').reset();
        return setStatus('restore-status', t('Backup restored onto this device.'));
    }

    // --- Help requests -------------------------------------------------------------

    function changeRequest(id, changes) {
        const state = app.getState();
        state.helpRequests = state.helpRequests.map((request) => (request.id === id ? Object.assign({}, request, changes(request)) : request));
        save();
    }

    function addRequest(event) {
        event.preventDefault();
        const title = $('request-title').value.trim();
        if (!title) return;
        app.getState().helpRequests.push({
            id: care.newId(), title, dueDate: $('request-date').value || '', createdBy: person(), createdAt: new Date().toISOString(),
            claimRound: 0, claimedBy: '', claimedAt: null, doneAt: null, deletedAt: null
        });
        $('request-form').reset();
        save();
    }

    function visibleRequests() {
        return app.getState().helpRequests.filter((request) => !request.deletedAt);
    }

    function openRequests() {
        return visibleRequests().filter((request) => !request.doneAt)
            .sort((a, b) => {
                const aDate = typeof a.dueDate === 'string' ? a.dueDate : '';
                const bDate = typeof b.dueDate === 'string' ? b.dueDate : '';
                return (aDate || '9999').localeCompare(bDate || '9999') || String(a.createdAt).localeCompare(String(b.createdAt));
            });
    }

    function renderRequests() {
        const done = visibleRequests().filter((request) => request.doneAt)
            .sort((a, b) => String(b.doneAt).localeCompare(String(a.doneAt))).slice(0, 5);
        fill($('request-list'), openRequests().concat(done).map((request) => {
            const actions = el('div', 'flex flex-wrap gap-2 mt-2');
            if (!request.doneAt) {
                if (!request.claimedBy) {
                    actions.appendChild(button(t('I got this'), () => {
                        const name = requirePerson();
                        if (name) changeRequest(request.id, () => ({ claimedBy: name, claimedAt: new Date().toISOString() }));
                    }, request.title));
                } else {
                    actions.appendChild(button(t('Release'), () => changeRequest(request.id,
                        (current) => ({ claimRound: (Number(current.claimRound) || 0) + 1, claimedBy: '', claimedAt: null })), request.title));
                }
                actions.appendChild(button(t('Mark Done'), () => changeRequest(request.id, () => ({ doneAt: new Date().toISOString() })), request.title));
            }
            actions.appendChild(button(t('Delete'), () => changeRequest(request.id, () => ({ deletedAt: new Date().toISOString() })), request.title));
            const status = request.doneAt ? t('Done') : request.claimedBy ? t('%s is on it', request.claimedBy) : t('Nobody has claimed this yet');
            return el('li', 'p-3 bg-gray-50 border border-gray-200 rounded-lg',
                el('p', 'text-sm font-semibold text-gray-900 break-words', request.title),
                el('p', 'text-xs text-gray-500', [request.dueDate, status].filter(Boolean).join(' - ')),
                actions);
        }), t('No help requests yet.'));
    }

    // --- Wellness journal -------------------------------------------------------------

    const MOODS = { 5: 'Very good', 4: 'Good', 3: 'Okay', 2: 'Low', 1: 'Very low' };
    const APPETITES = { 3: 'Ate well', 2: 'Ate some', 1: 'Ate little' };

    function journalEntries() {
        return app.getState().wellnessJournal.filter((entry) => !entry.deletedAt)
            .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    }

    function describeEntry(entry) {
        return [
            entry.mood && MOODS[entry.mood] ? `${t('Mood')}: ${t(MOODS[entry.mood])}` : '',
            entry.appetite && APPETITES[entry.appetite] ? `${t('Appetite')}: ${t(APPETITES[entry.appetite])}` : '',
            entry.sleep !== null && entry.sleep !== undefined ? `${t('Sleep (hours)')}: ${entry.sleep}` : '',
            entry.symptoms ? `${t('Symptoms')}: ${entry.symptoms}` : '',
            entry.note || ''
        ].filter(Boolean).join(' · ');
    }

    function addJournalEntry(event) {
        event.preventDefault();
        const value = (id) => $(id).value.trim();
        const entry = {
            id: care.newId(), date: value('journal-date'), mood: Number(value('journal-mood')) || null, appetite: Number(value('journal-appetite')) || null,
            sleep: value('journal-sleep') === '' ? null : Number(value('journal-sleep')), symptoms: value('journal-symptoms'), note: value('journal-note'),
            by: person(), updatedAt: new Date().toISOString(), deletedAt: null
        };
        if (!care.isDate(entry.date) || !describeEntry(entry)) return app.showToast(t('Fill in at least one journal field.'), 'warning');
        app.getState().wellnessJournal.push(entry);
        $('journal-form').reset();
        $('journal-date').value = today();
        save();
        return undefined;
    }

    function renderJournal() {
        if (!$('journal-date').value) $('journal-date').value = today();
        fill($('journal-list'), journalEntries().map((entry) => el('li', 'p-3 bg-gray-50 border border-gray-200 rounded-lg flex justify-between items-start gap-2',
            el('div', 'min-w-0',
                el('p', 'text-xs font-bold text-gray-500', [entry.date, entry.by].filter(Boolean).join(' - ')),
                el('p', 'text-sm text-gray-700 break-words', describeEntry(entry))),
            button(t('Delete'), () => {
                const now = new Date().toISOString();
                const state = app.getState();
                state.wellnessJournal = state.wellnessJournal.map((other) => (other.id === entry.id ? Object.assign({}, other, { updatedAt: now, deletedAt: now }) : other));
                save();
            }, entry.date))), t('No journal entries yet.'));
    }

    // --- Starter plans ---------------------------------------------------------------------

    // Everyday organisation only: no medicines, doses or treatment instructions
    const TEMPLATES = [
        {
            id: 'discharge', name: 'After a hospital stay',
            routines: [['Check for new symptoms or pain', '09:00', 'routine'], ['Water and a light meal', '13:00', 'routine'], ['Gentle movement as advised', '17:00', 'therapy']],
            tasks: ['Compare the discharge medicine list with Basa', 'Book the follow-up appointment', 'Write down who to call with questions']
        },
        {
            id: 'dementia', name: 'Living with dementia',
            routines: [['Morning routine together', '09:00', 'routine'], ['Favourite music or photos', '15:00', 'therapy'], ['Evening check: doors, stove and lights', '20:30', 'routine']],
            tasks: ['Put name and phone number in the coat pocket', 'Tell trusted neighbours whom to call', 'Plan a break for the main caregiver']
        },
        {
            id: 'fall', name: 'Recovering from a fall',
            routines: [['Clear walkways and check shoes', '08:30', 'routine'], ['Exercises from the physiotherapist', '11:00', 'therapy'], ['Night light on, phone within reach', '21:00', 'routine']],
            tasks: ['Remove loose rugs and cables', 'Ask the doctor about balance and eyesight', 'Check grab bars in the bathroom']
        }
    ];

    function applyTemplate(template) {
        const state = app.getState();
        const firstId = Date.now();
        template.routines.forEach(([name, time, category], index) => {
            const source = `${template.id}-${index}`;
            if (state.routines.some((routine) => isActiveRoutine(routine) && routine.template === source)) return;
            state.routines.push({ id: firstId + index, name: t(name), time, category, dosage: '', completed: false, completedTime: null, startDate: today(), template: source });
        });
        state.routines.sort((a, b) => String(a.time).localeCompare(String(b.time)));
        template.tasks.forEach((title, index) => {
            const source = `${template.id}-${index}`;
            if (visibleRequests().some((request) => request.template === source)) return;
            state.helpRequests.push({
                id: care.newId(), title: t(title), dueDate: '', createdBy: person(), createdAt: new Date().toISOString(),
                claimRound: 0, claimedBy: '', claimedAt: null, doneAt: null, deletedAt: null, template: source
            });
        });
        save();
        app.showToast(t('Added "%s" to the routines and help requests.', t(template.name)), 'success');
    }

    function renderTemplates() {
        fill($('template-list'), TEMPLATES.map((template) => {
            const items = el('ul', 'list-disc pl-4 text-xs text-gray-600 space-y-1 flex-grow');
            template.routines.forEach(([name, time]) => items.appendChild(el('li', '', `${time} ${t(name)}`)));
            template.tasks.forEach((title) => items.appendChild(el('li', '', t(title))));
            return el('div', 'p-4 bg-gray-50 border border-gray-200 rounded-lg flex flex-col gap-3',
                el('h4', 'font-bold text-gray-900 text-sm', t(template.name)), items,
                button(t('Add This Plan'), () => applyTemplate(template), t(template.name)));
        }));
    }

    // --- Medicine stock & alerts -----------------------------------------------------------

    function stockOf(routine) {
        const state = app.getState();
        return care.stockStatus(routine, state.medStock[routine.id], state.doseLog, new Date());
    }

    function describeStock(status) {
        if (status.stale) return t('Count is too old. Please count again.');
        return t('%s left, enough for %s days', status.remaining, status.daysLeft);
    }

    function saveStock(event) {
        event.preventDefault();
        const id = $('stock-routine').value;
        const count = Number($('stock-count').value);
        const perDose = Number($('stock-dose').value);
        const warnDays = Number($('stock-warn').value);
        if (!id || $('stock-count').value === '' || !(count >= 0) || !(perDose > 0) || !(warnDays >= 0)) {
            return app.showToast(t('Choose a medicine and enter valid numbers.'), 'warning');
        }
        const now = new Date().toISOString();
        const state = app.getState();
        state.medStock = Object.assign({}, state.medStock, { [id]: { count, perDose, warnDays, countedAt: now, updatedAt: now } });
        $('stock-count').value = '';
        save();
        return app.showToast(t('Stock saved.'), 'success');
    }

    function renderStock() {
        const select = $('stock-routine');
        const selected = select.value;
        fill(select, medicines().map((routine) => {
            const option = el('option', '', `${routine.name} (${routine.time})`);
            option.value = String(routine.id);
            return option;
        }));
        if (medicines().some((routine) => String(routine.id) === selected)) select.value = selected;
        fill($('stock-list'), medicines().map((routine) => {
            const status = stockOf(routine);
            return el('li', 'p-3 bg-gray-50 border border-gray-200 rounded-lg',
                el('p', 'text-sm font-semibold text-gray-900', `${routine.name} (${routine.time})`),
                el('p', `text-xs ${status && (status.low || status.stale) ? 'text-red-600 font-bold' : 'text-gray-500'}`,
                    status ? describeStock(status) : t('Stock is not tracked.')));
        }), t('No medicines in the daily schedule.'));
    }

    function renderAlerts() {
        const state = app.getState();
        const alerts = [];
        medicines().forEach((routine) => {
            const status = stockOf(routine);
            if (status && (status.low || status.stale)) alerts.push([`💊 ${routine.name}: ${describeStock(status)}`, 'reports']);
        });
        state.vaultDocs.forEach((record) => {
            const status = care.expiryStatus(record, today());
            if (status && status.expired) alerts.push([`📄 ${t('%s expired on %s', record.title, record.expiry)}`, 'vault']);
            else if (status && status.soon) alerts.push([`📄 ${t('%s expires on %s', record.title, record.expiry)}`, 'vault']);
        });
        const unclaimed = openRequests().filter((request) => !request.claimedBy).length;
        if (unclaimed > 0) alerts.push([`🙋 ${t('Help requests waiting: %s', unclaimed)}`, 'circle']);
        $('care-alerts-card').classList.toggle('hidden', alerts.length === 0);
        fill($('care-alerts-list'), alerts.map(([text, tab]) => el('li', 'flex items-center justify-between gap-3',
            el('span', 'break-words min-w-0', text), button(t('Open'), () => app.switchTab(tab), text))));
    }

    // --- Adherence & reports -------------------------------------------------------------------

    function table(headings, rows) {
        const head = el('tr', 'border-b border-gray-300');
        headings.forEach((heading) => {
            const cell = el('th', 'py-2 pr-3 text-left text-xs font-bold text-gray-600', heading);
            cell.setAttribute('scope', 'col');
            head.appendChild(cell);
        });
        const body = el('tbody');
        rows.forEach((row) => {
            const line = el('tr', 'border-b border-gray-200 align-top');
            (Array.isArray(row) ? row : []).forEach((value) => line.appendChild(el('td', 'py-2 pr-3', value)));
            body.appendChild(line);
        });
        return el('table', 'w-full border-collapse text-sm', el('thead', '', head), body);
    }

    function adherenceFor(days) {
        const state = app.getState();
        return care.adherence({
            routines: state.routines, doseLog: state.doseLog, days, now: new Date(),
            timeZone: timeZone(), graceMinutes: state.careSettings.graceMinutes
        });
    }

    const percentText = (value) => (value === null ? '—' : `${value}%`);

    function routineLabel(routine) {
        return app.isSampleRoutine(routine) ? `${routine.name} (${t('Sample')})` : routine.name;
    }

    function adherenceTable(result, withDates) {
        const headings = [t('Medicine'), t('Taken'), t('Missed'), '%'].concat(withDates ? [t('Missed on')] : []);
        return table(headings, result.rows.map((row) => [routineLabel(row), row.taken, row.missed, percentText(row.percent)]
            .concat(withDates ? [row.missedDates.join(', ')] : [])));
    }

    function reportDays() {
        return Number($('report-days').value) || 30;
    }

    function renderAdherence() {
        const result = adherenceFor(reportDays());
        fill($('adherence-list'), result.rows.length === 0 ? [] : [
            el('p', 'font-semibold text-gray-900 mb-2', t('%s taken, %s missed (%s)', result.taken, result.missed, percentText(result.percent))),
            adherenceTable(result, false)
        ], t('No medicines in the daily schedule.'));
    }

    function section(title) {
        const node = el('section', 'space-y-2', el('h3', 'font-bold text-gray-900 text-sm', title));
        Array.prototype.slice.call(arguments, 1).forEach((child) => { if (child) node.appendChild(child); });
        return node;
    }

    function lines(items, emptyText) {
        const list = el('ul', 'list-disc pl-5 space-y-1');
        fill(list, items.map((item) => el('li', 'break-words', item)), emptyText);
        return list;
    }

    // Reports for a doctor never contain made-up readings
    function realVitals(from) {
        const all = app.getState().vitals.filter((vital) => !from || String(vital.date) >= from);
        const real = all.filter((vital) => !app.isSimulatedVital(vital) && !app.isSampleVital(vital));
        return { real, omitted: all.length - real.length };
    }

    function trendLine(values, label) {
        const svgNamespace = 'http://www.w3.org/2000/svg';
        const svg = doc.createElementNS(svgNamespace, 'svg');
        const low = Math.min.apply(null, values);
        const span = Math.max.apply(null, values) - low || 1;
        svg.setAttribute('viewBox', '0 0 100 24');
        svg.setAttribute('width', '100');
        svg.setAttribute('height', '24');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', `${label}: ${values.join(', ')}`);
        const line = doc.createElementNS(svgNamespace, 'polyline');
        line.setAttribute('points', values.map((value, i) => `${(2 + 96 * i / Math.max(1, values.length - 1)).toFixed(1)},${(22 - 20 * (value - low) / span).toFixed(1)}`).join(' '));
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', '#4f46e5');
        line.setAttribute('stroke-width', '2');
        svg.appendChild(line);
        return svg;
    }

    function vitalsSection(from) {
        const { real, omitted } = realVitals(from);
        const metrics = [['Systolic (mmHg)', 'systolic'], ['Diastolic (mmHg)', 'diastolic'], ['Heart Rate (bpm)', 'pulse'], ['Glucose (mg/dL)', 'glucose'], ['Temperature (°C)', 'temp']];
        const rows = metrics.map(([label, key]) => {
            const values = real.map((vital) => vital[key]).filter((value) => value !== null && value !== undefined && value !== '').map(Number).filter(isFinite);
            if (values.length === 0) return null;
            const average = values.reduce((sum, value) => sum + value, 0) / values.length;
            return [t(label), values[values.length - 1], Math.min.apply(null, values), Math.round(average * 10) / 10, Math.max.apply(null, values), trendLine(values, t(label))];
        }).filter(Boolean);
        return section(t('Vitals'),
            rows.length > 0 ? table([t('Measurement'), t('Latest'), t('Lowest'), t('Average'), t('Highest'), t('Trend')], rows) : el('p', '', t('No real readings in this period.')),
            el('p', 'text-xs text-gray-600', t('Based on %s readings. Basa keeps only the latest 10.', real.length)),
            omitted > 0 ? el('p', 'text-xs text-gray-600', t('Left out: %s sample or simulated readings.', omitted)) : null);
    }

    function journalSection(from) {
        return section(t('Wellness Journal'), lines(journalEntries().filter((entry) => entry.date >= from).map((entry) => `${entry.date}: ${describeEntry(entry)}`), t('No journal entries yet.')));
    }

    function questionsSection() {
        const questions = app.getState().visitQuestions.split('\n').map((line) => line.trim()).filter(Boolean);
        return section(t('Questions for the next appointment'), lines(questions, t('None')));
    }

    const AUTOMATIC_AUTHORS = ['System Broadcast', 'Self (Parent)', 'Basa Sync', 'Geofence Automated Alert', 'Smart Home AI Guardian', 'Brain Exercise Hub', 'Voice Assistant (Microphone)'];

    function notesSection(from) {
        const notes = app.getState().careNotes.filter((note) => String(note.timestamp).slice(0, 10) >= from
            && AUTOMATIC_AUTHORS.indexOf(note.author) === -1 && !app.isSampleNote(note) && !/(^|\s)(🚨|✅ EMERGENCY)/.test(note.text));
        return section(t('Care notes'), lines(notes.map((note) => `${String(note.timestamp).slice(0, 10)} ${note.author}: ${note.text}`), t('None')));
    }

    function doctorReport() {
        const days = reportDays();
        const result = adherenceFor(days);
        return [section(t('Doses Taken'), adherenceTable(result, true), el('p', 'text-xs text-gray-600', t('As recorded in Basa. An unticked dose counts as missed.'))),
            vitalsSection(result.from), journalSection(result.from), notesSection(result.from), questionsSection()];
    }

    function visitSummary() {
        const from = care.addDays(today(), -14);
        const medicineLines = medicines().map((routine) => [routineLabel(routine), routine.dosage, routine.time].filter(Boolean).join(' - '));
        return [section(t('Medicines'), lines(medicineLines, t('None'))), vitalsSection(null), journalSection(from), questionsSection()];
    }

    function weekPlan() {
        const state = app.getState();
        const rows = [];
        for (let day = 0; day < 7; day += 1) {
            const date = care.addDays(today(), day);
            const weekday = new Date(`${date}T00:00:00Z`).toLocaleDateString(state.language, { weekday: 'long', timeZone: 'UTC' });
            const routines = state.routines.filter((routine) => isActiveRoutine(routine) && (!routine.startDate || routine.startDate <= date))
                .slice().sort((a, b) => String(a.time).localeCompare(String(b.time))).map((routine) => el('div', '', `☐ ${routine.time} ${routineLabel(routine)}`));
            const events = state.careEvents.filter((item) => item.date === date).map((item) => el('div', '', [item.name, item.assignee].filter(Boolean).join(' - ')))
                .concat(openRequests().filter((request) => request.dueDate === date).map((request) => el('div', '', [request.title, request.claimedBy].filter(Boolean).join(' - '))));
            const wrap = (items) => el.apply(null, ['div', ''].concat(items));
            rows.push([`${weekday}, ${date}`, wrap(routines), wrap(events)]);
        }
        return [table([t('Day'), t('Routines'), t('Appointments and help')], rows)];
    }

    const REPORTS = {
        doctor: { title: 'Doctor Report', build: doctorReport },
        visit: { title: 'Appointment Summary', build: visitSummary },
        week: { title: 'Week Plan', build: weekPlan }
    };

    function renderReport() {
        $('report-card').classList.toggle('hidden', !openReport);
        if (!openReport) return;
        const report = REPORTS[openReport];
        const subtitle = openReport === 'doctor' ? `${adherenceFor(reportDays()).from} – ${today()}` : today();
        fill($('report-preview'), [el('header', '', el('h2', 'font-bold text-gray-900 text-lg', `Basa: ${t(report.title)}`), el('p', 'text-xs text-gray-600', subtitle))].concat(report.build()));
    }

    function showReport(name) {
        openReport = name;
        renderReport();
        if (name) $('report-preview').focus();
    }

    // While a report is open, print the report instead of the dashboard around it
    function preparePrint() {
        let node = $('report-card');
        if (!openReport || isLocked() || $('panel-reports').classList.contains('hidden')) return;
        while (node && node !== doc.body) {
            Array.from(node.parentNode.children).forEach((sibling) => { if (sibling !== node) sibling.classList.add('print-hidden'); });
            node = node.parentNode;
        }
    }

    function finishPrint() {
        doc.querySelectorAll('.print-hidden:not([data-print-hidden])').forEach((node) => node.classList.remove('print-hidden'));
    }

    function exportCalendar() {
        const state = app.getState();
        const requests = openRequests().filter((request) => request.dueDate)
            .map((request) => ({
                id: `request-${typeof request.id === 'string' || typeof request.id === 'number' ? request.id : ''}`,
                name: typeof request.title === 'string' ? request.title : String(request.title == null ? '' : request.title),
                date: typeof request.dueDate === 'string' ? request.dueDate : '',
                assignee: typeof request.claimedBy === 'string' ? request.claimedBy : '',
                category: t('Help Requests')
            })).filter((request) => request.date);
        app.downloadFile('basa-calendar.ics', care.buildIcs({
            routines: state.routines.filter(isActiveRoutine), events: state.careEvents.concat(requests), now: new Date(), timeZone: timeZone()
        }), 'text/calendar');
    }

    // --- Apple Health / Samsung Health files -----------------------------------------------------

    async function parseHealthFile(file) {
        if (/\.csv$/i.test(file.name)) return care.parseSamsungHealth(await readBlob(file, 'readAsText'));
        const parser = care.createAppleHealthParser();
        const decoder = new root.TextDecoder();
        for (let start = 0; start < file.size; start += HEALTH_CHUNK_BYTES) {
            const bytes = await readBlob(file.slice(start, start + HEALTH_CHUNK_BYTES), 'readAsArrayBuffer');
            parser.push(decoder.decode(bytes, { stream: true }));
        }
        return parser.entries();
    }

    // Only 10 readings are kept: hand-typed ones first, then the newest imported
    // ones, and demo values only in what is left
    function mergeHealthEntries(entries) {
        const state = app.getState();
        const vitals = state.vitals.slice();
        entries.forEach((entry) => {
            const index = vitals.findIndex((vital) => vital.date === entry.date && vital.source === entry.source);
            if (index === -1) return vitals.push(entry);
            const merged = Object.assign({}, vitals[index]);
            Object.keys(entry).forEach((key) => { if (entry[key] !== null) merged[key] = entry[key]; });
            vitals[index] = merged;
            return undefined;
        });
        const rank = (vital) => (app.isSimulatedVital(vital) || app.isSampleVital(vital) ? 2 : vital.source ? 1 : 0);
        state.vitals = vitals.sort((a, b) => rank(a) - rank(b) || String(b.date).localeCompare(String(a.date))).slice(0, MAX_VITALS);
        app.trimVitals();
        return state.vitals.filter((vital) => rank(vital) === 1).length;
    }

    async function importHealth(event) {
        const input = event.target;
        const files = Array.from(input.files || []);
        if (files.length === 0) return;
        setStatus('health-import-status', t('Reading the file...'));
        try {
            let entries = [];
            for (const file of files) entries = entries.concat(await parseHealthFile(file));
            if (entries.length === 0) {
                setStatus('health-import-status', t('No supported readings were found in that file.'));
            } else {
                const kept = mergeHealthEntries(entries);
                save();
                app.renderVitalsChart('bp');
                setStatus('health-import-status', t('Imported. %s days of readings are shown; Basa keeps 10 readings and never drops typed ones for imported ones.', kept));
            }
        } catch (err) {
            setStatus('health-import-status', t('That file could not be read.'));
        }
        input.value = '';
    }

    // --- Rendering & start-up ------------------------------------------------------------------------

    // The page translator skips <option>, so translate the fixed choices here
    function translateOptions() {
        doc.querySelectorAll('#journal-mood option, #journal-appetite option, #report-days option').forEach((option) => {
            if (!option.dataset.english) option.dataset.english = option.textContent;
            option.textContent = t(option.dataset.english);
        });
    }

    function render() {
        if (!app) return;
        translateOptions();
        if (doc.activeElement !== $('care-person')) $('care-person').value = person();
        if (doc.activeElement !== $('visit-questions')) $('visit-questions').value = app.getState().visitQuestions;
        renderAlerts();
        renderRequests();
        renderJournal();
        renderTemplates();
        renderStock();
        renderAdherence();
        renderReport();
        renderNotifications();
        renderEscalation();
        renderLock();
    }

    function tick() {
        const day = today();
        if (lastDay !== null && day !== lastDay) app.updateUI(); // a new day starts with open routines
        lastDay = day;
        checkReminders();
        refreshSubscription();
    }

    function init(helpers) {
        app = helpers;
        const on = (id, type, handler) => $(id).addEventListener(type, handler);
        root.addEventListener('online', refreshSubscription);

        on('care-person', 'change', () => {
            writeLocal(PERSON_KEY, $('care-person').value.trim() || null);
            refreshSubscription();
        });
        on('request-form', 'submit', addRequest);
        on('journal-form', 'submit', addJournalEntry);
        on('stock-form', 'submit', saveStock);
        on('report-days', 'change', () => { renderAdherence(); renderReport(); });
        on('visit-questions', 'change', () => {
            app.getState().visitQuestions = $('visit-questions').value;
            save();
        });
        on('btn-report-doctor', 'click', () => showReport('doctor'));
        on('btn-report-visit', 'click', () => showReport('visit'));
        on('btn-report-week', 'click', () => showReport('week'));
        on('btn-report-close', 'click', () => { showReport(null); $('btn-report-doctor').focus(); });
        on('btn-report-print', 'click', () => root.print());
        on('btn-export-ics', 'click', exportCalendar);
        on('btn-notify-on', 'click', enableNotifications);
        on('btn-notify-off', 'click', disableNotifications);
        on('btn-notify-test', 'click', testNotification);
        on('notify-reminders', 'change', changeNotificationChoice);
        on('notify-escalations', 'change', changeNotificationChoice);
        on('escalation-form', 'input', () => { escalationDirty = true; });
        on('escalation-form', 'submit', handleEscalation);
        on('encrypted-export-form', 'submit', exportEncrypted);
        on('restore-form', 'submit', restore);
        on('lock-form', 'submit', handleLockForm);
        on('btn-lock-now', 'click', lock);
        on('btn-lock-biometric', 'click', addBiometric);
        on('health-import-file', 'change', importHealth);
        root.addEventListener('beforeprint', preparePrint);
        root.addEventListener('afterprint', finishPrint);
        root.addEventListener('basa-token-unlocked', refreshSubscription);

        if (Intl.supportedValuesOf) {
            fill($('time-zones'), Intl.supportedValuesOf('timeZone').map((zone) => {
                const option = el('option');
                option.value = zone;
                return option;
            }));
        }
        root.setInterval(tick, 30000);
        root.setTimeout(() => { tick(); refreshSubscription(); }, 0);
        // A changed language also changes the language of pushed reminders
        on('language-select', 'change', refreshSubscription);
    }

    const BasaCareUI = { init, render, lock, openEncryptedBackup, checkReminders, applyTemplate, TEMPLATES };
    root.BasaCareUI = BasaCareUI;
    if (typeof module !== 'undefined' && module.exports) module.exports = BasaCareUI;

    if (care && $('app-lock')) initLock();
}(window));
