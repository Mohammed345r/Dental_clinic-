import { buildApp } from './app.js';
import { config } from './config.js';
import { startOutboxWorker } from './services/outbox.js';

const app = await buildApp({ logger: true });
await app.listen({ port: config.port, host: '0.0.0.0' });
if (config.outboxWorker) startOutboxWorker(config.outboxIntervalMs, (e) => app.log.error(e, 'outbox worker'));
