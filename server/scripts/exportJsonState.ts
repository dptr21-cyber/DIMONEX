/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/scripts/exportJsonState.ts
 * Verifies, exports, and checksums DIMONEX JSON state files into a timestamped
 * immutable backup + normalized NDJSON bundle prior to PostgreSQL migration.
 *
 * Usage:
 *   npx tsx server/scripts/exportJsonState.ts [--data-dir ./server/data] [--out ./server/data/exports/latest] [--json]
 */

import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { PersistedExchangeState } from '../db/database.js';

interface ExportManifest {
  exportedAtIso: string;
  exportedAtMs: number;
  sourceDataDir: string;
  exportDir: string;
  counts: {
    users: number;
    ledgerAccounts: number;
    ordersTotal: number;
    ordersOpen: number;
    trades: number;
    ledgerEntries: number;
    journalTransactions: number;
    fiatTransactions: number;
    cryptoTransactions: number;
    futuresPositions: number;
    botInstances: number;
    auditLogs: number;
  };
  totalsByCurrency: Record<string, string>;
  integrityChecks: {
    negativeLockedAccounts: number;
    negativeUserAvailableAccounts: number;
    imbalancedJournals: number;
  };
  files: Array<{
    file: string;
    bytes: number;
    sha256: string;
  }>;
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeCheckedFile(
  exportDir: string,
  fileName: string,
  content: string
): { file: string; bytes: number; sha256: string } {
  const target = path.join(exportDir, fileName);
  const buf = Buffer.from(content, 'utf-8');
  fs.writeFileSync(target, buf);
  return {
    file: fileName,
    bytes: buf.length,
    sha256: sha256Buffer(buf),
  };
}

function toNdjson(rows: unknown[]): string {
  if (rows.length === 0) return '';
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

async function main() {
  const jsonOutput = process.argv.includes('--json');
  const dataDir = path.resolve(
    getArgValue('--data-dir') || process.env.MIGRATION_DATA_DIR || path.join(process.cwd(), 'server', 'data')
  );

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const exportDir = path.resolve(
    getArgValue('--out') || path.join(dataDir, 'exports', `dimonex-export-${stamp}`)
  );

  const exchangeFile = path.join(dataDir, 'exchange_state.json');
  if (!fs.existsSync(exchangeFile)) {
    console.error(`[DIMONEX Export] Source snapshot not found: ${exchangeFile}`);
    process.exit(1);
  }

  const rawExchange = fs.readFileSync(exchangeFile, 'utf-8');
  const parsed: PersistedExchangeState = JSON.parse(rawExchange);

  const accounts = (parsed.ledgerAccounts || []).map(([, acc]) => acc);
  const orders = (parsed.orders || []).map(([, ord]) => ord);
  const trades = parsed.trades || [];
  const ledgerEntries = parsed.ledgerEntries || [];
  const journals = (parsed.journalTransactions || []).map(([, j]) => j);
  const fiatTxs = (parsed.fiatTransactions || []).map(([, f]) => f);
  const cryptoTxs = (parsed.cryptoTransactions || []).map(([, c]) => c);
  const futuresPos = (parsed.futuresPositions || []).map(([, p]) => p);
  const auditLogs = parsed.auditLogs || [];
  const bots = (parsed.botInstances || []).map(([, b]) => b);

  const totalsByCurrency: Record<string, bigint> = {};
  let negativeLockedAccounts = 0;
  let negativeUserAvailableAccounts = 0;

  for (const acc of accounts) {
    const avail = BigInt(acc.balanceAvailable || '0');
    const locked = BigInt(acc.balanceLocked || '0');
    if (locked < 0n) negativeLockedAccounts++;
    if (
      avail < 0n &&
      !acc.userId.startsWith('sys-')
    ) {
      negativeUserAvailableAccounts++;
    }
    totalsByCurrency[acc.currency] = (totalsByCurrency[acc.currency] || 0n) + avail + locked;
  }

  // Verify double-entry sums for every journal that has complete entries in the snapshot
  const journalSums = new Map<string, { debit: bigint; credit: bigint }>();
  for (const entry of ledgerEntries) {
    const cur = journalSums.get(entry.journalId) || { debit: 0n, credit: 0n };
    const amt = BigInt(entry.amount || '0');
    if (entry.entryType === 'DEBIT') cur.debit += amt;
    else cur.credit += amt;
    journalSums.set(entry.journalId, cur);
  }
  let imbalancedJournals = 0;
  for (const [, sums] of journalSums.entries()) {
    if (sums.debit !== sums.credit) {
      imbalancedJournals++;
    }
  }

  if (negativeLockedAccounts > 0 || negativeUserAvailableAccounts > 0 || imbalancedJournals > 0) {
    console.error('[DIMONEX Export] Pre-export integrity check failed:', {
      negativeLockedAccounts,
      negativeUserAvailableAccounts,
      imbalancedJournals,
    });
    process.exit(1);
  }

  fs.mkdirSync(exportDir, { recursive: true });

  const exportedFiles: Array<{ file: string; bytes: number; sha256: string }> = [];
  exportedFiles.push(writeCheckedFile(exportDir, 'exchange_state.json', rawExchange));

  for (const optionalFile of ['klines_state.json', 'bots_state.json', 'bot_state.json']) {
    const src = path.join(dataDir, optionalFile);
    if (fs.existsSync(src)) {
      const raw = fs.readFileSync(src, 'utf-8');
      JSON.parse(raw); // Ensure valid JSON before exporting
      exportedFiles.push(writeCheckedFile(exportDir, optionalFile, raw));
    }
  }

  // Normalized NDJSON files for PostgreSQL audit / COPY ingestion
  exportedFiles.push(writeCheckedFile(exportDir, 'ledger_accounts.ndjson', toNdjson(accounts)));
  exportedFiles.push(writeCheckedFile(exportDir, 'orders.ndjson', toNdjson(orders)));
  exportedFiles.push(writeCheckedFile(exportDir, 'trades.ndjson', toNdjson(trades)));
  exportedFiles.push(writeCheckedFile(exportDir, 'ledger_entries.ndjson', toNdjson(ledgerEntries)));
  exportedFiles.push(writeCheckedFile(exportDir, 'journal_transactions.ndjson', toNdjson(journals)));
  exportedFiles.push(writeCheckedFile(exportDir, 'fiat_transactions.ndjson', toNdjson(fiatTxs)));
  exportedFiles.push(writeCheckedFile(exportDir, 'crypto_transactions.ndjson', toNdjson(cryptoTxs)));
  exportedFiles.push(writeCheckedFile(exportDir, 'futures_positions.ndjson', toNdjson(futuresPos)));
  exportedFiles.push(writeCheckedFile(exportDir, 'audit_logs.ndjson', toNdjson(auditLogs)));

  const openOrders = orders.filter((o) => o.status === 'NEW' || o.status === 'PARTIALLY_FILLED').length;
  const manifest: ExportManifest = {
    exportedAtIso: new Date().toISOString(),
    exportedAtMs: Date.now(),
    sourceDataDir: dataDir,
    exportDir,
    counts: {
      users: (parsed.users || []).length,
      ledgerAccounts: accounts.length,
      ordersTotal: orders.length,
      ordersOpen: openOrders,
      trades: trades.length,
      ledgerEntries: ledgerEntries.length,
      journalTransactions: journals.length,
      fiatTransactions: fiatTxs.length,
      cryptoTransactions: cryptoTxs.length,
      futuresPositions: futuresPos.length,
      botInstances: bots.length,
      auditLogs: auditLogs.length,
    },
    totalsByCurrency: Object.fromEntries(
      Object.entries(totalsByCurrency).map(([curr, amt]) => [curr, amt.toString()])
    ),
    integrityChecks: {
      negativeLockedAccounts,
      negativeUserAvailableAccounts,
      imbalancedJournals,
    },
    files: exportedFiles,
  };

  writeCheckedFile(exportDir, 'manifest.json', JSON.stringify(manifest, null, 2));

  if (jsonOutput) {
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    console.log('================================================================');
    console.log('   DIMONEX JSON STATE EXPORT & CHECKSUM MANIFEST COMPLETE       ');
    console.log('================================================================');
    console.log(`Source Dir : ${dataDir}`);
    console.log(`Export Dir : ${exportDir}`);
    console.log('Counts     :', manifest.counts);
    console.log('Totals     :', manifest.totalsByCurrency);
    console.log(`Files      : ${exportedFiles.length} verified files + manifest.json`);
  }
}

main().catch((err) => {
  console.error('[DIMONEX Export] Fatal error:', err);
  process.exit(1);
});
