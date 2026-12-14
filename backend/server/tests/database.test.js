import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../config/store.js';

async function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('mock mode initializes without database URLs', async () => {
  await withEnv({ USE_MOCK_DB: 'true', DATABASE_URL: null }, async () => {
    const store = await createStore();
    assert.equal(store.kind, 'mock');
  });
});

test('Prisma mode gives a clear error when DATABASE_URL is missing', async () => {
  await withEnv({ USE_MOCK_DB: 'false', DATABASE_URL: null }, async () => {
    await assert.rejects(createStore(), /DATABASE_URL is required when USE_MOCK_DB is not "true"/);
  });
});

test('Prisma mode rejects invalid or incomplete PostgreSQL URLs', async () => {
  await withEnv({ USE_MOCK_DB: 'false', DATABASE_URL: 'mysql://localhost/sentrywatch' }, async () => {
    await assert.rejects(createStore(), /DATABASE_URL must be a valid PostgreSQL connection URL/);
  });
  await withEnv({ USE_MOCK_DB: 'false', DATABASE_URL: 'postgresql://localhost' }, async () => {
    await assert.rejects(createStore(), /DATABASE_URL must be a valid PostgreSQL connection URL with a database name/);
  });
});

test('Prisma mode attempts a real connection and reports a sanitized failure', async () => {
  const databaseUrl = 'postgresql://audit:audit@127.0.0.1:1/sentrywatch';
  await withEnv({ USE_MOCK_DB: 'false', DATABASE_URL: databaseUrl }, async () => {
    await assert.rejects(createStore(), (error) => {
      assert.match(error.message, /Could not connect to PostgreSQL using DATABASE_URL/);
      assert.doesNotMatch(error.message, /audit|127\.0\.0\.1/);
      return true;
    });
  });
});
