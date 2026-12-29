import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Config } from './config.ts';
import { endpointSchema, isAllowedPushEndpoint, PushScheduler, subscriptionSchema } from './push.ts';
import type { CollectionStore } from './store.ts';

/** Collection keys mirror the localStorage/PouchDB keys used by db.js. */
export const collectionKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);

const putBodySchema = z.object({
    value: z.json(),
    updatedAt: z.iso.datetime({ offset: true })
}).strict();

/** Frontend files the server is allowed to hand out - nothing else in the repo is exposed. */
const STATIC_FILES = new Map<string, string>([
    ['/app.js', 'app.js'],
    ['/care.js', 'care.js'],
    ['/care-ui.js', 'care-ui.js'],
    ['/icon.svg', 'icon.svg'],
    ['/manifest.webmanifest', 'manifest.webmanifest'],
    ['/sw.js', 'sw.js'],
    ['/db.js', 'db.js'],
    ['/i18n.js', 'i18n.js'],
    ['/styles.css', 'styles.css'],
    ['/vendor/pouchdb.min.js', 'vendor/pouchdb.min.js'],
    ['/vendor/tailwind.min.css', 'vendor/tailwind.min.css']
]);

/** Tells db.js that a same-origin Basa API is available (relative to the page). */
export const API_META_TAG = '<meta name="basa-api" content="api/v1">';

// Same policy as the <meta> tag in index.html, also sent as a header so it covers API responses.
const CSP_DIRECTIVES = {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'blob:'],
    connectSrc: ["'self'", 'https://ipapi.co'],
    mediaSrc: ["'self'", 'blob:'],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"]
};

const AUTH_SCHEME = 'Bearer';

