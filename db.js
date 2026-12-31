// basa - Persistence layer
//
// All application data is stored in PouchDB, a free and open source NoSQL
// document database that runs directly in the browser on top of IndexedDB
// (the same storage engine used by mobile browsers and hybrid apps).
//
// PouchDB is asynchronous, so a synchronous localStorage mirror is kept in
// step with every write. The mirror lets the dashboard paint instantly on
// startup (and keeps working in environments where IndexedDB is unavailable,
// such as private browsing modes or the JSDOM test runner) while PouchDB
// remains the durable, syncable source of truth.
//
// When the page is served by the Basa API server (server/), the server injects
// <meta name="basa-api" content="api/v1">. Only then are writes also pushed to
// that same-origin REST API and hydrate() merges the server copy, newest
// `updatedAt` wins. sync() repeats that merge later (it works without PouchDB).
// The optional API token is encrypted with a user-managed passphrase and
// unlocked into memory for the current session.
// Static hosting (GitHub Pages, file://) never contacts it.

(function (global) {
    'use strict';

    const DB_NAME = 'basa';
    const KEY_PREFIX = 'basa_';
    // Per-key write timestamps, used to keep the synchronous mirror from being
    // overwritten by an older PouchDB document during rehydration.
    const META_KEY = 'basa__meta';

    // Optional API token for servers started with BASA_API_TOKEN.
    const API_TOKEN_KEY = 'basa__apiToken';
    const ENCRYPTED_API_TOKEN_KEY = 'basa__apiTokenEncrypted';
    const TOKEN_KEY_ITERATIONS = 600000;
    let apiToken = '';
    let apiTokenRecord = null;
    let tokenOperation = 0;
    let knownStoredApiToken = false;
    const AUTH_SCHEME = 'Bearer';
    // Set once this browser has merged the server copy at least once.
    const API_SYNCED_KEY = 'basa__apiSynced';

    let pouch = null;
    let writeChain = Promise.resolve();
    // Remote pushes are enabled after the first successful merge in hydrate().
    let remoteReady = false;
    // Last serialised value known to be on the server, per key (skips no-op PUTs).
    const remoteSnapshot = {};
    // Outcome of the latest sync: 'idle' | 'ok' | 'unauthorized' | 'rejected' | 'offline'.
    let syncStatus = 'idle';
    let lastSyncedAt = null;
    // Shared promise so overlapping sync requests do not run twice.
    let syncInFlight = null;

    function hasLocalStorage() {
        try {
            return typeof global.localStorage !== 'undefined' && global.localStorage !== null;
        } catch (err) {
            return false;
        }
    }

    function tokenCrypto() {
        const crypto = global.crypto;
        if (!crypto || !crypto.subtle || typeof crypto.getRandomValues !== 'function' ||
            typeof global.TextEncoder !== 'function' || typeof global.TextDecoder !== 'function') {
            throw new Error('Token encryption unavailable');
        }
        return crypto;
    }

    // Remove legacy plaintext when storage permits; only retain it in this
    // session after successful removal and when encryption is available.
    try {
        if (hasLocalStorage()) {
            const legacy = global.localStorage.getItem(API_TOKEN_KEY);
            global.localStorage.removeItem(API_TOKEN_KEY);
            knownStoredApiToken = global.localStorage.getItem(ENCRYPTED_API_TOKEN_KEY) !== null;
            if (legacy && !knownStoredApiToken && global.localStorage.getItem(API_TOKEN_KEY) === null) {
                tokenCrypto();
                apiToken = legacy.trim();
            }
        }
    } catch (err) {
        apiToken = '';
    }

    function lockApiToken() {
        apiToken = '';
        apiTokenRecord = null;
    }

    function currentApiToken() {
        try {
            tokenCrypto();
            if (!hasLocalStorage() ||
                global.localStorage.getItem(ENCRYPTED_API_TOKEN_KEY) !== apiTokenRecord) {
                lockApiToken();
            }
        } catch (err) {
            lockApiToken();
        }
        return apiToken;
    }

    function apiTokenLocked() {
        try {
            if (!hasLocalStorage()) return knownStoredApiToken;
            knownStoredApiToken = global.localStorage.getItem(ENCRYPTED_API_TOKEN_KEY) !== null;
            return knownStoredApiToken && !currentApiToken();
        } catch (err) {
            return knownStoredApiToken;
        }
    }

    function tokenBytes(value, length) {
        if (!Array.isArray(value) || (length ? value.length !== length : value.length < 17) ||
            !value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
            throw new Error('Invalid encrypted token');
        }
        return new Uint8Array(value);
    }

    async function deriveTokenKey(crypto, passphrase, salt) {
        const material = await crypto.subtle.importKey(
            'raw', new global.TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']
        );
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: TOKEN_KEY_ITERATIONS },
            material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
        );
    }

    function mirrorMatchesValue(rawMirror, value, mirrorValue) {
        if (rawMirror === mirrorValue) return true;
        if (typeof value !== 'string') return false;
        if (rawMirror === value) return true;
        try {
            return JSON.parse(rawMirror) === value;
        } catch (err) {
            return false;
        }
    }

    // Lazily create the PouchDB handle. Returns null when PouchDB is not loaded.
    function getPouch() {
        if (pouch) return pouch;
        if (typeof global.PouchDB === 'undefined') return null;
        try {
            pouch = new global.PouchDB(DB_NAME);
        } catch (err) {
            pouch = null;
        }
        return pouch;
    }

    function docId(key) {
        return `${KEY_PREFIX}${key}`;
    }

    function parseMirror(key) {
        const raw = readMirror(key);
        if (raw === null || raw === undefined) return undefined;
        try {
            return JSON.parse(raw);
        } catch (err) {
            return undefined;
        }
    }

    function mergeLocalValue(key, current, incoming) {
        if (key !== 'doseLog' || !global.BasaCare ||
            typeof global.BasaCare.mergeCollection !== 'function') return incoming;
        return global.BasaCare.mergeCollection(key, current, incoming);
    }

    function sameCollectionValue(key, a, b) {
        const care = global.BasaCare;
        if (key === 'doseLog' && care && typeof care.serialise === 'function') {
            return care.serialise(a) === care.serialise(b);
        }
        return JSON.stringify(a) === JSON.stringify(b);
    }

    function laterTimestamp(a, b) {
        return a && b ? (a > b ? a : b) : (a || b);
    }

    function putLocal(db, key, value, timestamp, attempt) {
        return db.get(docId(key)).catch(() => null).then((existing) => {
            const merged = key === 'doseLog' ? mergeLocalValue(key, existing && existing.value, value) : value;
            const writeTimestamp = key === 'doseLog'
                ? laterTimestamp(timestamp, laterTimestamp(existing && existing.updatedAt, readMeta()[key]))
                : timestamp;
            return db.put({
                _id: docId(key),
                _rev: existing ? existing._rev : undefined,
                value: merged,
                updatedAt: writeTimestamp
            }).then(() => {
                if (key === 'doseLog') {
                    const latest = mergeLocalValue(key, parseMirror(key), merged);
                    writeMirror(key, JSON.stringify(latest));
                    writeMeta(key, laterTimestamp(writeTimestamp, readMeta()[key]));
                }
                return true;
            }).catch((err) => {
                if (key === 'doseLog' && err && err.status === 409 && attempt < 5) {
                    return putLocal(db, key, merged, writeTimestamp, attempt + 1);
                }
                return false;
            });
        });
    }

    function readMirror(key) {
        if (!hasLocalStorage()) return null;
        try {
            return global.localStorage.getItem(docId(key));
        } catch (err) {
            return null;
        }
    }

    function writeMirror(key, rawValue) {
        if (!hasLocalStorage()) return;
        try {
            global.localStorage.setItem(docId(key), rawValue);
        } catch (err) {
            /* Storage full or blocked - PouchDB still holds the data. */
        }
    }

    function readMeta() {
        if (!hasLocalStorage()) return {};
        try {
            return JSON.parse(global.localStorage.getItem(META_KEY)) || {};
        } catch (err) {
            return {};
        }
    }

    function writeMeta(key, timestamp) {
        if (!hasLocalStorage()) return;
        try {
            const meta = readMeta();
            meta[key] = timestamp;
            global.localStorage.setItem(META_KEY, JSON.stringify(meta));
        } catch (err) {
            /* Nothing to do - the timestamp is only an optimisation. */
        }
    }

    // Persist a value into PouchDB. Writes are serialised to avoid document
    // update conflicts when several keys are saved in the same tick.
    function persist(key, value, timestamp) {
        const db = getPouch();
        if (!db) return Promise.resolve(false);

        writeChain = writeChain
            .then(() => putLocal(db, key, value, timestamp, 0))
            .catch(() => false);

        return writeChain;
    }

    // Base URL of the same-origin Basa API, or null when the page is static.
    function apiBase() {
        if (typeof global.fetch !== 'function' || !global.document) return null;
        const meta = global.document.querySelector('meta[name="basa-api"]');
        const base = meta && meta.getAttribute('content');
        return base ? base.replace(/\/+$/, '') : null;
    }

    function apiHeaders() {
        const headers = { 'Content-Type': 'application/json' };
        const token = currentApiToken();
        if (token) headers.Authorization = `${AUTH_SCHEME} ${token}`;
        return headers;
    }

    function apiCredential() {
        return {
            operation: tokenOperation,
            record: readFlag(ENCRYPTED_API_TOKEN_KEY),
            token: currentApiToken()
        };
    }

    function apiCredentialMatches(credential) {
        return credential.operation === tokenOperation &&
            credential.record === readFlag(ENCRYPTED_API_TOKEN_KEY) &&
            credential.token === currentApiToken();
    }

    function reportPushFailure(status) {
        if (syncStatus === 'unauthorized') return;
        if (status === 'unauthorized' || status === 'rejected' || syncStatus !== 'rejected') {
            syncStatus = status;
        }
    }

    // Push one collection to the server. Pushes wait until hydrate() has merged
    // the server copy once, so start-up writes of seed data cannot overwrite it.
    // Resolves true when the server holds the value. A 409 means the server
    // already has a newer copy, which the next sync picks up.
    function pushRemote(key, value, timestamp) {
        const base = apiBase();
        if (!base || !remoteReady || apiTokenLocked()) return Promise.resolve(false);
        const credential = apiCredential();
        const serialised = JSON.stringify(value);
        if (remoteSnapshot[key] === serialised) return Promise.resolve(true);
        return Promise.resolve()
            .then(() => !apiCredentialMatches(credential) || apiTokenLocked() ? null :
                global.fetch(`${base}/collections/${encodeURIComponent(key)}`, {
                    method: 'PUT',
                    headers: apiHeaders(),
                    body: JSON.stringify({ value: value, updatedAt: timestamp })
                }))
            .then((res) => {
                if (!apiCredentialMatches(credential)) return false;
                if (res && res.ok) {
                    remoteSnapshot[key] = serialised;
                } else if (res && (res.status === 401 || res.status === 403)) {
                    reportPushFailure('unauthorized');
                } else if (res) {
                    reportPushFailure('rejected');
                } else {
                    reportPushFailure('offline');
                }
                return !!(res && res.ok);
            })
            .catch(() => {
                if (apiCredentialMatches(credential)) reportPushFailure('offline');
                return false;
            });
    }

    // Fetch every collection from the server as { key: { value, updatedAt } },
    // or null when the server cannot be reached.
    function pullRemote() {
        const base = apiBase();
        const credential = apiCredential();
        syncStatus = 'idle';
        return Promise.resolve()
            .then(() => !apiCredentialMatches(credential) || apiTokenLocked() ? null :
                global.fetch(`${base}/collections`, { headers: apiHeaders() }))
            .then((res) => {
                if (!apiCredentialMatches(credential)) return null;
                if (res && (res.status === 401 || res.status === 403)) {
                    syncStatus = 'unauthorized';
                    return null;
                }
                return res && res.ok ? res.json() : null;
            })
            .then((data) => {
                if (!apiCredentialMatches(credential)) return null;
                if (data && typeof data === 'object' && !Array.isArray(data)) return data;
                if (syncStatus !== 'unauthorized') syncStatus = 'offline';
                return null;
            })
            .catch(() => {
                if (apiCredentialMatches(credential)) syncStatus = 'offline';
                return null;
            });
    }

    // Write locally (mirror + PouchDB) and to the server, resolving with the
    // PouchDB result so callers keep the previous contract.
    // Unchanged values are skipped so re-saving the whole state does not make
    // stale collections look newer than edits made on other devices.
    function save(key, value, mirrorValue) {
        const rawMirror = readMirror(key);
        const localValue = key === 'doseLog' ? mergeLocalValue(key, parseMirror(key), value) : value;
        const localMirrorValue = key === 'doseLog' ? JSON.stringify(localValue) : mirrorValue;
        if (mirrorMatchesValue(rawMirror, localValue, localMirrorValue) && readMeta()[key]) return Promise.resolve(true);
        const timestamp = new Date().toISOString();
        // The localStorage fallback has no atomic compare-and-swap. App-level
        // storage-event reconciliation is needed across tabs, and still cannot
        // serialize a true simultaneous read/merge/write race by itself.
        writeMirror(key, localMirrorValue);
        writeMeta(key, key === 'doseLog' ? laterTimestamp(timestamp, readMeta()[key]) : timestamp);
        return Promise.all([persist(key, localValue, timestamp), pushRemote(key, localValue, timestamp)])
            .then((results) => results[0]);
    }

    function readFlag(key) {
        if (!hasLocalStorage()) return null;
        try {
            return global.localStorage.getItem(key);
        } catch (err) {
            return null;
        }
    }

    function mergeableCollection(key) {
        return !!(global.BasaCare && global.BasaCare.isMergeable(key));
    }

    // Merge the server copy into `data`. On a device's first sync the server
    // wins; afterwards the newest `updatedAt` wins and newer local documents
    // (e.g. written while offline) are pushed back to the server.
    // Collections with their own merge rule (doses taken, help requests, ...)
    // keep the changes of both sides whatever the timestamps say.
    function mergeRemote(data, onlyChanges) {
        if (!apiBase()) return Promise.resolve(data);
        const credential = apiCredential();
        return pullRemote().then((remote) => {
            if (!remote || !apiCredentialMatches(credential)) return data; // offline or superseded
            const firstSync = readFlag(API_SYNCED_KEY) === null;
            const meta = readMeta();
            const pushes = [];
            const remotePushes = [];
            const mergedPushes = [];
            Object.keys(remote).forEach((key) => {
                const doc = remote[key];
                if (!doc || typeof doc.updatedAt !== 'string' || !('value' in doc)) return;
                remoteSnapshot[key] = JSON.stringify(doc.value);
                const localTimestamp = meta[key];
                const currentMirror = readMirror(key);
                if (mergeableCollection(key)) {
                    const care = global.BasaCare;
                    const local = BasaDB.get(key, undefined);
                    const merged = care.mergeCollection(key, local, doc.value);
                    const newest = localTimestamp > doc.updatedAt ? localTimestamp : doc.updatedAt;
                    const changedHere = care.serialise(merged) !== care.serialise(local);
                    if (changedHere) {
                        writeMirror(key, JSON.stringify(merged));
                        writeMeta(key, newest);
                        pushes.push(persist(key, merged, newest));
                    }
                    if (changedHere || !onlyChanges) data[key] = merged;
                    if (care.serialise(merged) !== care.serialise(doc.value)) mergedPushes.push([key, merged, newest]);
                    return;
                }
                const sameValue = mirrorMatchesValue(currentMirror, doc.value, JSON.stringify(doc.value));
                if (!firstSync && localTimestamp && localTimestamp > doc.updatedAt) return;
                if (localTimestamp === doc.updatedAt && sameValue) {
                    if (!onlyChanges) data[key] = doc.value;
                    return;
                }
                if (!onlyChanges || !sameValue) {
                    data[key] = doc.value;
                }
                writeMirror(key, JSON.stringify(doc.value));
                writeMeta(key, doc.updatedAt);
                pushes.push(persist(key, doc.value, doc.updatedAt));
            });
            remoteReady = true;
            mergedPushes.forEach(([key, value, timestamp]) => remotePushes.push(pushRemote(key, value, timestamp)));
            Object.keys(meta).forEach((key) => {
                const doc = remote[key];
                if (doc && typeof doc.updatedAt === 'string' && (firstSync || mergeableCollection(key) || doc.updatedAt >= meta[key])) return;
                const raw = readMirror(key);
                if (raw === null || raw === undefined) return;
                let value;
                try {
                    value = JSON.parse(raw);
                } catch (err) {
                    value = raw; // legacy unquoted string written by setString()
                }
                remotePushes.push(pushRemote(key, value, meta[key]));
            });
            if (hasLocalStorage()) {
                try {
                    global.localStorage.setItem(API_SYNCED_KEY, new Date().toISOString());
                } catch (err) {
                    /* Without the flag the next load simply trusts the server again. */
                }
            }
            return Promise.all([Promise.all(pushes), Promise.all(remotePushes)]).then(([, pushResults]) => {
                if (apiCredentialMatches(credential) && pushResults.every(Boolean) && syncStatus === 'idle') {
                    syncStatus = 'ok';
                    lastSyncedAt = new Date().toISOString();
                }
                return data;
            });
        });
    }
    const BasaDB = {
        /** True when the NoSQL (PouchDB/IndexedDB) engine is available. */
        isAvailable() {
            return getPouch() !== null;
        },

        /** Human readable name of the active storage engine. */
        engine() {
            const local = getPouch() ? 'PouchDB (IndexedDB)' : 'Local mirror';
            return apiBase() ? `${local} + Basa API` : local;
        },

        /** True when the page is served by the Basa API server and syncs with it. */
        isRemoteEnabled() {
            return apiBase() !== null;
        },

        /** Decrypted session token, or '' until the saved token is unlocked. */
        getApiToken() {
            return currentApiToken();
        },

        /** Encrypt and persist a token using a user-managed, non-persisted passphrase. */
        async setApiToken(token, passphrase) {
            const operation = ++tokenOperation;
            lockApiToken();
            try {
                if (typeof token !== 'string' || !token.trim() ||
                    typeof passphrase !== 'string' || !passphrase.trim() || !hasLocalStorage()) return false;
                const crypto = tokenCrypto();
                const storage = global.localStorage;
                const previous = storage.getItem(ENCRYPTED_API_TOKEN_KEY);
                const salt = crypto.getRandomValues(new Uint8Array(16));
                const iv = crypto.getRandomValues(new Uint8Array(12));
                const key = await deriveTokenKey(crypto, passphrase, salt);
                const encrypted = await crypto.subtle.encrypt(
                    { name: 'AES-GCM', iv: iv }, key, new global.TextEncoder().encode(token.trim())
                );
                if (operation !== tokenOperation || storage !== global.localStorage ||
                    storage.getItem(ENCRYPTED_API_TOKEN_KEY) !== previous) return false;
                const record = JSON.stringify({
                    version: 1, salt: Array.from(salt), iv: Array.from(iv),
                    ciphertext: Array.from(new Uint8Array(encrypted))
                });
                storage.removeItem(API_TOKEN_KEY);
                if (storage.getItem(API_TOKEN_KEY) !== null) return false;
                storage.setItem(ENCRYPTED_API_TOKEN_KEY, record);
                if (storage.getItem(ENCRYPTED_API_TOKEN_KEY) !== record) return false;
                knownStoredApiToken = true;
                apiToken = token.trim();
                apiTokenRecord = record;
                return true;
            } catch (err) {
                return false;
            }
        },

        /** Unlock the saved token for this session; failures leave the record untouched. */
        async unlockApiToken(passphrase) {
            const operation = ++tokenOperation;
            lockApiToken();
            try {
                if (typeof passphrase !== 'string' || !passphrase.trim() || !hasLocalStorage()) return false;
                const crypto = tokenCrypto();
                const storage = global.localStorage;
                const raw = storage.getItem(ENCRYPTED_API_TOKEN_KEY);
                knownStoredApiToken = raw !== null;
                const record = JSON.parse(raw);
                if (!record || record.version !== 1) return false;
                const salt = tokenBytes(record.salt, 16);
                const iv = tokenBytes(record.iv, 12);
                const ciphertext = tokenBytes(record.ciphertext);
                const key = await deriveTokenKey(crypto, passphrase, salt);
                const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, ciphertext);
                const value = new global.TextDecoder('utf-8', { fatal: true }).decode(decrypted);
                if (!value.trim() || operation !== tokenOperation || storage !== global.localStorage ||
                    storage.getItem(ENCRYPTED_API_TOKEN_KEY) !== raw) return false;
                apiToken = value;
                apiTokenRecord = raw;
                return true;
            } catch (err) {
                return false;
            }
        },

        /** Forget the session token and remove its encrypted and legacy copies. */
        clearApiToken() {
            ++tokenOperation;
            lockApiToken();
            try {
                if (!hasLocalStorage()) return false;
                global.localStorage.removeItem(API_TOKEN_KEY);
                global.localStorage.removeItem(ENCRYPTED_API_TOKEN_KEY);
                const removed = global.localStorage.getItem(ENCRYPTED_API_TOKEN_KEY) === null &&
                    global.localStorage.getItem(API_TOKEN_KEY) === null;
                if (removed) knownStoredApiToken = false;
                return removed;
            } catch (err) {
                return false;
            }
        },

        /** Whether a saved encrypted record exists (including a damaged record). */
        hasStoredApiToken() {
            try {
                if (!hasLocalStorage()) return knownStoredApiToken;
                knownStoredApiToken = global.localStorage.getItem(ENCRYPTED_API_TOKEN_KEY) !== null;
                return knownStoredApiToken;
            } catch (err) {
                return knownStoredApiToken;
            }
        },

        /**
         * Call another endpoint of the Basa API with the current credential.
         * Resolves with the Response, or null when the page is not served by
         * the API, the token is locked or the server cannot be reached.
         */
        request(path, options) {
            const base = apiBase();
            if (!base || apiTokenLocked()) return Promise.resolve(null);
            const settings = options || {};
            const credential = apiCredential();
            return Promise.resolve()
                .then(() => !apiCredentialMatches(credential) || apiTokenLocked() ? null :
                    global.fetch(`${base}/${path}`, {
                        method: settings.method || 'GET',
                        headers: apiHeaders(),
                        body: settings.body === undefined ? undefined : JSON.stringify(settings.body)
                    }))
                    .then((response) => apiCredentialMatches(credential) ? response : null)
                .catch(() => null);
        },

        /** Result of the latest server sync: { status, lastSyncedAt }. */
        syncStatus() {
            return { status: syncStatus, lastSyncedAt: lastSyncedAt };
        },

        /**
         * Pull and merge the server copy without re-reading PouchDB.
         * Resolves with only the `{ key: value }` pairs the server changed
         * (empty when nothing changed, offline, or not served by the API).
         * With { afterCurrent: true }, wait for any existing sync and then
         * perform a fresh sync, for example to validate newly unlocked credentials.
         */
        sync(options) {
            if (!apiBase()) return Promise.resolve({});
            if (options && options.afterCurrent && syncInFlight) {
                return syncInFlight.then(() => BasaDB.sync());
            }
            if (!syncInFlight) {
                syncInFlight = mergeRemote({}, true).then((changed) => {
                    syncInFlight = null;
                    return changed;
                }, () => {
                    syncInFlight = null;
                    return {};
                });
            }
            return syncInFlight;
        },

        /** Synchronously read a value, falling back to the supplied default. */
        get(key, fallback) {
            const raw = readMirror(key);
            if (raw === null || raw === undefined) return fallback;
            try {
                const parsed = JSON.parse(raw);
                return parsed === null || parsed === undefined ? fallback : parsed;
            } catch (err) {
                return fallback;
            }
        },

        /**
         * Synchronously read a plain string value. Accepts both JSON encoded
         * and legacy raw strings written by earlier versions of the app.
         */
        getString(key, fallback) {
            const raw = readMirror(key);
            if (raw === null || raw === undefined) return fallback;
            try {
                const parsed = JSON.parse(raw);
                return typeof parsed === 'string' ? parsed : raw;
            } catch (err) {
                return raw;
            }
        },

        /** Write a plain string value (stored unquoted in the mirror). */
        setString(key, value) {
            return save(key, String(value), String(value));
        },

        /** Write a value to PouchDB and to the synchronous mirror. */
        set(key, value) {
            return save(key, value, JSON.stringify(value));
        },

        /**
         * Close the underlying PouchDB connection so IndexedDB deletion
         * requests (e.g. from tests wiping the database) are not blocked by
         * an open handle. Safe to call even when PouchDB was never opened.
         * The connection is dropped (not just closed): any subsequent read
         * or write lazily reopens a fresh PouchDB handle via getPouch().
         */
        close() {
            if (!pouch) return Promise.resolve();
            const db = pouch;
            pouch = null;
            return db.close().catch(() => {});
        },

        /**
         * Read every basa document out of PouchDB, then merge the Basa API copy
         * when the page is served by the API server.
         * Resolves with a plain `{ key: value }` object (empty when no store
         * is available or nothing has been saved yet).
         */
        hydrate() {
            return hydrateLocal().then(mergeRemote);
        }
    };

    function hydrateLocal() {
            const db = getPouch();
            if (!db) return Promise.resolve({});

            return db.allDocs({ include_docs: true, startkey: KEY_PREFIX, endkey: `${KEY_PREFIX}\uffff` })
                .then((result) => {
                    const data = {};
                    const writes = [];
                    const meta = readMeta();
                    (result.rows || []).forEach((row) => {
                        if (!row.doc || typeof row.doc._id !== 'string') return;
                        const key = row.doc._id.slice(KEY_PREFIX.length);
                        const localTimestamp = meta[key];
                        const remoteTimestamp = row.doc.updatedAt;

                        if (key === 'doseLog' && global.BasaCare &&
                            typeof global.BasaCare.mergeCollection === 'function') {
                            const merged = mergeLocalValue(key, parseMirror(key), row.doc.value);
                            const newest = laterTimestamp(localTimestamp, remoteTimestamp);
                            data[key] = merged;
                            writeMirror(key, JSON.stringify(merged));
                            if (newest) writeMeta(key, newest);
                            if (!sameCollectionValue(key, merged, row.doc.value)) {
                                writes.push(persist(key, merged, newest || new Date().toISOString()));
                            }
                            return;
                        }

                        // A write that has not reached PouchDB yet (for example
                        // when the page was reloaded straight after saving) must
                        // not be reverted by the older stored document.
                        if (localTimestamp && (!remoteTimestamp || localTimestamp > remoteTimestamp)) {
                            return;
                        }

                        data[key] = row.doc.value;
                        writeMirror(key, JSON.stringify(row.doc.value));
                        if (remoteTimestamp) writeMeta(key, remoteTimestamp);
                    });
                    return Promise.all(writes).then(() => data);
                })
                .catch(() => ({}));
    }

    global.BasaDB = BasaDB;
}(typeof window !== 'undefined' ? window : globalThis));
