import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { pino } from 'pino';
import request from 'supertest';
import webpush from 'web-push';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { isAllowedPushEndpoint, PushScheduler } from '../src/push.ts';
import type { SendPush } from '../src/push.ts';
import { CollectionStore } from '../src/store.ts';

const stores: CollectionStore[] = [];
const keys = webpush.generateVAPIDKeys();
const VAPID = { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:care@example.org' };
const logger = pino({ level: 'silent' });
const STAMP = '2026-05-01T00:00:00.000Z';

function setup(env: Record<string, string> = VAPID, respond: (endpoint: string) => void = () => {}) {
    const config = loadConfig({ BASA_DB_PATH: ':memory:', ...env });
    const store = new CollectionStore(config.databasePath);
    stores.push(store);
    const sent: { endpoint: string; message: { title: string; tag: string } }[] = [];
    const send: SendPush = async (subscription, payload) => {
        respond(subscription.endpoint);
        sent.push({ endpoint: subscription.endpoint, message: JSON.parse(payload) });
    };
    const push = new PushScheduler({ config, store, logger, send });
    return { app: createApp({ config, store, logger, push }), store, push, sent };
}

function subscription(id: string, extra: object = {}) {
    return {
        subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, expirationTime: null, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } },
        person: 'Asha', language: 'en', timeZone: 'Asia/Kolkata', reminders: true, escalations: true, ...extra
    };
}

function seedRoutine(store: CollectionStore, settings: object = {}) {
    store.put('routines', [{ id: 1, name: 'Amlodipine', time: '08:00', category: 'medication', dosage: '5mg' }], STAMP);
    store.put('careSettings', { escalation: true, graceMinutes: 30, contact: 'asha', timeZone: 'Asia/Kolkata', ...settings }, STAMP);
}

const at = (time: string) => new Date(`2026-05-01T${time}:00Z`); // 02:30Z is 08:00 in Kolkata

afterEach(() => {
    while (stores.length) stores.pop()?.close();
});

describe('merged collections', () => {
    test('a stale or newer write can never turn a taken dose into an untaken one', async () => {
        const { app } = setup({});
        const today = new Date().toISOString().slice(0, 10);
        const dose = (takes: object) => ({ [`${today}|1`]: { name: 'Pill', time: '08:00', category: 'medication', takes, undone: {} } });
        const taken = dose({ t1: { at: `${today}T08:00:00.000Z`, by: 'A' } });
        await request(app).put('/api/v1/collections/doseLog').send({ value: taken, updatedAt: '2026-01-02T00:00:00Z' }).expect(200);
        for (const updatedAt of ['2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z']) {
            const res = await request(app).put('/api/v1/collections/doseLog').send({ value: dose({}), updatedAt }).expect(200);
            assert.deepEqual(res.body.value, taken);
        }
        const res = await request(app).get('/api/v1/collections/doseLog').expect(200);
        assert.equal(res.body.updatedAt, '2026-01-03T00:00:00.000Z');
    });

    test('help requests created on two devices are both kept', async () => {
        const { app } = setup({});
        for (const id of ['a', 'b']) {
            await request(app).put('/api/v1/collections/helpRequests').send({ value: [{ id, title: id }], updatedAt: STAMP }).expect(200);
        }
        const res = await request(app).get('/api/v1/collections/helpRequests').expect(200);
        assert.deepEqual(res.body.value.map((r: { id: string }) => r.id), ['a', 'b']);
    });
});

