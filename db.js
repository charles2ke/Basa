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
// The optional API token is managed with getApiToken()/setApiToken().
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
            .then(() => db.get(docId(key)).catch(() => null))
            .then((existing) => db.put({
                _id: docId(key),
                _rev: existing ? existing._rev : undefined,
                value: value,
                updatedAt: timestamp
            }))
            .then(() => true)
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
        const token = readFlag(API_TOKEN_KEY);
        if (token) headers.Authorization = `${AUTH_SCHEME} ${token}`;
        return headers;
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
        if (!base || !remoteReady) return Promise.resolve(false);
        const serialised = JSON.stringify(value);
        if (remoteSnapshot[key] === serialised) return Promise.resolve(true);
        return Promise.resolve()
            .then(() => global.fetch(`${base}/collections/${encodeURIComponent(key)}`, {
                method: 'PUT',
                headers: apiHeaders(),
                body: JSON.stringify({ value: value, updatedAt: timestamp })
            }))
            .then((res) => {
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
                reportPushFailure('offline');
                return false;
            });
    }

    // Fetch every collection from the server as { key: { value, updatedAt } },
    // or null when the server cannot be reached.
    function pullRemote() {
        const base = apiBase();
        syncStatus = 'idle';
        return Promise.resolve()
            .then(() => global.fetch(`${base}/collections`, { headers: apiHeaders() }))
            .then((res) => {
                if (res && (res.status === 401 || res.status === 403)) {
                    syncStatus = 'unauthorized';
                    return null;
                }
                return res && res.ok ? res.json() : null;
            })
            .then((data) => {
                if (data && typeof data === 'object' && !Array.isArray(data)) return data;
                if (syncStatus !== 'unauthorized') syncStatus = 'offline';
                return null;
            })
            .catch(() => {
                syncStatus = 'offline';
                return null;
            });
    }

    // Write locally (mirror + PouchDB) and to the server, resolving with the
    // PouchDB result so callers keep the previous contract.
    // Unchanged values are skipped so re-saving the whole state does not make
    // stale collections look newer than edits made on other devices.
    function save(key, value, mirrorValue) {
        const rawMirror = readMirror(key);
        if (mirrorMatchesValue(rawMirror, value, mirrorValue) && readMeta()[key]) return Promise.resolve(true);
        const timestamp = new Date().toISOString();
        writeMirror(key, mirrorValue);
        writeMeta(key, timestamp);
        return Promise.all([persist(key, value, timestamp), pushRemote(key, value, timestamp)])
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

    // Merge the server copy into `data`. On a device's first sync the server
    // wins; afterwards the newest `updatedAt` wins and newer local documents
    // (e.g. written while offline) are pushed back to the server.
    function mergeRemote(data, onlyChanges) {
        if (!apiBase()) return Promise.resolve(data);
        return pullRemote().then((remote) => {
            if (!remote) return data; // offline: keep working locally
            const firstSync = readFlag(API_SYNCED_KEY) === null;
            const meta = readMeta();
            const pushes = [];
            const remotePushes = [];
            Object.keys(remote).forEach((key) => {
                const doc = remote[key];
                if (!doc || typeof doc.updatedAt !== 'string' || !('value' in doc)) return;
                remoteSnapshot[key] = JSON.stringify(doc.value);
                const localTimestamp = meta[key];
                const currentMirror = readMirror(key);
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
            Object.keys(meta).forEach((key) => {
                const doc = remote[key];
                if (doc && typeof doc.updatedAt === 'string' && (firstSync || doc.updatedAt >= meta[key])) return;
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
                if (pushResults.every(Boolean) && syncStatus === 'idle') {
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

        /** API token sent to the Basa API server, or '' when none is stored. */
        getApiToken() {
            return readFlag(API_TOKEN_KEY) || '';
        },

        /** Store (or, for an empty value, remove) the API token on this device. */
        setApiToken(token) {
            const value = String(token == null ? '' : token).trim();
            if (!hasLocalStorage()) return false;
            try {
                if (value) global.localStorage.setItem(API_TOKEN_KEY, value);
                else global.localStorage.removeItem(API_TOKEN_KEY);
                return true;
            } catch (err) {
                return false;
            }
        },

        /** Result of the latest server sync: { status, lastSyncedAt }. */
        syncStatus() {
            return { status: syncStatus, lastSyncedAt: lastSyncedAt };
        },

        /**
         * Pull and merge the server copy without re-reading PouchDB.
         * Resolves with only the `{ key: value }` pairs the server changed
         * (empty when nothing changed, offline, or not served by the API).
         */
        sync() {
            if (!apiBase()) return Promise.resolve({});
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
                    const meta = readMeta();
                    (result.rows || []).forEach((row) => {
                        if (!row.doc || typeof row.doc._id !== 'string') return;
                        const key = row.doc._id.slice(KEY_PREFIX.length);
                        const localTimestamp = meta[key];
                        const remoteTimestamp = row.doc.updatedAt;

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
                    return data;
                })
                .catch(() => ({}));
    }

    global.BasaDB = BasaDB;
}(typeof window !== 'undefined' ? window : globalThis));
