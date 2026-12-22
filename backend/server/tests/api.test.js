import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';
import { createMockStore } from '../config/store.js';
import { ScanError } from '../services/scanError.js';

let server, base, calls, mockStore;
const scanners = {
  DOMAIN: async (t) => {
    calls.push(t);
    const run = calls.filter((target) => target === t).length;
    const findings = run === 1
      ? [{ severity: 'HIGH', title: 'cert soon', details: 'd' }, { severity: 'MEDIUM', title: 'weak', details: 'd' }]
      : [{ severity: 'HIGH', title: 'renewal needed', details: 'updated' }, { severity: 'MEDIUM', title: 'weak', details: 'updated' }];
    return { findings, telemetry: { t, run } };
  },
  REPOSITORY: async () => ({ findings: [], telemetry: {} }),
  EMAIL: async () => { throw new ScanError('no key', 503); },
};

const call = async (method, path, { token, body, origin } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(origin && { origin }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
};
const register = async (email) => (await call('POST', '/api/auth/register', { body: { email, password: 'correct-horse' } })).body.token;

before(async () => {
  calls = [];
  const previousNodeEnv = process.env.NODE_ENV;
  const previousFrontendOrigin = process.env.FRONTEND_ORIGIN;
  process.env.NODE_ENV = 'test';
  process.env.FRONTEND_ORIGIN = 'https://frontend.example.test';
  mockStore = createMockStore();
  const app = createApp({
    store: mockStore,
    scanners,
    authLimit: 1000,
    scanLimit: 1000,
    passwordCheckLimit: 4,
  });
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousFrontendOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
  else process.env.FRONTEND_ORIGIN = previousFrontendOrigin;
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

describe('auth', () => {
  test('register -> login -> me, with validation', async () => {
    assert.equal((await call('POST', '/api/auth/register', { body: { email: 'bad', password: 'correct-horse' } })).status, 400);
    assert.equal((await call('POST', '/api/auth/register', { body: { email: 'a@x.com', password: 'short' } })).status, 400);
    const reg = await call('POST', '/api/auth/register', { body: { email: 'A@X.com', password: 'correct-horse', role: 'ADMIN' } });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.user.role, 'ANALYST', 'role must not be client-controlled');
    assert.equal(reg.body.user.passwordHash, undefined);
    assert.equal((await call('POST', '/api/auth/register', { body: { email: 'a@x.com', password: 'correct-horse' } })).status, 409);

    const login = await call('POST', '/api/auth/login', { body: { email: 'a@x.com', password: 'correct-horse' } });
    assert.equal(login.status, 200);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'a@x.com', password: 'wrong-password' } })).status, 401);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'nobody@x.com', password: 'wrong-password' } })).status, 401);

    const me = await call('GET', '/api/auth/me', { token: login.body.token });
    assert.equal(me.body.user.email, 'a@x.com');
  });

  test('protected routes reject missing/garbage/forged tokens', async () => {
    assert.equal((await call('GET', '/api/assets')).status, 401);
    assert.equal((await call('GET', '/api/assets', { token: 'garbage' })).status, 401);
    // alg:none forgery
    const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url') + '.' + Buffer.from('{"userId":"x"}').toString('base64url') + '.';
    assert.equal((await call('GET', '/api/auth/me', { token: none })).status, 401);
  });

  test('malformed JSON -> 400', async () => {
    const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(res.status, 400);
  });
});