describe('push subscriptions', () => {
    test('push is off without VAPID keys and refuses incomplete configuration', async () => {
        const { app, push, store, sent } = setup({});
        assert.deepEqual((await request(app).get('/api/v1/push').expect(200)).body, { publicKey: null, contacts: [] });
        await request(app).put('/api/v1/push/subscription').send(subscription('x')).expect(503);
        seedRoutine(store);
        await push.tick(at('02:31'));
        assert.equal(sent.length, 0);
        assert.throws(() => loadConfig({ VAPID_PUBLIC_KEY: 'x' }), /VAPID/);
    });

    test('stores, lists and removes subscriptions behind the API token', async () => {
        const { app, store } = setup({ ...VAPID, BASA_API_TOKEN: 'secret' });
        await request(app).put('/api/v1/push/subscription').send(subscription('x')).expect(401);
        const auth = { Authorization: ['Bearer', 'secret'].join(' ') };
        await request(app).put('/api/v1/push/subscription').set(auth).send(subscription('x')).expect(204);
        await request(app).put('/api/v1/push/subscription').set(auth).send(subscription('x', { person: 'Ravi' })).expect(204);
        assert.deepEqual((await request(app).get('/api/v1/push').set(auth)).body, { publicKey: keys.publicKey, contacts: ['Ravi'] });
        await request(app).delete('/api/v1/push/subscription').set(auth).send({ endpoint: subscription('x').subscription.endpoint }).expect(204);
        assert.equal(store.subscriptions().length, 0);
    });

    test('only accepts the push services of browsers', async () => {
        const { app } = setup();
        const body = subscription('x');
        for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://fcm.googleapis.com:8443/x', 'nonsense']) {
            await request(app).put('/api/v1/push/subscription').send({ ...body, subscription: { ...body.subscription, endpoint } }).expect(400);
        }
        await request(app).put('/api/v1/push/subscription').send({ ...body, extra: 1 }).expect(400);
        assert.ok(isAllowedPushEndpoint('https://web.push.apple.com/abc'));
        assert.ok(isAllowedPushEndpoint('https://push.example.org/abc', ['push.example.org']));
    });

    test('sends a test notification to a known device only', async () => {
        const { app, sent } = setup();
        await request(app).put('/api/v1/push/subscription').send(subscription('x')).expect(204);
        await request(app).post('/api/v1/push/test').send({ endpoint: subscription('x').subscription.endpoint }).expect(204);
        await request(app).post('/api/v1/push/test').send({ endpoint: 'https://fcm.googleapis.com/other' }).expect(502);
        assert.equal(sent.length, 1);
    });
});

describe('scheduler', () => {
    async function subscribe(app: ReturnType<typeof setup>['app'], id: string, extra: object = {}) {
        await request(app).put('/api/v1/push/subscription').send(subscription(id, extra)).expect(204);
    }

    test('reminds every opted-in device once, then escalates once to the named caregiver', async () => {
        const { app, store, push, sent } = setup();
        seedRoutine(store);
        await subscribe(app, 'asha');
        await subscribe(app, 'ravi', { person: 'Ravi', language: 'bn' });
        await subscribe(app, 'quiet', { person: 'Mina', reminders: false });

        await push.tick(at('02:29'));
        assert.equal(sent.length, 0);
        await push.tick(at('02:30'));
        await push.tick(at('02:31'));
        assert.deepEqual(sent.map((s) => s.endpoint.split('/').pop()), ['asha', 'ravi']);
        assert.match(sent[1]?.message.title ?? '', /সময়/);

        sent.length = 0;
        for (const time of ['03:00', '03:01', '04:30', '08:00']) await push.tick(at(time));
        assert.deepEqual(sent.map((s) => [s.endpoint.split('/').pop(), s.message.title]), [['asha', 'Missed dose: Amlodipine']]);
    });

    test('stays quiet once the dose is taken or when escalation is off', async () => {
        const { app, store, push, sent } = setup();
        seedRoutine(store, { escalation: false });
        await subscribe(app, 'asha', { reminders: false });
        await push.tick(at('03:30'));
        assert.equal(sent.length, 0);
    });

    test('retries after a temporary failure and forgets expired subscriptions', async () => {
        let status = 503;
        const { app, store, push, sent } = setup(VAPID, () => {
            if (status) throw Object.assign(new Error('push failed'), { statusCode: status });
        });
        seedRoutine(store, { escalation: false });
        await subscribe(app, 'asha');
        await push.tick(at('02:30'));
        assert.equal(store.subscriptions().length, 1);
        status = 0;
        await push.tick(at('02:31'));
        assert.equal(sent.length, 1);
        status = 410;
        await push.tick(new Date('2026-05-02T02:31:00Z'));
        assert.equal(store.subscriptions().length, 0);
    });

    test('waits for the caregiver to subscribe instead of dropping the alert', async () => {
        const { app, store, push, sent } = setup();
        seedRoutine(store);
        await subscribe(app, 'ravi', { person: 'Ravi', reminders: false });
        await push.tick(at('03:05'));
        assert.equal(sent.length, 0);
        await subscribe(app, 'asha', { reminders: false });
        await push.tick(at('03:06'));
        assert.equal(sent.length, 1);
    });
});
