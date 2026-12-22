import process from 'node:process';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import authRoutes from './routes/authRoutes.js';
import assetRoutes from './routes/assetRoutes.js';
import alertRoutes from './routes/alertRoutes.js';
import scanRoutes, { packageScanRoutes } from './routes/scanRoutes.js';
import { requireAuth } from './middleware/auth.js';
import { ScanError } from './services/scanError.js';

function getFrontendOrigin() {
  const origin = process.env.FRONTEND_ORIGIN;
  if (!origin) return null;

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error('FRONTEND_ORIGIN must be a valid origin URL');
  }
  if (parsed.origin !== origin) {
    throw new Error('FRONTEND_ORIGIN must be an origin without a path or trailing slash');
  }
  return origin;
}

function isDevelopmentOrigin(origin, isProduction) {
  if (isProduction) return false;
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin &&
      parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Builds the Express app. `store` and `scanners` are injectable so tests can run without a DB or network.
 */
export function createApp({ store, scanners, authLimit = 20, scanLimit = 20, passwordCheckLimit = 10 } = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet());
  const frontendOrigin = getFrontendOrigin();
  const isProduction = process.env.NODE_ENV === 'production';
  app.use(cors({
    origin(origin, callback) {
      if (!origin || origin === frontendOrigin || isDevelopmentOrigin(origin, isProduction)) return callback(null, true);
      return callback(null, false);
    },
  }));
  app.use(express.json({ limit: '10kb' }));

  const limiter = (max, windowMs) => rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many requests, slow down' } });

  app.get('/', (req, res) => res.send('SentryWatch backend running'));
  app.get('/api/health', (req, res) => res.json({
    ok: true,
    storage: store.kind,
    demoMode: process.env.DEMO_MODE === 'true',
    emailProvider: process.env.HIBP_API_KEY ? 'hibp' : 'xposedornot',
  }));

  const auth = requireAuth(store);
  app.use('/api/auth', limiter(authLimit, 15 * 60 * 1000), authRoutes(store));
  app.use('/api/assets', auth, assetRoutes(store));
  app.use('/api/alerts', auth, alertRoutes(store));
  app.use('/api/scans', auth);
  app.use('/api/scans/password-check', limiter(passwordCheckLimit, 60 * 1000));
  app.use('/api/scans', limiter(scanLimit, 60 * 1000), scanRoutes(store, scanners));
  app.use('/api/scan/package', auth, limiter(scanLimit, 60 * 1000), packageScanRoutes(store, scanners));

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof ScanError) return res.status(err.status).json({ error: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
    console.error('[server error]', err);
    res.status(500).json({ error: 'Internal server error' });
  });
  return app;
}