describe('deployment routing', () => {
  test('CORS only allows the configured frontend origin', async () => {
    const configured = await call('GET', '/api/health', { origin: 'https://frontend.example.test' });
    assert.equal(configured.headers.get('access-control-allow-origin'), 'https://frontend.example.test');

    const local = await call('GET', '/api/health', { origin: 'http://localhost:5173' });
    assert.equal(local.headers.get('access-control-allow-origin'), null);

    const unlisted = await call('GET', '/api/health', { origin: 'https://unlisted.example.test' });
    assert.equal(unlisted.headers.get('access-control-allow-origin'), null);
  });

  test('CORS defaults to localhost:5173 in development when FRONTEND_ORIGIN is unset', async () => {
    const oldBase = base;
    const oldFrontendOrigin = process.env.FRONTEND_ORIGIN;
    const oldNodeEnv = process.env.NODE_ENV;
    delete process.env.FRONTEND_ORIGIN;
    process.env.NODE_ENV = 'development';
    const devApp = createApp({ store: mockStore, scanners, authLimit: 1000, scanLimit: 1000 });
    let devServer;
    try {
      await new Promise((resolve) => { devServer = devApp.listen(0, '127.0.0.1', resolve); });
      base = `http://127.0.0.1:${devServer.address().port}`;
      const local = await call('GET', '/api/health', { origin: 'http://localhost:5173' });
      assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:5173');
      const otherLocal = await call('GET', '/api/health', { origin: 'http://localhost:5174' });
      assert.equal(otherLocal.headers.get('access-control-allow-origin'), null);
    } finally {
      base = oldBase;
      if (oldFrontendOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
      else process.env.FRONTEND_ORIGIN = oldFrontendOrigin;
      if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = oldNodeEnv;
      if (devServer) await new Promise((resolve) => devServer.close(resolve));
    }
  });

  test('legacy unauthenticated scan endpoints are no longer mounted', async () => {
    for (const path of ['/api/scan/email', '/api/scan/domain', '/api/scan/github']) {
      assert.equal((await call('POST', path, { body: { value: 'sample' } })).status, 404);
    }
  });

  test('password check validates input and has its own rate limit', async () => {
    assert.equal((await call('POST', '/api/scans/password-check', { body: { password: 'value' } })).status, 401);
    const token = await register('password-check@x.com');
    const invalidInputs = [
      { password: '' },
      { password: 123 },
      { password: 'x'.repeat(1025) },
      [],
    ];
    for (const body of invalidInputs) {
      assert.equal((await call('POST', '/api/scans/password-check', { token, body })).status, 400);
    }
    assert.equal(
      (await call('POST', '/api/scans/password-check', { token, body: { password: '' } })).status,
      429,
    );
  });
});

describe('assets + isolation', () => {
  test('database duplicate errors return the existing conflict response', async () => {
    const token = await register('duplicate@x.com');
    const createAsset = mockStore.assets.create;
    mockStore.assets.create = async () => {
      const error = new Error('unique constraint');
      error.code = 'P2002';
      throw error;
    };

    try {
      const response = await call('POST', '/api/assets', {
        token,
        body: { type: 'EMAIL', target: 'duplicate-target@x.com' },
      });
      assert.equal(response.status, 409);
      assert.deepEqual(response.body, { error: 'You are already monitoring this asset' });
    } finally {
      mockStore.assets.create = createAsset;
    }
  });

  test('CRUD, normalisation, duplicates, per-user isolation', async () => {
    const alice = await register('alice@x.com');
    const bob = await register('bob@x.com');

    assert.equal((await call('POST', '/api/assets', { token: alice, body: { type: 'NOPE', target: 'x' } })).status, 400);
    assert.equal((await call('POST', '/api/assets', { token: alice, body: { type: 'DOMAIN', target: 'bad_domain' } })).status, 400);

    const created = await call('POST', '/api/assets', { token: alice, body: { type: 'domain', target: 'https://Example.com/x' } });
    assert.equal(created.status, 201);
    assert.equal(created.body.asset.target, 'example.com');
    assert.equal(created.body.asset.status, 'SECURE');
    assert.equal((await call('POST', '/api/assets', { token: alice, body: { type: 'DOMAIN', target: 'example.com' } })).status, 409);

    const id = created.body.asset.id;
    assert.equal((await call('GET', '/api/assets', { token: alice })).body.assets.length, 1);
    assert.equal((await call('GET', '/api/assets', { token: bob })).body.assets.length, 0);

    // Bob cannot scan, read history of, or delete Alice's asset
    assert.equal((await call('POST', `/api/scans/${id}`, { token: bob })).status, 404);
    assert.equal((await call('GET', `/api/scans/${id}`, { token: bob })).status, 404);
    assert.equal((await call('DELETE', `/api/assets/${id}`, { token: bob })).status, 404);
    assert.equal((await call('GET', '/api/assets', { token: alice })).body.assets.length, 1);

    assert.equal((await call('DELETE', `/api/assets/${id}`, { token: alice })).status, 204);
    assert.equal((await call('GET', '/api/assets', { token: alice })).body.assets.length, 0);
  });
});

describe('scan orchestrator', () => {
  test('scan scores, stores alerts, updates asset; rescans do not duplicate; resolved kept', async () => {
    calls = [];
    const t = await register('carol@x.com');
    const { body: { asset } } = await call('POST', '/api/assets', { token: t, body: { type: 'DOMAIN', target: 'carol.com' } });

    const r1 = await call('POST', `/api/scans/${asset.id}`, { token: t });
    assert.equal(r1.status, 201);
    assert.equal(r1.body.riskScore, 28); // HIGH 20 + MEDIUM 8
    assert.equal(r1.body.status, 'HIGH');
    assert.equal(r1.body.alerts.length, 2);
    assert.equal(r1.body.asset.status, 'HIGH');
    assert.ok(r1.body.asset.lastScanned);
    assert.deepEqual(r1.body.scan.payload.findings, [
      { severity: 'HIGH', title: 'cert soon', details: 'd' },
      { severity: 'MEDIUM', title: 'weak', details: 'd' },
    ]);
    assert.equal(r1.body.scan.payload.findingCount, 2);
    assert.deepEqual(calls, ['carol.com']);

    // resolve one alert, rescan: open alerts replaced (2), resolved one kept as history
    const open = (await call('GET', '/api/alerts?resolved=false', { token: t })).body.alerts;
    assert.equal(open.length, 2);
    const patched = await call('PATCH', `/api/alerts/${open[0].id}`, { token: t, body: { resolved: true } });
    assert.equal(patched.body.alert.resolved, true);
    await call('POST', `/api/scans/${asset.id}`, { token: t });
    assert.equal((await call('GET', '/api/alerts?resolved=false', { token: t })).body.alerts.length, 2);
    assert.equal((await call('GET', '/api/alerts?resolved=true', { token: t })).body.alerts.length, 1);
    const history = (await call('GET', `/api/scans/${asset.id}`, { token: t })).body.scans;
    assert.equal(history.length, 2);
    assert.deepEqual(history.find((scan) => scan.payload.telemetry.run === 1).payload.findings, [
      { severity: 'HIGH', title: 'cert soon', details: 'd' },
      { severity: 'MEDIUM', title: 'weak', details: 'd' },
    ]);
    assert.deepEqual(history.find((scan) => scan.payload.telemetry.run === 2).payload.findings, [
      { severity: 'HIGH', title: 'renewal needed', details: 'updated' },
      { severity: 'MEDIUM', title: 'weak', details: 'updated' },
    ]);

    // another user can't see or touch these alerts
    const other = await register('dave@x.com');
    assert.equal((await call('GET', '/api/alerts', { token: other })).body.alerts.length, 0);
    assert.equal((await call('PATCH', `/api/alerts/${open[1].id}`, { token: other, body: { resolved: true } })).status, 404);
  });

  test('clean repo -> score 0, SECURE; scanner failure -> error status, nothing stored', async () => {
    const t = await register('erin@x.com');
    const repo = (await call('POST', '/api/assets', { token: t, body: { type: 'REPOSITORY', target: 'github.com/x' } })).status;
    assert.equal(repo, 400);
    const { body: { asset: r } } = await call('POST', '/api/assets', { token: t, body: { type: 'REPOSITORY', target: 'acme/app' } });
    const clean = await call('POST', `/api/scans/${r.id}`, { token: t });
    assert.equal(clean.body.riskScore, 0);
    assert.equal(clean.body.status, 'SECURE');
    assert.equal(clean.body.scan.passed, true);

    const { body: { asset: e } } = await call('POST', '/api/assets', { token: t, body: { type: 'EMAIL', target: 'e@x.com' } });
    const failed = await call('POST', `/api/scans/${e.id}`, { token: t });
    assert.equal(failed.status, 503);
    assert.equal((await call('GET', `/api/scans/${e.id}`, { token: t })).body.scans.length, 0);
  });

  test('unauthenticated scan rejected', async () => {
    assert.equal((await call('POST', '/api/scans/abc')).status, 401);
  });
});
