const path = require('path');
const fs = require('fs');
const vm = require('vm');
const { webcrypto } = require('node:crypto');
const { TextEncoder, TextDecoder } = require('node:util');
if (typeof global.TextEncoder === 'undefined') global.TextEncoder = TextEncoder;
if (typeof global.TextDecoder === 'undefined') global.TextDecoder = TextDecoder;
const { JSDOM } = require('jsdom');

beforeEach(() => {
  Object.defineProperty(window, 'crypto', { configurable: true, value: webcrypto });
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
});

afterEach(() => {
  jest.restoreAllMocks();
});

// Minimal in-memory PouchDB stand-in so the persistence layer can be tested
// without IndexedDB, which JSDOM does not provide.
function createPouchMock(store, options = {}) {
  return function PouchDBMock(name) {
    if (options.throwOnConstruct) throw new Error('IndexedDB unavailable');
    this.name = name;
    this.get = (id) => (store[id] ? Promise.resolve(store[id]) : Promise.reject(new Error('missing')));
    this.put = (doc) => {
      if (options.onPut) options.onPut(doc);
      if (options.failWrites) return Promise.reject(new Error('write failed'));
      store[doc._id] = Object.assign({}, doc, { _rev: '1-abc' });
      return Promise.resolve({ ok: true });
    };
    this.allDocs = () => {
      if (options.failRead) return Promise.reject(new Error('read failed'));
      return Promise.resolve({ rows: Object.keys(store).map((id) => ({ doc: store[id] })) });
    };
  };
}

function loadDb() {
  jest.resetModules();
  delete window.BasaDB;
  require(path.resolve(__dirname, '../../db.js'));
  return window.BasaDB;
}

