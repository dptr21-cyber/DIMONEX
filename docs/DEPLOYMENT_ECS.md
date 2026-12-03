# DIMONEX Production Deployment Guide — Alibaba Cloud ECS (8 GB RAM)

This guide covers deploying, tuning, migrating, updating, and operating **DIMONEX** at `/var/www/dimonex/DIMONEX/` on an **Alibaba Cloud ECS** instance with **8 GB RAM**, Linux (Ubuntu 22.04/24.04), **Docker** (PostgreSQL 16 + Redis 7), **PM2** (or Docker app container), and **Nginx**.

---

## 1. Architecture & 8 GB RAM Resource Budget

DIMONEX uses a **single-writer in-memory Matching Engine** (`OrderBook` + `BigInt` `LedgerService`) backed by **PostgreSQL 16** (vectorized UNNEST write-behind + JSONB crash-recovery snapshots) and **Redis 7** (rate limiting, idempotency locks, FX/ticker cache).

| Component | Configuration | Memory Allocation (8 GB Host) |
| :--- | :--- | :--- |
| **Linux OS + Nginx + Docker Daemon** | Base OS, systemd, multi-domain static hosting & reverse proxy | ~600 MB |
| **PostgreSQL 16 (`dimonex-postgres`)** | `shared_buffers=1GB`, `effective_cache_size=3GB`, `work_mem=16MB`, `maintenance_work_mem=256MB`, `wal_buffers=16MB`, `synchronous_commit=on` | ~1.5 – 2.0 GB |
| **Redis 7 (`dimonex-redis`)** | `--appendonly yes`, `--maxmemory 1024mb`, `--maxmemory-policy allkeys-lru` | ~1.0 GB max |
| **DIMONEX Core (`dimonex-exchange`, `:3000`)** | Single-writer `fork` mode (`instances: 1`), `--max-old-space-size=4096` (PM2) or `3072` (Docker app) | ~1.5 – 3.5 GB |
| **DIMONEX MM API (`dimonex-mm-api`, `:3001`)** | Standalone MM REST `/api/mm/v1/*` & WS `/ws/mm/v1`, `fork` mode (`instances: 1`), `--max-old-space-size=1024` | ~150 – 400 MB |
| **OS Page Cache & Burst Headroom** | File cache, backups, builds | ~1.2 GB |

> **CRITICAL RULE**: **NEVER** run `dimonex-exchange` with `pm2 start ... -i max` or `exec_mode: 'cluster'` (`instances > 1`). Multiple Node.js processes cannot share the in-memory `OrderBook` and will cause order book split-brain and balance corruption. For independent MM Console restarts without interrupting matching, restart only `dimonex-mm-api`. (See [ARCHITECTURE_SPLIT.md](./ARCHITECTURE_SPLIT.md).)

---

## 2. Environment Variables (`.env`)

Create `/var/www/dimonex/DIMONEX/.env` from `.env.example` (never commit `.env` to Git):

```bash
cd /var/www/dimonex/DIMONEX
cp -n .env.example .env
```

Generate strong secrets with `openssl rand -hex 32` and configure `.env`:

