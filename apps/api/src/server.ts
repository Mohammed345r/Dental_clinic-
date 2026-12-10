import { buildApp } from './app.js';
import { config } from './config.js';
import { devProvider, setProvider, startOutboxWorker } from './services/outbox.js';
import { gatewayProvider, gatewaysConfigured } from './services/messaging.js';
import { expirePoints } from './services/loyalty.js';

// Real gateways for every channel whose keys are set; the rest print (development).
setProvider(gatewayProvider(devProvider));

const app = await buildApp({ logger: true });
await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ gateways: gatewaysConfigured() }, 'message gateways');
if (config.outboxWorker) startOutboxWorker(config.outboxIntervalMs, (e) => app.log.error(e, 'outbox worker'));

// Subscription lifecycle, trial reminders and scribe audio retention (FR-SUB-04, FR-TRI-03, FR-SCR-04). Idempotent; hourly is plenty.
if (config.outboxWorker) {
  const { sendDueHuddles } = await import('./services/intelligence.js');
  const { withPlatform } = await import('./db/tx.js');
  const { runLifecycle } = await import('./services/lifecycle.js');
  const { purgeScribeAudio } = await import('./routes/scribe.js');
  const tick = () => withPlatform(async (db) => ({ ...(await runLifecycle(db, new Date())), audio_purged: await purgeScribeAudio(db, new Date()), points_expired: await expirePoints(db, new Date()), idem_purged: (await db.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '7 days'")).rowCount }))
    .then((r) => { if (r.changed || r.reminded || r.audio_purged) app.log.info(r, 'lifecycle'); })
    .catch((e) => app.log.error(e, 'lifecycle'));
  setTimeout(tick, 10_000).unref();
  setInterval(tick, 3_600_000).unref();
}

// E-invoices the authority could not take yet (network, server errors) are sent again with backoff (RCM-EINV).
if (config.outboxWorker) {
  const { processEinvoices } = await import('./services/einvoice.js');
  const { pollClaims, checkUpcoming } = await import('./services/insurance.js');
  const { postDueInstalments } = await import('./services/operations.js');
  const { sweepAll } = await import('./services/supplies.js');
  const { processWebhooks } = await import('./services/webhooks.js');
  const { sendDueHuddles } = await import('./services/intelligence.js');
  const { withPlatform } = await import('./db/tx.js');
  setInterval(() => {
    processEinvoices().catch((e) => app.log.error(e, 'einvoice worker'));
    // FR-RAIL-03: claim answers from the rails; FR-ELG-01: eligibility before the next two days' visits.
    pollClaims().catch((e) => app.log.error(e, 'claims worker'));
    withPlatform((db) => checkUpcoming(db)).catch((e) => app.log.error(e, 'eligibility worker'));
    withPlatform((db) => postDueInstalments(db)).catch((e) => app.log.error(e, 'ortho instalments worker'));
    sendDueHuddles().catch((e) => app.log.error(e, 'huddle worker')); // FR-HUD-02
    processWebhooks().catch((e) => app.log.error(e, 'webhooks worker')); // FR-API-01
    withPlatform((db) => sweepAll(db)).then((r) => { if (r.drafts) app.log.info(r, 'supplies reorder'); }).catch((e) => app.log.error(e, 'supplies worker')); // FR-MKT-02/04
  }, 60_000).unref();
}
