import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';
import { createMockStore } from '../config/store.js';

let server;
let base;
let store;
const originalFetch = globalThis.fetch;

const call = async (method, path, { token, body } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const register = async (email) =>
  (await call('POST', '/api/auth/register', { body: { email, password: 'correct-horse' } })).body.token;

before(async () => {
  store = createMockStore();
  const app = createApp({ store });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));
afterEach(() => { globalThis.fetch = originalFetch; });

describe('POST /api/scan/package', () => {
  test('requires authentication and rejects invalid ecosystem, name, and manifest JSON', async () => {
    assert.equal((await call('POST', '/api/scan/package', {
      body: { ecosystem: 'rubygems', name: 'sample', version: '1.0' },
    })).status, 401);

    const token = await register('package-validation@example.test');
    assert.equal((await call('POST', '/api/scan/package', {
      token, body: { ecosystem: 'rubygems', name: 'sample', version: '1.0' },
    })).status, 400);
    assert.equal((await call('POST', '/api/scan/package', {
      token, body: { ecosystem: 'npm', name: ' ', version: '1.0' },
    })).status, 400);
    assert.equal((await call('POST', '/api/scan/package', {
      token, body: { manifest: '{invalid json' },
    })).status, 400);
    assert.equal((await call('POST', '/api/scan/package', {
      token, body: { manifest: { dependencies: { 'invalid name': '1.0.0' } } },
    })).status, 400);

    const malformed = await fetch(`${base}/api/scan/package`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{invalid json',
    });
    assert.equal(malformed.status, 400);
  });

  test('scans single packages and manifests, persisting history and only high/critical alerts', async () => {
    const token = await register('package-scan@example.test');
    const queries = [];
    globalThis.fetch = async (url, options) => {
      const parsed = new URL(String(url));
      if (parsed.hostname === '127.0.0.1') return originalFetch(url, options);
      if (parsed.href === 'https://api.osv.dev/v1/querybatch') {
        const request = JSON.parse(options.body);
        queries.push(request.queries);
        return new Response(JSON.stringify({
          results: request.queries.map(({ package: pkg }) => ({
            vulns: pkg.name === 'sample' ? [
              { id: 'GHSA-high', database_specific: { severity: 'HIGH' } },
              { id: 'CVE-low', database_specific: { severity: 'LOW' } },
              { id: 'MAL-2026-1' },
            ] : [],
          })),
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (parsed.hostname === 'registry.npmjs.org') {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          repository: { url: 'https://github.com/example/package' },
          versions: { '1.0.0': { repository: { url: 'https://github.com/example/package' } } },
          time: { created: '2020-01-01T00:00:00Z', modified: '2020-01-02T00:00:00Z', '1.0.0': '2020-01-02T00:00:00Z' },
        }), { headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected external request: ${url}`);
    };

    const single = await call('POST', '/api/scan/package', {
      token, body: { ecosystem: 'npm', name: 'sample' },
    });
    assert.equal(single.status, 201);
    assert.equal(single.body.target, 'npm:sample@1.0.0');
    assert.equal(single.body.status, 'CRITICAL');
    assert.equal(single.body.riskScore, 62);
    assert.deepEqual(queries[0], [{ package: { ecosystem: 'npm', name: 'sample' }, version: '1.0.0' }]);
    assert.deepEqual(single.body.alerts.map((alert) => alert.severity), ['HIGH', 'CRITICAL']);
    assert.equal(single.body.asset.type, 'PACKAGE');
    assert.equal(single.body.scan.payload.findingCount, 3);

    const history = await call('GET', `/api/scans/${single.body.asset.id}`, { token });
    assert.equal(history.status, 200);
    assert.equal(history.body.scans.length, 1);

    const manifest = await call('POST', '/api/scan/package', {
      token,
      body: { manifest: JSON.stringify({ name: 'my-app', version: '1.0.0', dependencies: { dependency: '1.0.0' } }) },
    });
    assert.equal(manifest.status, 201);
    assert.equal(manifest.body.target, 'package.json (1 package)');
    assert.deepEqual(queries[1], [{ package: { ecosystem: 'npm', name: 'dependency' }, version: '1.0.0' }]);

    const objectManifest = await call('POST', '/api/scan/package', {
      token,
      body: { manifest: { name: 'other-app', dependencies: { other: '2.0.0' } } },
    });
    assert.equal(objectManifest.status, 201);
    assert.deepEqual(queries[2], [{ package: { ecosystem: 'npm', name: 'other' }, version: '2.0.0' }]);
    assert.notEqual(manifest.body.asset.id, objectManifest.body.asset.id);

    const rescan = await call('POST', `/api/scans/${single.body.asset.id}`, { token });
    assert.equal(rescan.status, 201);
    assert.equal(rescan.body.alerts.length, 2);
    assert.equal((await call('GET', `/api/scans/${single.body.asset.id}`, { token })).body.scans.length, 2);
  });
});
