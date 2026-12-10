# HOLOOL Dental

A subscription SaaS for dental clinics and groups: a public website, an admin console, the clinic web app, the patient mobile app and a partner portal, all on one multi-tenant back end.

* Requirements: [`docs/HOLOOL_Dental_FRD.pdf`](docs/HOLOOL_Dental_FRD.pdf)
* Architecture and roadmap: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
* Design system: [`packages/design-system`](packages/design-system) (open `START-HERE.html`)

## Repository

| Path | What |
| --- | --- |
| `apps/api` | Back end: Fastify + PostgreSQL (row-level security), TypeScript |
| `apps/web` | Clinic web app and the patient app (PWA under `/app`): React + Vite, Arabic (RTL) and English |
| `apps/bridge` | Device bridge agent for clinic computers: watches imaging export folders and uploads captures |
| `packages/design-system` | HOLOOL tokens, fonts, icons, photos and reference screens |

## Run locally

Needs Node 22+, pnpm 10 and PostgreSQL 14+.

```bash
pnpm install
```

Create a database and a **non-superuser** role. Row-level security does not apply to superusers.

```bash
sudo -u postgres psql -c "CREATE ROLE holool LOGIN PASSWORD 'holool'" -c "CREATE DATABASE holool OWNER holool" -c "CREATE DATABASE holool_test OWNER holool"
```

```bash
pnpm db:migrate && pnpm db:seed
```

```bash
pnpm dev:api
```

```bash
pnpm dev:web
```

The web app runs on http://localhost:5173 and sends `/v1` requests to the API on port 4000. The seed creates a platform admin (`ADMIN_EMAIL` / `ADMIN_PASSWORD`, default `admin@holool.local` / `change-me-now`) and the sample packages Basic, Pro, Group and Lab Partner.

To get a clinic to sign in to, create one through the sign-up API:

Or load a demo clinic with data on every clinical screen: three dentists, four chairs, a day of visits with a waiting room, medical alerts, a tooth chart, an accepted treatment plan, a payment and a draft prescription, online booking at `http://localhost:5173/book/ebtisama`, and next-day visits where patients answered the WhatsApp confirmation (one asked for another time). Run it once on an empty database, while the API is running. Then sign in as `owner@demo.local` / `demo-pass-123`.

```bash
pnpm --filter @holool/api demo
```

To create an empty clinic instead:

```bash
curl -X POST localhost:4000/v1/public/signup -H 'content-type: application/json' -d '{"package":"pro","mode":"trial","currency":"EGP","clinicName":"Smile Clinics","country":"EG","ownerName":"Sara Mahmoud","mobile":"+201001234567","email":"owner@demo.local","password":"demo-pass-123","branches":2,"locale":"ar"}'
```

## Tests

```bash
pnpm test
```

The API tests run against `holool_test` (set `TEST_DATABASE_URL` to use another database). They rebuild the schema on every run and cover tenant isolation (API and RLS), the access rule, roles and dependencies, limits and add-ons, the subscription lifecycle, package versioning and the audit log.

## Configuration (API)

| Variable | Default |
| --- | --- |
| `DATABASE_URL` | `postgres://holool:holool@localhost:5432/holool` |
| `JWT_SECRET` | development value: **set it in every real environment** |
| `PORT` | `4000` |
| `CORS_ORIGINS` | `http://localhost:5173` |
| `PUBLIC_WEB_URL` | `http://localhost:5173`: base of the booking link and of the reply links in messages |
| `OUTBOX_WORKER` | on; `off` stops this process from sending queued messages |
| `OUTBOX_INTERVAL_MS` | `15000` |
| `INBOUND_HOOK_SECRET` | development value: **set it in every real environment**; the WhatsApp/SMS provider sends it in `x-hook-secret` |
