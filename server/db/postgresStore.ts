/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * postgresStore.ts
 * High-Throughput PostgreSQL Persistence & Vectorized Write-Behind Batch Engine.
 *
 * Design:
 * - In-memory MatchingEngine + Double-Entry Ledger run at microsecond speed.
 * - Mutations (orders, trades, ledger accounts, ledger entries) are deduplicated and
 *   flushed asynchronously in vectorized PostgreSQL UNNEST transactions every 250ms
 *   (or immediately at 200 items), avoiding event-loop stalls under heavy TPS.
 * - Full state checkpoints (`exchange_state`, `klines_state`, `bots_state`) are stored
 *   in `dimonex_snapshots` JSONB so startup hydration & zero-loss recovery stay instant.
 */

import { Pool } from 'pg';
import type { Order, Trade, LedgerAccount, LedgerEntry, JournalTransaction, AuditLog, FiatTransaction, CryptoTransaction, FuturesPosition, BalanceReservation } from './types.js';

export interface PostgresSnapshotRow<T = unknown> {
  key: string;
  payload: T;
  updatedAt: number;
}

class PostgresStoreManager {
  private pool: Pool | null = null;
  private enabled = false;
  private ready = false;
  private schemaInitPromise: Promise<boolean> | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private isFlushingBatch = false;
  private flushPromise: Promise<void> | null = null;
  private snapshotLocks: Map<string, Promise<boolean>> = new Map();
  private pendingSnapshots: Map<string, { jsonPayload: string; updatedAt: number }> = new Map();
  private activeSnapshotWrites: Set<string> = new Set();
  private isShuttingDown = false;

  private pendingOrders: Map<string, Order> = new Map();
  private pendingTrades: Map<string, Trade> = new Map();
  private pendingAccounts: Map<string, LedgerAccount> = new Map();
  private pendingLedgerEntries: Map<string, LedgerEntry> = new Map();
  private pendingJournals: Map<string, JournalTransaction> = new Map();
  private pendingAuditLogs: Map<string, AuditLog> = new Map();
  private pendingFuturesPositions: Map<string, FuturesPosition> = new Map();
  private pendingBalanceReservations: Map<string, BalanceReservation> = new Map();
  private totalBatchesCommitted = 0;
  private totalRowsPersisted = 0;
  private lastError: string | null = null;

  constructor() {
    this.initPool();
  }

  private initPool() {
    const host = (process.env.POSTGRES_HOST || '').trim();
    const databaseUrl = (process.env.DATABASE_URL || '').trim();

    if (!host && !databaseUrl) {
      this.enabled = false;
      return;
    }

    this.enabled = true;
    const maxPool = Math.max(5, parseInt(process.env.POSTGRES_POOL_MAX || '25', 10) || 25);
    const connectTimeoutMs = Math.max(
      10_000,
      parseInt(process.env.POSTGRES_CONNECT_TIMEOUT_MS || '20000', 10) || 20_000
    );
    const basePoolConfig = {
      max: maxPool,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: connectTimeoutMs,
      statement_timeout: 30_000,
      query_timeout: 30_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      allowExitOnIdle: true,
      ssl: process.env.POSTGRES_SSL === 'true' ? { rejectUnauthorized: false } : false,
    };

    try {
      if (host) {
        this.pool = new Pool({
          host,
          port: parseInt(process.env.POSTGRES_PORT || '5432', 10) || 5432,
          database: process.env.POSTGRES_DB || 'dimonex',
          user: process.env.POSTGRES_USER || 'dimonex',
          password: process.env.POSTGRES_PASSWORD || '',
          ...basePoolConfig,
        });
      } else {
        this.pool = new Pool({
          connectionString: databaseUrl,
          ...basePoolConfig,
        });
      }

      this.pool.on('error', (err) => {
        this.lastError = err.message;
        console.error('[DIMONEX PostgreSQL] Pool idle client error:', err.message);
      });

      this.flushTimer = setInterval(() => {
        void this.flushBatchQueue();
      }, 250);
      this.flushTimer.unref?.();
    } catch (err: any) {
      this.lastError = err?.message || 'Pool init error';
      this.pool = null;
      this.enabled = false;
    }
  }

  public isEnabled(): boolean {
    return this.enabled && Boolean(this.pool);
  }

  public isReady(): boolean {
    return this.ready && this.isEnabled();
  }

