/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * test_performance_optimizations.ts
 * Comprehensive unit & integration verification for DIMONEX Phase 2-4 performance optimizations:
 * 1. NEW limit orders across multiple pairs
 * 2. PARTIALLY_FILLED orders
 * 3. FILLED orders
 * 4. CANCELLED orders (manual cancel + IOC)
 * 5. Repeated partial fills on the same order (zero double counting)
 * 6. Restart restore (hydrateFromPersistedState)
 * 7. Recovery & reconciliation (reconcileOpenOrderIndexes)
 * 8. Multi-pair accuracy (ALL, BTC-IDR, ETH-IDR, USDT-IDR, unknown pair)
 * 9. Multi-user & role cache isolation on /api/mm/snapshot & /api/mm/overview
 * 10. Concurrent HTTP polling requests under Promise.all
 * 11. Bot executors placing & cancelling open orders via O(open_pair) index
 * 12. Matching engine under load + double-entry ledger invariant verification
 */

import http from 'http';
import crypto from 'crypto';
import express from 'express';
import { db, PersistedExchangeState } from '../db/database.js';
import { AuthService } from '../auth/AuthService.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { engineTelemetry } from '../engine/EngineTelemetry.js';
import { mmConsoleRouter, buildMmOverviewData, getBotOrdersFast, resetMmConsoleCaches } from '../routes/mmConsole.js';
import { AdvancedMarketMakerBotExecutor } from '../services/bots/AdvancedMarketMakerBot.js';
import { SmartHftLadderBotExecutor } from '../services/bots/SmartHftLadderBot.js';
import { timeframeAnalyticsService } from '../services/analytics/TimeframeAnalyticsService.js';
import { portfolioRebalanceService } from '../services/rebalance/PortfolioRebalanceService.js';
import { BotInstance, Order, Trade } from '../db/types.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string) {
  if (condition) {
    console.log(`  ✓ PASS: ${label}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

function groundTruthOpenOrderCount(pairFilter = 'ALL'): number {
  let count = 0;
  for (const o of db.orders.values()) {
    if (
      (pairFilter === 'ALL' || o.pairId === pairFilter) &&
      (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED')
    ) {
      count++;
    }
  }
  return count;
}

function legacyGetBotOrders(botOrderIds: Set<string>, limit = 200): Order[] {
  const botOrders: Order[] = [];
  for (const o of db.orders.values()) {
    if (botOrderIds.has(o.id) || (o.clientOrderId && o.clientOrderId.startsWith('bot-'))) {
      botOrders.push(o);
    }
  }
  botOrders.sort((a, b) => b.createdAt - a.createdAt);
  return botOrders.slice(0, limit);
}

function legacyBot24hStats(user: any, botOrderIds: Set<string>, nowMs: number) {
  const dayAgo = nowMs - 24 * 60 * 60 * 1000;
  let vol = 0n;
  let count = 0;
  for (let i = db.trades.length - 1; i >= 0; i--) {
    const trade = db.trades[i];
    if (!trade) continue;
    if (trade.createdAt < dayAgo) break;
    const isBotTrade =
      botOrderIds.has(trade.makerOrderId) ||
      botOrderIds.has(trade.takerOrderId) ||
      trade.makerUserId?.startsWith('bot-') ||
      trade.takerUserId?.startsWith('bot-') ||
      trade.makerUserId === user.id ||
      trade.takerUserId === user.id;
    if (isBotTrade) {
      count++;
      const pair = db.tradingPairs.get(trade.pairId);
      const baseDec = pair ? pair.baseDecimals : 8;
      vol += (BigInt(trade.price) * BigInt(trade.quantity)) / (10n ** BigInt(baseDec));
    }
  }
  return { vol, count };
}

function createTestUser(id: string, email: string, role: 'USER' | 'MM' | 'ADMIN') {
  const salt = db.generateSalt();
  const user = {
    id,
    email,
    passwordSalt: salt,
    passwordHash: db.hashPassword('TestPass2026!', salt),
    role,
    status: 'active' as const,
    isTotpEnabled: false,
    failedLoginAttempts: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  db.users.set(id, user);
  LedgerService.deposit(id, 'IDR', 50_000_000_000_000n, `init-idr-${id}`, `init-idr-${id}`);
  LedgerService.deposit(id, 'BTC', 100_000_000_000n, `init-btc-${id}`, `init-btc-${id}`);
  LedgerService.deposit(id, 'ETH', 500_000_000_000n, `init-eth-${id}`, `init-eth-${id}`);
  LedgerService.deposit(id, 'USDT', 5_000_000_000_000n, `init-usdt-${id}`, `init-usdt-${id}`);
  return user;
}

function createTestToken(userId: string): string {
  const token = `tok-perf-${userId}-${crypto.randomBytes(6).toString('hex')}`;
  db.sessions.set(token, {
    userId,
    token,
    device: 'perf-test',
    ip: '127.0.0.1',
    expiresAt: Date.now() + 3600_000,
  });
  return token;
}

async function runHttpRequest(
  baseUrl: string,
  reqPath: string,
  token: string
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function runTests() {
  console.log('================================================================');
  console.log('   DIMONEX PERFORMANCE OPTIMIZATIONS — UNIT & INTEGRATION SUITE ');
  console.log('================================================================\n');

  const suffix = Date.now().toString(36);
  const makerA = createTestUser(`perf-maker-a-${suffix}`, `makerA.${suffix}@dimonex.id`, 'MM');
  const makerB = createTestUser(`perf-maker-b-${suffix}`, `makerB.${suffix}@dimonex.id`, 'MM');
  const traderC = createTestUser(`perf-trader-c-${suffix}`, `traderC.${suffix}@dimonex.id`, 'USER');
  const adminU = createTestUser(`perf-admin-${suffix}`, `admin.${suffix}@dimonex.id`, 'ADMIN');

  // Use dedicated far-from-spread prices on BTC-IDR, ETH-IDR, USDT-IDR or dedicated isolated pairs?
  // Using real pairs (with distinct price levels outside existing book) + reconciling first:
  db.reconcileOpenOrderIndexes();
  const baseAll = groundTruthOpenOrderCount('ALL');
  const baseBtc = groundTruthOpenOrderCount('BTC-IDR');
  const baseEth = groundTruthOpenOrderCount('ETH-IDR');
  const baseUsdt = groundTruthOpenOrderCount('USDT-IDR');

  assert(
    db.getOpenOrderCount('ALL') === baseAll &&
      db.getOpenOrderCount('BTC-IDR') === baseBtc &&
      db.getOpenOrderCount('ETH-IDR') === baseEth &&
      db.getOpenOrderCount('USDT-IDR') === baseUsdt,
    'Baseline open order counters match full-scan ground truth'
  );

  // ------------------------------------------------------------------
  // SCENARIO 1: NEW limit orders across multiple pairs
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 1: NEW Limit Orders Across Multiple Pairs ---');
  const p1 = matchingEngine.placeOrder({
    userId: makerA.id,
    pairId: 'BTC-IDR',
    side: 'BUY',
    orderType: 'LIMIT',
    price: '50000000000', // Rp 500M (far below market -> stays NEW)
    quantity: '10000000',
    clientOrderId: `bot-test-btc-${suffix}`,
  });
  const p2 = matchingEngine.placeOrder({
    userId: makerA.id,
    pairId: 'ETH-IDR',
    side: 'BUY',
    orderType: 'LIMIT',
    price: '1000000000', // Rp 10M -> stays NEW
    quantity: '50000000',
  });
  const p3 = matchingEngine.placeOrder({
    userId: makerB.id,
    pairId: 'USDT-IDR',
    side: 'SELL',
    orderType: 'LIMIT',
    price: '9999000', // Rp 99,990 -> stays NEW
    quantity: '50000000',
    clientOrderId: `bot-test-usdt-${suffix}`,
  });

  assert(db.getOpenOrderCount('ALL') === baseAll + 3, 'Global open orders incremented by 3 NEW orders');
  assert(db.getOpenOrderCount('BTC-IDR') === baseBtc + 1, 'BTC-IDR open orders incremented by 1');
  assert(db.getOpenOrderCount('ETH-IDR') === baseEth + 1, 'ETH-IDR open orders incremented by 1');
  assert(db.getOpenOrderCount('USDT-IDR') === baseUsdt + 1, 'USDT-IDR open orders incremented by 1');
  assert(
    engineTelemetry.getTelemetry(60, 'ALL').summary.openOrdersCount === groundTruthOpenOrderCount('ALL'),
    'EngineTelemetry ALL openOrdersCount matches ground truth after NEW orders'
  );

  // ------------------------------------------------------------------
  // SCENARIO 2 & 5: PARTIALLY_FILLED & Repeated Partial Fills (Zero Double Counting)
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 2 & 5: Repeated Partial Fills on Same Order ---');
  // Place a 0.6 BTC resting ASK at isolated high price 450,000,000,000 (Rp 4.5B) if clear,
  // or check book max ask + 100_000_000n.
  const btcBook = matchingEngine.getOrderBook('BTC-IDR');
  const maxBtcAsk = btcBook.asks.length > 0 ? BigInt(btcBook.asks[btcBook.asks.length - 1].price) : 200_000_000_000n;
  const isoPairId = `PERF-IDR-${suffix}`;
  db.tradingPairs.set(isoPairId, {
    id: isoPairId,
    baseCurrency: 'BTC',
    quoteCurrency: 'IDR',
    baseDecimals: 8,
    quoteDecimals: 2,
    minOrderSize: '1000',
    maxOrderSize: '10000000000',
    makerFeeBps: 10,
    takerFeeBps: 20,
    isActive: true,
    isHalted: false,
    lastPrice: '150000000000',
    high24h: '150000000000',
    low24h: '150000000000',
    volume24h: '0',
    priceChange24h: '0',
  });

  const isoMaker = matchingEngine.placeOrder({
    userId: makerA.id,
    pairId: isoPairId,
    side: 'SELL',
    orderType: 'LIMIT',
    price: '150000000000',
    quantity: '60000000', // 0.6 BTC
    clientOrderId: `bot-iso-${suffix}`,
  });

  assert(db.getOpenOrderCount(isoPairId) === 1, 'Isolated pair starts with 1 open order');
  assert(
    engineTelemetry.getTelemetry(60, isoPairId).summary.openOrdersCount === 1,
    'Telemetry shows 1 open order for isolated pair'
  );

  // Execute 5 partial fills of 0.1 BTC each -> stays PARTIALLY_FILLED, count MUST stay 1
  for (let k = 1; k <= 5; k++) {
    const taker = matchingEngine.placeOrder({
      userId: makerB.id,
      pairId: isoPairId,
      side: 'BUY',
      orderType: 'LIMIT',
      price: '150000000000',
      quantity: '10000000', // 0.1 BTC
    });
    assert(taker.trades.length === 1, `Partial fill #${k} matched 1 trade`);
    const refreshedMaker = db.orders.get(isoMaker.takerOrder.id)!;
    assert(
      refreshedMaker.status === 'PARTIALLY_FILLED' &&
        db.getOpenOrderCount(isoPairId) === 1 &&
        groundTruthOpenOrderCount(isoPairId) === 1,
      `Partial fill #${k}: order remains PARTIALLY_FILLED with exact openOrdersCount=1 (no double counting)`
    );
  }

  // ------------------------------------------------------------------
  // SCENARIO 3: Final FILLED order decrements open order count to 0
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 3: Final Full Fill Transitions to FILLED ---');
  matchingEngine.placeOrder({
    userId: makerB.id,
    pairId: isoPairId,
    side: 'BUY',
    orderType: 'LIMIT',
    price: '150000000000',
    quantity: '10000000', // Remaining 0.1 BTC
  });
  assert(
    db.orders.get(isoMaker.takerOrder.id)?.status === 'FILLED',
    'Maker order status transitioned to FILLED after 6th fill'
  );
  assert(
    db.getOpenOrderCount(isoPairId) === 0 && groundTruthOpenOrderCount(isoPairId) === 0,
    'Isolated pair openOrdersCount dropped to 0 after FILLED'
  );
  assert(
    engineTelemetry.getTelemetry(60, isoPairId).summary.openOrdersCount === 0,
    'Telemetry openOrdersCount dropped to 0 after FILLED'
  );

  // ------------------------------------------------------------------
  // SCENARIO 4: CANCELLED orders (explicit cancel + IOC expiry)
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 4: CANCELLED Orders & IOC Expiry ---');
  matchingEngine.cancelOrder(p1.takerOrder.id, makerA.id, 'BTC-IDR', 'MM');
  matchingEngine.cancelOrder(p2.takerOrder.id, makerA.id, 'ETH-IDR', 'MM');
  matchingEngine.cancelOrder(p3.takerOrder.id, makerB.id, 'USDT-IDR', 'MM');
  // Unmatched IOC order should cancel cleanly without remaining in openOrderIds
  const iocUnmatched = matchingEngine.placeOrder({
    userId: makerA.id,
    pairId: isoPairId,
    side: 'BUY',
    orderType: 'LIMIT',
    timeInForce: 'IOC',
    price: '140000000000',
    quantity: '5000000',
  });
  assert(iocUnmatched.takerOrder.status === 'CANCELLED', 'Unmatched IOC immediately CANCELLED');
  assert(
    db.getOpenOrderCount('ALL') === baseAll &&
      db.getOpenOrderCount('BTC-IDR') === baseBtc &&
      db.getOpenOrderCount('ETH-IDR') === baseEth &&
      db.getOpenOrderCount('USDT-IDR') === baseUsdt &&
      db.getOpenOrderCount(isoPairId) === 0,
    'After cancellations, all per-pair and global open counts return to exact baseline'
  );

  // ------------------------------------------------------------------
  // SCENARIO 6 & 7: Restart Restore & Recovery / Reconciliation
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 6 & 7: Restart Restore & Reconciliation ---');
  const openBeforeRestore = matchingEngine.placeOrder({
    userId: makerA.id,
    pairId: isoPairId,
    side: 'BUY',
    orderType: 'LIMIT',
    price: '141000000000',
    quantity: '25000000',
    clientOrderId: `bot-restore-${suffix}`,
  });
  assert(db.getOpenOrderCount(isoPairId) === 1, '1 open order active before snapshot round-trip');

  // Serialize subset of persisted state and re-hydrate via db.hydrateFromPersistedState
  const snapshotOrders = Array.from(db.orders.entries());
  const savedState: PersistedExchangeState = {
    version: 1,
    savedAt: Date.now(),
    users: Array.from(db.users.entries()),
    kyc: Array.from(db.kyc.entries()),
    ledgerAccounts: Array.from(db.ledgerAccounts.entries()),
    accountIndex: Array.from(db.accountIndex.entries()),
    journalTransactions: Array.from(db.journalTransactions.entries()),
    journalIdempotencyIndex: Array.from(db.journalIdempotencyIndex.entries()),
    ledgerEntries: [...db.ledgerEntries],
    tradingPairs: Array.from(db.tradingPairs.entries()),
    orders: snapshotOrders,
    trades: [...db.trades],
    fiatTransactions: Array.from(db.fiatTransactions.entries()),
    cryptoTransactions: Array.from(db.cryptoTransactions.entries()),
    apiKeys: Array.from(db.apiKeys.entries()),
    auditLogs: [...db.auditLogs],
    sessions: Array.from(db.sessions.entries()),
    botInstances: Array.from(db.botInstances.entries()),
    riskControls: db.riskControls,
  };

  db.openOrderIds.clear();
  db.openOrderIdsByPair.clear();
  db.openOrderIdsByUser.clear();
  const rehydrated = db.hydrateFromPersistedState(savedState, 'test-restart-restore');
  assert(rehydrated, 'hydrateFromPersistedState succeeded');
  assert(
    db.getOpenOrderCount(isoPairId) === 1 &&
      db.getOpenOrderCount('ALL') === groundTruthOpenOrderCount('ALL') &&
      engineTelemetry.getTelemetry(60, isoPairId).summary.openOrdersCount === 1,
    'After restart restore, global & per-pair open order counters and telemetry match ground truth'
  );

  // Test reconcileOpenOrderIndexes after manual perturbation
  db.openOrderIds.delete(openBeforeRestore.takerOrder.id);
  assert(db.getOpenOrderCount('ALL') !== groundTruthOpenOrderCount('ALL'), 'Detected perturbed index before reconciliation');
  const rec = db.reconcileOpenOrderIndexes();
  assert(
    rec.openOrders === groundTruthOpenOrderCount('ALL') &&
      db.getOpenOrderCount(isoPairId) === 1,
    'reconcileOpenOrderIndexes restored 100% accuracy'
  );
  const restoredOrder = db.orders.get(openBeforeRestore.takerOrder.id)!;
  matchingEngine.getOrderBook(isoPairId).restoreSideOrders('BUY', [restoredOrder]);
  matchingEngine.cancelOrder(openBeforeRestore.takerOrder.id, makerA.id, isoPairId, 'MM');

  // ------------------------------------------------------------------
  // SCENARIO 8: Multi-Pair Telemetry Accuracy & Nonexistent Pair
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 8: Multi-Pair Telemetry Accuracy ---');
  const pUnknown = engineTelemetry.getTelemetry(60, 'DOES-NOT-EXIST');
  assert(pUnknown.summary.openOrdersCount === 0, 'Nonexistent pair returns openOrdersCount === 0 cleanly');
  const tAll = engineTelemetry.getTelemetry(60, 'ALL');
  const tBtc = engineTelemetry.getTelemetry(60, 'BTC-IDR');
  assert(
    tAll.summary.openOrdersCount === groundTruthOpenOrderCount('ALL') &&
      tBtc.summary.openOrdersCount === groundTruthOpenOrderCount('BTC-IDR'),
    'Multi-pair telemetry matches exact ground-truth open order counts'
  );

  // ------------------------------------------------------------------
  // SCENARIO 9 & 10: Multi-User / Role Cache Isolation & Concurrent HTTP Requests
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 9 & 10: Cache Isolation & Concurrent Requests ---');
  const botAId = `bot-perf-a-${suffix}`;
  const botBId = `bot-perf-b-${suffix}`;
  const ordAId = `ord-perf-bot-a-${suffix}`;
  const ordBId = `ord-perf-bot-b-${suffix}`;
  const tradeAId = `trd-perf-a-${suffix}`;
  const tradeBId = `trd-perf-b-${suffix}`;
  const nowTs = Date.now();

  db.orders.set(ordAId, {
    id: ordAId,
    userId: makerA.id,
    pairId: isoPairId,
    side: 'BUY',
    orderType: 'LIMIT',
    timeInForce: 'GTC',
    price: '150000000000',
    quantity: '10000000',
    filledQuantity: '10000000',
    status: 'FILLED',
    lockedAmount: '15000000000',
    lockedCurrency: 'IDR',
    clientOrderId: `bot-a-${suffix}`,
    createdAt: nowTs - 1000,
    updatedAt: nowTs - 1000,
  });
  db.orders.set(ordBId, {
    id: ordBId,
    userId: makerB.id,
    pairId: isoPairId,
    side: 'SELL',
    orderType: 'LIMIT',
    timeInForce: 'GTC',
    price: '150000000000',
    quantity: '20000000',
    filledQuantity: '20000000',
    status: 'FILLED',
    lockedAmount: '20000000',
    lockedCurrency: 'BTC',
    clientOrderId: `bot-b-${suffix}`,
    createdAt: nowTs - 500,
    updatedAt: nowTs - 500,
  });
  db.trades.push(
    {
      id: tradeAId,
      pairId: isoPairId,
      makerOrderId: ordAId,
      takerOrderId: 'external-taker-a',
      makerUserId: makerA.id,
      takerUserId: traderC.id,
      price: '150000000000',
      quantity: '10000000',
      quoteVolume: '15000000000',
      makerFee: '15000000',
      takerFee: '30000000',
      takerSide: 'SELL',
      createdAt: nowTs - 800,
    },
    {
      id: tradeBId,
      pairId: isoPairId,
      makerOrderId: ordBId,
      takerOrderId: 'external-taker-b',
      makerUserId: makerB.id,
      takerUserId: traderC.id,
      price: '150000000000',
      quantity: '20000000',
      quoteVolume: '30000000000',
      makerFee: '30000000',
      takerFee: '60000000',
      takerSide: 'BUY',
      createdAt: nowTs - 400,
    }
  );

  const botA: BotInstance = {
    id: botAId,
    name: `Bot Owner A ${suffix}`,
    botType: 'ORDER_BOT',
    pairId: isoPairId,
    environment: 'DEMO',
    ownerUserId: makerA.id,
    accountId: makerA.id,
    version: 1,
    status: 'READY',
    lastHeartbeat: nowTs,
    stats: { ordersSubmitted: 1, ordersAccepted: 1, ordersFilled: 1, executedVolume: '10000000', totalTrades: 1 },
    deployedOrderIds: [ordAId],
    logs: [],
    createdBy: makerA.email,
    createdAt: nowTs,
    updatedAt: nowTs,
  };
  const botB: BotInstance = {
    id: botBId,
    name: `Bot Owner B ${suffix}`,
    botType: 'ORDER_BOT',
    pairId: isoPairId,
    environment: 'DEMO',
    ownerUserId: makerB.id,
    accountId: makerB.id,
    version: 1,
    status: 'READY',
    lastHeartbeat: nowTs,
    stats: { ordersSubmitted: 1, ordersAccepted: 1, ordersFilled: 1, executedVolume: '20000000', totalTrades: 1 },
    deployedOrderIds: [ordBId],
    logs: [],
    createdBy: makerB.email,
    createdAt: nowTs,
    updatedAt: nowTs,
  };
  db.botInstances.set(botA.id, botA);
  db.botInstances.set(botB.id, botB);
  resetMmConsoleCaches();

  // Compare buildMmOverviewData against legacy calculation
  const ovA = buildMmOverviewData(makerA);
  const legA = legacyBot24hStats(makerA, ovA.botOrderIds, Date.now());
  assert(
    ovA.overview.bot24hVolumeQuoteUnits === legA.vol.toString() &&
      ovA.overview.bot24hTradesCount === legA.count,
    `buildMmOverviewData matches legacy 24h volume & count exactly for makerA (${ovA.overview.bot24hVolumeQuoteUnits})`
  );

  // Re-run incrementally after appending a new trade
  const ordA2Id = `ord-perf-bot-a2-${suffix}`;
  db.orders.set(ordA2Id, {
    ...db.orders.get(ordAId)!,
    id: ordA2Id,
    createdAt: Date.now(),
  });
  botA.deployedOrderIds.push(ordA2Id);
  db.trades.push({
    id: `trd-perf-a2-${suffix}`,
    pairId: isoPairId,
    makerOrderId: ordA2Id,
    takerOrderId: 'external-taker-a2',
    makerUserId: makerA.id,
    takerUserId: traderC.id,
    price: '150000000000',
    quantity: '5000000',
    quoteVolume: '7500000000',
    makerFee: '7500000',
    takerFee: '15000000',
    takerSide: 'SELL',
    createdAt: Date.now(),
  });
  const ovAInc = buildMmOverviewData(makerA);
  const legAInc = legacyBot24hStats(makerA, ovAInc.botOrderIds, Date.now());
  assert(
    ovAInc.overview.bot24hVolumeQuoteUnits === legAInc.vol.toString() &&
      ovAInc.overview.bot24hTradesCount === legAInc.count,
    'Incremental 24h aggregation after new trade matches legacy full scan 100%'
  );

  // Compare getBotOrdersFast vs legacyGetBotOrders
  const fastOrders = getBotOrdersFast(ovAInc.botOrderIds, 200);
  const legacyOrders = legacyGetBotOrders(ovAInc.botOrderIds, 200);
  assert(
    fastOrders.length === legacyOrders.length &&
      fastOrders.every((o, idx) => o.id === legacyOrders[idx].id),
    `getBotOrdersFast returns exact same ${fastOrders.length} top orders in identical timestamp order as legacy scan`
  );

  // Spin up ephemeral Express app with mmConsoleRouter to test HTTP isolation & concurrency
  const app = express();
  app.use(express.json());
  app.use('/api/mm', mmConsoleRouter);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const tokA = createTestToken(makerA.id);
    const tokB = createTestToken(makerB.id);
    const tokC = createTestToken(traderC.id);
    const tokAdmin = createTestToken(adminU.id);

    const [snapA, snapB, snapC, snapAdmin] = await Promise.all([
      runHttpRequest(baseUrl, '/api/mm/snapshot?environment=DEMO', tokA),
      runHttpRequest(baseUrl, '/api/mm/snapshot?environment=DEMO', tokB),
      runHttpRequest(baseUrl, '/api/mm/snapshot?environment=DEMO', tokC),
      runHttpRequest(baseUrl, '/api/mm/snapshot?environment=DEMO', tokAdmin),
    ]);

    assert(snapA.status === 200 && snapB.status === 200 && snapAdmin.status === 200, 'MM and Admin snapshots succeed');
    assert(snapC.status === 403, 'Regular USER rejected with HTTP 403 on /api/mm/snapshot');

    const aBotIds = new Set((snapA.body.instances || []).map((b: any) => b.id));
    const bBotIds = new Set((snapB.body.instances || []).map((b: any) => b.id));
    const adminBotIds = new Set((snapAdmin.body.instances || []).map((b: any) => b.id));
    assert(
      aBotIds.has(botAId) && !aBotIds.has(botBId),
      'Cache isolation: MM user A sees Bot A and NEVER sees Bot B'
    );
    assert(
      bBotIds.has(botBId) && !bBotIds.has(botAId),
      'Cache isolation: MM user B sees Bot B and NEVER sees Bot A'
    );
    assert(
      adminBotIds.has(botAId) && adminBotIds.has(botBId),
      'Admin sees both Bot A and Bot B'
    );

    // Role upgrade cache isolation test (same userId promoted from MM to ADMIN)
    makerA.role = 'ADMIN';
    const snapAUpgraded = await runHttpRequest(baseUrl, '/api/mm/snapshot?environment=DEMO', tokA);
    const aUpgradedIds = new Set((snapAUpgraded.body.instances || []).map((b: any) => b.id));
    assert(
      aUpgradedIds.has(botAId) && aUpgradedIds.has(botBId),
      'Role isolation: changing same user role MM -> ADMIN bypasses MM cache and exposes full admin scope'
    );
    makerA.role = 'MM';

    // Concurrent HTTP burst across telemetry, snapshot, analytics, performance metrics
    const burstReqs: Promise<{ status: number; body: any }>[] = [];
    for (let i = 0; i < 10; i++) {
      burstReqs.push(runHttpRequest(baseUrl, '/api/mm/engine/telemetry?windowSec=60&pairId=ALL', tokAdmin));
      burstReqs.push(runHttpRequest(baseUrl, '/api/mm/snapshot?environment=DEMO', tokB));
      burstReqs.push(runHttpRequest(baseUrl, `/api/mm/analytics/${isoPairId}?timeframe=15m`, tokAdmin));
      burstReqs.push(runHttpRequest(baseUrl, `/api/mm/performance/metrics?pairId=${isoPairId}&timeframe=24H`, tokA));
    }
    const burstRes = await Promise.all(burstReqs);
    const allOk = burstRes.every(r => r.status === 200 && r.body && !r.body.error);
    assert(allOk, `Concurrent burst (${burstRes.length} parallel requests) returned HTTP 200 consistently`);

    // Verify TimeframeAnalyticsService repeated call matches initial call cleanly
    const r1 = timeframeAnalyticsService.analyze('BTC-IDR', '15m');
    const r2 = timeframeAnalyticsService.analyze('BTC-IDR', '15m');
    assert(
      r1.regime === r2.regime && r1.indicators.rsi14 === r2.indicators.rsi14 && r1.indicators.ema.ema20 === r2.indicators.ema.ema20,
      'Memoized TimeframeAnalyticsService returns exact identical technical indicators'
    );

    // Verify PortfolioRebalanceService repeated call matches initial call cleanly
    const pm1 = portfolioRebalanceService.getPerformanceMetrics(makerA.id, isoPairId, '24H');
    const pm2 = portfolioRebalanceService.getPerformanceMetrics(makerA.id, isoPairId, '24H');
    assert(
      pm1.summary.totalTradesCount === pm2.summary.totalTradesCount &&
        pm1.summary.totalVolumeQuoteIdr === pm2.summary.totalVolumeQuoteIdr,
      'Optimized PortfolioRebalanceService.getPerformanceMetrics returns identical summary'
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  // ------------------------------------------------------------------
  // SCENARIO 11: Bots Placing & Cancelling Open Orders via O(open_pair)
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 11: Bot Executors Placing & Cancelling Orders ---');
  const advBot: BotInstance = {
    id: `bot-amm-test-${suffix}`,
    name: 'Test AMM Bot',
    botType: 'ADVANCED_MM',
    pairId: isoPairId,
    environment: 'DEMO',
    ownerUserId: makerA.id,
    accountId: makerA.id,
    version: 1,
    status: 'RUNNING',
    lastHeartbeat: Date.now(),
    advancedMMConfig: {
      account_id: makerA.id,
      pair_id: isoPairId,
      timeframe: '15m',
      bid_levels: 3,
      ask_levels: 3,
      bid_base_quantity: '0.01',
      ask_base_quantity: '0.01',
      quantity_distribution: 'FLAT',
      spread_min_bps: 20,
      spread_max_bps: 100,
      price_offset_bps: 0,
      order_refresh_interval_ms: 2500,
      maximum_open_orders: 20,
      spacing_mode: 'LINEAR',
      adaptive_quoting_enabled: false,
      volatility_monitoring_enabled: false,
      inventory_rebalancing_enabled: false,
      dynamic_spread_enabled: false,
      market_regime_detection_enabled: false,
      risk_protection_enabled: false,
      maximum_inventory: '10',
      maximum_order_value_quote: '500000000',
      maximum_exposure_quote: '2000000000',
      maximum_daily_loss_quote: '100000000',
      maximum_price_deviation_pct: 20,
      minimum_available_balance_quote: '10000',
      emergency_stop: false,
      activeOrderIds: [],
      riskWarnings: [],
    },
    stats: { ordersSubmitted: 0, ordersAccepted: 0, ordersFilled: 0, executedVolume: '0', totalTrades: 0 },
    deployedOrderIds: [],
    logs: [],
    createdBy: makerA.email,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  // Place an unrelated resting order on isoPairId from makerB to ensure bot cancel ONLY cancels bot's own orders
  const bystanderOrder = matchingEngine.placeOrder({
    userId: makerB.id,
    pairId: isoPairId,
    side: 'BUY',
    orderType: 'LIMIT',
    price: '120000000000',
    quantity: '10000000',
  });

  const noopLog = () => {};
  AdvancedMarketMakerBotExecutor.executeTick(advBot, noopLog);
  const openAfterAmm = db.getOpenOrderCount(isoPairId);
  assert(
    openAfterAmm > 1 && openAfterAmm === groundTruthOpenOrderCount(isoPairId),
    `AdvancedMarketMakerBot placed ${openAfterAmm - 1} orders cleanly with exact open index count`
  );

  const cancelledAmm = AdvancedMarketMakerBotExecutor.cancelOpenOrders(advBot, noopLog, 'test-cancel');
  assert(
    cancelledAmm >= 1 && db.getOpenOrderCount(isoPairId) === 1 && db.orders.get(bystanderOrder.takerOrder.id)?.status === 'NEW',
    `AdvancedMarketMakerBot cancelled all ${cancelledAmm} bot orders via pair index without touching bystander order`
  );

  // Also test SmartHftLadderBot cancel via pair index
  const shftBotId = `bot-shft-test-${suffix}`;
  const shftSnippet = shftBotId.slice(4, 10);
  const shftOrd = matchingEngine.placeOrder({
    userId: makerA.id,
    pairId: isoPairId,
    side: 'SELL',
    orderType: 'LIMIT',
    price: '180000000000',
    quantity: '5000000',
    clientOrderId: `bot-shft-${shftSnippet}-test`,
  });
  const shftBot: BotInstance = {
    id: shftBotId,
    name: 'Test SHFT Bot',
    botType: 'SMART_HFT_LADDER',
    pairId: isoPairId,
    environment: 'DEMO',
    ownerUserId: makerA.id,
    accountId: makerA.id,
    version: 1,
    status: 'STOPPED',
    lastHeartbeat: Date.now(),
    smartHftConfig: {
      account_id: makerA.id,
      timeframe: '15m',
      pattern: 'RECTANGLE',
      total_orders: 10,
      bound_percentage: 2,
      min_price_bound: '140000000000',
      max_price_bound: '160000000000',
      min_buy_lot: '0.01',
      max_buy_lot: '0.05',
      min_sell_lot: '0.01',
      max_sell_lot: '0.05',
      min_spread_bps: 20,
      reprice_interval_ms: 4000,
      activeOrderIds: [shftOrd.takerOrder.id],
    },
    stats: { ordersSubmitted: 1, ordersAccepted: 1, ordersFilled: 0, executedVolume: '0', totalTrades: 0 },
    deployedOrderIds: [shftOrd.takerOrder.id],
    logs: [],
    createdBy: makerA.email,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const shftCancelled = SmartHftLadderBotExecutor.cancelOpenBotOrders(shftBot, noopLog);
  assert(
    shftCancelled === 1 && db.orders.get(shftOrd.takerOrder.id)?.status === 'CANCELLED' && db.getOpenOrderCount(isoPairId) === 1,
    'SmartHftLadderBot cancelled its open order via pair index while keeping bystander order open'
  );
  matchingEngine.cancelOrder(bystanderOrder.takerOrder.id, makerB.id, isoPairId, 'MM');

  // ------------------------------------------------------------------
  // SCENARIO 12: Matching Engine Under Load + Ledger Invariants
  // ------------------------------------------------------------------
  console.log('\n--- Scenario 12: Matching Engine Under Load & Double-Entry Invariants ---');
  const placedLoadIds: string[] = [];
  for (let i = 0; i < 400; i++) {
    const res = matchingEngine.placeOrder({
      userId: makerA.id,
      pairId: isoPairId,
      side: 'SELL',
      orderType: 'LIMIT',
      price: (160_000_000_000n + BigInt((i % 20) * 100_000)).toString(),
      quantity: '200000',
    });
    placedLoadIds.push(res.takerOrder.id);
  }
  for (let i = 0; i < 300; i++) {
    matchingEngine.placeOrder({
      userId: makerB.id,
      pairId: isoPairId,
      side: 'BUY',
      orderType: 'LIMIT',
      price: '160200000000',
      quantity: '150000',
    });
  }
  // Cancel leftover open orders on isoPairId
  for (const id of placedLoadIds) {
    const o = db.orders.get(id);
    if (o && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED')) {
      matchingEngine.cancelOrder(id, makerA.id, isoPairId, 'MM');
    }
  }
  assert(
    db.getOpenOrderCount(isoPairId) === 0 &&
      db.getOpenOrderCount('ALL') === groundTruthOpenOrderCount('ALL') &&
      engineTelemetry.getTelemetry(60, 'ALL').summary.openOrdersCount === groundTruthOpenOrderCount('ALL'),
    'After 700-order burst match + partial fills + cancels, open order counters match ground truth 100%'
  );

  // Clean up ephemeral test records before running global invariants
  db.botInstances.delete(botA.id);
  db.botInstances.delete(botB.id);
  db.tradingPairs.delete(isoPairId);

  const inv = LedgerService.verifyGlobalInvariants();
  assert(inv.isConsistent, `LedgerService global double-entry invariants remain valid (${inv.errors.join('; ') || 'zero errors'})`);

  console.log('\n================================================================');
  console.log(`   SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('================================================================');
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