```dotenv
NODE_ENV=production
PORT=3000

# Mandatory cryptographic secrets (>= 32 chars)
SESSION_SECRET=<openssl rand -hex 32>
API_KEY_ENCRYPTION_KEY=<openssl rand -hex 32>
INTERNAL_IPC_SECRET=<openssl rand -hex 32>

# Multi-domain SSO & Dual-Process Backend
CORS_ALLOWED_ORIGINS="https://dimonex.fun,https://www.dimonex.fun,https://app.dimonex.fun,https://console.dimonex.fun"
COOKIE_DOMAIN=".dimonex.fun"
MM_API_PORT=3001
CORE_INTERNAL_URL="http://127.0.0.1:3000"

# Frontend build-time target URLs (baked into dist/landing, dist/exchange, dist/console)
VITE_API_BASE_URL="https://api.dimonex.fun"
VITE_MM_API_BASE_URL="https://api.dimonex.fun"
VITE_WS_CORE_URL="wss://api.dimonex.fun/ws"
VITE_WS_MM_URL="wss://api.dimonex.fun/ws/mm/v1"
VITE_LANDING_URL="https://dimonex.fun"
VITE_EXCHANGE_URL="https://app.dimonex.fun"
VITE_CONSOLE_URL="https://console.dimonex.fun"

# Production safety controls
ALLOW_SIMULATED_DEPOSITS=false
DISABLE_DEV_SEED=true
ENABLE_DISK_MIRROR=true
MAX_BOOK_ORDERS_PER_PAIR=50000

# PostgreSQL 16 (use 127.0.0.1 if running app via PM2 on host; use "postgres" if running app inside Docker)
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=5432
POSTGRES_DB=dimonex
POSTGRES_USER=dimonex
POSTGRES_PASSWORD=<strong-postgres-password>
POSTGRES_POOL_MAX=25

# Redis 7 (use 127.0.0.1 for PM2 on host; use "redis" if running app inside Docker)
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_PASSWORD=<strong-redis-password>

# Optional market data / AI keys
CMC_API_KEY=<optional-coinmarketcap-key>
```

> **Host Networking Note**: `docker-compose.yml` binds `postgres` (`127.0.0.1:5432:5432`) and `redis` (`127.0.0.1:6379:6379`) to **localhost only**, keeping database ports unreachable from the public internet while allowing PM2, migration scripts, and `pg_dump` on the ECS host to connect cleanly.

---

## 3. Initial Setup & Zero-Loss Database Cutover

### Option A — Hybrid Deployment (Recommended for ECS: Docker Postgres/Redis + Host PM2)
Best for fastest TypeScript/GitHub updates and direct PM2 log/heap visibility.

```bash
cd /var/www/dimonex/DIMONEX

# 1. Start PostgreSQL 16 & Redis 7
docker compose up -d postgres redis
docker compose ps

# 2. Export & audit existing JSON state (if migrating existing server/data/*.json)
npm run db:export
npm run db:verify -- --json-only

# 3. Quiesce running processes, migrate JSON -> PostgreSQL, and verify 1:1 parity
pm2 stop dimonex-exchange dimonex-mm-api 2>/dev/null || true
npm run db:migrate
npm run db:verify

# 4. Install dependencies, build all targets (`server.js`, `mm-api.js`, `dist/{landing,exchange,console}`), and start PM2
npm ci
npm run build:all
pm2 delete dimonex-exchange dimonex-mm-api 2>/dev/null || true
pm2 start ecosystem.config.cjs --env production
pm2 save
pm2 startup
```

### Option B — Full Docker Compose Stack (`postgres` + `redis` + `app`)
```bash
cd /var/www/dimonex/DIMONEX
# Note: in full Docker mode, root docker-compose.yml overrides POSTGRES_HOST=postgres and REDIS_HOST=redis automatically.
docker compose up -d postgres redis
POSTGRES_HOST=127.0.0.1 REDIS_HOST=127.0.0.1 npm run db:migrate
docker compose up -d --build app
docker compose ps
```

---

## 4. Nginx Multi-Domain Reverse Proxy & SSL Configuration

Copy the multi-domain blueprint from `deployments/nginx/dimonex-multi-domain.conf` (serves `dimonex.fun` -> `dist/landing`, `app.dimonex.fun` -> `dist/exchange`, `console.dimonex.fun` -> `dist/console`, and `api.dimonex.fun` -> `:3000` Core + `:3001` MM API):

```bash
sudo cp /var/www/dimonex/DIMONEX/deployments/nginx/dimonex-multi-domain.conf /etc/nginx/sites-available/dimonex.conf
# Verify server_name and SSL certificate blocks match your domains
sudo ln -sf /etc/nginx/sites-available/dimonex.conf /etc/nginx/sites-enabled/dimonex.conf
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

# Issue TLS certificates for all 4 domains (requires DNS A records pointing to ECS Public IP)
sudo certbot --nginx -d dimonex.fun -d www.dimonex.fun -d app.dimonex.fun -d console.dimonex.fun -d api.dimonex.fun
```

