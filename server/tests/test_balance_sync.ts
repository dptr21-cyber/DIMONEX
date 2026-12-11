/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/tests/test_balance_sync.ts
 * Comprehensive 19-scenario Balance & Trading Engine Synchronization suite for DIMONEX.
 * Runs inside an isolated temporary DIMONEX_DATA_DIR so production snapshots are NEVER touched.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

// Isolate data directory BEFORE importing database singleton
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dimonex-sync-test-'));
process.env.DIMONEX_DATA_DIR = tmpDataDir;
process.env.DISABLE_POSTGRES = 'true';

import type { Order, TradingPair, Asset, UserRole } from '../db/types.js';

let passed = 0;
let failed = 0;

function assert(cond: boolean, title: string, detail?: string) {
  if (cond) {
    console.log(`  ✓ PASS: ${title}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${title}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

async function runSuite() {
  const { db } = await import('../db/database.js');
  const { LedgerService } = await import('../ledger/LedgerService.js');
  const { PrecisionMath } = await import('../ledger/PrecisionMath.js');
  const { matchingEngine } = await import('../engine/MatchingEngine.js');
  const { futuresEngine } = await import('../services/FuturesEngine.js');
  const { ReconciliationService } = await import('../services/reconciliation/ReconciliationService.js');

  function createTestUser(tag: string, role: UserRole = 'user'): string {
    const id = `usr-sync-${tag}-${crypto.randomUUID().slice(0, 6)}`;
    db.users.set(id, {
      id,
      email: `${id}@test.local`,
      passwordHash: 'hash',
      passwordSalt: 'salt',
      role,
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    return id;
  }

  function checkConservation(userId: string, currency: string, expectedTotal: bigint): boolean {
    const acc = db.createOrGetAccount(userId, currency);
    return BigInt(acc.balanceAvailable) + BigInt(acc.balanceLocked) === expectedTotal;
  }

  console.log('================================================================');
  console.log('   DIMONEX BALANCE & ENGINE SYNCHRONIZATION TEST SUITE (19)     ');
  console.log('================================================================\n');

  const adminId = createTestUser('admin', 'ADMIN');
  const alice = createTestUser('alice', 'user');
  const bob = createTestUser('bob', 'user');
  const botOwner = createTestUser('mmbot', 'MM');

  // Seed fresh non-overlapping test pair CLEAN-USDT (8/6) and 18-decimal meme pair PEPE-USDT18 (6/18)
  const cleanPair: TradingPair = {
    id: 'CLEAN-USDT',
    baseCurrency: 'CLEAN',
    quoteCurrency: 'USDT',
    baseDecimals: 8,
    quoteDecimals: 6,
    priceDecimals: 6,
    tickSize: '1',
    minOrderSize: '1000000', // 0.01 CLEAN
    maxOrderSize: '10000000000000',
    makerFeeBps: 10,
    takerFeeBps: 20,
    isActive: true,
    isHalted: false,
    lastPrice: '10000000', // 10 USDT
    high24h: '10000000',
    low24h: '10000000',
    volume24h: '0',
    priceChange24h: '0.00',
  };
  db.tradingPairs.set(cleanPair.id, cleanPair);

  const memeAsset: Asset = {
    id: 'ast-pepe18',
    symbol: 'PEPE18',
    name: 'Pepe 18 Decimal Test',
    assetType: 'TOKEN',
    decimals: 6,
    network: 'ETHEREUM',
    status: 'ACTIVE',
    depositEnabled: true,
    withdrawalEnabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const usdt18Asset: Asset = {
    id: 'ast-usdt18',
    symbol: 'USDT18',
    name: 'USDT 18 Precision Test',
    assetType: 'TOKEN',
    decimals: 18,
    network: 'ETHEREUM',
    status: 'ACTIVE',
    depositEnabled: true,
    withdrawalEnabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  db.assets.set(memeAsset.id, memeAsset);
  db.assets.set(usdt18Asset.id, usdt18Asset);

  const pepePair: TradingPair = {
    id: 'PEPE18-USDT18',
    baseCurrency: 'PEPE18',
    quoteCurrency: 'USDT18',
    baseDecimals: 6,
    quoteDecimals: 18,
    priceDecimals: 18,
    tickSize: '1',
    minOrderSize: '1000000', // 1 PEPE18
    maxOrderSize: '1000000000000000',
    makerFeeBps: 10,
    takerFeeBps: 20,
    isActive: true,
    isHalted: false,
    lastPrice: '321', // 0.000000000000000321
    high24h: '321',
    low24h: '321',
    volume24h: '0',
    priceChange24h: '0.00',
  };
  db.tradingPairs.set(pepePair.id, pepePair);
  matchingEngine.reinitializeBooks();

  // Deposit baseline balances
  LedgerService.deposit(alice, 'USDT', 50_000_000_000n, 'd1', 'd1'); // 50,000 USDT
  LedgerService.deposit(alice, 'CLEAN', 500_000_000_000n, 'd2', 'd2');
  LedgerService.deposit(alice, 'IDR', 50_000_000_000n, 'd3', 'd3');
  LedgerService.deposit(bob, 'USDT', 50_000_000_000n, 'd4', 'd4');
  LedgerService.deposit(bob, 'CLEAN', 500_000_000_000n, 'd5', 'd5');
  LedgerService.deposit(botOwner, 'USDT', 50_000_000_000n, 'd6', 'd6');
  LedgerService.deposit(botOwner, 'CLEAN', 500_000_000_000n, 'd7', 'd7');

  // 1. Order creation -> reserve -> exact BalanceReservation + balanceLocked
  {
    const res = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '10000000', // 10 USDT
      quantity: '200000000', // 2 CLEAN
    });
    const ord = res.takerOrder;
    const rec = db.getReservationByReference('SPOT_ORDER', ord.id);
    const acc = db.createOrGetAccount(alice, 'USDT');
    assert(
      rec?.status === 'ACTIVE' &&
        rec.remainingAmount === ord.lockedAmount &&
        acc.balanceLocked === ord.lockedAmount &&
        checkConservation(alice, 'USDT', 50_000_000_000n),
      '1. Order creation creates exact active BalanceReservation matching balanceLocked',
      `locked=${ord.lockedAmount}, acc=${acc.balanceLocked}`
    );
    matchingEngine.cancelOrder(ord.id, alice, 'CLEAN-USDT', 'user');
  }

  // 2. Full fill BUY & SELL -> zero leftover balanceLocked + closed BalanceReservation
  {
    const sell = matchingEngine.placeOrder({
      userId: bob,
      pairId: 'CLEAN-USDT',
      side: 'SELL',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '100000000', // 1 CLEAN
    });
    const buy = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '100000000',
    });
    const sellRes = db.getReservationByOrderId(sell.takerOrder.id);
    const buyRes = db.getReservationByOrderId(buy.takerOrder.id);
    assert(
      db.createOrGetAccount(alice, 'USDT').balanceLocked === '0' &&
        db.createOrGetAccount(bob, 'CLEAN').balanceLocked === '0' &&
        sellRes?.status === 'CONSUMED' &&
        buyRes?.status === 'CONSUMED',
      '2. Full fill leaves zero balanceLocked and marks reservations CONSUMED'
    );
  }

  // 3. Partial fill -> cancel remaining -> zero dust
  {
    const sell = matchingEngine.placeOrder({
      userId: bob,
      pairId: 'CLEAN-USDT',
      side: 'SELL',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '300000000', // 3 CLEAN
    });
    matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '100000000', // 1 CLEAN fill
    });
    matchingEngine.cancelOrder(sell.takerOrder.id, bob, 'CLEAN-USDT', 'user');
    const rec = db.getReservationByOrderId(sell.takerOrder.id);
    assert(
      db.createOrGetAccount(bob, 'CLEAN').balanceLocked === '0' &&
        sell.takerOrder.lockedAmount === '0' &&
        rec?.remainingAmount === '0',
      '3. Partial fill followed by cancel unlocks 100% remaining lock with zero dust'
    );
  }

  // 4. Price-improvement partial fill + isolated multi-order lock protection (no cross-order theft)
  {
    const sell1 = matchingEngine.placeOrder({
      userId: bob,
      pairId: 'CLEAN-USDT',
      side: 'SELL',
      orderType: 'LIMIT',
      price: '9000000', // 9 USDT
      quantity: '100000000', // 1 CLEAN
    });
    const buyA = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '12000000', // 12 USDT -> price improvement fill at 9 USDT on 1 CLEAN, 1 CLEAN rests
      quantity: '200000000',
    });
    const buyB = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '8000000',
      quantity: '100000000',
    });
    const lockBeforeCancelA = BigInt(buyB.takerOrder.lockedAmount);
    matchingEngine.cancelOrder(buyA.takerOrder.id, alice, 'CLEAN-USDT', 'user');
    const aliceLockedAfterCancelA = BigInt(db.createOrGetAccount(alice, 'USDT').balanceLocked);
    matchingEngine.cancelOrder(buyB.takerOrder.id, alice, 'CLEAN-USDT', 'user');
    const aliceLockedAfterAll = BigInt(db.createOrGetAccount(alice, 'USDT').balanceLocked);

    assert(
      sell1.takerOrder.status === 'FILLED' &&
        aliceLockedAfterCancelA === lockBeforeCancelA &&
        aliceLockedAfterAll === 0n,
      '4. Price improvement partial fill + multi-order cancel preserves other order locks & ends at 0n',
      `afterA=${aliceLockedAfterCancelA}, expectedB=${lockBeforeCancelA}, final=${aliceLockedAfterAll}`
    );
  }

  // 5. Immediate cancel after placement
  {
    const ord = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '7000000',
      quantity: '150000000',
    }).takerOrder;
    const cancelled = matchingEngine.cancelOrder(ord.id, alice, 'CLEAN-USDT', 'user');
    assert(
      cancelled.status === 'CANCELLED' &&
        cancelled.lockedAmount === '0' &&
        db.createOrGetAccount(alice, 'USDT').balanceLocked === '0',
      '5. Immediate cancel releases full reservation'
    );
  }

  // 6. Cancel partially filled BUY order releases exact remaining reserve
  {
    matchingEngine.placeOrder({
      userId: bob,
      pairId: 'CLEAN-USDT',
      side: 'SELL',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '50000000', // 0.5 CLEAN
    });
    const buy = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '200000000', // 2 CLEAN -> 1.5 rests
    }).takerOrder;
    matchingEngine.cancelOrder(buy.id, alice, 'CLEAN-USDT', 'user');
    assert(
      buy.status === 'CANCELLED' && db.createOrGetAccount(alice, 'USDT').balanceLocked === '0',
      '6. Cancel partially filled BUY order releases exact unused funds'
    );
  }

  // 7. IOC partial execution + automatic remaining IOC expiry refund
  {
    matchingEngine.placeOrder({
      userId: bob,
      pairId: 'CLEAN-USDT',
      side: 'SELL',
      orderType: 'LIMIT',
      price: '10000000',
      quantity: '40000000', // 0.4 CLEAN
    });
    const ioc = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      timeInForce: 'IOC',
      price: '10000000',
      quantity: '100000000', // 1.0 CLEAN
    }).takerOrder;
    assert(
      ioc.status === 'CANCELLED' &&
        ioc.filledQuantity === '40000000' &&
        db.createOrGetAccount(alice, 'USDT').balanceLocked === '0' &&
        db.createOrGetAccount(bob, 'CLEAN').balanceLocked === '0',
      '7. IOC partial fill expires remainder cleanly with zero locked funds'
    );
  }

  // 8. Deep multi-level Market BUY sweep across ladder
  {
    matchingEngine.placeOrder({ userId: bob, pairId: 'CLEAN-USDT', side: 'SELL', orderType: 'LIMIT', price: '10000000', quantity: '50000000' });
    matchingEngine.placeOrder({ userId: bob, pairId: 'CLEAN-USDT', side: 'SELL', orderType: 'LIMIT', price: '11000000', quantity: '50000000' });
    matchingEngine.placeOrder({ userId: bob, pairId: 'CLEAN-USDT', side: 'SELL', orderType: 'LIMIT', price: '12000000', quantity: '50000000' });
    const mkt = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'MARKET',
      timeInForce: 'IOC',
      quantity: '120000000', // sweeps level 1, 2, partial level 3
    });
    // cancel remaining ask on level 3
    for (const o of db.getUserOpenOrders(bob, false)) {
      matchingEngine.cancelOrder(o.id, bob, o.pairId, 'user');
    }
    assert(
      mkt.trades.length === 3 &&
        db.createOrGetAccount(alice, 'USDT').balanceLocked === '0' &&
        db.createOrGetAccount(bob, 'CLEAN').balanceLocked === '0',
      '8. Multi-level Market BUY sweep settles 3 fills cleanly and leaves zero locked dust'
    );
  }

  // 9. Concurrent open orders across multiple pairs
  {
    const o1 = matchingEngine.placeOrder({ userId: alice, pairId: 'CLEAN-USDT', side: 'BUY', orderType: 'LIMIT', price: '5000000', quantity: '100000000' }).takerOrder;
    const o2 = matchingEngine.placeOrder({ userId: alice, pairId: 'USDT-IDR', side: 'BUY', orderType: 'LIMIT', price: '1000000', quantity: '5000000' }).takerOrder;
    const diag = ReconciliationService.runReconciliation({
      mode: 'READ_ONLY_AUDIT',
      requesterId: alice,
      requesterRole: 'user',
      targetUserId: alice,
    });
    assert(diag.status === 'SYNCHRONIZED' && diag.totalDriftCount === 0, '9. Multi-pair open orders report SYNCHRONIZED with 0 drift');
    matchingEngine.cancelOrder(o1.id, alice, 'CLEAN-USDT', 'user');
    matchingEngine.cancelOrder(o2.id, alice, 'USDT-IDR', 'user');
  }

  // 10. Bot order placement/cancel separated in diagnostics
  {
    const botOrd = matchingEngine.placeOrder({
      userId: botOwner,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '4000000',
      quantity: '100000000',
      clientOrderId: 'bot-mv-test-1',
    }).takerOrder;
    const diag = ReconciliationService.runReconciliation({
      mode: 'READ_ONLY_AUDIT',
      requesterId: adminId,
      requesterRole: 'ADMIN',
      targetUserId: botOwner,
    });
    const usdtRow = diag.currencies.find(c => c.currency === 'USDT');
    assert(
      diag.status === 'SYNCHRONIZED' &&
        BigInt(usdtRow?.rawBotLocked || '0') === BigInt(botOrd.lockedAmount) &&
        BigInt(usdtRow?.rawSpotUserLocked || '0') === 0n,
      '10. Bot order lock classified under BOT_ORDER & botLocked separately from spotUserLocked'
    );
    matchingEngine.cancelOrder(botOrd.id, botOwner, 'CLEAN-USDT', 'MM');
  }

  // 11. Insufficient balance rejection leaks zero lock/reservation
  {
    const resBefore = db.balanceReservations.size;
    let rejected = false;
    try {
      matchingEngine.placeOrder({
        userId: alice,
        pairId: 'CLEAN-USDT',
        side: 'BUY',
        orderType: 'LIMIT',
        price: '100000000000',
        quantity: '100000000000',
      });
    } catch {
      rejected = true;
    }
    assert(
      rejected && db.balanceReservations.size === resBefore && db.createOrGetAccount(alice, 'USDT').balanceLocked === '0',
      '11. Insufficient balance rejection leaves zero lock or reservation leak'
    );
  }

  // 12. Crash recovery restores open LIMIT orders to empty OrderBook & verifies BalanceReservations
  {
    const resting = matchingEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      price: '6000000',
      quantity: '100000000',
    }).takerOrder;
    // Simulate in-memory book wipe + re-recovery
    const book = matchingEngine.getOrderBook('CLEAN-USDT');
    book.evictOrphanOrderNode(resting.id);
    const beforeRecov = book.hasOrder(resting.id);
    const report = matchingEngine.recoverAndVerifyBooks();
    const afterRecov = book.hasOrder(resting.id);
    assert(
      !beforeRecov && afterRecov && report.ordersInserted >= 1,
      '12. Startup book recovery restores missing open LIMIT orders into OrderBook'
    );
    matchingEngine.cancelOrder(resting.id, alice, 'CLEAN-USDT', 'user');
  }

  // 13. Interrupted IOC/MARKET order hydration cleans lock back to available + HYDRATION_IOC_UNLOCK audit
  {
    const stuckId = `stuck-ioc-${crypto.randomUUID().slice(0, 6)}`;
    const availBefore = BigInt(db.createOrGetAccount(alice, 'USDT').balanceAvailable);
    LedgerService.reserveBalance({
      userId: alice,
      currency: 'USDT',
      amountUnits: 5_000_000n,
      sourceType: 'SPOT_ORDER',
      referenceId: stuckId,
      pairId: 'CLEAN-USDT',
    });
    const stuckOrder: Order = {
      id: stuckId,
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'BUY',
      orderType: 'LIMIT',
      timeInForce: 'IOC',
      price: '5000000',
      quantity: '100000000',
      filledQuantity: '20000000',
      status: 'PARTIALLY_FILLED',
      lockedAmount: '5000000',
      lockedCurrency: 'USDT',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    db.orders.set(stuckId, stuckOrder);
    // Serialize + rehydrate through db.hydrateFromPersistedState
    const snap = (db as any).prepareSnapshotPayload();
    (db as any).hydrateFromPersistedState(JSON.parse(snap.jsonStr), 'test-snapshot');
    const hydratedOrder = db.orders.get(stuckId)!;
    const availAfter = BigInt(db.createOrGetAccount(alice, 'USDT').balanceAvailable);
    const hasAudit = db.auditLogs.some(l => l.action === 'HYDRATION_IOC_UNLOCK' && l.resource === `order:${stuckId}`);
    assert(
      hydratedOrder.status === 'CANCELLED' &&
        hydratedOrder.lockedAmount === '0' &&
        availAfter === availBefore &&
        db.createOrGetAccount(alice, 'USDT').balanceLocked === '0' &&
        hasAudit,
      '13. Interrupted IOC partial order auto-unlocks cleanly on state hydration with audit log'
    );
  }

  // 14. Futures Order -> Position reassignment -> EXPLAINED_RESERVED -> Close Position releases 100%
  {
    const fRes = futuresEngine.placeOrder({
      userId: alice,
      pairId: 'CLEAN-USDT',
      side: 'LONG',
      orderType: 'MARKET',
      marginMode: 'ISOLATED',
      leverage: 10,
      quantity: '1', // 1 CLEAN @ 10 USDT = 10 USDT notional -> 1 USDT margin
    });
    const pos = fRes.position!;
    const posResRec = db.getReservationByReference('FUTURES_POSITION', pos.id);
    const diag = ReconciliationService.runReconciliation({
      mode: 'READ_ONLY_AUDIT',
      requesterId: alice,
      requesterRole: 'user',
      targetUserId: alice,
    });
    const usdtRow = diag.currencies.find(c => c.currency === 'USDT');
    assert(
      posResRec?.status === 'ACTIVE' &&
        usdtRow?.status === 'EXPLAINED_RESERVED' &&
        usdtRow.rawDriftVsExpected === '0',
      '14a. Open Futures position reassigns reservation & reports EXPLAINED_RESERVED with 0 expected drift',
      `status=${usdtRow?.status}, driftExp=${usdtRow?.rawDriftVsExpected}`
    );

    futuresEngine.closePosition(alice, pos.id, false);
    const posResClosed = db.getReservationByReference('FUTURES_POSITION', pos.id);
    assert(
      db.createOrGetAccount(alice, 'USDT').balanceLocked === '0' && posResClosed?.status === 'RELEASED',
      '14b. Closing Futures position releases 100% locked margin & closes reservation'
    );
  }

  // 15. Pending Withdrawal creates WITHDRAWAL reservation -> EXPLAINED_RESERVED -> refund releases
  {
    const wdId = `wd-test-${Date.now()}`;
    LedgerService.reserveBalance({
      userId: alice,
      currency: 'IDR',
      amountUnits: 250_000_000n,
      sourceType: 'WITHDRAWAL',
      referenceId: wdId,
    });
    db.fiatTransactions.set(wdId, {
      id: wdId,
      userId: alice,
      type: 'WITHDRAW',
      method: 'BANK_TRANSFER',
      amount: '250000000',
      status: 'PENDING',
      accountNumber: '111',
      accountHolderName: 'Alice',
      idempotencyKey: wdId,
      createdAt: Date.now(),
    });
    const diag = ReconciliationService.runReconciliation({
      mode: 'READ_ONLY_AUDIT',
      requesterId: alice,
      requesterRole: 'user',
      targetUserId: alice,
    });
    const idrRow = diag.currencies.find(c => c.currency === 'IDR');
    assert(
      idrRow?.status === 'EXPLAINED_RESERVED' && idrRow.rawDriftVsExpected === '0',
      '15a. Pending IDR withdrawal explains balanceLocked via EXPLAINED_RESERVED'
    );
    const ftx = db.fiatTransactions.get(wdId)!;
    ftx.status = 'REJECTED';
    db.fiatTransactions.set(wdId, ftx);
    LedgerService.refundLockedWithdrawal({
      userId: alice,
      currency: 'IDR',
      amountUnits: 250_000_000n,
      referenceId: wdId,
      idempotencyKey: `wd-refund-${wdId}`,
    });
    assert(
      db.createOrGetAccount(alice, 'IDR').balanceLocked === '0',
      '15b. Rejected withdrawal refund unlocks 100% IDR locked funds'
    );
  }

  // 16 & 17 & 18. Discrepancy classification + Dry-Run + Fail-Closed Repair vs Unbacked Lock Protection
  {
    const charlie = createTestUser('charlie', 'user');
    LedgerService.deposit(charlie, 'BTC', 100_000_000n, 'c-dep-1', 'c-dep-1');
    LedgerService.deposit(charlie, 'ETH', 100_000_000n, 'c-dep-2', 'c-dep-2');
    LedgerService.deposit(charlie, 'CLEAN', 100_000_000n, 'c-dep-3', 'c-dep-3');
    LedgerService.deposit(charlie, 'USDT', 100_000_000n, 'c-dep-4', 'c-dep-4');

    // (a) Unreleased cancelled order on ETH (PROVABLY_SAFE)
    const cEthId = 'ord-c-eth';
    LedgerService.reserveBalance({ userId: charlie, currency: 'ETH', amountUnits: 20_000_000n, sourceType: 'SPOT_ORDER', referenceId: cEthId, pairId: 'ETH-IDR' });
    db.orders.set(cEthId, {
      id: cEthId, userId: charlie, pairId: 'ETH-IDR', side: 'SELL', orderType: 'LIMIT', timeInForce: 'GTC',
      price: '5000000000', quantity: '20000000', filledQuantity: '0', status: 'CANCELLED', lockedAmount: '20000000', lockedCurrency: 'ETH',
      createdAt: Date.now(), updatedAt: Date.now(),
    });

    // (b) Missing engine order on CLEAN-USDT (PROVABLY_SAFE)
    const cCleanId = 'ord-c-clean';
    LedgerService.reserveBalance({ userId: charlie, currency: 'CLEAN', amountUnits: 10_000_000n, sourceType: 'SPOT_ORDER', referenceId: cCleanId, pairId: 'CLEAN-USDT' });
    db.orders.set(cCleanId, {
      id: cCleanId, userId: charlie, pairId: 'CLEAN-USDT', side: 'SELL', orderType: 'LIMIT', timeInForce: 'GTC',
      price: '20000000', quantity: '10000000', filledQuantity: '0', status: 'NEW', lockedAmount: '10000000', lockedCurrency: 'CLEAN',
      createdAt: Date.now(), updatedAt: Date.now(),
    });

    // (c) Orphaned engine node on USDT (PROVABLY_SAFE)
    const cOrphanId = 'ord-c-orphan';
    matchingEngine.getOrderBook('BTC-USDT').insertOrderIntoBook({
      id: cOrphanId, userId: charlie, pairId: 'BTC-USDT', side: 'BUY', orderType: 'LIMIT', timeInForce: 'GTC',
      price: '50000000000', quantity: '100000', filledQuantity: '0', status: 'CANCELLED', lockedAmount: '500000', lockedCurrency: 'USDT',
      createdAt: Date.now(), updatedAt: Date.now(),
    });

    // (d) Unbacked excess BTC lock (ORPHANED_LEDGER_RESERVATION -> MANUAL_APPROVAL_REQUIRED)
    LedgerService.lockBalance(charlie, 'BTC', 25_000_000n);

    const dry = ReconciliationService.runReconciliation({
      mode: 'DRY_RUN',
      requesterId: adminId,
      requesterRole: 'ADMIN',
      targetUserId: charlie,
    });
    const cats = new Set(dry.discrepancies.map(d => d.category));
    assert(
      cats.has('UNRELEASED_CANCELLED_ORDER') &&
        cats.has('MISSING_ENGINE_ORDER') &&
        cats.has('ORPHANED_ENGINE_ORDER') &&
        cats.has('ORPHANED_LEDGER_RESERVATION') &&
        dry.repairSummary?.appliedCount === 3 &&
        dry.repairSummary?.skippedManualCount === 1,
      '16 & 17. Dry-Run accurately classifies 4 distinct categories without mutating state',
      `cats=${Array.from(cats).join(',')}, safe=${dry.repairSummary?.appliedCount}, manual=${dry.repairSummary?.skippedManualCount}`
    );

    // Check fail-closed for user role
    let blockedNonAdmin = false;
    try {
      ReconciliationService.runReconciliation({
        mode: 'AUTHORIZED_REPAIR',
        requesterId: charlie,
        requesterRole: 'user',
        targetUserId: charlie,
        confirmRepair: true,
        reason: 'non-admin',
      });
    } catch {
      blockedNonAdmin = true;
    }

    const repair = ReconciliationService.runReconciliation({
      mode: 'AUTHORIZED_REPAIR',
      requesterId: adminId,
      requesterRole: 'ADMIN',
      targetUserId: charlie,
      confirmRepair: true,
      reason: 'Unit test authorized repair',
    });

    assert(
      blockedNonAdmin &&
        repair.repairSummary?.appliedCount === 3 &&
        repair.repairSummary?.skippedManualCount === 1 &&
        db.createOrGetAccount(charlie, 'ETH').balanceLocked === '0' &&
        matchingEngine.getOrderBook('CLEAN-USDT').hasOrder(cCleanId) &&
        !matchingEngine.getOrderBook('BTC-USDT').hasOrder(cOrphanId) &&
        db.createOrGetAccount(charlie, 'BTC').balanceLocked === '25000000',
      '18. AUTHORIZED_REPAIR fixes all 3 PROVABLY_SAFE items while protecting unbacked BTC ORPHANED_LEDGER_RESERVATION',
      `ethLocked=${db.createOrGetAccount(charlie, 'ETH').balanceLocked}, btcLocked=${db.createOrGetAccount(charlie, 'BTC').balanceLocked}`
    );

    // Clean up charlie test locks so global ledger audit stays pure
    LedgerService.unlockBalanceUpToLocked(charlie, 'BTC', 25_000_000n);
    matchingEngine.cancelOrder(cCleanId, charlie, 'CLEAN-USDT', 'ADMIN');
  }

  // 19. 18-Decimal Meme Coin OrderBook & Ledger Precision Test (0.000000000000000321)
  {
    const whale = createTestUser('meme-buyer', 'user');
    const seller = createTestUser('meme-seller', 'user');
    const initialQuote = PrecisionMath.parseToUnits('1000', 18);
    const initialBase = PrecisionMath.parseToUnits('1000000000', 6); // 1B PEPE18
    LedgerService.deposit(whale, 'USDT18', initialQuote, 'm1', 'm1');
    LedgerService.deposit(seller, 'PEPE18', initialBase, 'm2', 'm2');

    const exactPrice = PrecisionMath.parseToUnits('0.000000000000000321', 18); // 321n
    const qty1 = PrecisionMath.parseToUnits('10000000', 6); // 10,000,000 PEPE18
    const qty2 = PrecisionMath.parseToUnits('4000000', 6);  // 4,000,000 PEPE18 partial fill

    const ask = matchingEngine.placeOrder({
      userId: seller,
      pairId: 'PEPE18-USDT18',
      side: 'SELL',
      orderType: 'LIMIT',
      price: exactPrice.toString(),
      quantity: qty1.toString(),
    });
    const bid = matchingEngine.placeOrder({
      userId: whale,
      pairId: 'PEPE18-USDT18',
      side: 'BUY',
      orderType: 'LIMIT',
      price: exactPrice.toString(),
      quantity: qty2.toString(),
    });
    matchingEngine.cancelOrder(ask.takerOrder.id, seller, 'PEPE18-USDT18', 'user');

    const formattedPrice = PrecisionMath.formatFromUnits(BigInt(ask.trades?.[0]?.price || ask.takerOrder.price), 18);
    const globalInv = LedgerService.verifyGlobalInvariants();

    assert(
      exactPrice === 321n &&
        formattedPrice === '0.000000000000000321' &&
        bid.trades.length === 1 &&
        db.createOrGetAccount(whale, 'USDT18').balanceLocked === '0' &&
        db.createOrGetAccount(seller, 'PEPE18').balanceLocked === '0' &&
        globalInv.isConsistent &&
        checkConservation(whale, 'PEPE18', qty2),
      '19. 18-decimal meme pair (0.000000000000000321) settles exact BigInt amounts & passes global ledger invariants',
      `formatted=${formattedPrice}, consistent=${globalInv.isConsistent}`
    );
  }

  console.log('\n================================================================');
  console.log(`BALANCE & SYNC TEST SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  process.exit(failed > 0 ? 1 : 0);
}

runSuite().catch(err => {
  console.error('Test fatal error:', err);
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
