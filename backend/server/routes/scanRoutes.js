import express from 'express';
import { createHash } from 'node:crypto';
import { scanDomain } from '../services/sslService.js';
import { scanRepository } from '../services/githubService.js';
import { scanPackage } from '../services/packageService.js';
import { scanEmail, pwnedPasswordCount } from '../services/hibpService.js';
import { calculateRiskScore, assetStatus } from '../services/riskScore.js';
import { ScanError } from '../services/scanError.js';

export const defaultScanners = {
  DOMAIN: scanDomain,
  REPOSITORY: scanRepository,
  EMAIL: scanEmail,
  PACKAGE: scanPackage,
};

function validEcosystem(ecosystem) {
  return typeof ecosystem === 'string' && ['npm', 'pypi'].includes(ecosystem.trim().toLowerCase());
}

function validManifest(manifest) {
  return typeof manifest === 'string' ||
    (manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest));
}

function packageAssetTarget(input, target) {
  if (input.manifest === undefined) return target;
  const ecosystem = input.ecosystem || 'npm';
  const manifest = typeof input.manifest === 'string' ? input.manifest : JSON.stringify(input.manifest);
  const digest = createHash('sha256').update(`${ecosystem}\0${manifest}`).digest('hex').slice(0, 16);
  return `${target}#${digest}`;
}

export function packageScanRoutes(store, scanners = defaultScanners) {
  const router = express.Router();

  router.post('/', async (req, res, next) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ error: 'Request body must be an object' });
      }

      let input;
      if (Object.hasOwn(body, 'manifest')) {
        if (!validManifest(body.manifest)) {
          return res.status(400).json({ error: 'manifest must be a JSON object or JSON string' });
        }
        if (body.ecosystem !== undefined && !validEcosystem(body.ecosystem)) {
          return res.status(400).json({ error: 'ecosystem must be npm or PyPI' });
        }
        input = body.ecosystem === undefined
          ? { manifest: body.manifest }
          : { ecosystem: body.ecosystem, manifest: body.manifest };
      } else {
        if (!validEcosystem(body.ecosystem)) {
          return res.status(400).json({ error: 'ecosystem must be npm or PyPI' });
        }
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 214 || /\s/.test(body.name)) {
          return res.status(400).json({ error: 'name must be a non-empty package name up to 214 characters' });
        }
        if (body.version !== undefined && body.version !== null && typeof body.version !== 'string') {
          return res.status(400).json({ error: 'version must be a string when provided' });
        }
        input = body;
      }

      const result = await (scanners.PACKAGE || scanPackage)(input);
      const assetTarget = packageAssetTarget(input, result.target);
      let asset = await store.assets.findDuplicate(req.user.id, 'PACKAGE', assetTarget);
      if (!asset) {
        try {
          asset = await store.assets.create(req.user.id, {
            name: result.target, type: 'PACKAGE', target: assetTarget,
          });
        } catch (err) {
          if (err?.code !== 'P2002') throw err;
          asset = await store.assets.findDuplicate(req.user.id, 'PACKAGE', assetTarget);
          if (!asset) throw err;
        }
      }

      const scan = await store.scans.create({
        assetId: asset.id,
        passed: result.findings.length === 0,
        riskScore: result.riskScore,
        payload: {
          target: result.target,
          severity: result.severity,
          findings: result.findings,
          summary: result.summary,
          findingCount: result.findings.length,
          telemetry: result.telemetry,
          packageInput: input,
        },
      });
      const alerts = await store.alerts.replaceOpenForAsset(
        asset.id,
        result.findings.filter((finding) => ['HIGH', 'CRITICAL'].includes(finding.severity)),
      );
      const updated = await store.assets.update(asset.id, {
        status: result.severity,
        lastScanned: scan.scannedAt,
      });

      res.status(201).json({
        ...result,
        scan,
        status: result.severity,
        alerts,
        asset: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default function scanRoutes(store, scanners = defaultScanners) {
  const router = express.Router();
  const running = new Set(); // one scan per asset at a time (protects third-party rate limits)

  // POST /api/scans/password-check  { password }  -> k-anonymity lookup, only a 5-char hash prefix leaves the server
  router.post('/password-check', async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Request body must be an object' });
      }
      const { password } = req.body;
      if (typeof password !== 'string' || password.length === 0) {
        return res.status(400).json({ error: 'password must be a non-empty string' });
      }
      if (Buffer.byteLength(password, 'utf8') > 1024) {
        return res.status(400).json({ error: 'password must be at most 1024 bytes' });
      }
      const count = await pwnedPasswordCount(password);
      res.json({ pwned: count > 0, count });
    } catch (err) { next(err); }
  });

  // POST /api/scans/:assetId - run the scanner for the asset's type, score it, store scan + alerts
  router.post('/:assetId', async (req, res, next) => {
    let asset;
    try {
      asset = await store.assets.findOwned(req.params.assetId, req.user.id);
      if (!asset) return res.status(404).json({ error: 'Asset not found' });
      if (running.has(asset.id)) return res.status(409).json({ error: 'A scan is already running for this asset' });

      const scanner = scanners[asset.type] || (asset.type === 'PACKAGE' ? scanPackage : null);
      if (!scanner) throw new ScanError(`No scanner for asset type ${asset.type}`, 501);

      running.add(asset.id);
      let scanInput = asset.target;
      if (asset.type === 'PACKAGE') {
        const previousScan = (await store.scans.listByAsset(asset.id))[0];
        scanInput = previousScan?.payload?.packageInput;
        if (!scanInput) throw new ScanError('Package scan input is not available', 409);
      }
      const { findings, telemetry } = await scanner(scanInput);

      const riskScore = calculateRiskScore(findings);
      const status = assetStatus(findings);
      const scan = await store.scans.create({
        assetId: asset.id,
        passed: findings.length === 0,
        riskScore,
        payload: {
          findings,
          ...(telemetry !== undefined && { telemetry }),
          findingCount: findings.length,
          ...(asset.type === 'PACKAGE' && { packageInput: scanInput }),
        },
      });
      const alertFindings = asset.type === 'PACKAGE'
        ? findings.filter((finding) => ['HIGH', 'CRITICAL'].includes(finding.severity))
        : findings;
      const alerts = await store.alerts.replaceOpenForAsset(asset.id, alertFindings);
      const updated = await store.assets.update(asset.id, { status, lastScanned: scan.scannedAt });

      res.status(201).json({ scan, riskScore, status, alerts, asset: updated, demo: telemetry?.demo === true });
    } catch (err) {
      next(err);
    } finally {
      if (asset) running.delete(asset.id);
    }
  });

  // GET /api/scans/:assetId - scan history, newest first
  router.get('/:assetId', async (req, res, next) => {
    try {
      const asset = await store.assets.findOwned(req.params.assetId, req.user.id);
      if (!asset) return res.status(404).json({ error: 'Asset not found' });
      res.json({ scans: await store.scans.listByAsset(asset.id) });
    } catch (err) { next(err); }
  });

  return router;
}
