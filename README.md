# SentryWatch

SentryWatch monitors email addresses, domains, and GitHub repositories for exposure risks. The React frontend talks to an authenticated Express API; monitored assets and scan results are stored by the backend.

## Scanners

- **Email breaches:** Uses the free XposedOrNot API when `HIBP_API_KEY` is unset. If an HIBP key is configured, it uses Have I Been Pwned instead. `DEMO_MODE=true` explicitly enables labelled sample email results when no HIBP key is configured.
- **Passwords:** Uses the free Have I Been Pwned Pwned Passwords range API with k-anonymity. Only the first five characters of a SHA-1 hash are sent; the password and remaining hash stay on the backend.
- **Domains:** Connects directly to the target domain's TLS service and checks its served certificate, expiry, trust, and key strength. It does not use crt.sh.
- **GitHub:** Scans a selected `owner/repo` using the GitHub API. `GITHUB_TOKEN` is optional, but helps avoid unauthenticated API rate limits.

Scanner failures are returned as errors rather than invented findings. The old unauthenticated `/api/scan/*` demo endpoints have been removed; scans run through authenticated assets and `/api/scans/*`.

## Local development

Prerequisites: Node.js 18+ and npm.

1. Install dependencies from the repository root:

   ```sh
   npm install
   ```

2. Copy `backend/.env.example` to `backend/.env`. The example uses an in-memory store (`USE_MOCK_DB=true`) so the app can run without a database. Mock data is lost when the backend restarts.

3. Start the backend and frontend in separate terminals from the repository root:

   ```sh
   npm run server
   npm run dev
   ```

   The backend listens on port 5001 by default; Vite serves the frontend on port 5173 and proxies `/api` requests to the backend.

## Deployment

Deploy the backend and frontend separately, or configure the hosting platform to route frontend `/api` requests to the backend.

### Backend

Configure these environment variables in the backend hosting service:

- `NODE_ENV=production`
- `JWT_SECRET`: a private random value of at least 16 characters.
- `USE_MOCK_DB=false`, `DATABASE_URL`, and `DIRECT_URL`: use a reachable PostgreSQL database for persistent storage. `DATABASE_URL` is the runtime connection (use the Supabase pooler URL appropriate for the backend); `DIRECT_URL` is the direct connection used by Prisma schema operations and migrations. They may be the same when not using a pooler. Apply the Prisma schema to a new database with `npm run db:push` from the repository root. For a temporary demo without a database, `USE_MOCK_DB=true` uses memory-only storage and is not persistent.
- `FRONTEND_ORIGIN`: the frontend's exact origin, such as `https://sentrywatch.example.com` (no path or trailing slash). It is required for cross-origin browser requests. In development, HTTP localhost origins are allowed automatically.
- `PORT`: optional; hosting providers commonly set this automatically.
- `GITHUB_TOKEN`: optional; improves GitHub API rate limits.
- `HIBP_API_KEY`: optional; when absent, email breach checks use free XposedOrNot.
- `DEMO_MODE`: optional; set to `true` only to enable labelled sample email data when no HIBP key is set.

Do not commit real environment values. The health endpoint at `/api/health` reports whether the backend is using mock or Prisma storage and which email provider is selected.

### Frontend

Set `VITE_API_URL` at frontend build time to the backend API base URL, including `/api`, for example `https://sentrywatch-api.example.com/api`. If unset, the frontend uses `/api`; that requires the frontend host to proxy or rewrite `/api` requests to the backend. `VITE_API_URL` is public frontend configuration and must not contain secrets.

## Validation

From `backend/`, run the backend tests with:

```sh
node --test server/tests/*.test.js
```

From the repository root, validate the frontend with:

```sh
npm run lint
npm run build
```
