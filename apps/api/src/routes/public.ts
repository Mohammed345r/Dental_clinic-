/** Public website API — FRD 3.3 (FR-WEB-01..06), 3.5 (FR-PKG-13). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withPlatform, withPublic } from '../db/tx.js';
import { HttpError, badRequest, conflict, notFound } from '../lib/errors.js';
import { signToken } from '../lib/tokens.js';
import { packageView } from '../services/packages.js';
import { provisionTenant } from '../services/provisioning.js';
import { withinLimit, type Limits } from '../domain/limits.js';
import { paymentProviderFor } from '../services/payments.js';

const signupBody = z.object({
  package: z.string().min(1),                 // slug, or private token for negotiated deals
  mode: z.enum(['trial', 'paid']),
  cycle: z.enum(['monthly', 'yearly']).default('monthly'),
  currency: z.enum(['EGP', 'SAR', 'AED', 'USD']),
  clinicName: z.string().min(2).max(120),
  country: z.enum(['EG', 'SA', 'AE', 'OTHER']),
  ownerName: z.string().min(2).max(120),
  mobile: z.string().regex(/^\+?[0-9]{8,15}$/),
  email: z.string().email(),
  password: z.string().min(8),
  branches: z.number().int().min(1).max(500),
  locale: z.enum(['ar', 'en']).default('ar'),
  paymentToken: z.string().optional(),
});

export async function publicRoutes(app: FastifyInstance) {
  app.get('/modules', async () => withPublic(async (db) => (await db.query(`
    SELECT m.code, m.domain, m.name_ar, m.name_en, m.description, m.status, m.kind, m.audience,
           coalesce(array_agg(d.requires_code) FILTER (WHERE d.requires_code IS NOT NULL), '{}') AS requires
      FROM modules m LEFT JOIN module_dependencies d ON d.module_code = m.code
     GROUP BY m.code ORDER BY m.sort_order`)).rows));

  // FR-WEB-01 / FR-PKG-13: ?audience=clinic|partner
  app.get('/packages', async (req) => {
    const { audience } = z.object({ audience: z.enum(['clinic', 'partner']).default('clinic') }).parse(req.query);
    return withPublic((db) => packageView(db, `p.visibility = 'published' AND NOT p.is_archived AND p.audience = $1`, [audience]));
  });

  // FR-PKG-11: a private package is reachable only by its direct link.
  app.get('/packages/private/:token', async (req) => {
    const { token } = req.params as { token: string };
    const [pkg] = await withPublic((db) => packageView(db, `p.visibility = 'private' AND NOT p.is_archived AND p.private_token = $1`, [token]));
    if (!pkg) throw notFound('Package not found');
    return pkg;
  });

  // FR-WEB-06
  app.post('/leads', async (req) => {
    const b = z.object({
      kind: z.enum(['demo', 'sales']), name: z.string().min(2), clinic: z.string().optional(),
      mobile: z.string().optional(), email: z.string().email().optional(), country: z.string().optional(), message: z.string().max(2000).optional(),
    }).refine((x) => x.mobile || x.email, 'mobile or email is required').parse(req.body);
    await withPlatform((db) => db.query(
      'INSERT INTO leads (kind, name, clinic, mobile, email, country, message) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [b.kind, b.name, b.clinic, b.mobile, b.email, b.country, b.message]));
    return { ok: true };
  });

  // FR-WEB-03 / FR-WEB-05: free trial or paid subscription → tenant is provisioned.
  app.post('/signup', async (req, reply) => {
    const b = signupBody.parse(req.body);
    const result = await withPlatform(async (db) => {
      const [pkg] = await packageView(db,
        `NOT p.is_archived AND ((p.visibility = 'published' AND p.slug = $1) OR (p.visibility = 'private' AND p.private_token = $1))`, [b.package]);
      if (!pkg) throw notFound('Package not found');
      if (b.mode === 'trial' && pkg.trial_days === 0) throw badRequest('no_trial', 'This package has no free trial');
      // A partner (FR-PKG-14) works from one place: its package has no branch limit and it gets one branch.
      if (pkg.audience === 'partner') b.branches = 1;
      else if (!withinLimit(pkg.limits as Limits, 'branches', 0, b.branches)) {
        throw badRequest('too_many_branches', `This package allows ${pkg.limits.branches} branches`);
      }
      const taken = (await db.query('SELECT 1 FROM users WHERE lower(email) = lower($1) OR mobile = $2', [b.email, b.mobile])).rowCount;
      if (taken) throw conflict('account_exists', 'An account with this email or mobile already exists');

      if (b.mode === 'paid') {
        const price = (pkg.prices as { currency: string; cycle: string; amount: number }[])
          .find((p) => p.currency === b.currency && p.cycle === b.cycle);
        if (!price) throw badRequest('no_price', `No ${b.cycle} price in ${b.currency}`);
        const charge = await paymentProviderFor(b.country).charge({
          amount: price.amount, /* one price per clinic; extra branches are add-ons */ currency: b.currency, token: b.paymentToken, description: `${pkg.name_en} (${b.cycle})`,
          reference: `signup-${b.email.toLowerCase()}-${new Date().toISOString().slice(0, 13)}`, customer: { name: b.ownerName, email: b.email, mobile: b.mobile },
        });
        // 3-D Secure: the card holder confirms on the bank's page, then signs up again with the same card.
        if (!charge.ok && charge.action_url) throw new HttpError(402, 'payment_action_required', 'The bank asks the card holder to confirm', { action_url: charge.action_url });
        if (!charge.ok) throw badRequest('payment_failed', charge.message ?? 'Payment failed');
        // TODO(FR-WEB-04): tax invoice; ZATCA-compliant for KSA tenants.
      }

      const p = await provisionTenant(db, {
        ...b, packageVersionId: pkg.version_id, trialDays: pkg.trial_days, kind: pkg.audience,
      });
      const sid = (await db.query(`INSERT INTO sessions (tenant_id, user_id, kind) VALUES ($1, $2, 'tenant') RETURNING id`, [p.tenantId, p.ownerId])).rows[0].id;
      return { ...p, token: await signToken({ sid, sub: p.ownerId, kind: 'tenant', tid: p.tenantId }) };
    });
    reply.status(201);
    return result;
  });
}
