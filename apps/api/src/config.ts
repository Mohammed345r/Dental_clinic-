export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://holool:holool@localhost:5432/holool',
  port: Number(process.env.PORT ?? 4000),
  jwtSecret: new TextEncoder().encode(process.env.JWT_SECRET ?? 'dev-only-secret-change-me-32-bytes!!'),
  // FR-USR-04: open sessions of a deactivated user must end within 1 minute.
  // Sessions are checked against the database on every request, so this is immediate.
  tokenTtl: '12h',
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173').split(','),
};
