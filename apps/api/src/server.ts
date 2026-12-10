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

// Subscription lifecycle and trial reminders (FR-SUB-04, FR-TRI-03). Idempotent; hourly is plenty.
if (config.outboxWorker) {
  const { withPlatform } = await import('./db/tx.js');
  const { runLifecycle } = await import('./services/lifecycle.js');
  const tick = () => withPlatform((db) => runLifecycle(db, new Date()))
    .then((r) => { if (r.changed || r.reminded) app.log.info(r, 'lifecycle'); })
    .catch((e) => app.log.error(e, 'lifecycle'));
  setTimeout(tick, 10_000).unref();
  setInterval(tick, 3_600_000).unref();
}
