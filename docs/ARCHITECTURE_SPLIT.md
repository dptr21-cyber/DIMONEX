# DIMONEX Multi-Application & Split-Backend Architecture

DIMONEX is separated into **three independent frontend applications** and **two independent Node.js backend processes** behind `https://api.dimonex.fun`, while keeping single-server local preview (`npm run dev` on port `3000`) intact.

## 1. Domain Topology

| Domain | Build Output | Vite Config | Purpose |
| :--- | :--- | :--- | :--- |
| `https://dimonex.fun` | `dist/landing` | `vite.landing.config.ts` | Public marketing, live markets snapshot, announcements, docs, SSO entry |
| `https://app.dimonex.fun` | `dist/exchange` | `vite.exchange.config.ts` | Spot & Futures trading terminal, wallets, earn, copy trading, admin |
| `https://console.dimonex.fun` | `dist/console` | `vite.console.config.ts` | Dedicated Market Maker & HFT Console (`MM` / `ADMIN` / `SUPERADMIN`) |
| `https://api.dimonex.fun` | Nginx gateway | `deployments/nginx/dimonex-multi-domain.conf` | Routes Core endpoints to `:3000` and MM v1 endpoints to `:3001` |

## 2. Backend Process Split

### A. `dimonex-exchange` (`server.js` — Port `3000`)
- Single-writer owner of `MatchingEngine`, `OrderBook`, `ExchangeDatabase` (BigInt double-entry ledger), Spot/Futures execution, Wallet/Ledger settlement, Bot execution workers, and Core WebSocket (`/ws`).
- Publishes throttled Redis read models via `MmReadModelPublisher` and serves HMAC-signed `/internal/mm/*` endpoints exclusively to `dimonex-mm-api`.
- **Never** run in PM2 cluster mode (`instances: 1`, `exec_mode: 'fork'`).

### B. `dimonex-mm-api` (`mm-api.js` — Port `3001`)
- Independently restartable Control Plane serving `/api/mm/v1/*` (with `/api/mm/*` compatibility) and `/ws/mm/v1`.
- Reads telemetry, bot overviews, analytics, risk snapshots, and activity logs from Redis read models and PostgreSQL read pools (`mmReadPg.ts`) without instantiating `ExchangeDatabase` or `MatchingEngine`.
- Proxies state-changing lifecycle commands (start/stop/delete bot, FX updates) to `dimonex-exchange` via `MmCoreClient` signed with `INTERNAL_IPC_SECRET`.

## 3. Cross-Subdomain SSO

- `/api/auth/login` and `/api/auth/register` set an `HttpOnly`, `SameSite=Lax`, `Secure` cookie (`dimonex_session`) scoped to `COOKIE_DOMAIN=.dimonex.fun`, in addition to returning the signed HMAC token.
- Token revocation checks both local cache and Redis (`revoked:token:<sha256>`), ensuring `POST /api/auth/logout` invalidates sessions across both `dimonex-exchange` and `dimonex-mm-api`.

## 4. Build & Deployment Commands

```bash
# Build Core backend, MM API backend, and all 3 frontends
npm run build:all

# Or build individually
npm run build:landing
npm run build:exchange
npm run build:console
npm run build:mm-api

# Production PM2 startup
pm2 start ecosystem.config.cjs --env production
```
