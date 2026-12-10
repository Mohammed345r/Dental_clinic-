export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://holool:holool@localhost:5432/holool',
  port: Number(process.env.PORT ?? 4000),
  jwtSecret: new TextEncoder().encode(process.env.JWT_SECRET ?? 'dev-only-secret-change-me-32-bytes!!'),
  // FR-USR-04: open sessions of a deactivated user must end within 1 minute.
  // Sessions are checked against the database on every request, so this is immediate.
  tokenTtl: '12h',
  /** Base URL of the web app, used in links inside messages (reply, booking, consent, invite). */
  publicWebUrl: (process.env.PUBLIC_WEB_URL ?? 'http://localhost:5173').replace(/\/$/, ''),
  /** Shared secret the WhatsApp/SMS gateway sends with inbound replies (header x-hook-secret). */
  inboundHookSecret: process.env.INBOUND_HOOK_SECRET ?? 'dev-inbound-secret',
  /** WhatsApp Cloud API webhook: the token Meta echoes when the URL is registered, and the app secret that signs events. */
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN ?? '',
  whatsappAppSecret: process.env.WHATSAPP_APP_SECRET ?? '',
  /** The outbox worker runs in the API process unless OUTBOX_WORKER=off (e.g. when a separate worker runs). */
  outboxWorker: process.env.OUTBOX_WORKER !== 'off',
  outboxIntervalMs: Number(process.env.OUTBOX_INTERVAL_MS ?? 15_000),
  /** Files (images, scans, audio). S3-compatible storage when S3_BUCKET is set, else a local folder. */
  storageDir: process.env.STORAGE_DIR ?? new URL('../storage/', import.meta.url).pathname,
  s3: {
    bucket: process.env.S3_BUCKET ?? '',
    region: process.env.S3_REGION ?? 'us-east-1',
    endpoint: process.env.S3_ENDPOINT ?? '',            // e.g. https://<account>.r2.cloudflarestorage.com; empty for AWS
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
  },
  /** Largest file one upload may carry (a CBCT volume is the big case). */
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 500),
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173').split(','),
};
