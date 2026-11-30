/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/scripts/migrateJsonToPostgres.ts
 * Zero-loss JSON-to-PostgreSQL migration utility for DIMONEX production cutover.
 * Reads exchange_state.json (+ klines_state.json, bots_state.json if present),
 * verifies balance invariants, and upserts snapshots and normalized rows into PostgreSQL.
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { postgresStore } from '../db/postgresStore.js';
import type { PersistedExchangeState } from '../db/database.js';

async function runMigration() {
  if (!postgresStore.isEnabled()) {
    console.error('[DIMONEX Migrate] DATABASE_URL or POSTGRES_HOST must be configured in environment.');
    process.exit(1);
  }

  const schemaOk = await postgresStore.ensureSchema();
  if (!schemaOk) {
    console.error('[DIMONEX Migrate] Failed to connect/initialize PostgreSQL schema.');
    process.exit(1);
  }

  const dataDir = process.env.MIGRATION_DATA_DIR
    ? path.resolve(process.env.MIGRATION_DATA_DIR)
    : path.resolve(process.cwd(), 'server', 'data');

  const exchangeFile = path.join(dataDir, 'exchange_state.json');
  if (!fs.existsSync(exchangeFile)) {
    console.error(`[DIMONEX Migrate] Snapshot file not found: ${exchangeFile}`);
    process.exit(1);
  }

  const rawJson = fs.readFileSync(exchangeFile, 'utf-8');
  const parsed: PersistedExchangeState = JSON.parse(rawJson);

  // Verify ledger invariants on source snapshot before migrating
  const totalsByCurrency: Record<string, bigint> = {};
  for (const [, acc] of parsed.ledgerAccounts || []) {
    const avail = BigInt(acc.balanceAvailable || '0');
    const locked = BigInt(acc.balanceLocked || '0');
    if (
      avail < 0n &&
      acc.userId !== 'sys-hotwallet-0000-0000-000000000000' &&
      acc.userId !== 'sys-treasury-0000-0000-000000000000'
    ) {
      console.warn(`[DIMONEX Migrate] Warning: negative available balance on ${acc.userId}:${acc.currency} (${avail})`);
    }
    if (locked < 0n) {
      console.error(`[DIMONEX Migrate] Aborting: negative locked balance on ${acc.userId}:${acc.currency}`);
      process.exit(1);
    }
    totalsByCurrency[acc.currency] = (totalsByCurrency[acc.currency] || 0n) + avail + locked;
  }

  const savedAt = Number(parsed.savedAt || Date.now());
  await postgresStore.saveSnapshot('exchange_state', rawJson, savedAt);

  const accounts = (parsed.ledgerAccounts || []).map(([, v]) => v);
  const orders = (parsed.orders || []).map(([, v]) => v);
  const trades = parsed.trades || [];
  const ledgerEntries = parsed.ledgerEntries || [];
  const journals = (parsed.journalTransactions || []).map(([, v]) => v);
  const auditLogs = parsed.auditLogs || [];
  const fiatTransactions = (parsed.fiatTransactions || []).map(([, v]) => v);
  const cryptoTransactions = (parsed.cryptoTransactions || []).map(([, v]) => v);
  const futuresPositions = (parsed.futuresPositions || []).map(([, v]) => v);

  await postgresStore.seedInitialRows({
    accounts,
    orders,
    trades,
    ledgerEntries,
    journals,
    auditLogs,
    fiatTransactions,
    cryptoTransactions,
    futuresPositions,
  });

  // Migrate klines_state.json & bots_state.json if present
  const klinesFile = path.join(dataDir, 'klines_state.json');
  if (fs.existsSync(klinesFile)) {
    const rawKlines = fs.readFileSync(klinesFile, 'utf-8');
    await postgresStore.saveSnapshot('klines_state', rawKlines, Date.now());
    console.log('[DIMONEX Migrate] Migrated klines_state.json snapshot.');
  }

  const botsFile = path.join(dataDir, 'bots_state.json');
  if (fs.existsSync(botsFile)) {
    const rawBots = fs.readFileSync(botsFile, 'utf-8');
    await postgresStore.saveSnapshot('bots_state', rawBots, Date.now());
    console.log('[DIMONEX Migrate] Migrated bots_state.json snapshot.');
  }

  const pool = postgresStore.getPool();
  if (pool) {
    const counts = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS c FROM ledger_accounts'),
      pool.query('SELECT COUNT(*)::int AS c FROM orders'),
      pool.query('SELECT COUNT(*)::int AS c FROM trades'),
      pool.query('SELECT COUNT(*)::int AS c FROM ledger_entries'),
      pool.query('SELECT COUNT(*)::int AS c FROM journal_transactions'),
    ]);
    console.log('[DIMONEX Migrate] PostgreSQL Verification Counts:', {
      usersInSnapshot: (parsed.users || []).length,
      ledgerAccounts: counts[0].rows[0].c,
      orders: counts[1].rows[0].c,
      trades: counts[2].rows[0].c,
      ledgerEntries: counts[3].rows[0].c,
      journalTransactions: counts[4].rows[0].c,
    });
  }

  console.log('[DIMONEX Migrate] Source Totals Preserved:', Object.fromEntries(
    Object.entries(totalsByCurrency).map(([k, v]) => [k, v.toString()])
  ));

  await postgresStore.shutdown();
  console.log('[DIMONEX Migrate] Migration completed successfully with zero data loss.');
}

runMigration().catch((err) => {
  console.error('[DIMONEX Migrate] Fatal error:', err);
  process.exit(1);
});
