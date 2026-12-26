const path = require('path');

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
    expect(db.setApiToken('  abc123  ')).toBe(true);
    expect(db.getApiToken()).toBe('abc123');

    window.fetch = jest.fn(() => jsonResponse(401, { error: 'unauthorized' }));
    await expect(db.sync()).resolves.toEqual({});
    expect(db.syncStatus().status).toBe('unauthorized');

    window.fetch = jest.fn(() => Promise.reject(new Error('offline')));
    await db.sync();
    expect(db.syncStatus().status).toBe('offline');

    expect(db.setApiToken('')).toBe(true);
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
