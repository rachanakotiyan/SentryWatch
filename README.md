# SentryWatch

SentryWatch is an external attack surface monitoring platform for email addresses, domains (SSL/TLS), GitHub repositories, and software dependencies. A React frontend communicates with an authenticated Express API backed by PostgreSQL via Prisma (or an in-memory store for local demos).

## Features

- **Public landing page & protected workspace:** Dedicated landing page, login/registration with inline validation, dashboard, asset registration, scan result view, and alert triage.
- **Light / dark / system theme:** Cycles between `light`, `dark`, and `system` (follows `prefers-color-scheme`) with persistence in `localStorage`.
- **Dashboard & triage:** Summary metrics, severity breakdown chart, per-asset risk score bar and relative last-scanned timestamp, expandable finding details, scan history chart, collapsible scan telemetry, and alert filtering/resolve toggles.
- **Security hardening:** Server-side API keys, `bcrypt` password hashing (cost 12, 8–72 bytes), JWT auth, per-user asset isolation (`404` on foreign IDs), `helmet`, strict CORS origin checks, rate limiting, SSRF protection for domain scans, k-anonymity password checks, and secret redaction in repository findings.

## Scanners

- **Email breaches (`EMAIL`):** Uses the free XposedOrNot API by default when `HIBP_API_KEY` is unset. Uses Have I Been Pwned API v3 when `HIBP_API_KEY` is configured. `DEMO_MODE=true` explicitly enables labelled sample results when no HIBP key is set.
- **Passwords:** Uses the Have I Been Pwned Pwned Passwords range API with k-anonymity. Only the first 5 hex characters of the SHA-1 hash leave the server; the password and remaining hash stay local.
- **Domains (`DOMAIN`):** Performs a direct TLS handshake on port 443 via Node's `node:tls` to inspect certificate expiry, trust chain, and key strength (does not use `crt.sh`). Includes an SSRF guard blocking loopback, private, link-local, CGNAT, and multicast addresses.
- **GitHub repositories (`REPOSITORY`):** Scans a selected `owner/repo` via the GitHub API for committed `.env` files, API keys, tokens, and private keys, redacting matched secrets in findings. `GITHUB_TOKEN` is optional, but raises API rate limits.
- **Packages & dependencies (`PACKAGE`):** Scans a single npm/PyPI package or a `package.json`/manifest (up to 500 packages / 1 MB) against [OSV.dev](https://osv.dev) advisories (including `MAL-*` malware records) and npm/PyPI registry metadata (recent releases, missing source repository, suspicious 24-hour version spikes).

Scanner failures return HTTP errors (`422` / `429` / `502` / `504`) instead of invented findings.

### Risk Scoring

Each scan produces a capped **0–100** risk score from the sum of finding weights:

| Severity | Weight |
| --- | ---: |
| `CRITICAL` | 40 |
| `HIGH` | 20 |
| `MEDIUM` | 8 |
| `LOW` | 2 |

An asset's status is `SECURE` when there are no findings, or the highest severity among its findings.

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 18, Vite 5, React Router v6, Axios, hand-written CSS with custom properties (Inter / Outfit fonts), plain SVG/CSS charts |
| **Backend** | Node.js 18+ (ES Modules), Express 4, Axios, `dotenv`, Node built-ins (`node:tls`, `node:dns`, `node:net`, `node:crypto`, `fetch`) |
| **Database & ORM** | PostgreSQL (Supabase-compatible), Prisma 5 (`@prisma/client`), plus an in-memory mock store (`USE_MOCK_DB=true`) |
| **Auth & Security** | `jsonwebtoken` (JWT), `bcryptjs`, `helmet`, `cors`, `express-rate-limit` |
| **External APIs** | XposedOrNot API, Have I Been Pwned API v3 & Pwned Passwords (k-anonymity), GitHub REST API, OSV.dev API, npm & PyPI registry APIs |
| **Tooling & Testing** | npm workspaces, Node.js test runner (`node --test`), ESLint 9 (`eslint-plugin-react`, `eslint-plugin-react-hooks`, `eslint-plugin-react-refresh`) |

> Note: `tailwindcss`, `postcss`, and `autoprefixer` are present in `frontend/package.json` devDependencies, but the UI styling uses vanilla CSS variables in `frontend/src/index.css` and `frontend/src/App.css`.

## Project Structure

```text
sentrywatch/
├── package.json                 # npm workspaces root scripts
├── frontend/
│   ├── package.json
│   └── src/
│       ├── App.jsx              # Routes & app shell
│       ├── index.css            # Design tokens, light/dark themes
│       ├── App.css              # Layout & component styles
│       ├── components/          # Navbar, AppHeader, Footer, RiskGauge, charts, modals, ThemeToggle, etc.
│       ├── context/             # AuthContext, ThemeContext, ToastContext
│       ├── pages/               # Landing, Login, Register, Dashboard, AddAsset, ScanResult, Alerts, NotFound
│       ├── services/api.js      # Axios API client
│       └── utils/storage.js     # API helpers & error formatting
└── backend/
    ├── package.json
    ├── .env.example
    ├── prisma/schema.prisma     # User, Asset, Scan, Alert models
    └── server/
        ├── index.js             # Entry point
        ├── app.js               # Express app, security middleware, route wiring
        ├── config/              # env, prisma, store (Prisma or mock)
        ├── middleware/auth.js   # JWT verification
        ├── routes/              # authRoutes, assetRoutes, alertRoutes, scanRoutes
        ├── services/            # sslService, githubService, hibpService, packageService, riskScore, scanError
        ├── utils/               # validators, cron
        └── tests/               # api, database, packageRoute, services tests + TLS fixtures
```

## API Overview

| Method | Endpoint | Auth | Description |
| --- | --- | :---: | --- |
| `GET` | `/api/health` | No | Storage kind (`mock`/`prisma`), `demoMode`, and active `emailProvider` (`hibp`/`xposedornot`) |
| `POST` | `/api/auth/register` | No | Register an `ANALYST` account (`email`, `password` 8–72 bytes) |
| `POST` | `/api/auth/login` | No | Authenticate and receive a JWT |
| `GET` | `/api/auth/me` | Yes | Return the authenticated user |
| `GET` | `/api/assets` | Yes | List the user's monitored assets |
| `POST` | `/api/assets` | Yes | Add an asset (`type`, `target`, optional `name`) |
| `DELETE` | `/api/assets/:id` | Yes | Delete an owned asset |
| `GET` | `/api/alerts?resolved=true\|false` | Yes | List alerts, optionally filtered by resolved state |
| `PATCH` | `/api/alerts/:id` | Yes | Resolve or reopen an alert (`{ resolved: boolean }`) |
| `POST` | `/api/scans/password-check` | Yes | Check a password via HIBP k-anonymity range API |
| `POST` | `/api/scans/:assetId` | Yes | Run a scan for an asset and persist scan + alerts |
| `GET` | `/api/scans/:assetId` | Yes | Fetch scan history for an asset (newest first) |
| `POST` | `/api/scan/package` | Yes | Scan an npm/PyPI package or manifest and persist results |

## Local Development

Prerequisites: **Node.js 18+** and **npm**.

1. Install dependencies from the repository root:

   ```sh
   npm install
   ```

2. Copy `backend/.env.example` to `backend/.env`. The default uses an in-memory store (`USE_MOCK_DB=true`) so the app runs without a database (data resets when the backend restarts).

3. Start the backend and frontend in separate terminals from the repository root:

   ```sh
   npm run server
   npm run dev
   ```

   The backend listens on port `5001` by default; Vite serves the frontend on port `5173` and proxies `/api` requests to the backend.

## Deployment

Deploy the backend and frontend separately, or configure the hosting platform to route frontend `/api` requests to the backend.

### Backend

Configure these environment variables in the backend hosting service:

- `NODE_ENV=production`
- `JWT_SECRET`: a private random value of at least 16 characters.
- `USE_MOCK_DB=false`, `DATABASE_URL`, and `DIRECT_URL`: PostgreSQL connection strings for persistent storage. `DATABASE_URL` is the runtime connection (use a Supabase pooler URL where appropriate); `DIRECT_URL` is used by Prisma schema operations/migrations (may match `DATABASE_URL` when not using a pooler). Push the schema with `npm run db:push` from the repository root. For temporary demos without a database, `USE_MOCK_DB=true` uses memory-only storage.
- `FRONTEND_ORIGIN`: exact frontend origin (e.g. `https://sentrywatch.example.com`, no path or trailing slash). Required for cross-origin browser requests in production. In development, `http://localhost:5173` is allowed automatically.
- `PORT`: optional; hosting providers commonly set this automatically.
- `GITHUB_TOKEN`: optional; raises GitHub API rate limits.
- `HIBP_API_KEY`: optional; when unset, email breach checks use free XposedOrNot.
- `DEMO_MODE`: optional; set to `true` only to enable labelled sample email data when no HIBP key is set.

Do not commit real environment values. Check `/api/health` to confirm `storage`, `demoMode`, and `emailProvider`.

### Frontend

Set `VITE_API_URL` at frontend build time to the backend API base URL including `/api` (e.g. `https://sentrywatch-api.example.com/api`). If unset, the frontend defaults to `/api`, which requires the frontend host to proxy or rewrite `/api` requests to the backend. `VITE_API_URL` is public and must not contain secrets.

## Validation

Run backend tests from `backend/`:

```sh
node --test server/tests/*.test.js
```

*(On Windows, if localhost TLS test handshakes resolve to IPv6 and fail with `ECONNREFUSED`, run `node --dns-result-order=ipv4first --test server/tests/*.test.js`.)*

Run frontend lint and production build from the repository root:

```sh
npm run lint
npm run build
```

## Responsible Use & Credits

Only scan domains, repositories, packages, and email addresses you own or are authorised to test.

Built during the Honeywell Future Skills Edge Cybersecurity Internship (BharatCares), UVCE Bengaluru.
