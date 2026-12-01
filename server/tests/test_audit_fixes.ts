/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/tests/test_audit_fixes.ts
 * Regression & Security PoC Verification Suite for DIMONEX Audit Fixes:
 *  1. PostgreSQL single-flight flushPromise drain, causal journal->entry ordering, & failed batch rollback preservation
 *  2. Tracked futuresPositions write-behind enqueue + delta recovery
 *  3. CoinMarketCapFeed / FxConversionService keyless fallback without hardcoded keys + clean shutdown
 *  4. Security PoCs:
 *     - HMAC token revocation on /logout -> 401 on /api/auth/me
 *     - 2FA secret rotation protection on /api/auth/2fa/generate when 2FA already active -> 403
 *     - Admin RBAC enforcement on /api/ledger/verify-invariants -> 401/403
 *     - Strict enum / integer validation on /api/trading/order & /api/futures/order -> 400
 *     - Withdrawal lock rollback & durable idempotency on /api/wallet/idr/withdraw & /crypto/withdraw
 *  5. FuturesEngine per-item fault isolation during evaluateMarkAndOrders()
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';

// Prevent server from auto-reading/mutating unexpected external traffic during unit test
process.env.CMC_API_KEY = '';

import { db } from '../db/database.js';
import { postgresStore } from '../db/postgresStore.js';
import { AuthService } from '../auth/AuthService.js';
import { authRouter } from '../routes/auth.js';
import { tradingRouter } from '../routes/trading.js';
import { futuresRouter } from '../routes/futures.js';
import { walletRouter } from '../routes/wallet.js';
import { observabilityRouter } from '../routes/observability.js';
import { botRouter, stopAllVolumeBots } from '../routes/bot.js';
import { futuresEngine } from '../services/FuturesEngine.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { PrecisionMath } from '../ledger/PrecisionMath.js';
import { CoinMarketCapFeed } from '../services/external/CoinMarketCapFeed.js';
import { fxConversionService } from '../services/external/FxConversionService.js';

let passed = 0;
let failed = 0;

async function runCase(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
    failed++;
  }
}