describe('BasaDB encrypted API token', () => {
  const storageKey = 'basa__apiTokenEncrypted';
  const passphrase = 'user-managed unlock phrase';

  beforeEach(() => {
    window.localStorage.clear();
    delete window.PouchDB;
    document.head.innerHTML = '<meta name="basa-api" content="api/v1">';
    window.fetch = jest.fn(() => Promise.resolve({ ok: true, json: async () => ({}) }));
  });

  afterEach(() => {
    delete window.fetch;
    document.head.innerHTML = '';
  });

  function pauseNextKeyImport() {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let first = true;
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
        subtle: {
          importKey: (...args) => {
            const result = webcrypto.subtle.importKey(...args);
            if (!first) return result;
            first = false;
            return gate.then(() => result);
          },
          deriveKey: webcrypto.subtle.deriveKey.bind(webcrypto.subtle),
          encrypt: webcrypto.subtle.encrypt.bind(webcrypto.subtle),
          decrypt: webcrypto.subtle.decrypt.bind(webcrypto.subtle)
        }
      }
    });
    return release;
  }

  test('persists only ciphertext, uses fresh salt and IV, and locks on reload', async () => {
    let db = loadDb();
    const write = jest.spyOn(Storage.prototype, 'setItem');
    const derive = jest.spyOn(webcrypto.subtle, 'deriveKey');
    await expect(db.setApiToken('  secret-token-秘密  ', passphrase)).resolves.toBe(true);
    const first = window.localStorage.getItem(storageKey);
    expect(db.getApiToken()).toBe('secret-token-秘密');
    expect(db.hasStoredApiToken()).toBe(true);
    expect(window.localStorage.getItem('basa__apiToken')).toBeNull();
    expect(write.mock.calls.every(([, value]) =>
      !value.includes('secret-token-秘密') && !value.includes(passphrase))).toBe(true);
    expect(derive).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000 }),
      expect.anything(), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
    await expect(db.setApiToken('secret-token-秘密', passphrase)).resolves.toBe(true);
    const second = window.localStorage.getItem(storageKey);
    expect(JSON.parse(second).salt).not.toEqual(JSON.parse(first).salt);
    expect(JSON.parse(second).iv).not.toEqual(JSON.parse(first).iv);
    expect(JSON.parse(second).ciphertext).not.toEqual(JSON.parse(first).ciphertext);

    db = loadDb();
    expect(db.hasStoredApiToken()).toBe(true);
    expect(db.getApiToken()).toBe('');
    await db.hydrate();
    expect(window.fetch).not.toHaveBeenCalled();
    await expect(db.unlockApiToken(passphrase)).resolves.toBe(true);
    expect(db.getApiToken()).toBe('secret-token-秘密');
    expect(window.localStorage.getItem(storageKey)).toBe(second);
    await db.sync();
    expect(window.fetch.mock.calls[0][1].headers.Authorization).toBe(['Bearer', 'secret-token-秘密'].join(' '));
  });

  test('wrong passphrase locks an unlocked token without changing its record', async () => {
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    const record = window.localStorage.getItem(storageKey);
    await expect(db.unlockApiToken('wrong phrase')).resolves.toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(db.hasStoredApiToken()).toBe(true);
    expect(window.localStorage.getItem(storageKey)).toBe(record);
    await expect(db.unlockApiToken(passphrase)).resolves.toBe(true);
  });

  test.each([
    null, '', '{broken', 'null', '[]',
    JSON.stringify({ version: 2, salt: [], iv: [], ciphertext: [] }),
    JSON.stringify({ version: 1, salt: Array(16).fill(256), iv: Array(12).fill(0), ciphertext: Array(17).fill(0) }),
    JSON.stringify({ version: 1, salt: Array(16).fill(0), iv: [0], ciphertext: Array(17).fill(0) }),
    JSON.stringify({ version: 1, salt: Array(16).fill(0), iv: Array(12).fill(0), ciphertext: [0] })
  ])('fails closed on absent or malformed record %s', async (record) => {
    const db = loadDb();
    if (record !== null) window.localStorage.setItem(storageKey, record);
    await expect(db.unlockApiToken(passphrase)).resolves.toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem(storageKey)).toBe(record);
  });

  test.each(['salt', 'iv', 'ciphertext'])('rejects authenticated record tampering: %s', async (field) => {
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    const record = JSON.parse(window.localStorage.getItem(storageKey));
    record[field][0] ^= 1;
    const tampered = JSON.stringify(record);
    window.localStorage.setItem(storageKey, tampered);
    await expect(db.unlockApiToken(passphrase)).resolves.toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem(storageKey)).toBe(tampered);
  });

  test('removes legacy plaintext and retains it only for the current session', () => {
    window.localStorage.setItem('basa__apiToken', 'legacy-secret');
    let db = loadDb();
    expect(window.localStorage.getItem('basa__apiToken')).toBeNull();
    expect(db.hasStoredApiToken()).toBe(false);
    expect(db.getApiToken()).toBe('legacy-secret');
    db = loadDb();
    expect(db.getApiToken()).toBe('');
  });

  test('never substitutes a legacy token for a locked encrypted record', () => {
    window.localStorage.setItem('basa__apiToken', 'legacy-secret');
    window.localStorage.setItem(storageKey, '{broken');
    const db = loadDb();
    expect(window.localStorage.getItem('basa__apiToken')).toBeNull();
    expect(db.getApiToken()).toBe('');
    expect(db.hasStoredApiToken()).toBe(true);
  });

  test.each(['throws', 'does nothing'])('legacy removal failure (%s) never unlocks the token', (failure) => {
    window.localStorage.setItem('basa__apiToken', 'legacy-secret');
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      if (failure === 'throws') throw new Error('blocked');
    });
    const db = loadDb();
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem('basa__apiToken')).toBe('legacy-secret');
    expect(db.clearApiToken()).toBe(false);
  });

  test.each([undefined, '', '   ', 123])('rejects missing or invalid passphrases: %s', async (phrase) => {
    const db = loadDb();
    await expect(db.setApiToken('secret', phrase)).resolves.toBe(false);
    await expect(db.unlockApiToken(phrase)).resolves.toBe(false);
    expect(window.localStorage.getItem(storageKey)).toBeNull();
    expect(db.getApiToken()).toBe('');
  });

  test.each([undefined, null, '', '  ', 123])('rejects invalid token values: %s', async (token) => {
    const db = loadDb();
    await expect(db.setApiToken(token, passphrase)).resolves.toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  test('fails closed without Web Crypto and still removes legacy plaintext', async () => {
    window.localStorage.setItem('basa__apiToken', 'legacy-secret');
    Object.defineProperty(window, 'crypto', { configurable: true, value: undefined });
    const db = loadDb();
    expect(window.localStorage.getItem('basa__apiToken')).toBeNull();
    expect(db.getApiToken()).toBe('');
    await expect(db.setApiToken('secret', passphrase)).resolves.toBe(false);
    await expect(db.unlockApiToken(passphrase)).resolves.toBe(false);
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  test('storage write and removal failures preserve the saved record and lock memory', async () => {
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    const record = window.localStorage.getItem(storageKey);
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    await expect(db.setApiToken('replacement', passphrase)).resolves.toBe(false);
    expect(window.localStorage.getItem(storageKey)).toBe(record);
    expect(db.getApiToken()).toBe('');
    await db.unlockApiToken(passphrase);
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(db.clearApiToken()).toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem(storageKey)).toBe(record);
  });

  test('storage read failures do not expose an unlocked token or contact the server', async () => {
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(db.getApiToken()).toBe('');
    expect(db.hasStoredApiToken()).toBe(true);
    await expect(db.setApiToken('replacement', passphrase)).resolves.toBe(false);
    await expect(db.unlockApiToken(passphrase)).resolves.toBe(false);
    expect(db.clearApiToken()).toBe(false);
    await db.hydrate();
    expect(window.fetch).not.toHaveBeenCalled();
  });

  test('unauthenticated API usage still works when storage is unavailable and no token was saved', async () => {
    jest.resetModules();
    delete window.BasaDB;
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true, get() { throw new Error('blocked'); }
    });
    try {
      require(path.resolve(__dirname, '../../db.js'));
      const db = window.BasaDB;
      await expect(db.setApiToken('secret', passphrase)).resolves.toBe(false);
      expect(db.clearApiToken()).toBe(false);
      expect(db.hasStoredApiToken()).toBe(false);
      await db.hydrate();
      expect(window.fetch).toHaveBeenCalledTimes(1);
      expect(window.fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
    } finally {
      Object.defineProperty(window, 'localStorage', descriptor);
    }
  });

  test.each(['save', 'unlock'])('clear invalidates an in-flight %s', async (action) => {
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    const release = pauseNextKeyImport();
    const pending = action === 'save' ?
      db.setApiToken('replacement', passphrase) : db.unlockApiToken(passphrase);
    expect(db.clearApiToken()).toBe(true);
    release();
    await expect(pending).resolves.toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(db.hasStoredApiToken()).toBe(false);
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  test.each(['save', 'unlock'])('replacement supersedes an in-flight %s', async (action) => {
    const db = loadDb();
    await db.setApiToken('original', passphrase);
    const release = pauseNextKeyImport();
    const pending = action === 'save' ?
      db.setApiToken('stale', passphrase) : db.unlockApiToken(passphrase);
    await expect(db.setApiToken('newest', 'new phrase')).resolves.toBe(true);
    const record = window.localStorage.getItem(storageKey);
    release();
    await expect(pending).resolves.toBe(false);
    expect(db.getApiToken()).toBe('newest');
    expect(window.localStorage.getItem(storageKey)).toBe(record);
  });

  test.each(['save', 'unlock'])('external storage replacement invalidates an in-flight %s', async (action) => {
    const db = loadDb();
    await db.setApiToken('original', passphrase);
    const release = pauseNextKeyImport();
    const pending = action === 'save' ?
      db.setApiToken('stale', passphrase) : db.unlockApiToken(passphrase);
    window.localStorage.setItem(storageKey, '{external replacement');
    release();
    await expect(pending).resolves.toBe(false);
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem(storageKey)).toBe('{external replacement');
  });

  test('a locked token blocks scheduled pushes and remote hydration, not local hydration', async () => {
    window.PouchDB = createPouchMock({});
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    await db.hydrate();
    window.fetch.mockClear();
    const saved = db.set('routines', ['local']);
    const unlocking = db.unlockApiToken('wrong phrase');
    await saved;
    await unlocking;
    await expect(db.hydrate()).resolves.toEqual({ routines: ['local'] });
    await db.set('routines', ['still local']);
    expect(window.fetch).not.toHaveBeenCalled();
    expect(db.get('routines', [])).toEqual(['still local']);
  });

  test('clear removes persisted tokens and prevents further authorization headers', async () => {
    const db = loadDb();
    await db.setApiToken('secret', passphrase);
    expect(db.clearApiToken()).toBe(true);
    expect(db.clearApiToken()).toBe(true);
    expect(db.getApiToken()).toBe('');
    expect(db.hasStoredApiToken()).toBe(false);
    await db.sync();
    expect(window.fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  test.each(['response', 'body'])('fresh sync rejects new credentials and discards delayed old GET %s', async (delay) => {
    const db = loadDb();
    await db.setApiToken('old-token', passphrase);
    let releaseOld;
    const delayed = new Promise((resolve) => { releaseOld = resolve; });
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const oldData = { careNotes: { value: ['old account'], updatedAt: '2026-01-01T00:00:00.000Z' } };
    window.fetch = jest.fn()
      .mockImplementationOnce(() => {
        if (delay === 'response') {
          markStarted();
          return delayed;
        }
        return Promise.resolve({
          ok: true, status: 200, json: () => { markStarted(); return delayed; }
        });
      })
      .mockResolvedValueOnce({ ok: false, status: 401 });

    const oldSync = db.sync();
    expect(db.sync()).toBe(oldSync);
    await started;
    expect(window.fetch.mock.calls[0][1].headers.Authorization).toBe(['Bearer', 'old-token'].join(' '));
    await expect(db.setApiToken('new-token', passphrase)).resolves.toBe(true);
    const freshSync = db.sync({ afterCurrent: true });
    expect(freshSync).not.toBe(oldSync);
    expect(window.fetch).toHaveBeenCalledTimes(1);

    releaseOld(delay === 'response' ? { ok: true, status: 200, json: async () => oldData } : oldData);
    await expect(oldSync).resolves.toEqual({});
    await expect(freshSync).resolves.toEqual({});
    expect(window.fetch).toHaveBeenCalledTimes(2);
    expect(window.fetch.mock.calls[1][1].headers.Authorization).toBe(['Bearer', 'new-token'].join(' '));
    expect(db.syncStatus()).toEqual({ status: 'unauthorized', lastSyncedAt: null });
    expect(db.get('careNotes', [])).toEqual([]);
    expect(window.localStorage.getItem('basa__apiSynced')).toBeNull();
    expect(window.localStorage.getItem('basa__meta')).toBeNull();
  });

  test('request discards a response fetched with credentials that changed while it was queued', async () => {
    const db = loadDb();
    await db.setApiToken('old-token', passphrase);
    let release;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    window.fetch = jest.fn(() => {
      markStarted();
      return new Promise((resolve) => { release = resolve; });
    });

    const request = db.request('status');
    await started;
    expect(window.fetch.mock.calls[0][1].headers.Authorization).toBe(['Bearer', 'old-token'].join(' '));
    await db.setApiToken('new-token', passphrase);
    release({ ok: true, status: 200 });

    await expect(request).resolves.toBeNull();
    expect(window.fetch).toHaveBeenCalledTimes(1);
  });

  test('request skips a queued fetch after its credential snapshot is superseded', async () => {
    const db = loadDb();
    await db.setApiToken('old-token', passphrase);
    window.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200 }));

    const request = db.request('status');
    const update = db.setApiToken('new-token', passphrase);

    await expect(request).resolves.toBeNull();
    await expect(update).resolves.toBe(true);
    expect(window.fetch).not.toHaveBeenCalled();
  });

  test('ordinary sync calls share a single request and afterCurrent starts normally when idle', async () => {
    const db = loadDb();
    let release;
    window.fetch = jest.fn(() => new Promise((resolve) => { release = resolve; }));
    const sync = db.sync({ afterCurrent: true });
    expect(db.sync()).toBe(sync);
    await Promise.resolve();
    expect(window.fetch).toHaveBeenCalledTimes(1);
    release({ ok: true, status: 200, json: async () => ({}) });
    await expect(sync).resolves.toEqual({});
    expect(db.syncStatus().status).toBe('ok');
  });

  test.each(['ok', 'unauthorized', 'error'])('stale startup hydration (%s) cannot overwrite a new-token sync result or local data', async (outcome) => {
    window.PouchDB = createPouchMock({
      basa_careNotes: { _id: 'basa_careNotes', value: ['local notes'] }
    });
    const db = loadDb();
    await db.setApiToken('old-token', passphrase);
    let releaseOld;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    window.fetch = jest.fn()
      .mockImplementationOnce(() => {
        markStarted();
        return new Promise((resolve, reject) => { releaseOld = { resolve, reject }; });
      })
      .mockResolvedValueOnce({ ok: false, status: 401 });
    const hydration = db.hydrate();
    await started;
    await db.setApiToken('new-token', passphrase);
    await expect(db.sync({ afterCurrent: true })).resolves.toEqual({});
    expect(db.syncStatus().status).toBe('unauthorized');
    if (outcome === 'error') releaseOld.reject(new Error('old network failure'));
    else releaseOld.resolve({
      ok: outcome === 'ok', status: outcome === 'ok' ? 200 : 401,
      json: async () => ({ careNotes: { value: ['old account'], updatedAt: '2026-01-01T00:00:00.000Z' } })
    });
    await expect(hydration).resolves.toEqual({ careNotes: ['local notes'] });
    expect(db.syncStatus()).toEqual({ status: 'unauthorized', lastSyncedAt: null });
    expect(db.get('careNotes', [])).toEqual(['local notes']);
    expect(window.localStorage.getItem('basa__apiSynced')).toBeNull();
    expect(window.fetch).toHaveBeenCalledTimes(2);
  });

  test.each(['remove', 'replace'])('external vault %s invalidates an old GET without changing token generation', async (action) => {
    const db = loadDb();
    await db.setApiToken('old-token', passphrase);
    let releaseOld;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    window.fetch = jest.fn()
      .mockImplementationOnce(() => {
        markStarted();
        return new Promise((resolve) => { releaseOld = resolve; });
      })
      .mockResolvedValueOnce({ ok: false, status: 401 });
    const hydration = db.hydrate();
    await started;
    if (action === 'remove') window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, '{external replacement');
    await db.sync({ afterCurrent: true });
    const status = db.syncStatus();
    const staleBody = jest.fn(async () => ({ careNotes: { value: ['stale'], updatedAt: '2026-01-01T00:00:00.000Z' } }));
    releaseOld({ ok: true, status: 200, json: staleBody });
    await expect(hydration).resolves.toEqual({});
    expect(staleBody).not.toHaveBeenCalled();
    expect(db.syncStatus()).toEqual(status);
    expect(db.getApiToken()).toBe('');
    expect(db.get('careNotes', [])).toEqual([]);
    expect(window.localStorage.getItem('basa__apiSynced')).toBeNull();
    expect(status.status).toBe(action === 'remove' ? 'unauthorized' : 'offline');
  });

  test.each(['ok', 'unauthorized', 'error', 'external removal'])('stale PUT (%s) cannot change validated status or suppress a later push', async (outcome) => {
    const db = loadDb();
    await db.setApiToken('old-token', passphrase);
    await db.hydrate();
    let releaseOld;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    window.fetch = jest.fn()
      .mockImplementationOnce(() => {
        markStarted();
        return new Promise((resolve, reject) => { releaseOld = { resolve, reject }; });
      })
      .mockResolvedValueOnce({ ok: false, status: 401 });
    const save = db.set('careNotes', ['pending notes']);
    await started;
    if (outcome === 'external removal') window.localStorage.removeItem(storageKey);
    else await db.setApiToken('new-token', passphrase);
    await db.sync({ afterCurrent: true });
    const status = db.syncStatus();
    expect(status.status).toBe('unauthorized');
    if (outcome === 'error') releaseOld.reject(new Error('old network failure'));
    else releaseOld.resolve({ ok: outcome !== 'unauthorized', status: outcome === 'unauthorized' ? 401 : 200 });
    await save;
    expect(db.syncStatus()).toEqual(status);

    window.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: async () => ({}) }));
    await db.sync();
    expect(window.fetch.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1);
  });
});

