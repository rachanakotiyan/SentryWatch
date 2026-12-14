import process from 'node:process';

let client;
let pendingClient;

function validateDatabaseUrl(databaseUrl) {
  if (typeof databaseUrl !== 'string' || !databaseUrl.trim()) {
    throw new Error('DATABASE_URL is required when USE_MOCK_DB is not "true"');
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || parsed.pathname.length < 2) {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL with a database name');
  }
}

/** Connect only when Prisma mode is selected, leaving mock mode independent of database setup. */
export async function getPrisma() {
  if (client) return client;
  validateDatabaseUrl(process.env.DATABASE_URL);

  if (!pendingClient) {
    pendingClient = (async () => {
      const { PrismaClient } = await import('@prisma/client');
      const prisma = new PrismaClient();
      try {
        await prisma.$connect();
      } catch (error) {
        const code = error?.errorCode || error?.code;
        const codeLabel = typeof code === 'string' ? ` (${code})` : '';
        throw new Error(
          `Could not connect to PostgreSQL using DATABASE_URL${codeLabel}. Check the URL, credentials, SSL settings, and network access.`,
        );
      }
      client = prisma;
      return client;
    })();
  }

  try {
    return await pendingClient;
  } finally {
    pendingClient = null;
  }
}
