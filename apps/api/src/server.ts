import { buildApp } from './app.js';
import { config } from './config.js';
import { devProvider, setProvider, startOutboxWorker } from './services/outbox.js';
import { gatewayProvider, gatewaysConfigured } from './services/messaging.js';

// Real gateways for every channel whose keys are set; the rest print (development).
setProvider(gatewayProvider(devProvider));

const app = await buildApp({ logger: true });
await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ gateways: gatewaysConfigured() }, 'message gateways');
if (config.outboxWorker) startOutboxWorker(config.outboxIntervalMs, (e) => app.log.error(e, 'outbox worker'));
