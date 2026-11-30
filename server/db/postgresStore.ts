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
import type { Order, Trade, LedgerAccount, LedgerEntry } from './types.js';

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
  private snapshotLocks: Map<string, Promise<boolean>> = new Map();

  private pendingOrders: Map<string, Order> = new Map();
  private pendingTrades: Map<string, Trade> = new Map();
  private pendingAccounts: Map<string, LedgerAccount> = new Map();
  private pendingLedgerEntries: Map<string, LedgerEntry> = new Map();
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

    try {
      if (host) {
        this.pool = new Pool({
          host,
          port: parseInt(process.env.POSTGRES_PORT || '5432', 10) || 5432,
          database: process.env.POSTGRES_DB || 'dimonex',
          user: process.env.POSTGRES_USER || 'dimonex',
          password: process.env.POSTGRES_PASSWORD || '',
          max: maxPool,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
          ssl: process.env.POSTGRES_SSL === 'true' ? { rejectUnauthorized: false } : false,
        });
      } else {
        this.pool = new Pool({
          connectionString: databaseUrl,
          max: maxPool,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
          ssl: process.env.POSTGRES_SSL === 'true' ? { rejectUnauthorized: false } : false,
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

  public getHealthSummary() {
    return {
      mode: this.ready ? 'postgresql' : this.enabled ? 'postgresql-connecting' : 'json-snapshot-fallback',
      configured: this.enabled,
      ready: this.ready,
      pendingBatchQueue: {
        orders: this.pendingOrders.size,
        trades: this.pendingTrades.size,
        accounts: this.pendingAccounts.size,
        ledgerEntries: this.pendingLedgerEntries.size,
      },
      totalBatchesCommitted: this.totalBatchesCommitted,
      totalRowsPersisted: this.totalRowsPersisted,
    };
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

  private triggerFlushIfHighWatermark() {
    const totalPending =
      this.pendingOrders.size +
      this.pendingTrades.size +
      this.pendingAccounts.size +
      this.pendingLedgerEntries.size;
    if (totalPending >= 200 && !this.isFlushingBatch) {
      void this.flushBatchQueue();
    }
  }

  public async flushBatchQueue(): Promise<void> {
    if (!this.pool || !this.ready || this.isFlushingBatch) return;
    if (
      this.pendingOrders.size === 0 &&
      this.pendingTrades.size === 0 &&
      this.pendingAccounts.size === 0 &&
      this.pendingLedgerEntries.size === 0
    ) {
      return;
    }

    this.isFlushingBatch = true;
    const ordersBatch = Array.from(this.pendingOrders.values());
    const tradesBatch = Array.from(this.pendingTrades.values());
    const accountsBatch = Array.from(this.pendingAccounts.values());
    const entriesBatch = Array.from(this.pendingLedgerEntries.values());

    this.pendingOrders.clear();
    this.pendingTrades.clear();
    this.pendingAccounts.clear();
    this.pendingLedgerEntries.clear();

    const client = await this.pool.connect().catch(() => null);
    if (!client) {
      // Restore batches on transient connect failure
      for (const o of ordersBatch) if (!this.pendingOrders.has(o.id)) this.pendingOrders.set(o.id, o);
      for (const t of tradesBatch) if (!this.pendingTrades.has(t.id)) this.pendingTrades.set(t.id, t);
      for (const a of accountsBatch) if (!this.pendingAccounts.has(a.id)) this.pendingAccounts.set(a.id, a);
      for (const e of entriesBatch) if (!this.pendingLedgerEntries.has(e.id)) this.pendingLedgerEntries.set(e.id, e);
      this.isFlushingBatch = false;
      return;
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
             version = GREATEST(ledger_accounts.version, EXCLUDED.version),
             updated_at = GREATEST(ledger_accounts.updated_at, EXCLUDED.updated_at)`,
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
             updated_at = GREATEST(orders.updated_at, EXCLUDED.updated_at)`,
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

      await client.query('COMMIT');
      this.totalBatchesCommitted += 1;
      this.totalRowsPersisted += accountsBatch.length + ordersBatch.length + tradesBatch.length + entriesBatch.length;
    } catch (err: any) {
      try { await client.query('ROLLBACK'); } catch {}
      this.lastError = err?.message || 'Batch commit error';
      console.error('[DIMONEX PostgreSQL] Batch commit gagal:', this.lastError);
    } finally {
      client.release();
      this.isFlushingBatch = false;
    }
  }

  public async saveSnapshot(key: string, jsonPayload: string, updatedAt = Date.now()): Promise<boolean> {
    if (!this.pool || !this.ready) return false;

    const prevLock = this.snapshotLocks.get(key) || Promise.resolve(true);
    const nextOp = prevLock.then(async () => {
      try {
        await this.pool!.query(
          `INSERT INTO dimonex_snapshots (key, payload, updated_at)
           VALUES ($1, $2::jsonb, $3)
           ON CONFLICT (key) DO UPDATE SET
             payload = EXCLUDED.payload,
             updated_at = EXCLUDED.updated_at`,
          [key, jsonPayload, updatedAt]
        );
        return true;
      } catch (err: any) {
        this.lastError = err?.message || 'Snapshot save failed';
        console.error(`[DIMONEX PostgreSQL] Gagal menyimpan snapshot ${key}:`, this.lastError);
        return false;
      }
    });

    this.snapshotLocks.set(key, nextOp);
    return nextOp;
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
  }> {
    if (!this.pool || !this.ready) {
      return { orders: [], trades: [], accounts: [] };
    }
    try {
      const [ordRes, trdRes, accRes] = await Promise.all([
        this.pool.query('SELECT * FROM orders WHERE updated_at > $1 ORDER BY updated_at ASC', [sinceMs]),
        this.pool.query('SELECT * FROM trades WHERE created_at > $1 ORDER BY created_at ASC', [sinceMs]),
        this.pool.query('SELECT * FROM ledger_accounts WHERE updated_at > $1 ORDER BY updated_at ASC', [sinceMs]),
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

      return { orders, trades, accounts };
    } catch {
      return { orders: [], trades: [], accounts: [] };
    }
  }

  public async seedInitialRows(params: {
    orders: Order[];
    trades: Trade[];
    accounts: LedgerAccount[];
  }): Promise<void> {
    if (!this.pool || !this.ready) return;
    for (const a of params.accounts) this.pendingAccounts.set(a.id, { ...a });
    for (const o of params.orders) this.pendingOrders.set(o.id, { ...o });
    for (const t of params.trades) this.pendingTrades.set(t.id, { ...t });
    await this.flushBatchQueue();
  }

  public async shutdown(): Promise<void> {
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