// Constant-time comparison for equal-length inputs (only the length can leak).
function tokensMatch(given: string, expected: Buffer): boolean {
    const candidate = Buffer.from(given, 'utf8');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function requireToken(token: string | null) {
    const expected = token === null ? null : Buffer.from(token, 'utf8');
    return (req: Request, res: Response, next: NextFunction): void => {
        if (expected === null) return next();
        const header = req.get('authorization') ?? '';
        const [scheme, credentials] = header.split(/\s+/, 2);
        if (scheme?.toLowerCase() === AUTH_SCHEME.toLowerCase() && credentials
            && tokensMatch(credentials, expected)) return next();
        res.set('WWW-Authenticate', `${AUTH_SCHEME} realm="basa"`);
        res.status(401).json({ error: 'unauthorized' });
    };
}

export interface AppDependencies {
    config: Config;
    store: CollectionStore;
    logger: Logger;
    push?: PushScheduler;
}

export function createApp({ config, store, logger, push = new PushScheduler({ config, store, logger }) }: AppDependencies): express.Express {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);

    app.use(pinoHttp({ logger, redact: ['req.headers.authorization', 'req.headers.cookie'] }));
    app.use(helmet({
        contentSecurityPolicy: { useDefaults: false, directives: CSP_DIRECTIVES },
        referrerPolicy: { policy: 'no-referrer' }
    }));

    const api = express.Router();
    api.use(rateLimit({ windowMs: 60_000, limit: config.rateLimitPerMinute, standardHeaders: 'draft-8', legacyHeaders: false }));
    api.use(express.json({ limit: config.bodyLimit }));
    api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

    api.get('/health', (_req, res) => {
        let database = 'ok';
        try {
            if (!store.ping()) database = 'error';
        } catch {
            database = 'error';
        }
        res.status(database === 'ok' ? 200 : 503).json({ status: database === 'ok' ? 'ok' : 'degraded', service: 'basa-api', database });
    });

    const v1 = express.Router();
    v1.use(requireToken(config.apiToken));

    v1.get('/collections', (_req, res) => {
        res.json(store.all());
    });

    v1.get('/collections/:key', (req, res) => {
        const key = collectionKeySchema.safeParse(req.params.key);
        if (!key.success) return void res.status(400).json({ error: 'invalid collection key' });
        const doc = store.get(key.data);
        if (!doc) return void res.status(404).json({ error: 'not found' });
        res.json(doc);
    });

    v1.put('/collections/:key', (req, res) => {
        const key = collectionKeySchema.safeParse(req.params.key);
        if (!key.success) return void res.status(400).json({ error: 'invalid collection key' });
        const body = putBodySchema.safeParse(req.body);
        if (!body.success) return void res.status(400).json({ error: 'invalid body', issues: z.flattenError(body.error).fieldErrors });
        const updatedAt = new Date(body.data.updatedAt).toISOString();
        const result = store.put(key.data, body.data.value, updatedAt);
        // 409 tells the client a newer copy already exists and returns it for merging.
        res.status(result.applied ? 200 : 409).json(result.current);
    });

    v1.delete('/collections/:key', (req, res) => {
        const key = collectionKeySchema.safeParse(req.params.key);
        if (!key.success) return void res.status(400).json({ error: 'invalid collection key' });
        res.status(store.delete(key.data) ? 204 : 404).end();
    });

    // Public key the browser needs to subscribe, and who can currently receive missed-dose alerts
    v1.get('/push', (_req, res) => {
        res.json({
            publicKey: config.push?.publicKey ?? null,
            contacts: [...new Set(store.subscriptions().filter((s) => s.escalations).map((s) => s.person))]
        });
    });

    v1.put('/push/subscription', (req, res) => {
        if (!config.push) return void res.status(503).json({ error: 'push is not configured' });
        const body = subscriptionSchema.safeParse(req.body);
        if (!body.success) return void res.status(400).json({ error: 'invalid body', issues: z.flattenError(body.error).fieldErrors });
        const { subscription, ...preferences } = body.data;
        if (!isAllowedPushEndpoint(subscription.endpoint, config.push.allowedHosts)) return void res.status(400).json({ error: 'unknown push service' });
        if (!push.canSubscribe(subscription.endpoint)) return void res.status(409).json({ error: 'too many subscriptions' });
        store.saveSubscription({ endpoint: subscription.endpoint, ...subscription.keys, ...preferences });
        res.status(204).end();
    });

    v1.delete('/push/subscription', (req, res) => {
        const body = endpointSchema.safeParse(req.body);
        if (!body.success) return void res.status(400).json({ error: 'invalid body' });
        store.deleteSubscription(body.data.endpoint);
        res.status(204).end();
    });

    v1.post('/push/test', (req, res, next) => {
        const body = endpointSchema.safeParse(req.body);
        if (!body.success) return void res.status(400).json({ error: 'invalid body' });
        push.test(body.data.endpoint).then((sent) => { res.status(sent ? 204 : 502).end(); }, next);
    });

    api.use('/v1', v1);
    api.use((_req, res) => { res.status(404).json({ error: 'not found' }); });
    app.use('/api', api);

    if (config.staticDir) {
        const staticDir = config.staticDir;
        app.get(['/', '/index.html'], (_req, res, next) => {
            fs.readFile(path.join(staticDir, 'index.html'), 'utf8', (err, html) => {
                if (err) return next(err);
                res.type('html').send(html.replace('<meta charset="UTF-8">', `<meta charset="UTF-8">\n    ${API_META_TAG}`));
            });
        });
        app.get([...STATIC_FILES.keys()], (req, res, next) => {
            // Routing is case-insensitive and ignores trailing slashes; only exact paths are served.
            const file = STATIC_FILES.get(req.path);
            if (!file) return next();
            res.sendFile(file, { root: staticDir, dotfiles: 'deny' });
        });
    }

    app.use((_req, res) => { res.status(404).json({ error: 'not found' }); });

    app.use((err: Error & { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
        const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (status >= 500) req.log.error({ err }, 'request failed');
        res.status(status).json({ error: status === 413 ? 'payload too large' : status < 500 ? 'bad request' : 'internal error' });
    });

    return app;
}