  public getHealthSummary(includeDetails = false) {
    const base = {
      mode: this.ready ? 'postgresql' : this.enabled ? 'postgresql-connecting' : 'json-snapshot-fallback',
      configured: this.enabled,
      ready: this.ready,
    };
    if (!includeDetails) {
      return {
        ...base,
        pendingBatchQueue: {
          orders: this.pendingOrders.size,
          trades: this.pendingTrades.size,
          accounts: this.pendingAccounts.size,
          ledgerEntries: this.pendingLedgerEntries.size,
          journals: this.pendingJournals.size,
          auditLogs: this.pendingAuditLogs.size,
          futuresPositions: this.pendingFuturesPositions.size,
          balanceReservations: this.pendingBalanceReservations.size,
        },
        totalBatchesCommitted: this.totalBatchesCommitted,
        totalRowsPersisted: this.totalRowsPersisted,
      };
    }
    return {
      ...base,
      pendingBatchQueue: {
        orders: this.pendingOrders.size,
        trades: this.pendingTrades.size,
        accounts: this.pendingAccounts.size,
        ledgerEntries: this.pendingLedgerEntries.size,
        journals: this.pendingJournals.size,
        auditLogs: this.pendingAuditLogs.size,
        futuresPositions: this.pendingFuturesPositions.size,
        balanceReservations: this.pendingBalanceReservations.size,
      },
      totalBatchesCommitted: this.totalBatchesCommitted,
      totalRowsPersisted: this.totalRowsPersisted,
      lastError: this.lastError,
      poolTotalCount: this.pool?.totalCount ?? 0,
      poolIdleCount: this.pool?.idleCount ?? 0,
      poolWaitingCount: this.pool?.waitingCount ?? 0,
    };
  }