describe('BasaDB persistence layer', () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete window.PouchDB;
  });

  test('falls back to the synchronous mirror when PouchDB is missing', async () => {
    const db = loadDb();

    expect(db.isAvailable()).toBe(false);
    expect(db.engine()).toBe('Local mirror');

    await db.set('routines', [{ id: 1 }]);
    expect(JSON.parse(window.localStorage.getItem('basa_routines'))).toEqual([{ id: 1 }]);
    expect(db.get('routines', [])).toEqual([{ id: 1 }]);
    expect(db.get('missing', 'fallback')).toBe('fallback');
    await expect(db.hydrate()).resolves.toEqual({});
  });

  test('reads and writes plain strings, tolerating legacy raw values', async () => {
    const db = loadDb();

    await db.setString('viewMode', 'parent');
    expect(window.localStorage.getItem('basa_viewMode')).toBe('parent');
    expect(db.getString('viewMode', 'child')).toBe('parent');

    // JSON encoded strings (written by hydrate) are decoded too
    window.localStorage.setItem('basa_iotMode', JSON.stringify('anomaly'));
    expect(db.getString('iotMode', 'normal')).toBe('anomaly');

    // Non-string JSON is returned verbatim, missing keys use the fallback
    window.localStorage.setItem('basa_count', '42');
    expect(db.getString('count', 'none')).toBe('42');
    expect(db.getString('nothing', 'none')).toBe('none');
  });

  test('returns the fallback for corrupted JSON documents', () => {
    const db = loadDb();
    window.localStorage.setItem('basa_vitals', '{broken');
    expect(db.get('vitals', ['seed'])).toEqual(['seed']);

    window.localStorage.setItem('basa_vitals', 'null');
    expect(db.get('vitals', ['seed'])).toEqual(['seed']);
  });

  test('writes documents into PouchDB and hydrates them back', async () => {
    const store = {};
    window.PouchDB = createPouchMock(store);
    const db = loadDb();

    expect(db.isAvailable()).toBe(true);
    expect(db.engine()).toBe('PouchDB (IndexedDB)');

    await db.set('careNotes', [{ id: 1, text: 'note' }]);
    await db.setString('viewMode', 'parent');
    expect(store.basa_careNotes.value).toEqual([{ id: 1, text: 'note' }]);

    // Updating an existing document reuses its revision
    await db.set('careNotes', [{ id: 2, text: 'updated' }]);
    expect(store.basa_careNotes.value).toEqual([{ id: 2, text: 'updated' }]);

    window.localStorage.clear();
    const data = await db.hydrate();
    expect(data.careNotes).toEqual([{ id: 2, text: 'updated' }]);
    expect(data.viewMode).toBe('parent');
    // Hydration refills the synchronous mirror
    expect(db.get('careNotes', [])).toEqual([{ id: 2, text: 'updated' }]);
  });

  test('survives PouchDB construction, write and read failures', async () => {
    window.PouchDB = createPouchMock({}, { throwOnConstruct: true });
    let db = loadDb();
    expect(db.isAvailable()).toBe(false);

    window.PouchDB = createPouchMock({}, { failWrites: true });
    db = loadDb();
    await expect(db.set('vitals', [1])).resolves.toBe(false);
    // The mirror still holds the value
    expect(db.get('vitals', [])).toEqual([1]);

    window.PouchDB = createPouchMock({ basa_vitals: { _id: 'basa_vitals', value: [1] } }, { failRead: true });
    db = loadDb();
    await expect(db.hydrate()).resolves.toEqual({});
  });

  test('ignores database rows without a usable document', async () => {
    const store = { basa_ok: { _id: 'basa_ok', value: 1 } };
    window.PouchDB = createPouchMock(store);
    const db = loadDb();
    store.broken = { value: 2 };

    await expect(db.hydrate()).resolves.toEqual({ ok: 1 });
  });
});

