import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { pino } from 'pino';
import request from 'supertest';
import { API_META_TAG, createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { CollectionStore } from '../src/store.ts';

const TOKEN = 'test-secret-token';
const SCHEME = 'Bearer';
const stores: CollectionStore[] = [];

function makeApp(env: Record<string, string> = {}) {
    const config = loadConfig({ BASA_DB_PATH: ':memory:', ...env });
    const store = new CollectionStore(config.databasePath);
    stores.push(store);
    return { app: createApp({ config, store, logger: pino({ level: 'silent' }) }), store };
}

afterEach(() => {
    while (stores.length) stores.pop()?.close();
});

describe('health', () => {
    test('reports the API and database as healthy without authentication', async () => {
        const { app } = makeApp({ BASA_API_TOKEN: TOKEN });
        const res = await request(app).get('/api/health').expect(200);
        assert.deepEqual(res.body, { status: 'ok', service: 'basa-api', database: 'ok' });
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.match(res.headers['content-security-policy'], /default-src 'self'/);
        assert.equal(res.headers['x-powered-by'], undefined);
    });

    test('reports a degraded status when the database is unavailable', async () => {
        const { app, store } = makeApp();
        store.close();
        stores.length = 0;
        const res = await request(app).get('/api/health').expect(503);
        assert.equal(res.body.status, 'degraded');
    });
});

describe('collections API', () => {
    test('stores, lists, reads and deletes collections', async () => {
        const { app } = makeApp();
        const routines = [{ id: 1, title: 'Morning tablets', time: '08:00' }];

        await request(app).put('/api/v1/collections/routines')
            .send({ value: routines, updatedAt: '2026-01-01T10:00:00.000Z' }).expect(200);
        await request(app).put('/api/v1/collections/viewMode')
            .send({ value: 'parent', updatedAt: '2026-01-01T10:00:00.000Z' }).expect(200);

        const list = await request(app).get('/api/v1/collections').expect(200);
        assert.deepEqual(list.body, {
            routines: { value: routines, updatedAt: '2026-01-01T10:00:00.000Z' },
            viewMode: { value: 'parent', updatedAt: '2026-01-01T10:00:00.000Z' }
        });

        const one = await request(app).get('/api/v1/collections/routines').expect(200);
        assert.deepEqual(one.body.value, routines);

        await request(app).delete('/api/v1/collections/routines').expect(204);
        await request(app).delete('/api/v1/collections/routines').expect(404);
        await request(app).get('/api/v1/collections/routines').expect(404);
    });

    test('keeps the newest write and answers 409 with the stored copy for stale writes', async () => {
        const { app } = makeApp();
        await request(app).put('/api/v1/collections/vitals')
            .send({ value: ['new'], updatedAt: '2026-01-02T00:00:00Z' }).expect(200);

        const stale = await request(app).put('/api/v1/collections/vitals')
            .send({ value: ['old'], updatedAt: '2026-01-01T00:00:00Z' }).expect(409);
        assert.deepEqual(stale.body, { value: ['new'], updatedAt: '2026-01-02T00:00:00.000Z' });

        // Offsets are normalised to UTC before comparing
        await request(app).put('/api/v1/collections/vitals')
            .send({ value: ['newest'], updatedAt: '2026-01-02T05:00:00+02:00' }).expect(200);
        const res = await request(app).get('/api/v1/collections/vitals').expect(200);
        assert.deepEqual(res.body, { value: ['newest'], updatedAt: '2026-01-02T03:00:00.000Z' });
    });

    test('rejects invalid keys and bodies', async () => {
        const { app } = makeApp();
        await request(app).put('/api/v1/collections/__proto__').send({ value: 1, updatedAt: '2026-01-01T00:00:00Z' }).expect(400);
        await request(app).get('/api/v1/collections/1bad').expect(400);
        await request(app).delete('/api/v1/collections/bad%20key').expect(400);
        await request(app).put('/api/v1/collections/routines').send({ value: [] }).expect(400);
        await request(app).put('/api/v1/collections/routines').send({ value: [], updatedAt: 'yesterday' }).expect(400);
        await request(app).put('/api/v1/collections/routines').send({ value: [], updatedAt: '2026-01-01T00:00:00Z', extra: true }).expect(400);
        await request(app).put('/api/v1/collections/routines')
            .set('Content-Type', 'application/json').send('{"value":').expect(400);
    });

    test('rejects bodies above the configured size limit', async () => {
        const { app } = makeApp({ BASA_BODY_LIMIT: '1kb' });
        const res = await request(app).put('/api/v1/collections/careNotes')
            .send({ value: 'x'.repeat(2048), updatedAt: '2026-01-01T00:00:00Z' }).expect(413);
        assert.equal(res.body.error, 'payload too large');
    });

    test('requires the configured token on /api/v1', async () => {
        const { app } = makeApp({ BASA_API_TOKEN: TOKEN });
        const denied = await request(app).get('/api/v1/collections').expect(401);
        assert.match(denied.headers['www-authenticate'], /realm="basa"/);
        await request(app).get('/api/v1/collections').set('Authorization', `${SCHEME} wrong-token`).expect(401);
        await request(app).get('/api/v1/collections').set('Authorization', `Basic ${TOKEN}`).expect(401);
        await request(app).get('/api/v1/collections').set('Authorization', `${SCHEME} ${TOKEN}`).expect(200);
    });

    test('rate limits API clients', async () => {
        const { app } = makeApp({ BASA_RATE_LIMIT: '2' });
        await request(app).get('/api/health').expect(200);
        await request(app).get('/api/health').expect(200);
        await request(app).get('/api/health').expect(429);
    });

    test('unknown routes answer with JSON 404s', async () => {
        const { app } = makeApp();
        await request(app).get('/api/v2/anything').expect(404);
        await request(app).get('/package.json').expect(404);
        await request(app).get('/server/data/basa.sqlite').expect(404);
    });
});

describe('static frontend', () => {
    test('serves index.html with the API meta tag injected', async () => {
        const { app } = makeApp();
        const res = await request(app).get('/').expect(200).expect('Content-Type', /html/);
        assert.ok(res.text.includes(API_META_TAG));
        assert.ok(res.text.includes('<script src="db.js"></script>'));
        const again = await request(app).get('/index.html').expect(200);
        assert.equal(again.text, res.text);
    });

    test('serves only the whitelisted frontend assets', async () => {
        const { app } = makeApp();
        await request(app).get('/app.js').expect(200).expect('Content-Type', /javascript/);
        await request(app).get('/vendor/tailwind.min.css').expect(200).expect('Content-Type', /css/);
        await request(app).get('/vendor/README.md').expect(404);
        await request(app).get('/.git/config').expect(404);
        await request(app).get('/APP.JS').expect(404);
        await request(app).get('/app.js/').expect(404);
    });

    test('static hosting can be disabled for API-only deployments', async () => {
        const { app } = makeApp({ BASA_STATIC_DIR: '' });
        await request(app).get('/').expect(404);
        await request(app).get('/api/health').expect(200);
    });
});

describe('config', () => {
    test('falls back to safe defaults', () => {
        const config = loadConfig({ PORT: 'abc', BASA_RATE_LIMIT: '-5' });
        assert.equal(config.host, '127.0.0.1');
        assert.equal(config.port, 3000);
        assert.equal(config.rateLimitPerMinute, 300);
        assert.equal(config.apiToken, null);
        assert.match(config.databasePath, /basa\.sqlite$/);
    });
});
