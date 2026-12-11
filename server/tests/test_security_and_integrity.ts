/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * test_security_and_integrity.ts
 * Comprehensive verification suite for DIMONEX fail-closed auth, ledger reconciliation,
 * order ownership, STP anti-bypass, WebSocket private channel authorization, TrackedMap
 * snapshot pruning integrity, and multi-fill double-entry invariants.
 */

import http from 'http';
import crypto from 'crypto';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { db } from '../db/database.js';
import { AuthService, getSessionSigningKey } from '../auth/AuthService.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { mmConsoleRouter } from '../routes/mmConsole.js';
import { walletRouter } from '../routes/wallet.js';
import { observabilityRouter } from '../routes/observability.js';
import { marketWsService } from '../websocket/MarketDataWs.js';
import { FuturesPosition, FiatTransaction, Order } from '../db/types.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail?: string) {
  if (condition) {
    console.log(`  ✓ PASS: ${name}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${name}${detail ? ` (${detail})` : ''}`);
    failed++;
  }
}

function createWsClient(url: string) {
  const inbox: any[] = [];
  const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
  const ws = new WebSocket(url);

  ws.on('message', (raw: any) => {
    try {
      const parsed = JSON.parse(raw.toString());
      const idx = waiters.findIndex(w => w.pred(parsed));
      if (idx !== -1) {
        const waiter = waiters.splice(idx, 1)[0];
        waiter.resolve(parsed);
      } else {
        inbox.push(parsed);
      }
    } catch {}
  });

  const openPromise = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const expectMessage = (predicate: (msg: any) => boolean, timeoutMs = 2000): Promise<any> => {
    const existingIdx = inbox.findIndex(predicate);
    if (existingIdx !== -1) {
      return Promise.resolve(inbox.splice(existingIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error('WebSocket wait timed out'));
      }, timeoutMs);
      const entry = {
        pred: predicate,
        resolve: (msg: any) => {
          clearTimeout(timer);
          resolve(msg);
        },
      };
      waiters.push(entry);
    });
  };

  return { ws, openPromise, expectMessage };
}

