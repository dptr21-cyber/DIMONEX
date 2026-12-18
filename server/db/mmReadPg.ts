/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/db/mmReadPg.ts
 * Lightweight read-only PostgreSQL pool strictly for dimonex-mm-api.
 * Never mutates financial tables or instantiates ExchangeDatabase.
 */

import { Pool } from 'pg';

class MmReadPgClient {
  private pool: Pool | null = null;
  private enabled = false;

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
    const baseOpts = {
      max: Math.max(2, parseInt(process.env.MM_POSTGRES_POOL_MAX || '10', 10) || 10),
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      query_timeout: 15_000,
      keepAlive: true,
      allowExitOnIdle: true,
      ssl: process.env.POSTGRES_SSL === 'true' ? { rejectUnauthorized: false } : false,
    };

    try {
      this.pool = host
        ? new Pool({
            host,
            port: parseInt(process.env.POSTGRES_PORT || '5432', 10) || 5432,
            database: process.env.POSTGRES_DB || 'dimonex',
            user: process.env.POSTGRES_USER || 'dimonex',
            password: process.env.POSTGRES_PASSWORD || '',
            ...baseOpts,
          })
        : new Pool({
            connectionString: databaseUrl,
            ...baseOpts,
          });
      this.pool.on('error', (err) => {
        console.warn('[DIMONEX MM PG] Read pool error:', err.message);
      });
    } catch {
      this.pool = null;
      this.enabled = false;
    }
  }

  public isConfigured(): boolean {
    return this.enabled && Boolean(this.pool);
  }

  public async pingHealth(timeoutMs = 1500): Promise<{
    configured: boolean;
    ok: boolean;
    mode: string;
    latencyMs: number | null;
    error?: string;
  }> {
    if (!this.enabled || !this.pool) {
      return {
        configured: false,
        ok: true,
        mode: 'core-bridge-fallback',
        latencyMs: null,
      };
    }
    const startNs = performance.now();
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MM PG SELECT 1 timeout after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      return { configured: true, ok: true, mode: 'postgresql-read-pool', latencyMs };
    } catch (err: any) {
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      return {
        configured: true,
        ok: false,
        mode: 'postgresql-read-degraded',
        latencyMs,
        error: err?.message || 'MM PG ping failed',
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public async queryOrdersByIdsOrBotPrefix(orderIds: string[], limit = 200): Promise<any[] | null> {
    if (!this.pool) return null;
    try {
      const safeLimit = Math.min(1000, Math.max(1, limit));
      const res = orderIds.length > 0
        ? await this.pool.query(
            `SELECT id, user_id AS "userId", pair_id AS "pairId", side, order_type AS "orderType",
                    time_in_force AS "timeInForce", price, quantity, filled_quantity AS "filledQuantity",
                    status, locked_amount AS "lockedAmount", locked_currency AS "lockedCurrency",
                    client_order_id AS "clientOrderId", created_at AS "createdAt", updated_at AS "updatedAt"
             FROM orders
             WHERE id = ANY($1::text[]) OR client_order_id LIKE 'bot-%'
             ORDER BY created_at DESC
             LIMIT $2`,
            [orderIds.slice(0, 5000), safeLimit]
          )
        : await this.pool.query(
            `SELECT id, user_id AS "userId", pair_id AS "pairId", side, order_type AS "orderType",
                    time_in_force AS "timeInForce", price, quantity, filled_quantity AS "filledQuantity",
                    status, locked_amount AS "lockedAmount", locked_currency AS "lockedCurrency",
                    client_order_id AS "clientOrderId", created_at AS "createdAt", updated_at AS "updatedAt"
             FROM orders
             WHERE client_order_id LIKE 'bot-%'
             ORDER BY created_at DESC
             LIMIT $1`,
            [safeLimit]
          );
      return res.rows.map(r => ({
        ...r,
        createdAt: Number(r.createdAt),
        updatedAt: Number(r.updatedAt),
      }));
    } catch {
      return null;
    }
  }

  public async queryTradesByOrderIds(orderIds: string[], pairId?: string, limit = 100): Promise<any[] | null> {
    if (!this.pool || orderIds.length === 0) return null;
    try {
      const safeLimit = Math.min(1000, Math.max(1, limit));
      const idsSlice = orderIds.slice(0, 5000);
      const res = pairId
        ? await this.pool.query(
            `SELECT id, pair_id AS "pairId", maker_order_id AS "makerOrderId", taker_order_id AS "takerOrderId",
                    maker_user_id AS "makerUserId", taker_user_id AS "takerUserId", price, quantity,
                    quote_volume AS "quoteVolume", maker_fee AS "makerFee", taker_fee AS "takerFee",
                    taker_side AS "takerSide", created_at AS "createdAt"
             FROM trades
             WHERE pair_id = $2 AND (maker_order_id = ANY($1::text[]) OR taker_order_id = ANY($1::text[]))
             ORDER BY created_at DESC
             LIMIT $3`,
            [idsSlice, pairId, safeLimit]
          )
        : await this.pool.query(
            `SELECT id, pair_id AS "pairId", maker_order_id AS "makerOrderId", taker_order_id AS "takerOrderId",
                    maker_user_id AS "makerUserId", taker_user_id AS "takerUserId", price, quantity,
                    quote_volume AS "quoteVolume", maker_fee AS "makerFee", taker_fee AS "takerFee",
                    taker_side AS "takerSide", created_at AS "createdAt"
             FROM trades
             WHERE maker_order_id = ANY($1::text[]) OR taker_order_id = ANY($1::text[])
             ORDER BY created_at DESC
             LIMIT $2`,
            [idsSlice, safeLimit]
          );
      return res.rows.map(r => ({ ...r, createdAt: Number(r.createdAt) }));
    } catch {
      return null;
    }
  }

  public async queryUserLedgerAccounts(userId: string): Promise<any[] | null> {
    if (!this.pool) return null;
    try {
      const res = await this.pool.query(
        `SELECT id, user_id AS "userId", currency, balance_available AS "balanceAvailable",
                balance_locked AS "balanceLocked", version, updated_at AS "updatedAt"
         FROM ledger_accounts
         WHERE user_id = $1`,
        [userId]
      );
      return res.rows.map(r => ({
        ...r,
        version: Number(r.version),
        updatedAt: Number(r.updatedAt),
      }));
    } catch {
      return null;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {}
      this.pool = null;
    }
  }
}

export const mmReadPg = new MmReadPgClient();
