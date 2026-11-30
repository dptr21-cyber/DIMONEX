-- Migration 006: Authoritative PostgreSQL Schema for DIMONEX Node.js/TypeScript Engine
-- Synchronized with server/db/postgresStore.ts (vectorized UNNEST write-behind + JSONB snapshots).
-- Idempotent: safe to run repeatedly on PostgreSQL 16+.

CREATE TABLE IF NOT EXISTS dimonex_snapshots (
  key TEXT PRIMARY KEY,
  payload JSONB NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  pair_id TEXT NOT NULL,
  side TEXT NOT NULL,
  order_type TEXT NOT NULL,
  time_in_force TEXT NOT NULL,
  price TEXT NOT NULL,
  quantity TEXT NOT NULL,
  filled_quantity TEXT NOT NULL,
  status TEXT NOT NULL,
  locked_amount TEXT NOT NULL,
  locked_currency TEXT NOT NULL,
  client_order_id TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user_status ON orders (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_pair_status ON orders (pair_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_updated_at ON orders (updated_at DESC);

CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  pair_id TEXT NOT NULL,
  maker_order_id TEXT NOT NULL,
  taker_order_id TEXT NOT NULL,
  maker_user_id TEXT NOT NULL,
  taker_user_id TEXT NOT NULL,
  price TEXT NOT NULL,
  quantity TEXT NOT NULL,
  quote_volume TEXT NOT NULL,
  maker_fee TEXT NOT NULL,
  taker_fee TEXT NOT NULL,
  taker_side TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trades_pair_created ON trades (pair_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_maker_created ON trades (maker_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_taker_created ON trades (taker_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  balance_available TEXT NOT NULL,
  balance_locked TEXT NOT NULL,
  version BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_accounts_user_curr ON ledger_accounts (user_id, currency);
CREATE INDEX IF NOT EXISTS idx_ledger_accounts_updated ON ledger_accounts (updated_at DESC);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  journal_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  entry_type TEXT NOT NULL,
  amount TEXT NOT NULL,
  balance_after TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_created ON ledger_entries (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_journal ON ledger_entries (journal_id);

CREATE TABLE IF NOT EXISTS journal_transactions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  tx_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journals_ref ON journal_transactions (reference_id);

CREATE TABLE IF NOT EXISTS fiat_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount TEXT NOT NULL,
  status TEXT NOT NULL,
  reference TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fiat_tx_user_status ON fiat_transactions (user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS crypto_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount TEXT NOT NULL,
  address TEXT,
  tx_hash TEXT,
  status TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crypto_tx_user_status ON crypto_transactions (user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  ip_address TEXT,
  metadata JSONB,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS futures_positions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  pair_id TEXT NOT NULL,
  side TEXT NOT NULL,
  margin_mode TEXT NOT NULL,
  leverage INT NOT NULL,
  size_units TEXT NOT NULL,
  entry_price_units TEXT NOT NULL,
  liq_price_units TEXT NOT NULL,
  margin_locked_units TEXT NOT NULL,
  realized_pnl_units TEXT NOT NULL,
  status TEXT NOT NULL,
  opened_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_futures_pos_user_status ON futures_positions (user_id, status);
