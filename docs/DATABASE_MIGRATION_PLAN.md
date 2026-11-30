# DIMONEX Database Migration Plan — JSON Snapshots to PostgreSQL 16 + Redis 7

This document defines the zero-loss migration architecture, PostgreSQL schema definitions, export utilities, cutover execution steps, automated financial integrity verification routines, and rollback procedure for moving DIMONEX from legacy JSON file persistence (`server/data/*.json`) to **PostgreSQL 16** (authoritative persistence) and **Redis 7** (caching, distributed rate limiting, and idempotency locking).

---

## 1. Persistence & Recovery Architecture

DIMONEX runs a **single-writer in-memory matching engine** paired with **asynchronous vectorized PostgreSQL persistence**:

1. **Critical Matching Path (Zero DB Blocking)**:
   - `OrderBook` and `LedgerService` execute deterministically in memory using exact `BigInt` integer units (never JS floats).
   - Every mutation to `db.orders`, `db.ledgerAccounts`, `db.trades`, `db.ledgerEntries`, `db.journalTransactions`, and `db.auditLogs` is tracked via `TrackedMap` / explicit enqueue hooks and queued inside `PostgresStoreManager` (`server/db/postgresStore.ts`).
2. **Vectorized UNNEST Write-Behind Engine**:
   - Every **250 ms** (or immediately when pending mutations reach **200 items**), `PostgresStoreManager.flushBatchQueue()` commits an ACID `BEGIN ... COMMIT` transaction using parameterized PostgreSQL `UNNEST` arrays (`ON CONFLICT ... DO UPDATE` / `DO NOTHING`).
3. **Checkpoint Snapshots + Crash-Recovery Delta Replay**:
   - Full point-in-time snapshots (`exchange_state`, `klines_state`, `bots_state`) are written to `dimonex_snapshots` (`JSONB` + `updated_at BIGINT`).
   - On restart (`db.bootstrapPostgresPersistence()`), DIMONEX loads the newest `dimonex_snapshots` checkpoint and automatically queries `fetchChangesSince(snapshot.updatedAt)` against `orders`, `trades`, and `ledger_accounts` to replay any transactions committed after the last snapshot.
4. **Redis 7 Role (Non-Authoritative Speed Layer)**:
   - Distributed order/withdrawal/HMAC replay idempotency locks (`redisClient.acquireIdempotencyLock`), API rate limiting (`middleware/rateLimit.ts`), and market/FX response caching. Redis is never the sole source of truth for financial balances.

---

## 2. Authoritative PostgreSQL Schema Definitions

The canonical DDL for the active Node.js/TypeScript engine lives in `deployments/migrations/006_dimonex_nodejs_pg_schema.sql` (and is auto-ensured idempotently at runtime by `postgresStore.ensureSchema()`).

> **Note on `deployments/migrations/001..005`**: Migrations `001`–`005` target the experimental `backend-go/` service with `UUID` primary keys. Production Node.js/TypeScript DIMONEX uses **`006_dimonex_nodejs_pg_schema.sql`** (`TEXT` IDs supporting UUIDs alongside `usr-mm-*`, `sys-treasury-*`, and `BIGINT` epoch-millisecond timestamps).

### Tables & Indexes Summary

