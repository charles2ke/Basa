import { pino } from 'pino';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { PushScheduler } from './push.ts';
import { CollectionStore } from './store.ts';

const config = loadConfig();
const logger = pino({ level: config.logLevel });
const store = new CollectionStore(config.databasePath);
const push = new PushScheduler({ config, store, logger });
const app = createApp({ config, store, logger, push });

if (!config.apiToken) {
    logger.warn('BASA_API_TOKEN is not set: the /api/v1 endpoints accept unauthenticated requests');
}

const server = app.listen(config.port, config.host, () => {
    push.start();
    logger.info({ push: config.push !== null, host: config.host, port: config.port, database: config.databasePath }, 'basa server listening');
});

function shutdown(signal: string): void {
    logger.info({ signal }, 'shutting down');
    push.stop();
    server.close(() => {
        store.close();
        process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
