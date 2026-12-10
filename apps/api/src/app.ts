import Fastify from 'fastify';
import cors from '@fastify/cors';
import { ZodError } from 'zod';
import { config } from './config.js';
import { HttpError } from './lib/errors.js';
import { authRoutes } from './routes/auth.js';
import { publicRoutes } from './routes/public.js';
import { adminRoutes } from './routes/admin.js';
import { clinicRoutes } from './routes/clinic.js';
import { patientRoutes } from './routes/patients.js';

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false });
  await app.register(cors, { origin: config.corsOrigins, credentials: true });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'validation', message: 'Invalid input', details: err.issues });
    }
    const pg = err as { code?: string; constraint?: string };
    if (pg.code === '23505') return reply.status(409).send({ error: 'duplicate', message: 'Already exists', details: pg.constraint });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong' });
  });

  app.get('/health', async () => ({ ok: true }));
  await app.register(authRoutes, { prefix: '/v1/auth' });
  await app.register(publicRoutes, { prefix: '/v1/public' });
  await app.register(adminRoutes, { prefix: '/v1/admin' });
  await app.register(clinicRoutes, { prefix: '/v1/clinic' });
  await app.register(patientRoutes, { prefix: '/v1/clinic/patients' });
  return app;
}
