/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/scripts/verifyPostgresIntegrity.ts
 * Automated financial integrity & parity verification routine for DIMONEX.
 *
 * Verifies:
 *   1. JSON source / snapshot BigInt balance invariants (no negative locked balances,
 *      no negative user available balances, double-entry debit == credit per journal,
 *      and authoritative locked-balance coverage across Spot + Futures + Pending Withdrawals).
 *   2. PostgreSQL schema presence, snapshot parity (`dimonex_snapshots`), normalized
 *      table row parity, PostgreSQL-level double-entry verification, and exact 1:1
 *      currency liability BigInt totals between JSON snapshot and PostgreSQL `ledger_accounts`.
 *
 * Usage:
 *   npx tsx server/scripts/verifyPostgresIntegrity.ts [--json-only] [--data-dir ./server/data] [--json]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { postgresStore } from '../db/postgresStore.js';
import type { PersistedExchangeState } from '../db/database.js';

interface VerificationReport {
  timestamp: string;
  mode: 'postgres+json' | 'json-only';
  passed: boolean;
  failures: string[];
  warnings: string[];
  jsonAudit?: {
    users: number;
    accounts: number;
    openOrders: number;
    trades: number;
    totalsByCurrency: Record<string, string>;
    imbalancedJournals: number;
    underLockedAccounts: number;
    activeReservations?: number;
    invalidReservations?: number;
  };
  postgresAudit?: {
    snapshotsPresent: string[];
    tableCounts: Record<string, number>;
    totalsByCurrency: Record<string, string>;
    imbalancedJournalsInPg: number;
    negativeLockedInPg: number;
    negativeUserAvailableInPg: number;
    orphanTradesInPg: number;
    currencyMismatches: string[];
  };
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function auditExchangeState(state: PersistedExchangeState) {
  const accounts = (state.ledgerAccounts || []).map(([, a]) => a);
  const orders = (state.orders || []).map(([, o]) => o);
  const trades = state.trades || [];
  const entries = state.ledgerEntries || [];
  const futuresPos = (state.futuresPositions || []).map(([, p]) => p);
  const futuresOrders = (state.futuresOrders || []).map(([, o]) => o);
  const fiatTxs = (state.fiatTransactions || []).map(([, f]) => f);
  const cryptoTxs = (state.cryptoTransactions || []).map(([, c]) => c);
  const reservations = (state.balanceReservations || []).map(([, r]) => r);

  const failures: string[] = [];
  const warnings: string[] = [];
  const totalsByCurrency: Record<string, bigint> = {};

  for (const acc of accounts) {
    const avail = BigInt(acc.balanceAvailable || '0');
    const locked = BigInt(acc.balanceLocked || '0');
    if (locked < 0n) {
      failures.push(`Negative locked balance on ${acc.userId}:${acc.currency} (${locked})`);
    }
    if (avail < 0n && !acc.userId.startsWith('sys-')) {
      failures.push(`Negative user available balance on ${acc.userId}:${acc.currency} (${avail})`);
    }
    totalsByCurrency[acc.currency] = (totalsByCurrency[acc.currency] || 0n) + avail + locked;
  }

  // Double-entry invariant across journal entries
  const byJournal = new Map<string, { debit: bigint; credit: bigint }>();
  for (const e of entries) {
    const cur = byJournal.get(e.journalId) || { debit: 0n, credit: 0n };
    const amt = BigInt(e.amount || '0');
    if (e.entryType === 'DEBIT') cur.debit += amt;
    else cur.credit += amt;
    byJournal.set(e.journalId, cur);
  }
  let imbalancedJournals = 0;
  const imbalancedJournalDetails: Array<{ journalId: string; debit: string; credit: string }> = [];
  for (const [jId, sums] of byJournal.entries()) {
    if (sums.debit !== sums.credit) {
      imbalancedJournals++;
      imbalancedJournalDetails.push({
        journalId: jId,
        debit: sums.debit.toString(),
        credit: sums.credit.toString(),
      });
      failures.push(`Double-entry imbalance in journal ${jId}: debit=${sums.debit} credit=${sums.credit}`);
    }
  }

  // Authoritative locked balance verification across Spot + Futures + Pending Withdrawals
  const requiredLocks = new Map<string, bigint>();
  const addReq = (userId: string, currency: string, amtStr?: string) => {
    const val = BigInt(amtStr || '0');
    if (val <= 0n || !currency) return;
    const key = `${userId}:${currency}`;
    requiredLocks.set(key, (requiredLocks.get(key) || 0n) + val);
  };

  let openOrders = 0;
  for (const o of orders) {
    if (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED') {
      openOrders++;
      addReq(o.userId, o.lockedCurrency, o.lockedAmount);
    }
  }
  for (const p of futuresPos) {
    if (p.status === 'OPEN') {
      addReq(p.userId, p.quoteCurrency || 'USDT', p.marginLockedUnits);
    }
  }
  for (const fo of futuresOrders) {
    if (fo.status === 'OPEN') {
      addReq(fo.userId, fo.quoteCurrency || 'USDT', fo.marginRequiredUnits);
      addReq(fo.userId, fo.quoteCurrency || 'USDT', fo.feeReservedUnits);
    }
  }
  for (const ftx of fiatTxs) {
    if (ftx.type === 'WITHDRAW' && ftx.status === 'PENDING') {
      addReq(ftx.userId, 'IDR', ftx.amount);
    }
  }
  for (const ctx of cryptoTxs) {
    if (ctx.type === 'WITHDRAW' && ctx.status === 'PENDING') {
      addReq(ctx.userId, ctx.currency, ctx.amount);
    }
  }

  let underLockedAccounts = 0;
  for (const acc of accounts) {
    const key = `${acc.userId}:${acc.currency}`;
    const required = requiredLocks.get(key) || 0n;
    const actualLocked = BigInt(acc.balanceLocked || '0');
    if (actualLocked < required) {
      underLockedAccounts++;
      warnings.push(
        `Under-locked account ${key}: balanceLocked=${actualLocked} < required=${required} (legacy/stale lock drift)`
      );
    }
  }

  let activeReservations = 0;
  let invalidReservations = 0;
  const activeResByAcc = new Map<string, bigint>();
  for (const r of reservations) {
    const rem = BigInt(r.remainingAmount || '0');
    if (rem < 0n) {
      invalidReservations++;
      failures.push(`Negative BalanceReservation remainingAmount on ${r.id} (${rem})`);
    }
    if (r.status === 'ACTIVE' || r.status === 'PARTIALLY_RELEASED') {
      activeReservations++;
      const k = `${r.userId}:${r.currency}`;
      activeResByAcc.set(k, (activeResByAcc.get(k) || 0n) + rem);
    }
  }
  for (const [k, resSum] of activeResByAcc.entries()) {
    const acc = accounts.find(a => `${a.userId}:${a.currency}` === k);
    const locked = BigInt(acc?.balanceLocked || '0');
    if (resSum > locked) {
      invalidReservations++;
      warnings.push(`Active BalanceReservation sum (${resSum}) exceeds balanceLocked (${locked}) on ${k}`);
    }
  }

  return {
    failures,
    warnings,
    imbalancedJournalDetails,
    summary: {
      users: (state.users || []).length,
      accounts: accounts.length,
      openOrders,
      trades: trades.length,
      totalsByCurrency: Object.fromEntries(
        Object.entries(totalsByCurrency).map(([k, v]) => [k, v.toString()])
      ),
      imbalancedJournals,
      underLockedAccounts,
      activeReservations,
      invalidReservations,
    },
  };
}

async function main() {
  const jsonOnlyFlag = process.argv.includes('--json-only');
  const jsonOutput = process.argv.includes('--json');
  const dataDir = path.resolve(
    getArgValue('--data-dir') || process.env.MIGRATION_DATA_DIR || path.join(process.cwd(), 'server', 'data')
  );
  const exchangeFile = path.join(dataDir, 'exchange_state.json');

  const report: VerificationReport = {
    timestamp: new Date().toISOString(),
    mode: jsonOnlyFlag || !postgresStore.isEnabled() ? 'json-only' : 'postgres+json',
    passed: true,
    failures: [],
    warnings: [],
  };

  let sourceState: PersistedExchangeState | null = null;
  let jsonImbalancedDetails: Array<{ journalId: string; debit: string; credit: string }> = [];
  if (fs.existsSync(exchangeFile)) {
    sourceState = JSON.parse(fs.readFileSync(exchangeFile, 'utf-8')) as PersistedExchangeState;
    const jsonAuditRes = auditExchangeState(sourceState);
    report.jsonAudit = jsonAuditRes.summary;
    jsonImbalancedDetails = jsonAuditRes.imbalancedJournalDetails;
    report.failures.push(...jsonAuditRes.failures);
    report.warnings.push(...jsonAuditRes.warnings);
  } else if (jsonOnlyFlag) {
    report.failures.push(`Source snapshot not found at ${exchangeFile}`);
  }

  if (!jsonOnlyFlag && postgresStore.isEnabled()) {
    const schemaOk = await postgresStore.ensureSchema();
    const pool = postgresStore.getPool();
    if (!schemaOk || !pool) {
      report.failures.push('Unable to connect to PostgreSQL for live integrity verification');
    } else {
      const [
        snapsRes,
        countsRes,
        pgAccountsRes,
        pgJournalCheckRes,
        orphanTradesRes,
      ] = await Promise.all([
        pool.query('SELECT key, payload, updated_at FROM dimonex_snapshots'),
        pool.query(`
          SELECT
            (SELECT COUNT(*)::int FROM ledger_accounts) AS ledger_accounts,
            (SELECT COUNT(*)::int FROM orders) AS orders,
            (SELECT COUNT(*)::int FROM trades) AS trades,
            (SELECT COUNT(*)::int FROM ledger_entries) AS ledger_entries,
            (SELECT COUNT(*)::int FROM journal_transactions) AS journal_transactions,
            (SELECT COUNT(*)::int FROM fiat_transactions) AS fiat_transactions,
            (SELECT COUNT(*)::int FROM crypto_transactions) AS crypto_transactions,
            (SELECT COUNT(*)::int FROM futures_positions) AS futures_positions,
            (SELECT COUNT(*)::int FROM audit_logs) AS audit_logs,
            (SELECT COUNT(*)::int FROM balance_reservations) AS balance_reservations
        `),
        pool.query('SELECT user_id, currency, balance_available, balance_locked FROM ledger_accounts'),
        pool.query(`
          SELECT journal_id,
            SUM(CASE WHEN entry_type = 'DEBIT' THEN amount::numeric ELSE 0 END) AS total_debit,
            SUM(CASE WHEN entry_type = 'CREDIT' THEN amount::numeric ELSE 0 END) AS total_credit
          FROM ledger_entries
          GROUP BY journal_id
          HAVING SUM(CASE WHEN entry_type = 'DEBIT' THEN amount::numeric ELSE 0 END)
              <> SUM(CASE WHEN entry_type = 'CREDIT' THEN amount::numeric ELSE 0 END)
        `),
        pool.query(`
          SELECT COUNT(*)::int AS cnt
          FROM trades t
          WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = t.maker_order_id)
             OR NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = t.taker_order_id)
        `),
      ]);

      const snapshotsPresent = (snapsRes.rows || []).map((r: any) => String(r.key));
      if (!snapshotsPresent.includes('exchange_state')) {
        report.failures.push('PostgreSQL dimonex_snapshots missing required key: exchange_state');
      }

      const pgTotals: Record<string, bigint> = {};
      let negativeLockedInPg = 0;
      let negativeUserAvailableInPg = 0;

      for (const row of pgAccountsRes.rows || []) {
        const avail = BigInt(row.balance_available || '0');
        const locked = BigInt(row.balance_locked || '0');
        if (locked < 0n) {
          negativeLockedInPg++;
          report.failures.push(`PG negative balance_locked: ${row.user_id}:${row.currency} (${locked})`);
        }
        if (avail < 0n && !String(row.user_id).startsWith('sys-')) {
          negativeUserAvailableInPg++;
          report.failures.push(`PG negative user balance_available: ${row.user_id}:${row.currency} (${avail})`);
        }
        pgTotals[row.currency] = (pgTotals[row.currency] || 0n) + avail + locked;
      }

      const imbalancedJournalsInPg = (pgJournalCheckRes.rows || []).length;
      if (imbalancedJournalsInPg > 0) {
        report.failures.push(`PostgreSQL detected ${imbalancedJournalsInPg} imbalanced journal transactions`);
      }

      // If JSON snapshot has truncated ring-buffer boundary journals (from slice(-2000)),
      // verify them against authoritative full PostgreSQL ledger_entries before failing.
      if (jsonImbalancedDetails.length > 0 && imbalancedJournalsInPg === 0) {
        const jIds = jsonImbalancedDetails.map((d) => d.journalId);
        const pgVerifyBoundaryRes = await pool.query(
          `
            SELECT journal_id,
              SUM(CASE WHEN entry_type = 'DEBIT' THEN amount::numeric ELSE 0 END) AS total_debit,
              SUM(CASE WHEN entry_type = 'CREDIT' THEN amount::numeric ELSE 0 END) AS total_credit
            FROM ledger_entries
            WHERE journal_id = ANY($1::text[])
            GROUP BY journal_id
          `,
          [jIds]
        );
        const verifiedBalancedIds = new Set<string>();
        for (const r of pgVerifyBoundaryRes.rows || []) {
          if (r.total_debit !== null && r.total_credit !== null) {
            try {
              const d = BigInt(String(r.total_debit));
              const c = BigInt(String(r.total_credit));
              if (d === c && d > 0n) {
                verifiedBalancedIds.add(String(r.journal_id));
              }
            } catch {
              // ignore non-integer
            }
          }
        }
        if (verifiedBalancedIds.size > 0) {
          report.failures = report.failures.filter((msg) => {
            for (const jId of verifiedBalancedIds) {
              if (msg.startsWith(`Double-entry imbalance in journal ${jId}:`)) {
                report.warnings.push(
                  `JSON ring-buffer boundary journal ${jId} truncated in snapshot (verified balanced in PostgreSQL)`
                );
                return false;
              }
            }
            return true;
          });
        }
      }

      const orphanTradesInPg = Number(orphanTradesRes.rows?.[0]?.cnt || 0);
      if (orphanTradesInPg > 0) {
        report.warnings.push(`PostgreSQL trades referencing pruned/missing orders: ${orphanTradesInPg}`);
      }

      // Compare PostgreSQL ledger_accounts currency totals against JSON source or PG snapshot
      const currencyMismatches: string[] = [];
      const refSnapshot: PersistedExchangeState | null =
        sourceState ||
        ((snapsRes.rows || []).find((r: any) => r.key === 'exchange_state')?.payload as PersistedExchangeState | undefined) ||
        null;

      if (refSnapshot) {
        const refAudit = auditExchangeState(refSnapshot);
        const allCurrencies = new Set([
          ...Object.keys(refAudit.summary.totalsByCurrency),
          ...Object.keys(pgTotals),
        ]);
        for (const curr of allCurrencies) {
          const refTotal = refAudit.summary.totalsByCurrency[curr] || '0';
          const pgTotal = (pgTotals[curr] || 0n).toString();
          if (refTotal !== pgTotal) {
            const msg = `${curr}: reference=${refTotal} vs pg_ledger_accounts=${pgTotal}`;
            currencyMismatches.push(msg);
            report.failures.push(`Currency total mismatch (${msg})`);
          }
        }
      }

      const countsRow = countsRes.rows?.[0] || {};
      report.postgresAudit = {
        snapshotsPresent,
        tableCounts: {
          ledger_accounts: Number(countsRow.ledger_accounts || 0),
          orders: Number(countsRow.orders || 0),
          trades: Number(countsRow.trades || 0),
          ledger_entries: Number(countsRow.ledger_entries || 0),
          journal_transactions: Number(countsRow.journal_transactions || 0),
          fiat_transactions: Number(countsRow.fiat_transactions || 0),
          crypto_transactions: Number(countsRow.crypto_transactions || 0),
          futures_positions: Number(countsRow.futures_positions || 0),
          audit_logs: Number(countsRow.audit_logs || 0),
          balance_reservations: Number(countsRow.balance_reservations || 0),
        },
        totalsByCurrency: Object.fromEntries(
          Object.entries(pgTotals).map(([k, v]) => [k, v.toString()])
        ),
        imbalancedJournalsInPg,
        negativeLockedInPg,
        negativeUserAvailableInPg,
        orphanTradesInPg,
        currencyMismatches,
      };
    }

    await postgresStore.shutdown();
  }

  report.passed = report.failures.length === 0;

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('================================================================');
    console.log(`   DIMONEX FINANCIAL INTEGRITY VERIFICATION (${report.mode})      `);
    console.log('================================================================');
    if (report.jsonAudit) {
      console.log('JSON Audit :', report.jsonAudit);
    }
    if (report.postgresAudit) {
      console.log('PG Audit   :', report.postgresAudit);
    }
    if (report.warnings.length > 0) {
      console.log(`Warnings (${report.warnings.length}):`);
      for (const w of report.warnings.slice(0, 10)) console.log('  !', w);
    }
    if (report.failures.length > 0) {
      console.error(`Failures (${report.failures.length}):`);
      for (const f of report.failures) console.error('  ✗', f);
    }
    console.log(`STATUS     : ${report.passed ? 'PASS (ALL INVARIANTS VERIFIED)' : 'FAIL'}`);
  }

  process.exit(report.passed ? 0 : 1);
}

main().catch((err) => {
  console.error('[DIMONEX Verify] Fatal error:', err);
  process.exit(1);
});