  public async pingHealth(timeoutMs = 1500): Promise<{
    configured: boolean;
    ok: boolean;
    ready: boolean;
    mode: string;
    latencyMs: number | null;
    error?: string;
  }> {
    if (!this.enabled || !this.pool) {
      return {
        configured: false,
        ok: true,
        ready: false,
        mode: 'json-snapshot-fallback',
        latencyMs: null,
      };
    }
    const startNs = performance.now();
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Postgres SELECT 1 timeout after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      return {
        configured: true,
        ok: true,
        ready: this.ready,
        mode: 'postgresql',
        latencyMs,
      };
    } catch (err: any) {
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      this.lastError = err?.message || 'Postgres ping error';
      return {
        configured: true,
        ok: false,
        ready: this.ready,
        mode: 'postgresql-degraded',
        latencyMs,
        error: this.lastError || undefined,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public getPool(): Pool | null {
    return this.pool;
  }

  public async ensureSchema(): Promise<boolean> {
    if (!this.pool || !this.enabled) return false;
    if (this.ready) return true;
    if (this.schemaInitPromise) return this.schemaInitPromise;

    this.schemaInitPromise = (async () => {
      try {
        await this.pool!.query(`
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

          CREATE TABLE IF NOT EXISTS balance_reservations (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            account_id TEXT NOT NULL,
            currency TEXT NOT NULL,
            source_type TEXT NOT NULL,
            reference_id TEXT NOT NULL,
            bot_id TEXT,
            pair_id TEXT,
            initial_amount TEXT NOT NULL,
            remaining_amount TEXT NOT NULL,
            consumed_amount TEXT NOT NULL,
            released_amount TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_balance_res_source_ref ON balance_reservations (source_type, reference_id);
          CREATE INDEX IF NOT EXISTS idx_balance_res_user_status ON balance_reservations (user_id, status);
        `);

        this.ready = true;
        this.lastError = null;
        console.log('[DIMONEX PostgreSQL] Schema & indexes terverifikasi siap (High-Throughput Pool aktif).');
        return true;
      } catch (err: any) {
        this.lastError = err?.message || 'PostgreSQL schema init error';
        console.warn('[DIMONEX PostgreSQL] Gagal terhubung/inisialisasi schema:', this.lastError);
        this.ready = false;
        return false;
      } finally {
        this.schemaInitPromise = null;
      }
    })();

    return this.schemaInitPromise;
  }

  public enqueueOrder(order: Order): void {
    if (!this.ready) return;
    this.pendingOrders.set(order.id, { ...order });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueTrade(trade: Trade): void {
    if (!this.ready) return;
    this.pendingTrades.set(trade.id, { ...trade });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueAccount(account: LedgerAccount): void {
    if (!this.ready) return;
    this.pendingAccounts.set(account.id, { ...account });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueLedgerEntry(entry: LedgerEntry): void {
    if (!this.ready) return;
    this.pendingLedgerEntries.set(entry.id, { ...entry });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueJournalTransaction(journal: JournalTransaction): void {
    if (!this.ready) return;
    this.pendingJournals.set(journal.id, { ...journal });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueAuditLog(log: AuditLog): void {
    if (!this.ready) return;
    this.pendingAuditLogs.set(log.id, { ...log });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueFuturesPosition(position: FuturesPosition): void {
    if (!this.ready) return;
    this.pendingFuturesPositions.set(position.id, { ...position });
    this.triggerFlushIfHighWatermark();
  }

  public enqueueBalanceReservation(reservation: BalanceReservation): void {
    if (!this.ready) return;
    this.pendingBalanceReservations.set(reservation.id, { ...reservation });
    this.triggerFlushIfHighWatermark();
  }

  private hasPendingBatchItems(): boolean {
    return (
      this.pendingOrders.size > 0 ||
      this.pendingTrades.size > 0 ||
      this.pendingAccounts.size > 0 ||
      this.pendingLedgerEntries.size > 0 ||
      this.pendingJournals.size > 0 ||
      this.pendingAuditLogs.size > 0 ||
      this.pendingFuturesPositions.size > 0 ||
      this.pendingBalanceReservations.size > 0
    );
  }

  private requeueFailedBatch(params: {
    ordersBatch: Order[];
    tradesBatch: Trade[];
    accountsBatch: LedgerAccount[];
    entriesBatch: LedgerEntry[];
    journalsBatch: JournalTransaction[];
    auditLogsBatch: AuditLog[];
    futuresPositionsBatch: FuturesPosition[];
    balanceReservationsBatch: BalanceReservation[];
  }): void {
    for (const o of params.ordersBatch) {
      const existing = this.pendingOrders.get(o.id);
      if (!existing || Number(existing.updatedAt || 0) < Number(o.updatedAt || 0)) {
        if (!existing) this.pendingOrders.set(o.id, o);
      }
    }
    for (const t of params.tradesBatch) {
      if (!this.pendingTrades.has(t.id)) this.pendingTrades.set(t.id, t);
    }
    for (const a of params.accountsBatch) {
      const existing = this.pendingAccounts.get(a.id);
      if (
        !existing ||
        Number(existing.version || 0) < Number(a.version || 0) ||
        (Number(existing.version || 0) === Number(a.version || 0) &&
          Number(existing.updatedAt || 0) < Number(a.updatedAt || 0))
      ) {
        if (!existing) this.pendingAccounts.set(a.id, a);
      }
    }
    for (const e of params.entriesBatch) {
      if (!this.pendingLedgerEntries.has(e.id)) this.pendingLedgerEntries.set(e.id, e);
    }
    for (const j of params.journalsBatch) {
      if (!this.pendingJournals.has(j.id)) this.pendingJournals.set(j.id, j);
    }
    for (const l of params.auditLogsBatch) {
      if (!this.pendingAuditLogs.has(l.id)) this.pendingAuditLogs.set(l.id, l);
    }
    for (const fp of params.futuresPositionsBatch) {
      const existing = this.pendingFuturesPositions.get(fp.id);
      if (!existing) this.pendingFuturesPositions.set(fp.id, fp);
    }
    for (const br of params.balanceReservationsBatch) {
      const existing = this.pendingBalanceReservations.get(br.id);
      if (!existing) this.pendingBalanceReservations.set(br.id, br);
    }
  }

  private triggerFlushIfHighWatermark() {
    const totalPending =
      this.pendingOrders.size +
      this.pendingTrades.size +
      this.pendingAccounts.size +
      this.pendingLedgerEntries.size +
      this.pendingJournals.size +
      this.pendingAuditLogs.size +
      this.pendingFuturesPositions.size +
      this.pendingBalanceReservations.size;
    if (totalPending >= 200 && !this.isFlushingBatch && !this.flushPromise) {
      void this.flushBatchQueue();
    }
  }

  public async flushBatchQueue(): Promise<void> {
    if (!this.pool || !this.ready) return;
    if (this.flushPromise) {
      await this.flushPromise;
      if (!this.hasPendingBatchItems()) return;
    }
    if (this.flushPromise) return this.flushPromise;
    if (!this.hasPendingBatchItems()) return;

    this.flushPromise = this.runFlushDrainLoop().finally(() => {
      this.flushPromise = null;
      this.isFlushingBatch = false;
    });
    return this.flushPromise;
  }

  private async runFlushDrainLoop(): Promise<void> {
    if (!this.pool || !this.ready) return;
    this.isFlushingBatch = true;

    while (this.pool && this.ready && this.hasPendingBatchItems()) {
      const ordersBatch = Array.from(this.pendingOrders.values());
      const tradesBatch = Array.from(this.pendingTrades.values());
      const accountsBatch = Array.from(this.pendingAccounts.values());
      const entriesBatch = Array.from(this.pendingLedgerEntries.values());
      const journalsBatch = Array.from(this.pendingJournals.values());
      const auditLogsBatch = Array.from(this.pendingAuditLogs.values());
      const futuresPositionsBatch = Array.from(this.pendingFuturesPositions.values());
      const balanceReservationsBatch = Array.from(this.pendingBalanceReservations.values());

      this.pendingOrders.clear();
      this.pendingTrades.clear();
      this.pendingAccounts.clear();
      this.pendingLedgerEntries.clear();
      this.pendingJournals.clear();
      this.pendingAuditLogs.clear();
      this.pendingFuturesPositions.clear();
      this.pendingBalanceReservations.clear();

      const client = await this.pool.connect().catch(() => null);
      if (!client) {
        this.requeueFailedBatch({
          ordersBatch,
          tradesBatch,
          accountsBatch,
          entriesBatch,
          journalsBatch,
          auditLogsBatch,
          futuresPositionsBatch,
          balanceReservationsBatch,
        });
        break;
      }

      try {
        await client.query('BEGIN');

        if (accountsBatch.length > 0) {
          await client.query(
            `INSERT INTO ledger_accounts (id, user_id, currency, balance_available, balance_locked, version, updated_at)
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::bigint[]
             )
             ON CONFLICT (id) DO UPDATE SET
               balance_available = EXCLUDED.balance_available,
               balance_locked = EXCLUDED.balance_locked,
               version = EXCLUDED.version,
               updated_at = EXCLUDED.updated_at
             WHERE ledger_accounts.version < EXCLUDED.version
                OR (ledger_accounts.version = EXCLUDED.version AND ledger_accounts.updated_at <= EXCLUDED.updated_at)`,
            [
              accountsBatch.map(a => a.id),
              accountsBatch.map(a => a.userId),
              accountsBatch.map(a => a.currency),
              accountsBatch.map(a => String(a.balanceAvailable)),
              accountsBatch.map(a => String(a.balanceLocked)),
              accountsBatch.map(a => Number(a.version || 1)),
              accountsBatch.map(a => Number(a.updatedAt || Date.now())),
            ]
          );
        }

        if (ordersBatch.length > 0) {
          await client.query(
            `INSERT INTO orders (
               id, user_id, pair_id, side, order_type, time_in_force, price, quantity,
               filled_quantity, status, locked_amount, locked_currency, client_order_id, created_at, updated_at
             )
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
               $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::bigint[], $15::bigint[]
             )
             ON CONFLICT (id) DO UPDATE SET
               filled_quantity = EXCLUDED.filled_quantity,
               status = EXCLUDED.status,
               locked_amount = EXCLUDED.locked_amount,
               updated_at = EXCLUDED.updated_at
             WHERE orders.updated_at <= EXCLUDED.updated_at`,
            [
              ordersBatch.map(o => o.id),
              ordersBatch.map(o => o.userId),
              ordersBatch.map(o => o.pairId),
              ordersBatch.map(o => o.side),
              ordersBatch.map(o => o.orderType),
              ordersBatch.map(o => o.timeInForce || 'GTC'),
              ordersBatch.map(o => String(o.price || '0')),
              ordersBatch.map(o => String(o.quantity || '0')),
              ordersBatch.map(o => String(o.filledQuantity || '0')),
              ordersBatch.map(o => o.status),
              ordersBatch.map(o => String(o.lockedAmount || '0')),
              ordersBatch.map(o => o.lockedCurrency || ''),
              ordersBatch.map(o => o.clientOrderId ?? null),
              ordersBatch.map(o => Number(o.createdAt || Date.now())),
              ordersBatch.map(o => Number(o.updatedAt || Date.now())),
            ]
          );
        }

        if (futuresPositionsBatch.length > 0) {
          await client.query(
            `INSERT INTO futures_positions (
               id, user_id, pair_id, side, margin_mode, leverage, size_units, entry_price_units,
               liq_price_units, margin_locked_units, realized_pnl_units, status, opened_at, updated_at
             )
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::text[], $8::text[],
               $9::text[], $10::text[], $11::text[], $12::text[], $13::bigint[], $14::bigint[]
             )
             ON CONFLICT (id) DO UPDATE SET
               leverage = EXCLUDED.leverage,
               size_units = EXCLUDED.size_units,
               entry_price_units = EXCLUDED.entry_price_units,
               liq_price_units = EXCLUDED.liq_price_units,
               margin_locked_units = EXCLUDED.margin_locked_units,
               realized_pnl_units = EXCLUDED.realized_pnl_units,
               status = EXCLUDED.status,
               updated_at = EXCLUDED.updated_at
             WHERE futures_positions.updated_at <= EXCLUDED.updated_at`,
            [
              futuresPositionsBatch.map(x => x.id),
              futuresPositionsBatch.map(x => x.userId),
              futuresPositionsBatch.map(x => x.pairId),
              futuresPositionsBatch.map(x => x.side),
              futuresPositionsBatch.map(x => x.marginMode),
              futuresPositionsBatch.map(x => Number(x.leverage)),
              futuresPositionsBatch.map(x => String(x.sizeUnits)),
              futuresPositionsBatch.map(x => String(x.entryPriceUnits)),
              futuresPositionsBatch.map(x => String(x.liqPriceUnits)),
              futuresPositionsBatch.map(x => String(x.marginLockedUnits)),
              futuresPositionsBatch.map(x => String(x.realizedPnlUnits || '0')),
              futuresPositionsBatch.map(x => x.status),
              futuresPositionsBatch.map(x => Number(x.openedAt || Date.now())),
              futuresPositionsBatch.map(x => Number(x.updatedAt || Date.now())),
            ]
          );
        }

        if (balanceReservationsBatch.length > 0) {
          await client.query(
            `INSERT INTO balance_reservations (
               id, user_id, account_id, currency, source_type, reference_id, bot_id, pair_id,
               initial_amount, remaining_amount, consumed_amount, released_amount, status, created_at, updated_at
             )
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
               $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::bigint[], $15::bigint[]
             )
             ON CONFLICT (source_type, reference_id) DO UPDATE SET
               remaining_amount = EXCLUDED.remaining_amount,
               consumed_amount = EXCLUDED.consumed_amount,
               released_amount = EXCLUDED.released_amount,
               status = EXCLUDED.status,
               updated_at = EXCLUDED.updated_at
             WHERE balance_reservations.updated_at <= EXCLUDED.updated_at`,
            [
              balanceReservationsBatch.map(r => r.id),
              balanceReservationsBatch.map(r => r.userId),
              balanceReservationsBatch.map(r => r.accountId),
              balanceReservationsBatch.map(r => r.currency),
              balanceReservationsBatch.map(r => r.sourceType),
              balanceReservationsBatch.map(r => r.referenceId),
              balanceReservationsBatch.map(r => r.botId ?? null),
              balanceReservationsBatch.map(r => r.pairId ?? null),
              balanceReservationsBatch.map(r => String(r.initialAmount || '0')),
              balanceReservationsBatch.map(r => String(r.remainingAmount || '0')),
              balanceReservationsBatch.map(r => String(r.consumedAmount || '0')),
              balanceReservationsBatch.map(r => String(r.releasedAmount || '0')),
              balanceReservationsBatch.map(r => r.status),
              balanceReservationsBatch.map(r => Number(r.createdAt || Date.now())),
              balanceReservationsBatch.map(r => Number(r.updatedAt || Date.now())),
            ]
          );
        }

        if (tradesBatch.length > 0) {
          await client.query(
            `INSERT INTO trades (
               id, pair_id, maker_order_id, taker_order_id, maker_user_id, taker_user_id,
               price, quantity, quote_volume, maker_fee, taker_fee, taker_side, created_at
             )
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
               $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::bigint[]
             )
             ON CONFLICT (id) DO NOTHING`,
            [
              tradesBatch.map(t => t.id),
              tradesBatch.map(t => t.pairId),
              tradesBatch.map(t => t.makerOrderId),
              tradesBatch.map(t => t.takerOrderId),
              tradesBatch.map(t => t.makerUserId),
              tradesBatch.map(t => t.takerUserId),
              tradesBatch.map(t => String(t.price)),
              tradesBatch.map(t => String(t.quantity)),
              tradesBatch.map(t => String(t.quoteVolume || '0')),
              tradesBatch.map(t => String(t.makerFee || '0')),
              tradesBatch.map(t => String(t.takerFee || '0')),
              tradesBatch.map(t => t.takerSide),
              tradesBatch.map(t => Number(t.createdAt || Date.now())),
            ]
          );
        }

        if (journalsBatch.length > 0) {
          await client.query(
            `INSERT INTO journal_transactions (id, idempotency_key, tx_type, reference_id, description, created_at)
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[]
             )
             ON CONFLICT DO NOTHING`,
            [
              journalsBatch.map(j => j.id),
              journalsBatch.map(j => j.idempotencyKey),
              journalsBatch.map(j => j.txType),
              journalsBatch.map(j => j.referenceId),
              journalsBatch.map(j => j.description),
              journalsBatch.map(j => Number(j.createdAt || Date.now())),
            ]
          );
        }

        if (entriesBatch.length > 0) {
          await client.query(
            `INSERT INTO ledger_entries (id, journal_id, account_id, entry_type, amount, balance_after, created_at)
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[]
             )
             ON CONFLICT (id) DO NOTHING`,
            [
              entriesBatch.map(e => e.id),
              entriesBatch.map(e => e.journalId),
              entriesBatch.map(e => e.accountId),
              entriesBatch.map(e => e.entryType),
              entriesBatch.map(e => String(e.amount)),
              entriesBatch.map(e => String(e.balanceAfter)),
              entriesBatch.map(e => Number(e.createdAt || Date.now())),
            ]
          );
        }

        if (auditLogsBatch.length > 0) {
          await client.query(
            `INSERT INTO audit_logs (id, user_id, action, ip_address, metadata, created_at)
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::bigint[]
             )
             ON CONFLICT (id) DO NOTHING`,
            [
              auditLogsBatch.map(l => l.id),
              auditLogsBatch.map(l => l.actorId || null),
              auditLogsBatch.map(l => l.action),
              auditLogsBatch.map(l => l.ipAddress || null),
              auditLogsBatch.map(l => JSON.stringify({ resource: l.resource, details: l.details })),
              auditLogsBatch.map(l => Number(l.createdAt || Date.now())),
            ]
          );
        }

        await client.query('COMMIT');
        this.totalBatchesCommitted += 1;
        this.totalRowsPersisted +=
          accountsBatch.length +
          ordersBatch.length +
          futuresPositionsBatch.length +
          balanceReservationsBatch.length +
          tradesBatch.length +
          entriesBatch.length +
          journalsBatch.length +
          auditLogsBatch.length;
      } catch (err: any) {
        try { await client.query('ROLLBACK'); } catch {}
        this.lastError = err?.message || 'Batch commit error';
        const isTransient = this.isTransientPgError(err);
        if (isTransient) {
          this.requeueFailedBatch({
            ordersBatch,
            tradesBatch,
            accountsBatch,
            entriesBatch,
            journalsBatch,
            auditLogsBatch,
            futuresPositionsBatch,
            balanceReservationsBatch,
          });
        }
        console.error('[DIMONEX PostgreSQL] Batch commit gagal:', this.lastError);
        break;
      } finally {
        client.release();
      }
    }
  }

  private isTransientPgError(err: any): boolean {
    const msg = String(err?.message || '').toLowerCase();
    const code = String(err?.code || '');
    return (
      msg.includes('timeout') ||
      msg.includes('terminated') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('epipe') ||
      code === '57P01' ||
      code === '08006' ||
      code === '08003' ||
      code === 'ETIMEDOUT' ||
      code === 'ECONNRESET'
    );
  }

  public async saveSnapshot(key: string, jsonPayload: string, updatedAt = Date.now()): Promise<boolean> {
    if (!this.pool || !this.ready || this.isShuttingDown) return false;

    // Coalesce concurrent snapshot writes per key so only the latest payload is persisted
    this.pendingSnapshots.set(key, { jsonPayload, updatedAt });
    if (this.activeSnapshotWrites.has(key)) {
      return this.snapshotLocks.get(key) || Promise.resolve(true);
    }

    this.activeSnapshotWrites.add(key);
    const runLoop = (async (): Promise<boolean> => {
      let lastOk = true;
      try {
        while (this.pendingSnapshots.has(key)) {
          if (!this.pool || !this.ready || this.isShuttingDown) {
            this.pendingSnapshots.delete(key);
            return false;
          }
          const latest = this.pendingSnapshots.get(key)!;
          this.pendingSnapshots.delete(key);

          let attempt = 0;
          let saved = false;
          let lastErrMsg = 'Snapshot save failed';

          while (attempt < 3 && !saved) {
            attempt++;
            try {
              await this.pool.query(
                `INSERT INTO dimonex_snapshots (key, payload, updated_at)
                 VALUES ($1, $2::jsonb, $3)
                 ON CONFLICT (key) DO UPDATE SET
                   payload = EXCLUDED.payload,
                   updated_at = EXCLUDED.updated_at`,
                [key, latest.jsonPayload, latest.updatedAt]
              );
              saved = true;
            } catch (err: any) {
              lastErrMsg = err?.message || 'Snapshot save failed';
              if (attempt < 3 && !this.isShuttingDown && this.isTransientPgError(err)) {
                await new Promise(r => setTimeout(r, attempt * 400));
                continue;
              }
              break;
            }
          }

          if (!saved) {
            this.lastError = lastErrMsg;
            console.error(`[DIMONEX PostgreSQL] Gagal menyimpan snapshot ${key}:`, this.lastError);
            lastOk = false;
          } else {
            lastOk = true;
          }
        }
        return lastOk;
      } finally {
        this.activeSnapshotWrites.delete(key);
      }
    })();

    this.snapshotLocks.set(key, runLoop);
    return runLoop;
  }

  public async loadSnapshot<T = any>(key: string): Promise<PostgresSnapshotRow<T> | null> {
    if (!this.pool || !this.ready) return null;
    try {
      const res = await this.pool.query(
        'SELECT key, payload, updated_at FROM dimonex_snapshots WHERE key = $1 LIMIT 1',
        [key]
      );
      if (!res.rows || res.rows.length === 0) return null;
      const row = res.rows[0];
      return {
        key: row.key,
        payload: row.payload as T,
        updatedAt: Number(row.updated_at || 0),
      };
    } catch (err: any) {
      this.lastError = err?.message || 'Snapshot load failed';
      return null;
    }
  }

  /**
   * Recover any transactional rows committed to Postgres after the latest snapshot checkpoint.
   */
  public async fetchChangesSince(sinceMs: number): Promise<{
    orders: Order[];
    trades: Trade[];
    accounts: LedgerAccount[];
    futuresPositions: Array<{
      id: string;
      userId: string;
      pairId: string;
      side: 'LONG' | 'SHORT';
      marginMode: 'CROSS' | 'ISOLATED';
      leverage: number;
      sizeUnits: string;
      entryPriceUnits: string;
      liqPriceUnits: string;
      marginLockedUnits: string;
      realizedPnlUnits: string;
      status: 'OPEN' | 'CLOSED' | 'LIQUIDATED';
      openedAt: number;
      updatedAt: number;
    }>;
    balanceReservations: BalanceReservation[];
  }> {
    if (!this.pool || !this.ready) {
      return { orders: [], trades: [], accounts: [], futuresPositions: [], balanceReservations: [] };
    }
    try {
      const [ordRes, trdRes, accRes, fpRes, brRes] = await Promise.all([
        this.pool.query('SELECT * FROM orders WHERE updated_at > $1 ORDER BY updated_at ASC', [sinceMs]),
        this.pool.query('SELECT * FROM trades WHERE created_at > $1 ORDER BY created_at ASC', [sinceMs]),
        this.pool.query('SELECT * FROM ledger_accounts WHERE updated_at > $1 ORDER BY updated_at ASC', [sinceMs]),
        this.pool.query('SELECT * FROM futures_positions WHERE updated_at > $1 ORDER BY updated_at ASC', [sinceMs]),
        this.pool.query('SELECT * FROM balance_reservations WHERE updated_at > $1 ORDER BY updated_at ASC', [sinceMs]),
      ]);

      const orders: Order[] = (ordRes.rows || []).map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        pairId: r.pair_id,
        side: r.side,
        orderType: r.order_type,
        timeInForce: r.time_in_force,
        price: r.price,
        quantity: r.quantity,
        filledQuantity: r.filled_quantity,
        status: r.status,
        lockedAmount: r.locked_amount,
        lockedCurrency: r.locked_currency,
        clientOrderId: r.client_order_id || undefined,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      }));

      const trades: Trade[] = (trdRes.rows || []).map((r: any) => ({
        id: r.id,
        pairId: r.pair_id,
        makerOrderId: r.maker_order_id,
        takerOrderId: r.taker_order_id,
        makerUserId: r.maker_user_id,
        takerUserId: r.taker_user_id,
        price: r.price,
        quantity: r.quantity,
        quoteVolume: r.quote_volume,
        makerFee: r.maker_fee,
        takerFee: r.taker_fee,
        takerSide: r.taker_side,
        createdAt: Number(r.created_at),
      }));

      const accounts: LedgerAccount[] = (accRes.rows || []).map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        currency: r.currency,
        balanceAvailable: r.balance_available,
        balanceLocked: r.balance_locked,
        version: Number(r.version),
        updatedAt: Number(r.updated_at),
      }));

      const futuresPositions = (fpRes.rows || []).map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        pairId: r.pair_id,
        side: r.side,
        marginMode: r.margin_mode,
        leverage: Number(r.leverage),
        sizeUnits: r.size_units,
        entryPriceUnits: r.entry_price_units,
        liqPriceUnits: r.liq_price_units,
        marginLockedUnits: r.margin_locked_units,
        realizedPnlUnits: r.realized_pnl_units,
        status: r.status,
        openedAt: Number(r.opened_at),
        updatedAt: Number(r.updated_at),
      }));

      const balanceReservations: BalanceReservation[] = (brRes.rows || []).map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        accountId: r.account_id,
        currency: r.currency,
        sourceType: r.source_type,
        referenceId: r.reference_id,
        botId: r.bot_id || undefined,
        pairId: r.pair_id || undefined,
        initialAmount: r.initial_amount,
        remainingAmount: r.remaining_amount,
        consumedAmount: r.consumed_amount,
        releasedAmount: r.released_amount,
        status: r.status,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      }));

      return { orders, trades, accounts, futuresPositions, balanceReservations };
    } catch {
      return { orders: [], trades: [], accounts: [], futuresPositions: [], balanceReservations: [] };
    }
  }

  public async seedInitialRows(params: {
    orders: Order[];
    trades: Trade[];
    accounts: LedgerAccount[];
    ledgerEntries?: LedgerEntry[];
    journals?: JournalTransaction[];
    auditLogs?: AuditLog[];
    fiatTransactions?: FiatTransaction[];
    cryptoTransactions?: CryptoTransaction[];
    futuresPositions?: FuturesPosition[];
    balanceReservations?: BalanceReservation[];
  }): Promise<void> {
    if (!this.pool || !this.ready) return;
    for (const a of params.accounts) this.pendingAccounts.set(a.id, { ...a });
    for (const o of params.orders) this.pendingOrders.set(o.id, { ...o });
    for (const t of params.trades) this.pendingTrades.set(t.id, { ...t });
    for (const e of params.ledgerEntries || []) this.pendingLedgerEntries.set(e.id, { ...e });
    for (const j of params.journals || []) this.pendingJournals.set(j.id, { ...j });
    for (const l of params.auditLogs || []) this.pendingAuditLogs.set(l.id, { ...l });
    for (const br of params.balanceReservations || []) this.pendingBalanceReservations.set(br.id, { ...br });
    await this.flushBatchQueue();

    if (params.fiatTransactions && params.fiatTransactions.length > 0) {
      const f = params.fiatTransactions;
      await this.pool.query(
        `INSERT INTO fiat_transactions (id, user_id, tx_type, currency, amount, status, reference, created_at, updated_at)
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[], $9::bigint[])
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
        [
          f.map(x => x.id),
          f.map(x => x.userId),
          f.map(x => x.type),
          f.map(() => 'IDR'),
          f.map(x => String(x.amount)),
          f.map(x => x.status),
          f.map(x => x.method || x.accountNumber || null),
          f.map(x => Number(x.createdAt || Date.now())),
          f.map(x => Number(x.createdAt || Date.now())),
        ]
      ).catch(() => {});
    }

    if (params.cryptoTransactions && params.cryptoTransactions.length > 0) {
      const c = params.cryptoTransactions;
      await this.pool.query(
        `INSERT INTO crypto_transactions (id, user_id, tx_type, currency, amount, address, tx_hash, status, created_at, updated_at)
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::bigint[], $10::bigint[])
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, tx_hash = EXCLUDED.tx_hash, updated_at = EXCLUDED.updated_at`,
        [
          c.map(x => x.id),
          c.map(x => x.userId),
          c.map(x => x.type),
          c.map(x => x.currency),
          c.map(x => String(x.amount)),
          c.map(x => x.address || null),
          c.map(x => x.txHash || null),
          c.map(x => x.status),
          c.map(x => Number(x.createdAt || Date.now())),
          c.map(x => Number(x.createdAt || Date.now())),
        ]
      ).catch(() => {});
    }

    if (params.futuresPositions && params.futuresPositions.length > 0) {
      const fp = params.futuresPositions;
      await this.pool.query(
        `INSERT INTO futures_positions (id, user_id, pair_id, side, margin_mode, leverage, size_units, entry_price_units, liq_price_units, margin_locked_units, realized_pnl_units, status, opened_at, updated_at)
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::bigint[], $14::bigint[])
         ON CONFLICT (id) DO UPDATE SET
           leverage = EXCLUDED.leverage,
           size_units = EXCLUDED.size_units,
           entry_price_units = EXCLUDED.entry_price_units,
           liq_price_units = EXCLUDED.liq_price_units,
           margin_locked_units = EXCLUDED.margin_locked_units,
           realized_pnl_units = EXCLUDED.realized_pnl_units,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at
         WHERE futures_positions.updated_at <= EXCLUDED.updated_at`,
        [
          fp.map(x => x.id),
          fp.map(x => x.userId),
          fp.map(x => x.pairId),
          fp.map(x => x.side),
          fp.map(x => x.marginMode),
          fp.map(x => Number(x.leverage)),
          fp.map(x => String(x.sizeUnits)),
          fp.map(x => String(x.entryPriceUnits)),
          fp.map(x => String(x.liqPriceUnits)),
          fp.map(x => String(x.marginLockedUnits)),
          fp.map(x => String(x.realizedPnlUnits || '0')),
          fp.map(x => x.status),
          fp.map(x => Number(x.openedAt || Date.now())),
          fp.map(x => Number(x.updatedAt || Date.now())),
        ]
      ).catch(() => {});
    }
  }

  public async shutdown(): Promise<void> {
    this.isShuttingDown = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushBatchQueue();
    await Promise.allSettled(Array.from(this.snapshotLocks.values()));
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {}
      this.pool = null;
      this.ready = false;
    }
  }
}

export const postgresStore = new PostgresStoreManager();
