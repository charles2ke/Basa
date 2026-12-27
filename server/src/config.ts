import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function toPositiveInt(value: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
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
        logLevel: env.LOG_LEVEL || 'info'
    };
}