Key Nginx settings included in `deployments/nginx/dimonex-multi-domain.conf`:
- `/ws` -> Core Engine (`127.0.0.1:3000`) and `/ws/mm/v1` -> MM API (`127.0.0.1:3001`) with `proxy_http_version 1.1`, `Upgrade`/`Connection` headers, and 3600s timeouts.
- `/api/mm/*` and `/api/bot/mm/*` -> MM API (`127.0.0.1:3001`); all other `/api/*` -> Core Engine (`127.0.0.1:3000`).
- `/internal/` and `/metrics` -> blocked (`403 Forbidden`) from public traffic.

*(For legacy single-domain deployments, `deployments/nginx/dimonex.conf` remains available.)*

---

## 5. Safe GitHub Update Workflow on Alibaba Cloud ECS

Never run `git reset --hard` blindly if local runtime snapshots exist inside `server/data/`. Always use this safe update workflow:

```bash
cd /var/www/dimonex/DIMONEX

# 1. Back up live data & .env before updating
mkdir -p /var/backups/dimonex
cp -a server/data "/var/backups/dimonex/data-$(date +%F-%H%M%S)"
cp .env /var/backups/dimonex/.env.bak

# 2. Fetch latest commits from GitHub without overwriting untracked .env or server/data
git fetch origin
git status
git pull --ff-only origin main   # If local uncommitted changes exist in server/data, stash or commit carefully; never overwrite server/data/

# 3. Install dependencies, type-check, build all targets, verify DB integrity, and reload PM2
npm ci
npm run lint
npm run build:all
npm run db:verify
pm2 reload ecosystem.config.cjs --env production --update-env
pm2 logs --lines 50
```

> **Zero-Downtime MM Console Updates:** If a change only affects `server/routes/mmV1.ts`, `server/websocket/MmConsoleWs.ts`, or frontend bundles (`dist/{landing,exchange,console}`), you can run `npm run build:frontends && npm run build:mm-api && pm2 reload dimonex-mm-api --update-env` without restarting `dimonex-exchange`.

---

## 6. Monitoring, Health Checks & Backups

### Health & Observability Endpoints
```bash
# Core Engine health, invariants, PostgreSQL, Redis & WebSocket summary
curl -fsS http://127.0.0.1:3000/health | jq .

# Standalone MM API health & WebSocket summary
curl -fsS http://127.0.0.1:3001/health | jq .

# Double-entry invariant audit
curl -fsS http://127.0.0.1:3000/api/ledger/verify-invariants | jq .

# Prometheus metrics (OPS, TPS, matching p50/p95/p99, event-loop delay p95/p99, RSS/heap, PG queue depth)
curl -fsS http://127.0.0.1:3000/metrics
curl -fsS http://127.0.0.1:3001/metrics
```

### Automated Daily PostgreSQL Backups (`pg_dump`)
Add to `crontab -e` (retains 14 days of compressed backups):
```cron
0 2 * * * docker exec dimonex-postgres pg_dump -U dimonex -d dimonex -Fc > /var/backups/dimonex/pg_$(date +\%F).dump && find /var/backups/dimonex -name "pg_*.dump" -mtime +14 -delete
```

### Automated Financial Integrity Audit
```cron
*/15 * * * * cd /var/www/dimonex/DIMONEX && POSTGRES_HOST=127.0.0.1 npx tsx server/scripts/verifyPostgresIntegrity.ts --json >> /var/log/dimonex-integrity.log 2>&1
```

---

## 7. Security & Firewall Checklist (Alibaba Cloud Security Group)

- Open inbound **TCP 80** (`0.0.0.0/0`) and **TCP 443** (`0.0.0.0/0`) for Nginx.
- Restrict inbound **TCP 22** (SSH) to administrator IP(s) only.
- Keep **3000** (Node.js), **5432** (PostgreSQL), and **6379** (Redis) **closed** in the Alibaba Cloud Security Group (all bound to `127.0.0.1`).
- Ensure `ALLOW_SIMULATED_DEPOSITS=false` and `DISABLE_DEV_SEED=true` in `.env`.
- Never place production kill-switch, user balance resets, or automated test suites against a live production `.env` / database.