| Table | Purpose | Primary / Unique Keys & Performance Indexes |
| :--- | :--- | :--- |
| `dimonex_snapshots` | Full state JSONB checkpoints (`exchange_state`, `klines_state`, `bots_state`) | `PRIMARY KEY (key)` |
| `ledger_accounts` | Authoritative `balance_available`, `balance_locked`, optimistic `version` (`BigInt` text) | `PRIMARY KEY (id)`, `UNIQUE (user_id, currency)`, `idx_ledger_accounts_updated` |
| `journal_transactions` | Idempotent financial transaction headers | `PRIMARY KEY (id)`, `UNIQUE (idempotency_key)`, `idx_journals_ref` |
| `ledger_entries` | Immutable double-entry `DEBIT`/`CREDIT` lines (`balance_after`) | `PRIMARY KEY (id)`, `idx_ledger_entries_account_created`, `idx_ledger_entries_journal` |
| `orders` | Spot limit & market order lifecycle + lock tracking | `PRIMARY KEY (id)`, `idx_orders_user_status`, `idx_orders_pair_status`, `idx_orders_updated_at` |
| `trades` | Immutable executed trade records + maker/taker fees | `PRIMARY KEY (id)`, `idx_trades_pair_created`, `idx_trades_maker_created`, `idx_trades_taker_created` |
| `fiat_transactions` | IDR Virtual Account deposits & bank withdrawals | `PRIMARY KEY (id)`, `idx_fiat_tx_user_status` |
| `crypto_transactions` | On-chain crypto deposits & withdrawals | `PRIMARY KEY (id)`, `idx_crypto_tx_user_status` |
| `futures_positions` | Perpetual Futures positions, isolated/cross margin, entry/liq price, realized PnL | `PRIMARY KEY (id)`, `idx_futures_pos_user_status` |
| `audit_logs` | Security, reconciliation, & admin action audit trail (`JSONB` metadata) | `PRIMARY KEY (id)`, `idx_audit_logs_created` |

To apply the DDL manually before running the migration script:

```bash
psql "postgresql://$POSTGRES_USER:$POSTGRES_PASSWORD@127.0.0.1:5432/$POSTGRES_DB" \
  -f deployments/migrations/006_dimonex_nodejs_pg_schema.sql
```

---

## 3. Existing Data Export & Pre-Flight Audit Script

Before migrating or starting PostgreSQL in production, export and verify all legacy JSON snapshots (`exchange_state.json`, `klines_state.json`, `bots_state.json`) using `server/scripts/exportJsonState.ts`.

### What `exportJsonState.ts` Does
1. Validates JSON structure of `exchange_state.json`, `klines_state.json`, and `bots_state.json`.
2. Checks financial invariants across all source records:
   - Zero negative `balanceLocked` accounts.
   - Zero negative user `balanceAvailable` accounts (`sys-*` clearing accounts excluded).
   - Exact `SUM(DEBIT) === SUM(CREDIT)` for every journal present in `ledgerEntries`.
3. Writes an immutable timestamped export directory (`server/data/exports/dimonex-export-<timestamp>/`) containing:
   - Verified copies of `exchange_state.json`, `klines_state.json`, `bots_state.json`.
   - Normalized NDJSON files (`ledger_accounts.ndjson`, `orders.ndjson`, `trades.ndjson`, `ledger_entries.ndjson`, `journal_transactions.ndjson`, `fiat_transactions.ndjson`, `crypto_transactions.ndjson`, `futures_positions.ndjson`, `audit_logs.ndjson`).
   - `manifest.json` containing SHA-256 checksums, record counts, and BigInt currency totals.

### Command
```bash
npm run db:export
# Or custom directories:
npx tsx server/scripts/exportJsonState.ts --data-dir /var/www/dimonex/DIMONEX/server/data --out /var/backups/dimonex/pre-pg-export
```

---

## 4. Zero-Loss Cutover Procedure (Production ECS)

> **Golden Rule**: Never run migration while live orders/trades are actively mutating JSON files, and never overwrite `.env` or `server/data/`.

### Phase 1 — Export & Pre-Flight Verification (Zero Downtime)
```bash
cd /var/www/dimonex/DIMONEX
npm run db:export
npx tsx server/scripts/verifyPostgresIntegrity.ts --json-only
```
Confirm `STATUS: PASS (ALL INVARIANTS VERIFIED)`.