function generateTotp(secret: string): string {
  const BASE32_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (let i = 0; i < secret.length; i++) {
    const val = BASE32_CHARS.indexOf(secret.charAt(i).toUpperCase());
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  const key = Buffer.from(bytes);
  const step = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (binary % 1000000).toString().padStart(6, '0');
}

async function startTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/trading', tradingRouter);
  app.use('/api/futures', futuresRouter);
  app.use('/api/wallet', walletRouter);
  app.use('/api/bot', botRouter);
  app.use('/', observabilityRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

async function main() {
  console.log('\n============================================================');
  console.log('DIMONEX AUDIT FIXES & SECURITY POC VERIFICATION SUITE');
  console.log('============================================================\n');

  // -------------------------------------------------------------------------
  // 1. PostgreSQL Reliability & Integrity (Mocked PG Pool)
  // -------------------------------------------------------------------------
  await runCase('PG single-flight flushPromise drains concurrent callers in causal journal->entry order', async () => {
    const pgAny = postgresStore as any;
    const origPool = pgAny.pool;
    const origReady = pgAny.ready;

    const executedSql: string[] = [];
    let releaseFirstFlush!: () => void;
    let commitCount = 0;

    const mockPool = {
      connect: async () => ({
        query: async (sql: string) => {
          executedSql.push(sql.trim().split('\n')[0]);
          if (sql.includes('INSERT INTO journal_transactions') && commitCount === 0) {
            // Pause briefly on first batch while concurrent updates queue up
            await new Promise<void>((resolve) => {
              releaseFirstFlush = resolve;
            });
          }
          if (sql.trim() === 'COMMIT') commitCount++;
          return { rows: [] };
        },
        release: () => {},
      }),
    };

    try {
      pgAny.pool = mockPool;
      pgAny.ready = true;

      const jId = `j-test-${crypto.randomUUID()}`;
      postgresStore.enqueueJournalTransaction({
        id: jId,
        idempotencyKey: `ik-${jId}`,
        txType: 'DEPOSIT',
        referenceId: 'ref-1',
        description: 'test journal',
        createdAt: Date.now(),
      });
      postgresStore.enqueueLedgerEntry({
        id: `le-test-${crypto.randomUUID()}`,
        journalId: jId,
        accountId: 'acc-test-1',
        entryType: 'CREDIT',
        amount: '100',
        balanceAfter: '100',
        createdAt: Date.now(),
      });

      const p1 = postgresStore.flushBatchQueue();
      // Wait tick so p1 enters client.query and hits the pause
      await new Promise((r) => setTimeout(r, 20));

      // Enqueue a second account update concurrently while p1 is mid-flight, and invoke flush #2
      postgresStore.enqueueAccount({
        id: 'acc-concurrent-test',
        userId: 'usr-test',
        currency: 'IDR',
        balanceAvailable: '500',
        balanceLocked: '0',
        version: 2,
        updatedAt: Date.now(),
      });
      const p2 = postgresStore.flushBatchQueue();

      releaseFirstFlush();
      await Promise.all([p1, p2]);

      const jIdx = executedSql.findIndex((s) => s.includes('INSERT INTO journal_transactions'));
      const leIdx = executedSql.findIndex((s) => s.includes('INSERT INTO ledger_entries'));
      assert.ok(jIdx !== -1 && leIdx !== -1, 'Both journal_transactions and ledger_entries must execute');
      assert.ok(jIdx < leIdx, 'Causal FK order violated: journal_transactions must insert before ledger_entries');
      assert.equal(commitCount, 2, 'Drain loop must commit both initial and concurrently-queued batches');
      assert.equal(postgresStore.getHealthSummary().pendingBatchQueue.accounts, 0);
    } finally {
      pgAny.pool = origPool;
      pgAny.ready = origReady;
    }
  });

  await runCase('PG transient failure requeues failed batch while preserving newer concurrent versions', async () => {
    const pgAny = postgresStore as any;
    const origPool = pgAny.pool;
    const origReady = pgAny.ready;

    let failAttempt = true;
    const persistedAccounts: any[] = [];

    const mockPool = {
      connect: async () => ({
        query: async (sql: string, params?: any[]) => {
          if (failAttempt && sql.includes('INSERT INTO ledger_accounts')) {
            // Simulate concurrent update arriving BEFORE rollback occurs
            postgresStore.enqueueAccount({
              id: 'acc-rollback-race',
              userId: 'usr-race',
              currency: 'USDT',
              balanceAvailable: '9999',
              balanceLocked: '0',
              version: 5,
              updatedAt: Date.now() + 100,
            });
            throw new Error('simulated transient deadlock');
          }
          if (!failAttempt && sql.includes('INSERT INTO ledger_accounts') && params) {
            persistedAccounts.push({ ids: params[0], avails: params[3], versions: params[5] });
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };

    try {
      pgAny.pool = mockPool;
      pgAny.ready = true;

      postgresStore.enqueueAccount({
        id: 'acc-rollback-race',
        userId: 'usr-race',
        currency: 'USDT',
        balanceAvailable: '100',
        balanceLocked: '0',
        version: 2,
        updatedAt: Date.now(),
      });

      await postgresStore.flushBatchQueue();
      // Pending queue must still hold version 5 (NOT overwritten by older failed version 2)
      assert.equal(postgresStore.getHealthSummary().pendingBatchQueue.accounts, 1);

      failAttempt = false;
      await postgresStore.flushBatchQueue();
      assert.equal(persistedAccounts.length, 1);
      assert.equal(persistedAccounts[0].avails[0], '9999');
      assert.equal(persistedAccounts[0].versions[0], 5);
    } finally {
      pgAny.pool = origPool;
      pgAny.ready = origReady;
    }
  });

  await runCase('db.futuresPositions TrackedMap enqueues PG write-behind rows cleanly', () => {
    const pgAny = postgresStore as any;
    const origReady = pgAny.ready;
    pgAny.ready = true;
    const before = postgresStore.getHealthSummary().pendingBatchQueue.futuresPositions;
    const posId = `fpos-track-${crypto.randomUUID().slice(0, 8)}`;
    try {
      db.futuresPositions.set(posId, {
        id: posId,
        userId: 'usr-track',
        pairId: 'BTC-USDT',
        baseCurrency: 'BTC',
        quoteCurrency: 'USDT',
        baseDecimals: 8,
        quoteDecimals: 6,
        side: 'LONG',
        marginMode: 'ISOLATED',
        leverage: 10,
        sizeUnits: '1000000',
        entryPriceUnits: '90000000000',
        markPriceUnits: '90000000000',
        liqPriceUnits: '81450000000',
        marginLockedUnits: '90000000',
        openFeeUnits: '1000000',
        unrealizedPnlUnits: '0',
        realizedPnlUnits: '0',
        roePct: 0,
        status: 'OPEN',
        openedAt: Date.now(),
        updatedAt: Date.now(),
      });
      const after = postgresStore.getHealthSummary().pendingBatchQueue.futuresPositions;
      assert.equal(after, before + 1);
    } finally {
      db.futuresPositions.delete(posId);
      pgAny.pendingFuturesPositions.delete(posId);
      pgAny.ready = origReady;
    }
  });

  // -------------------------------------------------------------------------
  // 2. External FX & CoinMarketCapFeed (no hardcoded key)
  // -------------------------------------------------------------------------
  await runCase('CoinMarketCapFeed skips paid Pro API when CMC_API_KEY is empty and preserves FX engine', async () => {
    const origFetch = globalThis.fetch;
    let calledProCmc = false;
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      if (url.includes('pro-api.coinmarketcap.com')) {
        calledProCmc = true;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ rates: { IDR: 16500 }, data: { amount: '16500' } }),
      } as any;
    }) as any;

    try {
      const feed = new CoinMarketCapFeed();
      await feed.fetchQuotes();
      assert.equal(calledProCmc, false, 'Must never call paid CMC Pro endpoint without configured CMC_API_KEY');
      await feed.disconnect();

      const rateRec = fxConversionService.getCurrentRate();
      assert.ok(rateRec.rate > 0, 'Hydrated/fallback FX rate must remain valid');
      fxConversionService.shutdown();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // -------------------------------------------------------------------------
  // 3. HTTP Security PoCs & Validation Checks
  // -------------------------------------------------------------------------
  const { server, baseUrl } = await startTestApp();
  const createdUsers: string[] = [];
  const createdKyc: string[] = [];

  try {
    // Register normal user & admin user
    const regUser = AuthService.register(`audit_user_${Date.now()}@example.com`, 'StrongPass!123');
    createdUsers.push(regUser.user.id);

    const regAdmin = AuthService.register(`audit_admin_${Date.now()}@example.com`, 'StrongAdmin!123');
    createdUsers.push(regAdmin.user.id);
    const adminRec = db.users.get(regAdmin.user.id)!;
    adminRec.role = 'ADMIN';
    db.users.set(adminRec.id, adminRec);
    const adminToken = AuthService.issueToken(adminRec);

    await runCase('PoC #1: /api/ledger/verify-invariants blocks unauthenticated (401) and non-admin (403), allows admin (200)', async () => {
      const rUnauth = await fetch(`${baseUrl}/api/ledger/verify-invariants`);
      assert.equal(rUnauth.status, 401);

      const rUser = await fetch(`${baseUrl}/api/ledger/verify-invariants`, {
        headers: { Authorization: `Bearer ${regUser.token}` },
      });
      assert.equal(rUser.status, 403);

      const rAdmin = await fetch(`${baseUrl}/api/ledger/verify-invariants`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(rAdmin.status, 200);
      const body = await rAdmin.json();
      assert.equal(body.isConsistent, true);
    });

    await runCase('PoC #2: /api/auth/logout immediately revokes HMAC bearer token across stateless auth check', async () => {
      const tempUser = AuthService.register(`logout_poc_${Date.now()}@example.com`, 'StrongPass!123');
      createdUsers.push(tempUser.user.id);

      const beforeRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${tempUser.token}` },
      });
      assert.equal(beforeRes.status, 200);

      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tempUser.token}` },
      });
      assert.equal(logoutRes.status, 200);

      const afterRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${tempUser.token}` },
      });
      assert.equal(afterRes.status, 401, 'Logged-out HMAC bearer token must be rejected');
    });

    await runCase('PoC #3: /api/auth/2fa/generate denies overwriting already-enabled 2FA secret without current TOTP code', async () => {
      // Enable 2FA on user
      const genRes = await fetch(`${baseUrl}/api/auth/2fa/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
      });
      assert.equal(genRes.status, 200);
      const { secret } = await genRes.json();

      const validCode = generateTotp(secret);
      const enRes = await fetch(`${baseUrl}/api/auth/2fa/enable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: validCode }),
      });
      assert.equal(enRes.status, 200);

      // Attempt rotation without current TOTP code -> must return 403 and keep original secret!
      const hijackRes = await fetch(`${baseUrl}/api/auth/2fa/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(hijackRes.status, 403);
      assert.equal(db.users.get(regUser.user.id)!.totpSecret, secret);

      // Rotation WITH valid current TOTP code succeeds
      const rotateRes = await fetch(`${baseUrl}/api/auth/2fa/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: generateTotp(secret) }),
      });
      assert.equal(rotateRes.status, 200);
      const rotated = await rotateRes.json();
      assert.notEqual(rotated.secret, secret);
    });

    await runCase('PoC #4: /api/trading/order & /api/futures/order reject invalid enums, floats, & leverage with HTTP 400', async () => {
      const badSpotSide = await fetch(`${baseUrl}/api/trading/order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairId: 'BTC-IDR', side: 'BUY_FAKE', orderType: 'LIMIT', price: '100000', quantity: '1000000' }),
      });
      assert.equal(badSpotSide.status, 400);

      const badSpotFloat = await fetch(`${baseUrl}/api/trading/order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairId: 'BTC-IDR', side: 'BUY', orderType: 'LIMIT', price: '100000.5', quantity: '1000000' }),
      });
      assert.equal(badSpotFloat.status, 400);

      const badFutSide = await fetch(`${baseUrl}/api/futures/order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairId: 'BTC-IDR', side: 'BULL', orderType: 'MARKET', marginMode: 'CROSS', leverage: 10, quantity: '0.01' }),
      });
      assert.equal(badFutSide.status, 400);

      const badFutMode = await fetch(`${baseUrl}/api/futures/order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairId: 'BTC-IDR', side: 'LONG', orderType: 'MARKET', marginMode: 'CROSS_INVALID', leverage: 10, quantity: '0.01' }),
      });
      assert.equal(badFutMode.status, 400);

      const badFutLev = await fetch(`${baseUrl}/api/futures/order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairId: 'BTC-IDR', side: 'LONG', orderType: 'MARKET', marginMode: 'ISOLATED', leverage: 500, quantity: '0.01' }),
      });
      assert.equal(badFutLev.status, 400);
    });

    await runCase('PoC #5: Withdrawal endpoints enforce durable idempotency and unlock funds on settlement failure', async () => {
      // Seed KYC & IDR/USDT balances cleanly via LedgerService
      db.kyc.set(regUser.user.id, {
        id: `kyc-${regUser.user.id}`,
        userId: regUser.user.id,
        fullName: 'Budi Tester',
        nik: '3201010101010001',
        birthDate: '1990-01-01',
        idCardUrl: 'x',
        selfieUrl: 'y',
        status: 'approved',
        tierLevel: 2,
        createdAt: Date.now(),
      });
      createdKyc.push(regUser.user.id);

      const depKeyIdr = `audit-dep-idr-${Date.now()}`;
      LedgerService.deposit(regUser.user.id, 'IDR', 500_000_00n, depKeyIdr, depKeyIdr); // Rp 500,000.00
      const depKeyUsdt = `audit-dep-usdt-${Date.now()}`;
      LedgerService.deposit(regUser.user.id, 'USDT', 500_000_000n, depKeyUsdt, depKeyUsdt); // 500 USDT

      // Simulate persistence throw right after lockBalance during IDR withdrawal
      const origFiatSet = db.fiatTransactions.set.bind(db.fiatTransactions);
      (db.fiatTransactions as any).set = () => {
        throw new Error('simulated disk/PG persistence failure');
      };

      const wdFailRes = await fetch(`${baseUrl}/api/wallet/idr/withdraw`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regUser.token}`,
          'Content-Type': 'application/json',
          'x-idempotency-key': `wd-large-rollback-${Date.now()}`,
        },
        // Use instant small withdrawal? Let's test >10M or <=10M; we have 500k IDR so throw happens on fiatTransactions.set!
        body: JSON.stringify({
          bankName: 'BCA',
          accountNumber: '1234567890',
          accountHolderName: 'Budi Tester',
          amount: '100000',
        }),
      });
      (db.fiatTransactions as any).set = origFiatSet;
      assert.equal(wdFailRes.status, 400);

      const idrAccAfterRollback = db.getAccount(regUser.user.id, 'IDR')!;
      assert.equal(idrAccAfterRollback.balanceLocked, '0', 'Locked IDR funds must be unlocked on failure');
      assert.equal(idrAccAfterRollback.balanceAvailable, '50000000', 'Available IDR funds must be fully restored');

      // Durable idempotency test on crypto withdraw
      const cryptoIdempKey = `wd-crypto-idemp-${Date.now()}`;
      const okCryptoWd = await fetch(`${baseUrl}/api/wallet/crypto/withdraw`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regUser.token}`,
          'Content-Type': 'application/json',
          'x-idempotency-key': cryptoIdempKey,
        },
        body: JSON.stringify({
          currency: 'USDT',
          address: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
          amount: '50',
          network: 'TRC20',
        }),
      });
      assert.equal(okCryptoWd.status, 200);

      // Even if Redis lock is empty/cleared, durable transaction check must reject duplicate key with 409!
      const dupCryptoWd = await fetch(`${baseUrl}/api/wallet/crypto/withdraw`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regUser.token}`,
          'Content-Type': 'application/json',
          'x-idempotency-key': cryptoIdempKey,
        },
        body: JSON.stringify({
          currency: 'USDT',
          address: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
          amount: '50',
          network: 'TRC20',
        }),
      });
      assert.equal(dupCryptoWd.status, 409);
      assert.equal(LedgerService.verifyGlobalInvariants().isConsistent, true);
    });

    await runCase('PoC #6: FuturesEngine isolates corrupted orders/positions during evaluateMarkAndOrders()', () => {
      const badOrderId = `ford-corrupt-${Date.now()}`;
      const badPosId = `fpos-corrupt-${Date.now()}`;
      const goodLiqPosId = `fpos-goodliq-${Date.now()}`;

      // Fund user for isolated position close check
      const depKey = `fut-iso-${Date.now()}`;
      LedgerService.deposit(regUser.user.id, 'USDT', 100_000_000n, depKey, depKey);
      LedgerService.lockBalance(regUser.user.id, 'USDT', 50_000_000n);

      const pair = db.tradingPairs.get('BTC-IDR') || Array.from(db.tradingPairs.values())[0];
      assert.ok(pair, 'At least one active trading pair must exist');

      db.futuresOrders.set(badOrderId, {
        id: badOrderId,
        userId: regUser.user.id,
        pairId: pair.id,
        baseCurrency: pair.baseCurrency,
        quoteCurrency: pair.quoteCurrency,
        baseDecimals: pair.baseDecimals,
        quoteDecimals: pair.quoteDecimals,
        side: 'LONG',
        orderType: 'LIMIT',
        marginMode: 'ISOLATED',
        leverage: 10,
        limitPriceUnits: 'not-a-bigint', // Intentional corruption
        quantityUnits: '1000000',
        marginRequiredUnits: '1000',
        feeReservedUnits: '10',
        status: 'OPEN',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      db.futuresPositions.set(badPosId, {
        id: badPosId,
        userId: regUser.user.id,
        pairId: pair.id,
        baseCurrency: pair.baseCurrency,
        quoteCurrency: pair.quoteCurrency,
        baseDecimals: pair.baseDecimals,
        quoteDecimals: pair.quoteDecimals,
        side: 'LONG',
        marginMode: 'ISOLATED',
        leverage: 10,
        sizeUnits: 'corrupt-size', // Intentional corruption
        entryPriceUnits: pair.lastPrice || '1000000',
        markPriceUnits: pair.lastPrice || '1000000',
        liqPriceUnits: '1',
        marginLockedUnits: '1000',
        openFeeUnits: '0',
        unrealizedPnlUnits: '0',
        realizedPnlUnits: '0',
        roePct: 0,
        status: 'OPEN',
        openedAt: Date.now(),
        updatedAt: Date.now(),
      });

      const currentMark = BigInt(pair.lastPrice || '1000000');
      db.futuresPositions.set(goodLiqPosId, {
        id: goodLiqPosId,
        userId: regUser.user.id,
        pairId: pair.id,
        baseCurrency: pair.baseCurrency,
        quoteCurrency: 'USDT',
        baseDecimals: pair.baseDecimals,
        quoteDecimals: 6,
        side: 'LONG',
        marginMode: 'ISOLATED',
        leverage: 20,
        sizeUnits: '10000000',
        entryPriceUnits: (currentMark * 2n).toString(),
        markPriceUnits: currentMark.toString(),
        liqPriceUnits: (currentMark + 1000n).toString(), // Mark <= liqPrice -> must liquidate!
        marginLockedUnits: '50000000',
        openFeeUnits: '0',
        unrealizedPnlUnits: '0',
        realizedPnlUnits: '0',
        roePct: 0,
        status: 'OPEN',
        openedAt: Date.now(),
        updatedAt: Date.now(),
      });

      const origErr = console.error;
      console.error = () => {};
      try {
        futuresEngine.evaluateMarkAndOrders();
      } finally {
        console.error = origErr;
      }

      const goodAfter = db.futuresPositions.get(goodLiqPosId)!;
      assert.equal(goodAfter.status, 'LIQUIDATED', 'Valid position liquidation must proceed despite unrelated corrupted records');

      db.futuresOrders.delete(badOrderId);
      db.futuresPositions.delete(badPosId);
      db.futuresPositions.delete(goodLiqPosId);
    });
  } finally {
    stopAllVolumeBots();
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const uid of createdUsers) db.users.delete(uid);
    for (const kid of createdKyc) db.kyc.delete(kid);
  }

  console.log('\n============================================================');
  console.log(`AUDIT FIXES SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('============================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
