import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PushConfig {
    subject: string;
    publicKey: string;
    privateKey: string;
    /** Extra push service hosts accepted besides the browser vendors' own. */
    allowedHosts: string[];
}

export interface Config {
    host: string;
    port: number;
    /** SQLite database file, or ':memory:' for an ephemeral store. */
    databasePath: string;
    /** Optional shared secret; when set, every /api/v1 request must send it in the Authorization header. */
    apiToken: string | null;
    /** Directory holding index.html, app.js, ... - null disables static hosting. */
    staticDir: string | null;
    /** Maximum accepted JSON body size, e.g. '5mb'. */
    bodyLimit: string;
    /** Requests allowed per client per minute on /api. */
    rateLimitPerMinute: number;
    logLevel: string;
    /** Web Push (VAPID) keys - null keeps push reminders switched off. */
    push: PushConfig | null;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function toPositiveInt(value: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function loadPushConfig(env: NodeJS.ProcessEnv): PushConfig | null {
    if (!env.VAPID_PUBLIC_KEY && !env.VAPID_PRIVATE_KEY) return null;
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !/^(mailto:|https:)/.test(env.VAPID_SUBJECT ?? '')) {
        throw new Error('Push reminders need VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT (a mailto: or https: contact)');
    }
    return {
        subject: env.VAPID_SUBJECT as string,
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
        allowedHosts: (env.BASA_PUSH_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean)
    };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    return {
        host: env.HOST || '127.0.0.1',
        port: toPositiveInt(env.PORT, 3000),
        databasePath: env.BASA_DB_PATH || path.join(repoRoot, 'server', 'data', 'basa.sqlite'),
        apiToken: env.BASA_API_TOKEN ? env.BASA_API_TOKEN : null,
        staticDir: env.BASA_STATIC_DIR === '' ? null : (env.BASA_STATIC_DIR || repoRoot),
        bodyLimit: env.BASA_BODY_LIMIT || '5mb',
        rateLimitPerMinute: toPositiveInt(env.BASA_RATE_LIMIT, 300),
        logLevel: env.LOG_LEVEL || 'info',
        push: loadPushConfig(env)
    };
}
