import { adminAppRoutes, clinicAppRoutes, oauthRoutes, openApiRoutes } from './routes/open-api.js';
import { adminSupplyRoutes, supplyRoutes } from './routes/supplies.js';
import { chatPublicRoutes, inboxRoutes, metaHookRoutes } from './routes/inbox.js';
import { coachingRoutes } from './routes/coaching.js';
import { einvoiceRoutes, publicPayRoutes } from './routes/einvoice.js';
import { insuranceRoutes } from './routes/insurance.js';
import { intelligenceRoutes, publicSlotRoutes, reportingRoutes } from './routes/intelligence.js';
import { operationsRoutes } from './routes/operations.js';
import { adminPredictionRoutes, predictionRoutes } from './routes/predictions.js';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { ZodError } from 'zod';
import { config } from './config.js';
import { HttpError } from './lib/errors.js';
import { publicLimit, rateLimit } from './lib/rate-limit.js';
import { authRoutes } from './routes/auth.js';
import { publicRoutes } from './routes/public.js';
import { adminRoutes } from './routes/admin.js';
import { clinicRoutes } from './routes/clinic.js';
import { patientRoutes } from './routes/patients.js';
import { patientFileRoutes } from './routes/patient-file.js';
import { scheduleRoutes } from './routes/schedule.js';
import { planRoutes } from './routes/plans.js';
import { billingRoutes } from './routes/billing.js';
import { publicConsentRoutes, rxRoutes, verifyRoutes } from './routes/rx.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { walletRoutes } from './routes/wallet.js';
import { inventoryRoutes } from './routes/inventory.js';
import { fileRoutes, findingRoutes, imageRoutes } from './routes/images.js';
import { labRoutes } from './routes/lab.js';
import { partnerRoutes } from './routes/partner.js';
import { AiUnavailable } from './services/ai.js';
import { perioRoutes } from './routes/perio.js';
import { scribeRoutes } from './routes/scribe.js';
import { publicLetterRoutes, referralRoutes } from './routes/referrals.js';
import { adminDeviceRoutes, agentRoutes, bridgeRoutes } from './routes/bridge.js';
import { scanRoutes } from './routes/scans.js';
import { patientAppRoutes } from './routes/patient-app.js';
import { appClinicRoutes } from './routes/app-clinic.js';
import { bookingRoutes, engagementRoutes, hookRoutes, replyRoutes } from './routes/engagement.js';

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false });
  await app.register(cors, { origin: config.corsOrigins, credentials: true });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof AiUnavailable) {
      return reply.status(503).send({ error: 'ai_unavailable', message: 'AI analysis is not configured' });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'validation', message: 'Invalid input', details: err.issues });
    }
    const pg = err as { code?: string; constraint?: string };
    if (pg.code === '23P01') return reply.status(409).send({ error: 'slot_taken', message: 'The dentist or the chair is already booked at this time', details: pg.constraint });
    if (pg.code === '23505') return reply.status(409).send({ error: 'duplicate', message: 'Already exists', details: pg.constraint });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong' });
  });

  // NFR: public and webhook endpoints are limited per address before any work is done.
  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/v1/public/')) publicLimit(req.ip, req.method);
    else if (req.url.startsWith('/v1/hooks/')) rateLimit(`hooks:${req.ip}`, 1200, 60_000); // gateways send receipts in bursts
    // Open API: per token, so one busy app can't starve another; the token endpoint per address.
    else if (req.url.startsWith('/v1/open/')) rateLimit(`open:${(req.headers.authorization ?? req.ip).slice(-24)}`, 600, 60_000);
    else if (req.url.startsWith('/v1/oauth/')) rateLimit(`oauth:${req.ip}`, 60, 60_000);
  });

  app.get('/health', async () => ({ ok: true }));
  await app.register(authRoutes, { prefix: '/v1/auth' });
  await app.register(publicRoutes, { prefix: '/v1/public' });
  await app.register(adminRoutes, { prefix: '/v1/admin' });
  await app.register(adminPredictionRoutes, { prefix: '/v1/admin' });
  await app.register(clinicRoutes, { prefix: '/v1/clinic' });
  await app.register(patientRoutes, { prefix: '/v1/clinic/patients' });
  await app.register(patientFileRoutes, { prefix: '/v1/clinic/patients' });
  await app.register(scheduleRoutes, { prefix: '/v1/clinic/schedule' });
  await app.register(planRoutes, { prefix: '/v1/clinic' });
  await app.register(billingRoutes, { prefix: '/v1/clinic' });
  await app.register(rxRoutes, { prefix: '/v1/clinic' });
  await app.register(publicConsentRoutes, { prefix: '/v1/public' });
  await app.register(verifyRoutes, { prefix: '/v1/public' });
  await app.register(replyRoutes, { prefix: '/v1/public' });
  await app.register(bookingRoutes, { prefix: '/v1/public' });
  await app.register(hookRoutes, { prefix: '/v1/hooks' });
  await app.register(engagementRoutes, { prefix: '/v1/clinic' });
  await app.register(imageRoutes, { prefix: '/v1/clinic' });
  await app.register(findingRoutes, { prefix: '/v1/clinic' });
  await app.register(perioRoutes, { prefix: '/v1/clinic' });
  await app.register(predictionRoutes, { prefix: '/v1/clinic' });
  await app.register(scribeRoutes, { prefix: '/v1/clinic' });
  await app.register(referralRoutes, { prefix: '/v1/clinic' });
  await app.register(publicLetterRoutes, { prefix: '/v1/public' });
  await app.register(bridgeRoutes, { prefix: '/v1/clinic' });
  await app.register(scanRoutes, { prefix: '/v1/clinic' });
  await app.register(agentRoutes, { prefix: '/v1/bridge' });
  await app.register(adminDeviceRoutes, { prefix: '/v1/admin' });
  await app.register(patientAppRoutes, { prefix: '/v1/patient' });
  await app.register(appClinicRoutes, { prefix: '/v1/clinic' });
  await app.register(fileRoutes, { prefix: '/v1/files' });
  await app.register(dashboardRoutes, { prefix: '/v1/clinic' });
  await app.register(walletRoutes, { prefix: '/v1/clinic' });
  await app.register(inventoryRoutes, { prefix: '/v1/clinic' });
  await app.register(einvoiceRoutes, { prefix: '/v1/clinic' });
  await app.register(publicPayRoutes, { prefix: '/v1/public' });
  await app.register(insuranceRoutes, { prefix: '/v1/clinic' });
  await app.register(operationsRoutes, { prefix: '/v1/clinic' });
  await app.register(inboxRoutes, { prefix: '/v1/clinic' });
  await app.register(chatPublicRoutes, { prefix: '/v1/public' });
  await app.register(metaHookRoutes, { prefix: '/v1/hooks' });
  await app.register(coachingRoutes, { prefix: '/v1/clinic' });
  await app.register(supplyRoutes, { prefix: '/v1/clinic' });
  await app.register(adminSupplyRoutes, { prefix: '/v1/admin' });
  await app.register(oauthRoutes, { prefix: '/v1/oauth' });
  await app.register(clinicAppRoutes, { prefix: '/v1/clinic' });
  await app.register(openApiRoutes, { prefix: '/v1/open' });
  await app.register(adminAppRoutes, { prefix: '/v1/admin' });
  // A webhook receiver for local testing and the demo app; never in production.
  if (process.env.NODE_ENV !== 'production') app.post('/v1/dev/webhook-sink', async (_req, reply) => reply.status(204).send());
  await app.register(intelligenceRoutes, { prefix: '/v1/clinic' });
  await app.register(publicSlotRoutes, { prefix: '/v1/public' });
  await app.register(reportingRoutes, { prefix: '/v1/reporting' });
  await app.register(labRoutes, { prefix: '/v1/clinic' });
  await app.register(partnerRoutes, { prefix: '/v1/partner' });
  return app;
}