### Phase 2 — Start PostgreSQL 16 & Redis 7 Containers
Ensure `.env` defines strong `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `SESSION_SECRET`, and `ALLOW_SIMULATED_DEPOSITS=false`, then start infrastructure services only:
```bash
docker compose up -d postgres redis
docker compose ps   # Wait until postgres and redis report (healthy)
```

### Phase 3 — Brief Maintenance Quiesce & Final Export
Stop the running single-writer Node.js process cleanly so PM2 flushes the final in-memory state to `server/data/*.json`:
```bash
pm2 stop dimonex-exchange
cp -a server/data "/var/backups/dimonex-json-$(date +%F-%H%M%S)"
```

### Phase 4 — Run Zero-Loss JSON-to-PostgreSQL Migration
```bash
POSTGRES_HOST=127.0.0.1 REDIS_HOST=127.0.0.1 npm run db:migrate
```
`server/scripts/migrateJsonToPostgres.ts`:
- Initializes `006` PostgreSQL schema idempotently.
- Aborts immediately if any source `balanceLocked < 0`.
- Upserts `exchange_state`, `klines_state`, and `bots_state` snapshots into `dimonex_snapshots`.
- Upserts normalized rows into `ledger_accounts`, `orders`, `trades`, `ledger_entries`, `journal_transactions`, `audit_logs`, `fiat_transactions`, `crypto_transactions`, and `futures_positions`.
- Queries PostgreSQL `ledger_accounts` and asserts **1:1 BigInt currency total parity** against the source JSON snapshot before exiting.

### Phase 5 — Automated Post-Migration Integrity Verification
```bash
POSTGRES_HOST=127.0.0.1 npm run db:verify
```

### Phase 6 — Production Cutover
Build and start the application (see `docs/DEPLOYMENT_ECS.md` for full PM2 vs Docker Compose details):
```bash
npm run build
pm2 start ecosystem.config.cjs --env production --update-env
pm2 save
curl -fsS http://127.0.0.1:3000/health
```

---

## 5. Automated Financial Integrity Verification Routine

Run `server/scripts/verifyPostgresIntegrity.ts` after cutover and schedule it periodically (e.g. every 15 minutes via cron or CI/CD):

```bash
npm run db:verify
# Machine-readable JSON output for monitoring/alerting:
npx tsx server/scripts/verifyPostgresIntegrity.ts --json
```

### Checks Enforced by `verifyPostgresIntegrity.ts`
1. **Snapshot Presence**: Confirms `dimonex_snapshots` holds `exchange_state`.
2. **PostgreSQL Double-Entry Audit**: Executes SQL `GROUP BY journal_id HAVING SUM(DEBIT) <> SUM(CREDIT)` on `ledger_entries`. Must be `0`.
3. **PostgreSQL Overdraft & Negative Lock Guard**: Confirms zero `balance_locked < 0` rows and zero negative user `balance_available` rows in `ledger_accounts`.
4. **1:1 BigInt Currency Parity**: Compares `SUM(balance_available + balance_locked)` per currency in PostgreSQL `ledger_accounts` against the authoritative snapshot totals.
5. **Lock Coverage Check**: Audits `balanceLocked` per user against open Spot orders + open Futures positions/orders + pending Fiat/Crypto withdrawals.
6. **Live Runtime Endpoint Parity**: Complemented by `GET /api/ledger/verify-invariants`, `GET /health`, and Prometheus gauge `dimonex_invariants_valid == 1`.

### Suggested Cron Schedule (Alibaba Cloud ECS)
```cron
*/15 * * * * cd /var/www/dimonex/DIMONEX && POSTGRES_HOST=127.0.0.1 npx tsx server/scripts/verifyPostgresIntegrity.ts --json >> /var/log/dimonex-integrity.log 2>&1
```

---

## 6. Instant Rollback Playbook

If PostgreSQL experiences hardware failure or operator cutover needs reversal without losing pre-cutover state:

1. Quiesce incoming writes (`pm2 stop dimonex-exchange`).
2. Keep `ENABLE_DISK_MIRROR="true"` enabled (default in `docker-compose.yml` & `ecosystem.config.cjs`) so disk mirror JSON snapshots in `server/data/` remain up to date alongside PostgreSQL.
3. To revert to pure JSON disk fallback temporarily: remove or unset `POSTGRES_HOST` / `DATABASE_URL` in `.env`, verify `server/data/exchange_state.json` via `npm run db:verify -- --json-only`, and run `pm2 restart dimonex-exchange --update-env`.
4. Never delete `dimonex_pgdata` or `server/data/` during rollback so post-incident reconciliation has both sources intact.