async function runSecurityAndIntegrityTests() {
  console.log('================================================================');
  console.log('   DIMONEX SECURITY, AUTH, LEDGER & CONCURRENCY INTEGRITY SUITE ');
  console.log('================================================================\n');

  // Spin up ephemeral Express + WebSocket server on port 0
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/mm', mmConsoleRouter);
  app.use('/api/wallet', walletRouter);
  app.use('/', observabilityRouter);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  marketWsService.initialize(wss);

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

  const user1 = db.users.get('usr-user1-0000-0000-000000000001')!;
  const user2 = db.users.get('usr-user2-0000-0000-000000000002')!;
  const mmUser = db.users.get('usr-mm-0000-0000-000000000001')!;

  const user1Token = AuthService.issueToken(user1, 'test', '127.0.0.1');
  const user2Token = AuthService.issueToken(user2, 'test', '127.0.0.1');
  const mmToken = AuthService.issueToken(mmUser, 'test', '127.0.0.1');

  try {
    // -------------------------------------------------------------
    // 1. Fail-closed MM Console Authentication & RBAC
    // -------------------------------------------------------------
    console.log('[1] Fail-Closed MM Console RBAC');
    const noAuthRes = await fetch(`${baseUrl}/api/mm/overview`);
    assert(noAuthRes.status === 401, '1a. Unauthenticated GET /api/mm/overview returns 401', `status=${noAuthRes.status}`);

    const userRoleRes = await fetch(`${baseUrl}/api/mm/overview`, {
      headers: { Authorization: `Bearer ${user1Token}` },
    });
    assert(userRoleRes.status === 403, '1b. Standard user GET /api/mm/overview returns 403', `status=${userRoleRes.status}`);

    const mmRoleRes = await fetch(`${baseUrl}/api/mm/overview`, {
      headers: { Authorization: `Bearer ${mmToken}` },
    });
    assert(mmRoleRes.status === 200, '1c. MM user GET /api/mm/overview returns 200', `status=${mmRoleRes.status}`);

    // -------------------------------------------------------------
    // 2. AuthService Never Auto-Provisions Users From Forged/Orphan Tokens
    // -------------------------------------------------------------
    console.log('\n[2] AuthService Fail-Closed Token Verification');
    const orphanPayload = Buffer.from(
      JSON.stringify({
        userId: 'usr-orphan-should-not-exist',
        email: 'attacker@evil.test',
        role: 'ADMIN',
        iat: Date.now(),
        exp: Date.now() + 60_000,
      })
    ).toString('base64url');
    const orphanSig = crypto.createHmac('sha256', getSessionSigningKey()).update(orphanPayload).digest('base64url');
    const orphanToken = `${orphanPayload}.${orphanSig}`;
    const verifiedOrphan = AuthService.authenticateToken(orphanToken);
    assert(
      verifiedOrphan === null && !db.users.has('usr-orphan-should-not-exist'),
      '2. Signed token for unknown userId fails closed and never auto-provisions DB user'
    );

    // -------------------------------------------------------------
    // 3. Simulated Deposit Guardrail in Production
    // -------------------------------------------------------------
    console.log('\n[3] Simulated Deposit Disabled in Production');
    const prevAllowSim = process.env.ALLOW_SIMULATED_DEPOSITS;
    process.env.ALLOW_SIMULATED_DEPOSITS = 'false';
    const simRes = await fetch(`${baseUrl}/api/wallet/idr/simulate-deposit-payment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user1Token}`,
      },
      body: JSON.stringify({ bankCode: 'BCA', amount: '1000000' }),
    });
    if (prevAllowSim === undefined) delete process.env.ALLOW_SIMULATED_DEPOSITS;
    else process.env.ALLOW_SIMULATED_DEPOSITS = prevAllowSim;
    assert(simRes.status === 403, '3. Simulated IDR deposit returns 403 when ALLOW_SIMULATED_DEPOSITS=false', `status=${simRes.status}`);

    // -------------------------------------------------------------
    // 4. Fail-Closed Reconcile: Admin-Only Safe Repair + Preserves Futures, Withdrawals & Unbacked Locks
    // -------------------------------------------------------------
    console.log('\n[4] Reconcile Fail-Closed RBAC, Futures/Withdrawal Preservation & Unbacked Lock Protection');
    const adminUser = db.users.get('usr-admin-0000-0000-000000000001') || Array.from(db.users.values()).find(u => u.role.toUpperCase() === 'ADMIN')!;
    const adminToken = AuthService.issueToken(adminUser, 'test', '127.0.0.1');

    const reconUserId = `usr-recon-${Date.now()}`;
    db.users.set(reconUserId, {
      id: reconUserId,
      email: `${reconUserId}@test.local`,
      passwordHash: 'deadbeef',
      passwordSalt: 'salt',
      role: 'user',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const reconToken = AuthService.issueToken(db.users.get(reconUserId)!, 'test', '127.0.0.1');

    LedgerService.deposit(reconUserId, 'USDT', 1_000_000_000n, `rec-dep-usdt-${Date.now()}`, `rec-dep-usdt-${Date.now()}`);
    LedgerService.deposit(reconUserId, 'IDR', 2_000_000_000n, `rec-dep-idr-${Date.now()}`, `rec-dep-idr-${Date.now()}`);
    LedgerService.deposit(reconUserId, 'BTC', 100_000_000n, `rec-dep-btc-${Date.now()}`, `rec-dep-btc-${Date.now()}`);
    LedgerService.deposit(reconUserId, 'ETH', 200_000_000n, `rec-dep-eth-${Date.now()}`, `rec-dep-eth-${Date.now()}`);

    // Valid Futures USDT margin + Valid Pending IDR withdrawal
    const futPosId = `fut-pos-recon-${Date.now()}`;
    LedgerService.reserveBalance({
      userId: reconUserId,
      currency: 'USDT',
      amountUnits: 500_000_000n,
      sourceType: 'FUTURES_POSITION',
      referenceId: futPosId,
      pairId: 'BTC-USDT-PERP',
    });
    const futPos: FuturesPosition = {
      id: futPosId,
      userId: reconUserId,
      pairId: 'BTC-USDT-PERP',
      baseCurrency: 'BTC',
      quoteCurrency: 'USDT',
      baseDecimals: 8,
      quoteDecimals: 6,
      side: 'LONG',
      marginMode: 'ISOLATED',
      leverage: 10,
      sizeUnits: '10000000',
      entryPriceUnits: '70000000000',
      markPriceUnits: '70000000000',
      liqPriceUnits: '64000000000',
      marginLockedUnits: '500000000',
      openFeeUnits: '500000',
      unrealizedPnlUnits: '0',
      realizedPnlUnits: '0',
      roePct: 0,
      status: 'OPEN',
      openedAt: Date.now(),
      updatedAt: Date.now(),
    };
    db.futuresPositions.set(futPosId, futPos);

    const pendingWdId = `wd-pending-recon-${Date.now()}`;
    LedgerService.reserveBalance({
      userId: reconUserId,
      currency: 'IDR',
      amountUnits: 1_500_000_000n,
      sourceType: 'WITHDRAWAL',
      referenceId: pendingWdId,
    });
    const pendingWd: FiatTransaction = {
      id: pendingWdId,
      userId: reconUserId,
      type: 'WITHDRAW',
      method: 'BANK_TRANSFER',
      amount: '1500000000',
      status: 'PENDING',
      accountNumber: '1234567890',
      accountHolderName: 'Recon User',
      idempotencyKey: pendingWdId,
      createdAt: Date.now(),
    };
    db.fiatTransactions.set(pendingWdId, pendingWd);

    // Unbacked excess BTC lock (NO backing order -> must NEVER be auto-unlocked!)
    LedgerService.lockBalance(reconUserId, 'BTC', 10_000_000n);

    // Provably safe unreleased CANCELLED ETH order (clear provenance -> safe to release)
    const cancelledEthId = `ord-cancelled-eth-${Date.now()}`;
    LedgerService.reserveBalance({
      userId: reconUserId,
      currency: 'ETH',
      amountUnits: 50_000_000n,
      sourceType: 'SPOT_ORDER',
      referenceId: cancelledEthId,
      pairId: 'ETH-IDR',
    });
    const cancelledEthOrd: Order = {
      id: cancelledEthId,
      userId: reconUserId,
      pairId: 'ETH-IDR',
      side: 'SELL',
      orderType: 'LIMIT',
      timeInForce: 'GTC',
      price: '5000000000',
      quantity: '50000000',
      filledQuantity: '0',
      status: 'CANCELLED',
      lockedAmount: '50000000',
      lockedCurrency: 'ETH',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    db.orders.set(cancelledEthId, cancelledEthOrd);

    // 4a. Non-admin AUTHORIZED_REPAIR rejected (403)
    const nonAdminRepairRes = await fetch(`${baseUrl}/api/wallet/diagnostics/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reconToken}` },
      body: JSON.stringify({ mode: 'AUTHORIZED_REPAIR', confirmRepair: true, reason: 'unauthorized test' }),
    });
    // 4b. Admin without confirmRepair=true rejected (400)
    const missingConfirmRes = await fetch(`${baseUrl}/api/wallet/diagnostics/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ mode: 'AUTHORIZED_REPAIR', targetUserId: reconUserId, reason: 'missing confirm' }),
    });
    // 4c. Admin confirmed AUTHORIZED_REPAIR runs safely
    const adminRepairRes = await fetch(`${baseUrl}/api/wallet/diagnostics/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        mode: 'AUTHORIZED_REPAIR',
        scope: 'user',
        targetUserId: reconUserId,
        confirmRepair: true,
        reason: 'Verified security test repair',
      }),
    });
    const reconJson: any = await adminRepairRes.json();

    const usdtAcc = db.createOrGetAccount(reconUserId, 'USDT');
    const idrAcc = db.createOrGetAccount(reconUserId, 'IDR');
    const btcAcc = db.createOrGetAccount(reconUserId, 'BTC');
    const ethAcc = db.createOrGetAccount(reconUserId, 'ETH');

    assert(
      nonAdminRepairRes.status === 403 &&
        missingConfirmRes.status === 400 &&
        adminRepairRes.status === 200 &&
        reconJson.reconciledCount === 1 &&
        reconJson.skippedManualCount === 1 &&
        usdtAcc.balanceLocked === '500000000' &&
        idrAcc.balanceLocked === '1500000000' &&
        ethAcc.balanceLocked === '0' &&
        ethAcc.balanceAvailable === '200000000' &&
        btcAcc.balanceLocked === '10000000',
      '4. Reconcile enforces Admin RBAC+confirm, repairs PROVABLY_SAFE ETH order, and preserves Futures USDT, Pending IDR & Unbacked BTC lock',
      `403=${nonAdminRepairRes.status}, 400=${missingConfirmRes.status}, 200=${adminRepairRes.status}, count=${reconJson.reconciledCount}, skipped=${reconJson.skippedManualCount}, ethLocked=${ethAcc.balanceLocked}, btcLocked=${btcAcc.balanceLocked}`
    );

    // Clean up synthetic reconcile objects
    db.futuresPositions.delete(futPosId);
    db.fiatTransactions.delete(pendingWdId);
    db.orders.delete(cancelledEthId);

    // -------------------------------------------------------------
    // 5. Order Cancellation Ownership Enforcement (No clientOrderId Prefix Bypass)
    // -------------------------------------------------------------
    console.log('\n[5] Order Cancellation Ownership Enforcement');
    const u1Idr = db.createOrGetAccount(user1.id, 'IDR');
    u1Idr.balanceAvailable = (BigInt(u1Idr.balanceAvailable) + 500_000_000_000n).toString();
    const u1Btc = db.createOrGetAccount(user1.id, 'BTC');
    u1Btc.balanceAvailable = (BigInt(u1Btc.balanceAvailable) + 500_000_000n).toString();

    const restingOwned = matchingEngine.placeOrder({
      userId: user1.id,
      pairId: 'BTC-IDR',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '10000000000', // far below market so it rests safely
      quantity: '1000000',
      clientOrderId: 'bot-spoofed-cancel-check',
    });

    let crossUserCancelBlocked = false;
    try {
      matchingEngine.cancelOrder(restingOwned.takerOrder.id, user2.id, 'BTC-IDR', 'user');
    } catch {
      crossUserCancelBlocked = true;
    }
    const ownerCancel = matchingEngine.cancelOrder(restingOwned.takerOrder.id, user1.id, 'BTC-IDR', 'user');
    assert(
      crossUserCancelBlocked && ownerCancel.status === 'CANCELLED',
      '5. Standard user cannot cancel another user order even with bot-prefixed clientOrderId'
    );

    // -------------------------------------------------------------
    // 6. STP clientOrderId Spoof Bypass Blocked for Regular Users
    // -------------------------------------------------------------
    console.log('\n[6] STP clientOrderId Bypass Blocked');
    const prevStp = db.riskControls.selfTradePreventionPolicy;
    db.riskControls.selfTradePreventionPolicy = 'CANCEL_MAKER';
    const safeBook = matchingEngine.getOrderBook('ETH-IDR');
    const ethBid = safeBook.bestBidPrice ?? 4_000_000_000n;
    const ethAsk = safeBook.bestAskPrice ?? 6_000_000_000n;
    let stpPrice = (ethBid + ethAsk) / 2n;
    if (stpPrice <= ethBid) stpPrice = ethBid + 1_000_000n;
    if (stpPrice >= ethAsk) stpPrice = ethAsk - 1_000_000n;

    const u1Eth = db.createOrGetAccount(user1.id, 'ETH');
    u1Eth.balanceAvailable = (BigInt(u1Eth.balanceAvailable) + 100_000_000n).toString();

    const stpMaker = matchingEngine.placeOrder({
      userId: user1.id,
      pairId: 'ETH-IDR',
      side: 'BUY',
      orderType: 'LIMIT',
      price: stpPrice.toString(),
      quantity: '5000000',
      clientOrderId: 'bot-fake-wash-1',
    });
    const stpTaker = matchingEngine.placeOrder({
      userId: user1.id,
      pairId: 'ETH-IDR',
      side: 'SELL',
      orderType: 'LIMIT',
      price: stpPrice.toString(),
      quantity: '5000000',
      clientOrderId: 'bot-fake-wash-2',
    });
    try {
      matchingEngine.cancelOrder(stpTaker.takerOrder.id, user1.id, 'ETH-IDR', 'user');
    } catch {}
    db.riskControls.selfTradePreventionPolicy = prevStp;

    assert(
      stpTaker.trades.length === 0 && stpTaker.cancelledOrders.some(o => o.id === stpMaker.takerOrder.id),
      '6. Regular user cannot bypass CANCEL_MAKER STP using spoofed clientOrderId'
    );

    // -------------------------------------------------------------
    // 7. WebSocket Private Channel Authorization & Depth Sequence
    // -------------------------------------------------------------
    console.log('\n[7] WebSocket Private Channel Auth & Sequenced Depth');
    const { ws, openPromise, expectMessage } = createWsClient(wsUrl);
    await openPromise;
    await expectMessage(m => m.type === 'snapshot' && m.channel === 'ticker');

    ws.send(JSON.stringify({ action: 'subscribe', channel: `orders:${user1.id}` }));
    const unauthWsErr = await expectMessage(m => m.type === 'error' && m.code === 'UNAUTHORIZED');

    ws.send(JSON.stringify({ action: 'subscribe', channel: `orders:${user1.id}`, token: user2Token }));
    const crossUserWsErr = await expectMessage(m => m.type === 'error' && m.code === 'UNAUTHORIZED');

    ws.send(JSON.stringify({ action: 'subscribe', channel: 'depth:BTC-IDR' }));
    const depthSnap = await expectMessage(m => m.type === 'depth' && m.pairId === 'BTC-IDR');

    ws.send(JSON.stringify({ action: 'subscribe', channel: `orders:${user1.id}`, token: user1Token }));
    ws.send(JSON.stringify({ action: 'ping' }));
    const pongMsg = await expectMessage(m => m.type === 'pong');
    ws.close();

    assert(
      unauthWsErr.code === 'UNAUTHORIZED' &&
        crossUserWsErr.code === 'UNAUTHORIZED' &&
        typeof depthSnap.seq === 'number' &&
        pongMsg.type === 'pong',
      '7. WebSocket rejects unauthenticated & cross-user private subscriptions and emits sequenced depth snapshots'
    );

    // -------------------------------------------------------------
    // 8. TrackedMap Integrity After Snapshot Pruning
    // -------------------------------------------------------------
    console.log('\n[8] TrackedMap Integrity Across prepareSnapshotPayload()');
    (db as any).prepareSnapshotPayload();
    const probeOrder = matchingEngine.placeOrder({
      userId: user1.id,
      pairId: 'BTC-IDR',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '10000000000',
      quantity: '1000000',
    });
    const indexedInUser = db.ordersByUser.get(user1.id)?.has(probeOrder.takerOrder.id) === true;
    const indexedInOpen = db.openOrderIds.has(probeOrder.takerOrder.id);
    matchingEngine.cancelOrder(probeOrder.takerOrder.id, user1.id, 'BTC-IDR', 'user');
    const removedFromOpen = !db.openOrderIds.has(probeOrder.takerOrder.id);
    assert(
      indexedInUser && indexedInOpen && removedFromOpen,
      '8. TrackedMap secondary indexes (ordersByUser, openOrderIds) stay functional after snapshot pruning'
    );

    // -------------------------------------------------------------
    // 9. Multi-Fill Matching & Global Double-Entry Invariant + /metrics
    // -------------------------------------------------------------
    console.log('\n[9] Multi-Fill Settlement Invariants & Observability Endpoints');
    const btcBook = matchingEngine.getOrderBook('BTC-IDR');
    const topAsk = btcBook.bestAskPrice ?? 150_000_000_000n;
    const p1 = (topAsk - 500_000_000n) > 100_000_000n ? topAsk - 500_000_000n : topAsk;
    const p2 = p1 + 100_000n;

    const u2Btc = db.createOrGetAccount(user2.id, 'BTC');
    u2Btc.balanceAvailable = (BigInt(u2Btc.balanceAvailable) + 500_000_000n).toString();

    const makerA = matchingEngine.placeOrder({
      userId: user2.id,
      pairId: 'BTC-IDR',
      side: 'SELL',
      orderType: 'LIMIT',
      price: p1.toString(),
      quantity: '500000', // 0.005 BTC
    });
    const makerB = matchingEngine.placeOrder({
      userId: user2.id,
      pairId: 'BTC-IDR',
      side: 'SELL',
      orderType: 'LIMIT',
      price: p2.toString(),
      quantity: '500000', // 0.005 BTC
    });

    // Clear if topAsk matched immediately; otherwise execute sweep
    const sweepBuy = matchingEngine.placeOrder({
      userId: user1.id,
      pairId: 'BTC-IDR',
      side: 'BUY',
      orderType: 'LIMIT',
      price: p2.toString(),
      quantity: '800000', // 0.008 BTC (full fill on p1 + partial fill on p2 if resting)
    });
    try { matchingEngine.cancelOrder(makerA.takerOrder.id, user2.id, 'BTC-IDR', 'user'); } catch {}
    try { matchingEngine.cancelOrder(makerB.takerOrder.id, user2.id, 'BTC-IDR', 'user'); } catch {}
    try { matchingEngine.cancelOrder(sweepBuy.takerOrder.id, user1.id, 'BTC-IDR', 'user'); } catch {}

    const inv = LedgerService.verifyGlobalInvariants();
    const healthRes = await fetch(`${baseUrl}/health`);
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    const metricsText = await metricsRes.text();

    assert(
      inv.isConsistent &&
        healthRes.status === 200 &&
        metricsRes.status === 200 &&
        metricsText.includes('dimonex_event_loop_delay_p99_ms') &&
        metricsText.includes('dimonex_ws_connections_active'),
      '9. Multi-fill ledger invariants remain consistent and /health + Prometheus /metrics expose event-loop & WS telemetry',
      `consistent=${inv.isConsistent}, health=${healthRes.status}`
    );
  } finally {
    wss.close();
    server.close();
  }

  console.log('\n================================================================');
  console.log(`SECURITY & INTEGRITY SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  process.exit(failed > 0 ? 1 : 0);
}

runSecurityAndIntegrityTests().catch(err => {
  console.error('Security & integrity test fatal error:', err);
  process.exit(1);
});