describe('BasaDB sync with the Basa API server', () => {
  function addApiMeta() {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'basa-api');
    meta.setAttribute('content', 'api/v1/');
    document.head.appendChild(meta);
  }

  function jsonResponse(status, body) {
    return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
  }

  // Fake server: GET returns `remote`, PUT answers 200 and records the body.
  function mockServer(remote) {
    window.fetch = jest.fn((url, init) => (init && init.method === 'PUT' ? jsonResponse(200, {}) : jsonResponse(200, remote)));
  }

  function puts() {
    return window.fetch.mock.calls.filter(([, init]) => init && init.method === 'PUT')
      .map(([url, init]) => [url, JSON.parse(init.body)]);
  }

  beforeEach(() => {
    window.localStorage.clear();
    delete window.PouchDB;
    document.head.innerHTML = '';
    mockServer({});
  });

  afterEach(() => {
    delete window.fetch;
    document.head.innerHTML = '';
  });

  test('never contacts a server when the page is not served by the API', async () => {
    const db = loadDb();

    expect(db.isRemoteEnabled()).toBe(false);
    await db.set('routines', [1]);
    await expect(db.hydrate()).resolves.toEqual({});
    expect(window.fetch).not.toHaveBeenCalled();
  });

  test('holds back pushes until the server copy has been merged, then pushes changed values', async () => {
    addApiMeta();
    window.PouchDB = createPouchMock({});
    const db = loadDb();

    expect(db.isRemoteEnabled()).toBe(true);
    expect(db.engine()).toBe('PouchDB (IndexedDB) + Basa API');

    // Start-up writes stay local until hydrate() has talked to the server
    await expect(db.set('routines', [{ id: 1 }])).resolves.toBe(true);
    expect(window.fetch).not.toHaveBeenCalled();

    // First sync with an empty server publishes the local documents
    await db.hydrate();
    expect(puts()).toEqual([
      ['api/v1/collections/routines', { value: [{ id: 1 }], updatedAt: JSON.parse(window.localStorage.getItem('basa__meta')).routines }]
    ]);
    expect(window.localStorage.getItem('basa__apiSynced')).not.toBeNull();

    window.fetch.mockClear();
    await db.set('routines', [{ id: 1 }]); // unchanged - no request
    await db.setString('viewMode', 'parent');
    expect(puts()).toEqual([
      ['api/v1/collections/viewMode', { value: 'parent', updatedAt: JSON.parse(window.localStorage.getItem('basa__meta')).viewMode }]
    ]);
    expect(window.fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  test('sends the stored API token', async () => {
    addApiMeta();
    window.localStorage.setItem('basa__apiToken', 'secret');
    const db = loadDb();

    await db.hydrate();
    expect(window.fetch.mock.calls[0][1].headers.Authorization).toBe(['Bearer', 'secret'].join(' '));
    expect(window.localStorage.getItem('basa__apiToken')).toBeNull();
  });

  test('the server wins on the first sync of a device', async () => {
    addApiMeta();
    const store = {};
    window.PouchDB = createPouchMock(store);
    mockServer({ careNotes: { value: ['from server'], updatedAt: '2026-01-01T00:00:00.000Z' } });
    const db = loadDb();

    // Seed data written during start-up carries a newer timestamp
    await db.set('careNotes', ['seed']);
    await db.set('theme', 'light');

    const data = await db.hydrate();

    expect(data.careNotes).toEqual(['from server']);
    expect(db.get('careNotes', [])).toEqual(['from server']);
    expect(store.basa_careNotes.value).toEqual(['from server']);
    expect(puts()).toEqual([['api/v1/collections/theme', expect.objectContaining({ value: 'light' })]]);
  });

  test('after the first sync the newest updatedAt wins in both directions', async () => {
    addApiMeta();
    const store = {};
    window.PouchDB = createPouchMock(store);
    window.localStorage.setItem('basa__apiSynced', '2026-01-01T00:00:00.000Z');
    window.localStorage.setItem('basa_careNotes', JSON.stringify(['local newer']));
    window.localStorage.setItem('basa_viewMode', 'parent');
    window.localStorage.setItem('basa_vitals', JSON.stringify(['local older']));
    window.localStorage.setItem('basa__meta', JSON.stringify({
      careNotes: '2026-03-01T00:00:00.000Z',
      viewMode: '2026-03-01T00:00:00.000Z',
      vitals: '2026-01-01T00:00:00.000Z',
      orphan: '2026-01-01T00:00:00.000Z'
    }));
    mockServer({
      careNotes: { value: ['server older'], updatedAt: '2026-02-01T00:00:00.000Z' },
      vitals: { value: ['server newer'], updatedAt: '2026-02-01T00:00:00.000Z' },
      routines: { value: [{ id: 9 }], updatedAt: '2026-02-01T00:00:00.000Z' },
      broken: { updatedAt: 5 }
    });
    const db = loadDb();

    const data = await db.hydrate();

    expect(data).toEqual({ vitals: ['server newer'], routines: [{ id: 9 }] });
    expect(db.get('vitals', [])).toEqual(['server newer']);
    expect(db.get('careNotes', [])).toEqual(['local newer']);
    expect(store.basa_routines.value).toEqual([{ id: 9 }]);
    expect(JSON.parse(window.localStorage.getItem('basa__meta')).vitals).toBe('2026-02-01T00:00:00.000Z');
    expect(puts()).toEqual([
      ['api/v1/collections/careNotes', { value: ['local newer'], updatedAt: '2026-03-01T00:00:00.000Z' }],
      ['api/v1/collections/viewMode', { value: 'parent', updatedAt: '2026-03-01T00:00:00.000Z' }]
    ]);

    // Values just merged from the server are not echoed back
    window.fetch.mockClear();
    await db.set('vitals', ['server newer']);
    expect(puts()).toEqual([]);
  });

  test('the server copy wins when local and server timestamps are equal', async () => {
    addApiMeta();
    const timestamp = '2026-03-01T00:00:00.000Z';
    window.localStorage.setItem('basa__apiSynced', timestamp);
    window.localStorage.setItem('basa_careNotes', JSON.stringify(['local']));
    window.localStorage.setItem('basa__meta', JSON.stringify({ careNotes: timestamp }));
    mockServer({ careNotes: { value: ['server'], updatedAt: timestamp } });
    const db = loadDb();

    await expect(db.hydrate()).resolves.toEqual({ careNotes: ['server'] });
    expect(db.get('careNotes', [])).toEqual(['server']);
    expect(puts()).toEqual([]);
  });

  test('equal timestamp and value hydrates without persisting an unchanged document', async () => {
    addApiMeta();
    const timestamp = '2026-03-01T00:00:00.000Z';
    const store = {
      basa_careNotes: {
        _id: 'basa_careNotes',
        value: ['same'],
        updatedAt: timestamp,
        _rev: '1-abc'
      }
    };
    const put = jest.fn();
    window.PouchDB = createPouchMock(store, { onPut: put });
    window.localStorage.setItem('basa__apiSynced', timestamp);
    window.localStorage.setItem('basa__meta', JSON.stringify({ careNotes: timestamp }));
    mockServer({ careNotes: { value: ['same'], updatedAt: timestamp } });
    const db = loadDb();

    await expect(db.hydrate()).resolves.toEqual({ careNotes: ['same'] });
    expect(put).not.toHaveBeenCalled();
  });

  test('a dose taken on either device stays taken, even when the server copy is newer', async () => {
    window.BasaCare = require('../../care.js');
    addApiMeta();
    window.PouchDB = createPouchMock({});
    const routine = { id: 1 };
    const mine = window.BasaCare.recordTake({}, '2026-10-01', routine, { at: '2026-10-01T08:00:00.000Z', by: 'A' });
    const theirs = window.BasaCare.recordTake({}, '2026-10-02', routine, { at: '2026-10-02T08:00:00.000Z', by: 'B' });
    window.localStorage.setItem('basa_doseLog', JSON.stringify(mine));
    window.localStorage.setItem('basa__meta', JSON.stringify({ doseLog: '2026-10-01T08:00:00.000Z' }));
    window.localStorage.setItem('basa__apiSynced', '2026-10-01T08:00:00.000Z');
    mockServer({ doseLog: { value: theirs, updatedAt: '2026-10-02T08:00:00.000Z' } });

    const data = await loadDb().hydrate();
    const taken = (log) => ['2026-10-01', '2026-10-02'].map((date) => window.BasaCare.isDoseTaken(routine, date, log));
    expect(taken(data.doseLog)).toEqual([true, true]);
    // The server only had one of them, so the merged log goes back
    const sent = puts();
    expect(sent).toHaveLength(1);
    expect(taken(sent[0][1].value)).toEqual([true, true]);
    delete window.BasaCare;
  });

  test('PouchDB hydration merges dose-log entries with the current local mirror', async () => {
    window.BasaCare = require('../../care.js');
    const care = window.BasaCare;
    const routine = { id: 1, name: 'Medicine' };
    const local = care.recordTake({}, '2026-12-30', routine, { at: '2026-12-30T08:00:00.000Z', by: 'A' });
    const stored = care.recordTake({}, '2026-12-31', routine, { at: '2026-12-31T08:00:00.000Z', by: 'B' });
    const store = { basa_doseLog: { _id: 'basa_doseLog', value: stored, updatedAt: '2026-12-31T08:00:00.000Z' } };
    window.PouchDB = createPouchMock(store);
    window.localStorage.setItem('basa_doseLog', JSON.stringify(local));
    window.localStorage.setItem('basa__meta', JSON.stringify({ doseLog: '2026-12-31T08:00:00.000Z' }));

    const data = await loadDb().hydrate();

    expect(Object.keys(data.doseLog).sort()).toEqual(['2026-12-30|1', '2026-12-31|1']);
    expect(Object.keys(JSON.parse(window.localStorage.getItem('basa_doseLog'))).sort())
      .toEqual(['2026-12-30|1', '2026-12-31|1']);
    expect(Object.keys(store.basa_doseLog.value).sort()).toEqual(['2026-12-30|1', '2026-12-31|1']);
    delete window.BasaCare;
  });

  test('dose-log saves preserve existing mirror and PouchDB entries and retry conflicts', async () => {
    window.BasaCare = require('../../care.js');
    const care = window.BasaCare;
    const routine = { id: 1, name: 'Medicine' };
    const mine = care.recordTake({}, '2026-12-29', routine, { at: '2026-12-29T08:00:00.000Z', by: 'A' });
    const concurrent = care.recordTake({}, '2026-12-30', routine, { at: '2026-12-30T08:00:00.000Z', by: 'B' });
    const stored = care.recordTake({}, '2026-12-31', routine, { at: '2026-12-31T08:00:00.000Z', by: 'C' });
    const winner = care.recordTake({}, '2026-12-28', routine, { at: '2026-12-28T08:00:00.000Z', by: 'D' });
    const store = {
      basa_doseLog: { _id: 'basa_doseLog', value: stored, updatedAt: '2026-12-31T08:00:00.000Z', _rev: '1-stored' }
    };
    let injectConflict = true;
    window.PouchDB = function () {
      this.get = (id) => store[id] ? Promise.resolve(store[id]) : Promise.reject(new Error('missing'));
      this.put = (doc) => {
        if (injectConflict) {
          injectConflict = false;
          store[doc._id] = Object.assign({}, store[doc._id], {
            value: care.mergeCollection('doseLog', store[doc._id].value, winner),
            _rev: '2-concurrent'
          });
          return Promise.reject(Object.assign(new Error('conflict'), { status: 409 }));
        }
        store[doc._id] = Object.assign({}, doc, { _rev: '3-saved' });
        return Promise.resolve({ ok: true });
      };
      this.allDocs = () => Promise.resolve({ rows: [] });
    };
    window.localStorage.setItem('basa_doseLog', JSON.stringify(mine));
    window.localStorage.setItem('basa__meta', JSON.stringify({ doseLog: '2026-12-29T08:00:00.000Z' }));
    const db = loadDb();

    await expect(db.set('doseLog', care.mergeCollection('doseLog', mine, concurrent))).resolves.toBe(true);

    const expectedKeys = ['2026-12-28|1', '2026-12-29|1', '2026-12-30|1', '2026-12-31|1'];
    expect(Object.keys(store.basa_doseLog.value).sort()).toEqual(expectedKeys);
    expect(Object.keys(db.get('doseLog', {})).sort()).toEqual(expectedKeys);
    expect(Date.parse(store.basa_doseLog.updatedAt)).toBeGreaterThanOrEqual(Date.parse('2026-12-31T08:00:00.000Z'));
    delete window.BasaCare;
  });

  test('independent tabs merge concurrent dose-log writes in localStorage-only mode', async () => {
    const care = require('../../care.js');
    const values = new Map();
    const sharedStorage = {
      getItem: (key) => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
      clear: () => values.clear()
    };
    const source = fs.readFileSync(path.resolve(__dirname, '../../db.js'), 'utf8');
    const openTab = () => {
      const tabWindow = { localStorage: sharedStorage, BasaCare: care };
      vm.runInNewContext(source, { window: tabWindow });
      return tabWindow.BasaDB;
    };
    const tabA = openTab();
    const tabB = openTab();
    const logA = { '2026-12-30|1': { name: 'Medicine', time: '08:00', category: '', takes: { a1: { at: '2026-12-30T08:00:00.000Z', by: 'A' } }, undone: {} } };
    const logB = { '2026-12-31|1': { name: 'Medicine', time: '08:00', category: '', takes: { b1: { at: '2026-12-31T08:00:00.000Z', by: 'B' } }, undone: {} } };

    expect(tabA).not.toBe(tabB);
    expect(tabA.isAvailable()).toBe(false);
    expect(tabB.isAvailable()).toBe(false);
    const writeA = tabA.set('doseLog', logA);
    const writeB = tabB.set('doseLog', logB);
    await Promise.all([writeA, writeB]);

    const expected = ['2026-12-30|1', '2026-12-31|1'];
    expect(Object.keys(tabA.get('doseLog', {})).sort()).toEqual(expected);
    expect(Object.keys(tabB.get('doseLog', {})).sort()).toEqual(expected);
    expect(Object.keys(JSON.parse(sharedStorage.getItem('basa_doseLog'))).sort()).toEqual(expected);
  });

  test('two live app tabs reconcile conflicting dose logs through storage events without PouchDB', async () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8');
    const sources = ['care.js', 'db.js', 'app.js'].map((file) => fs.readFileSync(path.resolve(__dirname, `../../${file}`), 'utf8'));
    const values = new Map();
    const doms = [new JSDOM(html, { url: 'https://basa.test/', runScripts: 'outside-only' }),
      new JSDOM(html, { url: 'https://basa.test/', runScripts: 'outside-only' })];
    const tabs = doms.map((dom) => dom.window);
    tabs.forEach((tab) => {
      const tabStorage = {
        getItem: (key) => values.has(key) ? values.get(key) : null,
        setItem: (key, value) => {
          const next = String(value);
          const previous = values.has(key) ? values.get(key) : null;
          if (previous === next) return;
          values.set(key, next);
          tabs.forEach((other) => {
            if (other !== tab) other.dispatchEvent(new other.StorageEvent('storage', {
              key, oldValue: previous, newValue: next, url: 'https://basa.test/'
            }));
          });
        },
        removeItem: (key) => values.delete(key),
        clear: () => values.clear()
      };
      Object.defineProperty(tab, 'localStorage', { configurable: true, value: tabStorage });
      Object.defineProperty(tab, 'crypto', { configurable: true, value: webcrypto });
      tab.TextEncoder = TextEncoder;
      tab.TextDecoder = TextDecoder;
      tab.scrollTo = jest.fn();
      tab.alert = jest.fn();
    });

    try {
      tabs.forEach((tab) => sources.forEach((source) => tab.eval(source)));
      const today = new Date().toISOString().slice(0, 10);
      const firstRoutine = tabs[0].state.routines[0];
      const secondRoutine = tabs[1].state.routines[1];
      const localLog = tabs[0].BasaCare.recordTake({}, today, firstRoutine, {
        at: `${today}T08:00:00.000Z`, by: 'Tab A'
      });
      const incomingLog = tabs[1].BasaCare.recordTake({}, today, secondRoutine, {
        at: `${today}T12:00:00.000Z`, by: 'Tab B'
      });
      tabs[0].state.doseLog = localLog;
      tabs[1].state.doseLog = incomingLog;

      expect(tabs[0].BasaDB.isAvailable()).toBe(false);
      expect(tabs[1].BasaDB.isAvailable()).toBe(false);
      await Promise.all([
        tabs[0].BasaDB.set('doseLog', localLog),
        tabs[1].BasaDB.set('doseLog', incomingLog)
      ]);

      const firstKey = tabs[0].BasaCare.doseKey(today, firstRoutine.id);
      const secondKey = tabs[1].BasaCare.doseKey(today, secondRoutine.id);
      const mirror = JSON.parse(values.get('basa_doseLog'));
      expect(Object.keys(mirror)).toEqual(expect.arrayContaining([firstKey, secondKey]));
      tabs.forEach((tab) => {
        expect(Object.keys(tab.state.doseLog)).toEqual(expect.arrayContaining([firstKey, secondKey]));
        expect(tab.state.routines.find((routine) => routine.id === firstRoutine.id).completed).toBe(true);
        expect(tab.state.routines.find((routine) => routine.id === secondRoutine.id).completed).toBe(true);
        expect(tab.document.getElementById('scheduler-history-log').textContent).toContain(firstRoutine.name);
        expect(tab.document.getElementById('scheduler-history-log').textContent).toContain(secondRoutine.name);
      });
    } finally {
      doms.forEach((dom) => dom.window.close());
    }
  });

  test('independent PouchDB tabs retry a revision conflict and retain both dose-log writes', async () => {
    const care = require('../../care.js');
    const values = new Map();
    const sharedStorage = {
      getItem: (key) => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
      clear: () => values.clear()
    };
    const baseline = { '2026-12-29|1': { name: 'Medicine', time: '08:00', category: '', takes: { base: { at: '2026-12-29T08:00:00.000Z', by: 'A' } }, undone: {} } };
    const store = { basa_doseLog: { _id: 'basa_doseLog', value: baseline, updatedAt: '2026-12-29T08:00:00.000Z', _rev: '1-base' } };
    let revision = 1;
    function SharedPouchDB() {
      this.get = (id) => store[id] ? Promise.resolve(Object.assign({}, store[id])) : Promise.reject(new Error('missing'));
      this.put = (doc) => {
        const existing = store[doc._id];
        if (existing && existing._rev !== doc._rev) {
          return Promise.reject(Object.assign(new Error('conflict'), { status: 409 }));
        }
        store[doc._id] = Object.assign({}, doc, { _rev: `${++revision}-tab` });
        return Promise.resolve({ ok: true });
      };
      this.allDocs = () => Promise.resolve({ rows: [] });
    }
    const source = fs.readFileSync(path.resolve(__dirname, '../../db.js'), 'utf8');
    const openTab = () => {
      const tabWindow = { localStorage: sharedStorage, BasaCare: care, PouchDB: SharedPouchDB };
      vm.runInNewContext(source, { window: tabWindow });
      return tabWindow.BasaDB;
    };
    const tabA = openTab();
    const tabB = openTab();
    const logA = { '2026-12-30|1': { name: 'Medicine', time: '08:00', category: '', takes: { a1: { at: '2026-12-30T08:00:00.000Z', by: 'A' } }, undone: {} } };
    const logB = { '2026-12-31|1': { name: 'Medicine', time: '08:00', category: '', takes: { b1: { at: '2026-12-31T08:00:00.000Z', by: 'B' } }, undone: {} } };

    await Promise.all([tabA.set('doseLog', logA), tabB.set('doseLog', logB)]);

    const expected = ['2026-12-29|1', '2026-12-30|1', '2026-12-31|1'];
    expect(Object.keys(store.basa_doseLog.value).sort()).toEqual(expected);
    expect(Object.keys(JSON.parse(sharedStorage.getItem('basa_doseLog'))).sort()).toEqual(expected);
    expect(Object.keys(tabA.get('doseLog', {})).sort()).toEqual(expected);
    expect(Object.keys(tabB.get('doseLog', {})).sort()).toEqual(expected);
  });

  test('request() stays silent without a server and reports an unreachable one as null', async () => {
    await expect(loadDb().request('push')).resolves.toBeNull();
    expect(window.fetch).not.toHaveBeenCalled();
    addApiMeta();
    window.fetch = jest.fn(() => Promise.reject(new Error('offline')));
    await expect(loadDb().request('push')).resolves.toBeNull();
  });

  test('re-saving an unchanged value does not make a stale copy look newer than the server', async () => {
    addApiMeta();
    window.PouchDB = createPouchMock({});
    mockServer({ vitals: { value: ['v0'], updatedAt: '2026-01-01T00:00:00.000Z' } });
    let db = loadDb();
    await db.hydrate();
    const syncedAt = JSON.parse(window.localStorage.getItem('basa__meta')).vitals;

    // The whole state is re-saved (as saveState() does) while vitals is unchanged
    await db.set('vitals', ['v0']);
    expect(JSON.parse(window.localStorage.getItem('basa__meta')).vitals).toBe(syncedAt);

    // Another device added a reading meanwhile: the reload must take it, not push ['v0']
    mockServer({ vitals: { value: ['v0', 'B-new'], updatedAt: '2026-01-02T00:00:00.000Z' } });
    db = loadDb();
    const data = await db.hydrate();
    expect(data.vitals).toEqual(['v0', 'B-new']);
    expect(puts()).toEqual([]);
  });

  test('an unchanged plain string keeps its timestamp after API hydration encodes it as JSON', async () => {
    addApiMeta();
    const timestamp = '2026-01-01T00:00:00.000Z';
    mockServer({ viewMode: { value: 'parent', updatedAt: timestamp } });
    const db = loadDb();

    await db.hydrate();
    expect(window.localStorage.getItem('basa_viewMode')).toBe(JSON.stringify('parent'));
    window.fetch.mockClear();

    await db.setString('viewMode', 'parent');

    expect(JSON.parse(window.localStorage.getItem('basa__meta')).viewMode).toBe(timestamp);
    expect(puts()).toEqual([]);
  });

  test('reports rejected collection PUTs without failing local saves', async () => {
    addApiMeta();
    window.PouchDB = createPouchMock({});
    const db = loadDb();
    await db.hydrate();

    window.fetch = jest.fn((url, init) => jsonResponse(init.method === 'PUT' ? 500 : 200, {}));
    await expect(db.set('routines', [1])).resolves.toBe(true);
    expect(db.syncStatus().status).toBe('rejected');

    window.fetch = jest.fn((url, init) => jsonResponse(init.method === 'PUT' ? 401 : 200, {}));
    await expect(db.set('vitals', [2])).resolves.toBe(true);
    expect(db.syncStatus().status).toBe('unauthorized');
  });

  test('a failed first-sync PUT preserves local data and retries without losing first-sync state', async () => {
    addApiMeta();
    window.PouchDB = createPouchMock({});
    const db = loadDb();
    await db.set('routines', [{ id: 1 }]);

    window.fetch = jest.fn((url, init) => jsonResponse(init.method === 'PUT' ? 401 : 200, {}));
    await db.hydrate();
    expect(db.get('routines', [])).toEqual([{ id: 1 }]);
    expect(db.syncStatus().status).toBe('unauthorized');
    expect(db.syncStatus().lastSyncedAt).toBeNull();
    expect(window.localStorage.getItem('basa__apiSynced')).not.toBeNull();

    const olderServerCopy = { routines: { value: [{ id: 0 }], updatedAt: '2000-01-01T00:00:00.000Z' } };
    window.fetch = jest.fn((url, init) => init.method === 'PUT'
      ? jsonResponse(200, {})
      : jsonResponse(200, olderServerCopy));
    await db.sync();
    expect(puts().map(([, body]) => body.value)).toEqual([[{ id: 1 }]]);
    expect(db.get('routines', [])).toEqual([{ id: 1 }]);
    expect(db.syncStatus().status).toBe('ok');
    expect(db.syncStatus().lastSyncedAt).not.toBeNull();
    expect(window.localStorage.getItem('basa__apiSynced')).not.toBeNull();

    document.head.innerHTML = '';
    await db.set('routines', [{ id: 1 }, { id: 2 }]);
    addApiMeta();
    window.fetch = jest.fn((url, init) => init.method === 'PUT'
      ? jsonResponse(200, {})
      : jsonResponse(200, olderServerCopy));
    await db.sync();
    expect(puts().map(([, body]) => body.value)).toEqual([[{ id: 1 }, { id: 2 }]]);
    expect(db.get('routines', [])).toEqual([{ id: 1 }, { id: 2 }]);
    const lastSyncedAt = db.syncStatus().lastSyncedAt;

    document.head.innerHTML = '';
    await db.set('routines', [{ id: 3 }]);
    addApiMeta();
    window.fetch = jest.fn((url, init) => jsonResponse(init.method === 'PUT' ? 401 : 200, olderServerCopy));
    await db.sync();
    expect(db.syncStatus().status).toBe('unauthorized');
    expect(db.syncStatus().lastSyncedAt).toBe(lastSyncedAt);
    expect(window.localStorage.getItem('basa__apiSynced')).not.toBeNull();
    expect(db.get('routines', [])).toEqual([{ id: 3 }]);
  });

  test('concurrent failed uploads do not mark a first sync complete', async () => {
    addApiMeta();
    window.PouchDB = createPouchMock({});
    const db = loadDb();
    await db.set('routines', [{ id: 1 }]);
    await db.set('vitals', [{ id: 2 }]);
    await db.set('careNotes', [{ id: 3 }]);

    window.fetch = jest.fn((url, init) => {
      if (!init || init.method !== 'PUT') return jsonResponse(200, {});
      if (url.endsWith('/routines')) return jsonResponse(401, {});
      if (url.endsWith('/vitals')) return jsonResponse(503, {});
      return jsonResponse(200, {});
    });
    await db.hydrate();

    expect(window.fetch.mock.calls.filter(([, init]) => init && init.method === 'PUT')).toHaveLength(3);
    expect(db.syncStatus().status).toBe('unauthorized');
    expect(db.syncStatus().lastSyncedAt).toBeNull();
    expect(window.localStorage.getItem('basa__apiSynced')).not.toBeNull();
    expect(db.get('routines', [])).toEqual([{ id: 1 }]);
    expect(db.get('vitals', [])).toEqual([{ id: 2 }]);
    expect(db.get('careNotes', [])).toEqual([{ id: 3 }]);

    window.fetch = jest.fn(() => jsonResponse(200, {}));
    await db.sync();
    expect(db.syncStatus().status).toBe('ok');
    expect(db.syncStatus().lastSyncedAt).not.toBeNull();
  });

  test('keeps working offline when the server is unreachable or rejects requests', async () => {
    addApiMeta();
    window.PouchDB = createPouchMock({ basa_ok: { _id: 'basa_ok', value: 1 } });
    window.fetch = jest.fn(() => Promise.reject(new Error('offline')));
    let db = loadDb();

    await expect(db.hydrate()).resolves.toEqual({ ok: 1 });
    await expect(db.set('routines', [1])).resolves.toBe(true);
    expect(window.localStorage.getItem('basa__apiSynced')).toBeNull();

    window.fetch = jest.fn(() => jsonResponse(401, { error: 'unauthorized' }));
    db = loadDb();
    await expect(db.hydrate()).resolves.toEqual({ ok: 1, routines: [1] });

    window.fetch = jest.fn(() => jsonResponse(200, ['not', 'an', 'object']));
    db = loadDb();
    await expect(db.hydrate()).resolves.toEqual({ ok: 1, routines: [1] });

    // A server that accepts the GET but fails the PUT does not break saving
    mockServer({});
    db = loadDb();
    await db.hydrate();
    window.fetch = jest.fn(() => Promise.reject(new Error('offline again')));
    await expect(db.set('routines', [2])).resolves.toBe(true);
  });

  test('stores and clears the API token and reports unauthorized pulls', async () => {
    addApiMeta();
    const db = loadDb();

    expect(db.getApiToken()).toBe('');
    expect(db.syncStatus().status).toBe('idle');
    await expect(db.setApiToken('  abc123  ', 'unlock phrase')).resolves.toBe(true);
    expect(db.getApiToken()).toBe('abc123');

    window.fetch = jest.fn(() => jsonResponse(401, { error: 'unauthorized' }));
    await expect(db.sync()).resolves.toEqual({});
    expect(db.syncStatus().status).toBe('unauthorized');

    window.fetch = jest.fn(() => Promise.reject(new Error('offline')));
    await db.sync();
    expect(db.syncStatus().status).toBe('offline');

    expect(db.clearApiToken()).toBe(true);
    expect(db.getApiToken()).toBe('');
    expect(window.localStorage.getItem('basa__apiToken')).toBeNull();
  });

  test('syncs and pushes without PouchDB, resolving with only server-changed keys', async () => {
    addApiMeta();
    const db = loadDb();
    expect(db.isAvailable()).toBe(false);

    await db.set('theme', 'light');
    await db.hydrate();
    expect(db.syncStatus().status).toBe('ok');
    expect(db.syncStatus().lastSyncedAt).not.toBeNull();
    expect(puts().map(([url]) => url)).toEqual(['api/v1/collections/theme']);

    // Local writes are pushed straight away after the first merge
    window.fetch.mockClear();
    await db.set('theme', 'dark');
    expect(puts().map(([url]) => url)).toEqual(['api/v1/collections/theme']);

    // Another device wrote newer notes to the server
    const later = new Date(Date.now() + 60000).toISOString();
    mockServer({
      theme: { value: 'dark', updatedAt: JSON.parse(window.localStorage.getItem('basa__meta')).theme },
      careNotes: { value: ['from B'], updatedAt: later }
    });
    await expect(db.sync()).resolves.toEqual({ careNotes: ['from B'] });
    expect(db.get('careNotes', [])).toEqual(['from B']);
    expect(puts()).toEqual([]);

    // Nothing new: an empty change set
    await expect(db.sync()).resolves.toEqual({});
  });

  test('sync does nothing when the page is not served by the API', async () => {
    const db = loadDb();
    await expect(db.sync()).resolves.toEqual({});
    expect(window.fetch).not.toHaveBeenCalled();
  });
});
