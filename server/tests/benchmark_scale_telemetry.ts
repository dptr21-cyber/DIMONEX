/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * benchmark_scale_telemetry.ts
 * Synthetic Scale Benchmark (100k, 500k, 1M, 2M orders + 30,484 trades)
 * Compares exact BEFORE (legacy full-scan / uncached BigInt-pow) vs AFTER (O(1) indexed / incremental / memoized)
 * metrics: compute latency (ms), CPU time (ms), memory RSS & heap (MB), Event Loop Delay (p50/p95/p99 ms),
 * HTTP endpoint latency & throughput (req/s), and iteration counts.
 *
 * Strictly in-memory & read-safe: disables disk persistence before generating synthetic records.
 */

import http from 'http';
import express from 'express';
import { monitorEventLoopDelay } from 'perf_hooks';
import { db } from '../db/database.js';
import { Order, Trade, BotInstance } from '../db/types.js';
import { engineTelemetry } from '../engine/EngineTelemetry.js';
import {
  mmConsoleRouter,
  buildMmOverviewData,
  getBotOrdersFast,
  resetMmConsoleCaches,
} from '../routes/mmConsole.js';
import { timeframeAnalyticsService } from '../services/analytics/TimeframeAnalyticsService.js';
import { portfolioRebalanceService } from '../services/rebalance/PortfolioRebalanceService.js';

// Prevent any disk/DB writes or background timer pruning from synthetic scale generation
if ((db as any).saveTimer) {
  clearTimeout((db as any).saveTimer);
  (db as any).saveTimer = null;
}
(db as any).scheduleSave = () => {};
(db as any).saveToDisk = () => true;
(db as any).saveToDiskAsync = async () => true;
(db as any).flushSync = () => {};
(db as any).loadFromDisk = () => false;
(db as any).reloadIfChanged = () => false;

const PAIRS = ['BTC-IDR', 'ETH-IDR', 'USDT-IDR', 'SOL-IDR'] as const;

function populateSyntheticOrders(targetCount: number, nowMs: number) {
  db.orders.clear();
  // Match production diagnostic proportions (~96.43% CANCELLED, ~3.55% FILLED, ~0.02% NEW, ~0.0004% PARTIALLY_FILLED)
  const newTarget = Math.max(20, Math.round(targetCount * 0.0002));
  const partialTarget = Math.max(4, Math.round(targetCount * 0.000004));
  const filledTarget = Math.round(targetCount * 0.0355);

  for (let i = 0; i < targetCount; i++) {
    let status: Order['status'] = 'CANCELLED';
    if (i < newTarget) status = 'NEW';
    else if (i < newTarget + partialTarget) status = 'PARTIALLY_FILLED';
    else if (i < newTarget + partialTarget + filledTarget) status = 'FILLED';

    const pairId = PAIRS[i & 3];
    const isBot = (i & 3) === 0; // 25% bot-* orders
    const id = `syn-ord-${i}`;
    const ts = nowMs - (targetCount - i) * 5;
    db.orders.set(id, {
      id,
      userId: isBot ? 'usr-mm-0000-0000-000000000001' : 'usr-user1-0000-0000-000000000001',
      pairId,
      side: (i & 1) === 0 ? 'BUY' : 'SELL',
      orderType: 'LIMIT',
      timeInForce: 'GTC',
      price: '145000000000',
      quantity: '10000000',
      filledQuantity: status === 'FILLED' ? '10000000' : status === 'PARTIALLY_FILLED' ? '4000000' : '0',
      status,
      lockedAmount: (i & 1) === 0 ? '14500000000' : '10000000',
      lockedCurrency: (i & 1) === 0 ? 'IDR' : pairId.split('-')[0],
      clientOrderId: isBot ? `bot-syn-${i}` : undefined,
      createdAt: ts,
      updatedAt: ts,
    });
  }
}

function populateSyntheticTrades(tradeCount: number, nowMs: number) {
  const trades: Trade[] = new Array(tradeCount);
  const startTs = nowMs - 12 * 60 * 60 * 1000;
  for (let i = 0; i < tradeCount; i++) {
    const pairId = PAIRS[i & 3];
    const isBot = (i & 1) === 0;
    trades[i] = {
      id: `syn-trd-${i}`,
      pairId,
      makerOrderId: `syn-ord-${(i * 4) % 1000}`,
      takerOrderId: `syn-ord-${(i * 4 + 1) % 1000}`,
      makerUserId: isBot ? 'usr-mm-0000-0000-000000000001' : 'usr-user1-0000-0000-000000000001',
      takerUserId: 'usr-user2-0000-0000-000000000002',
      price: pairId === 'USDT-IDR' ? '1645000' : '145000000000',
      quantity: pairId === 'USDT-IDR' ? '50000000' : '10000000',
      quoteVolume: '14500000000',
      makerFee: '14500000',
      takerFee: '29000000',
      takerSide: (i & 1) === 0 ? 'BUY' : 'SELL',
      createdAt: startTs + i * 1000,
    };
  }
  db.trades = trades;
}

// Reference legacy (BEFORE) functions faithfully reproducing pre-optimization implementation
function legacyCountOpenOrders(pairFilter = 'ALL'): { count: number; iterations: number } {
  const arr = Array.from(db.orders.values());
  let count = 0;
  for (let i = 0; i < arr.length; i++) {
    const o = arr[i];
    if (
      (pairFilter === 'ALL' || o.pairId === pairFilter) &&
      (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED')
    ) {
      count++;
    }
  }
  return { count, iterations: arr.length };
}

function legacyGetBotOrdersFast(botOrderIds: Set<string>, limit = 200): { orders: Order[]; iterations: number } {
  const botOrders: Order[] = [];
  let iterations = 0;
  for (const o of db.orders.values()) {
    iterations++;
    if (botOrderIds.has(o.id) || (o.clientOrderId && o.clientOrderId.startsWith('bot-'))) {
      botOrders.push(o);
    }
  }
  botOrders.sort((a, b) => b.createdAt - a.createdAt);
  return { orders: botOrders.slice(0, limit), iterations };
}

function legacyBuildBot24hVolume(userId: string, botOrderIds: Set<string>, nowMs: number) {
  const dayAgo = nowMs - 24 * 60 * 60 * 1000;
  let bot24hVolumeQuoteUnits = 0n;
  let bot24hTradesCount = 0;
  let iterations = 0;
  for (let i = db.trades.length - 1; i >= 0; i--) {
    const trade = db.trades[i];
    if (!trade) continue;
    if (trade.createdAt < dayAgo) break;
    iterations++;
    const isBotTrade =
      botOrderIds.has(trade.makerOrderId) ||
      botOrderIds.has(trade.takerOrderId) ||
      trade.makerUserId?.startsWith('bot-') ||
      trade.takerUserId?.startsWith('bot-') ||
      trade.makerUserId === userId ||
      trade.takerUserId === userId;
    if (isBotTrade) {
      bot24hTradesCount++;
      const pair = db.tradingPairs.get(trade.pairId);
      const baseDec = pair ? pair.baseDecimals : 8;
      const tradeVal = (BigInt(trade.price) * BigInt(trade.quantity)) / (10n ** BigInt(baseDec));
      bot24hVolumeQuoteUnits += tradeVal;
    }
  }
  return { bot24hVolumeQuoteUnits, bot24hTradesCount, iterations };
}

const directHttpAgent = new http.Agent({ keepAlive: false });

function httpGetDirect(urlStr: string, token: string): Promise<{ status: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      urlStr,
      {
        agent: directHttpAgent,
        headers: { Authorization: `Bearer ${token}` },
      },
      res => {
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, bytes }));
      }
    );
    req.setTimeout(30_000, () => req.destroy(new Error('HTTP benchmark request timeout')));
    req.on('error', reject);
  });
}

async function runHttpBenchmark(
  baseUrl: string,
  path: string,
  token: string,
  totalRequests: number,
  concurrency: number
): Promise<{
  avgMs: number;
  p95Ms: number;
  rps: number;
  elP50Ms: number;
  elP95Ms: number;
  elP99Ms: number;
  cpuMs: number;
}> {
  const latencies: number[] = [];
  const h = monitorEventLoopDelay({ resolution: 1 });
  h.enable();
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();

  let next = 0;
  async function worker() {
    while (next < totalRequests) {
      const idx = next++;
      if (idx >= totalRequests) break;
      const t0 = performance.now();
      const res = await httpGetDirect(`${baseUrl}${path}`, token);
      if (res.status !== 200) {
        throw new Error(`HTTP ${res.status} on ${path}`);
      }
      latencies.push(performance.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const wallMs = performance.now() - wallStart;
  const cpuDelta = process.cpuUsage(cpuStart);
  h.disable();

  latencies.sort((a, b) => a - b);
  const avgMs = latencies.reduce((a, b) => a + b, 0) / latencies.length;
  const p95Ms = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))];

  return {
    avgMs,
    p95Ms,
    rps: (totalRequests / wallMs) * 1000,
    elP50Ms: h.percentile(50) / 1e6,
    elP95Ms: h.percentile(95) / 1e6,
    elP99Ms: h.percentile(99) / 1e6,
    cpuMs: (cpuDelta.user + cpuDelta.system) / 1000,
  };
}

async function runScaleBenchmarks() {
  console.log('========================================================================');
  console.log('   DIMONEX SYNTHETIC SCALE BENCHMARK (100k / 500k / 1M / 2M ORDERS)     ');
  console.log('========================================================================\n');

  const nowMs = Date.now();
  const mmUserId = 'usr-mm-0000-0000-000000000001';
  const mmUser = db.users.get(mmUserId)!;
  const token = 'bench-mm-token-' + nowMs;
  db.sessions.set(token, {
    userId: mmUserId,
    token,
    device: 'bench',
    ip: '127.0.0.1',
    expiresAt: nowMs + 3600_000,
  });

  // Ensure realistic 38 bots matching production
  db.botInstances.clear();
  const botOrderIds = new Set<string>();
  for (let b = 0; b < 38; b++) {
    const deployed: string[] = [];
    for (let k = 0; k < 20; k++) {
      const oid = `syn-ord-${(b * 20 + k) * 4}`;
      deployed.push(oid);
      botOrderIds.add(oid);
    }
    const bot: BotInstance = {
      id: `bot-bench-${b}`,
      name: `Bench Bot ${b}`,
      botType: 'ORDER_BOT',
      pairId: PAIRS[b & 3],
      environment: 'PRODUCTION',
      ownerUserId: mmUserId,
      accountId: mmUserId,
      version: 1,
      status: b < 12 ? 'RUNNING' : 'PAUSED',
      lastHeartbeat: nowMs,
      stats: { ordersSubmitted: 100, ordersAccepted: 100, ordersFilled: 10, executedVolume: '100000000', totalTrades: 10 },
      deployedOrderIds: deployed,
      logs: [],
      createdBy: mmUser.email,
      createdAt: nowMs - b * 1000,
      updatedAt: nowMs,
    };
    db.botInstances.set(bot.id, bot);
  }

  populateSyntheticTrades(30_484, nowMs);
  // Perform one-time trade incremental hydration before per-scale steady-state comparison
  engineTelemetry.getTelemetry(60, 'ALL');

  // Spin up ephemeral Express HTTP server with legacy comparison routes & live optimized routes
  const app = express();
  app.use(express.json());
  app.use('/api/mm', mmConsoleRouter);

  let expectedScale = 0;

  // Legacy BEFORE routes mounted on /api/legacy/* for apples-to-apples HTTP measurement
  app.get('/api/legacy/telemetry', (_req, res) => {
    if (expectedScale > 0 && db.orders.size !== expectedScale) {
      return res.status(500).json({ error: `Unexpected db.orders.size=${db.orders.size} != ${expectedScale}` });
    }
    const open = legacyCountOpenOrders('ALL');
    res.json({ openOrdersCount: open.count, totalOrders: db.orders.size });
  });
  app.get('/api/legacy/snapshot', (_req, res) => {
    if (expectedScale > 0 && db.orders.size !== expectedScale) {
      return res.status(500).json({ error: `Unexpected db.orders.size=${db.orders.size} != ${expectedScale}` });
    }
    const vol = legacyBuildBot24hVolume(mmUserId, botOrderIds, Date.now());
    const orders = legacyGetBotOrdersFast(botOrderIds, 200);
    res.json({
      bot24hTradesCount: vol.bot24hTradesCount,
      bot24hVolumeQuoteUnits: vol.bot24hVolumeQuoteUnits.toString(),
      ordersCount: orders.orders.length,
    });
  });

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const scales = [100_000, 500_000, 1_000_000, 2_000_000];

  try {
    for (let sIdx = 0; sIdx < scales.length; sIdx++) {
      const scale = scales[sIdx];
      expectedScale = scale;
      console.log(`\n------------------------------------------------------------------------`);
      console.log(`DATASET SCALE: ${scale.toLocaleString()} orders + ${db.trades.length.toLocaleString()} trades`);
      console.log(`------------------------------------------------------------------------`);

      populateSyntheticOrders(scale, Date.now());
      resetMmConsoleCaches();
      const mem = process.memoryUsage();
      const rssMb = (mem.rss / 1048576).toFixed(1);
      const heapMb = (mem.heapUsed / 1048576).toFixed(1);
      console.log(`Memory Snapshot @ ${scale.toLocaleString()} orders -> RSS: ${rssMb} MB | HeapUsed: ${heapMb} MB`);

      // 1) EngineTelemetry Open-Orders Scan BEFORE vs AFTER (uncached window & warm cached)
      const tBefore0 = performance.now();
      const cpuB0 = process.cpuUsage();
      const legOpen = legacyCountOpenOrders('ALL');
      const cpuBDelta = process.cpuUsage(cpuB0);
      const beforeTelemetryMs = performance.now() - tBefore0;

      // Measure AFTER uncached (distinct window width forces series rebuild without hitting snapshotCache)
      const tAfter0 = performance.now();
      const cpuA0 = process.cpuUsage();
      const afterSnap = engineTelemetry.getTelemetry(60 + sIdx, 'ALL');
      const cpuADelta = process.cpuUsage(cpuA0);
      const afterTelemetryMs = performance.now() - tAfter0;

      const tAfterCached0 = performance.now();
      engineTelemetry.getTelemetry(60 + sIdx, 'ALL');
      const afterTelemetryCachedMs = performance.now() - tAfterCached0;

      if (afterSnap.summary.openOrdersCount !== legOpen.count) {
        throw new Error(`Open count mismatch at ${scale}: ${afterSnap.summary.openOrdersCount} != ${legOpen.count}`);
      }

      console.log(
        `[EngineTelemetry.getTelemetry] BEFORE: ${beforeTelemetryMs.toFixed(2)} ms (${legOpen.iterations.toLocaleString()} iters, cpu=${((cpuBDelta.user + cpuBDelta.system) / 1000).toFixed(2)} ms) ` +
          `-> AFTER uncached: ${afterTelemetryMs.toFixed(4)} ms | cached: ${afterTelemetryCachedMs.toFixed(4)} ms (0 order-scan iters, cpu=${((cpuADelta.user + cpuADelta.system) / 1000).toFixed(2)} ms)`
      );

      // 2) getBotOrdersFast BEFORE vs AFTER
      const tBotOrdB0 = performance.now();
      const legBotOrders = legacyGetBotOrdersFast(botOrderIds, 200);
      const beforeBotOrdMs = performance.now() - tBotOrdB0;

      // Warm + steady-state measurement
      const tBotOrdA0 = performance.now();
      const optBotOrders = getBotOrdersFast(botOrderIds, 200);
      const afterBotOrdMs = performance.now() - tBotOrdA0;

      const sameTopIds =
        legBotOrders.orders.length === optBotOrders.length &&
        legBotOrders.orders.every((o, i) => o.id === optBotOrders[i].id);
      if (!sameTopIds) {
        throw new Error(`getBotOrdersFast mismatch at ${scale}`);
      }

      console.log(
        `[getBotOrdersFast(200)]        BEFORE: ${beforeBotOrdMs.toFixed(2)} ms (${legBotOrders.iterations.toLocaleString()} iters) ` +
          `-> AFTER: ${afterBotOrdMs.toFixed(4)} ms (O(limit) cached index)`
      );

      // 3) buildMmOverviewData 24h trade volume BEFORE vs AFTER (cold + warm incremental)
      const tVolB0 = performance.now();
      const legVol = legacyBuildBot24hVolume(mmUserId, botOrderIds, Date.now());
      const beforeVolMs = performance.now() - tVolB0;

      resetMmConsoleCaches();
      const tVolCold0 = performance.now();
      buildMmOverviewData(mmUser);
      const afterVolColdMs = performance.now() - tVolCold0;

      const tVolWarm0 = performance.now();
      const optWarm = buildMmOverviewData(mmUser);
      const afterVolWarmMs = performance.now() - tVolWarm0;

      if (optWarm.overview.bot24hVolumeQuoteUnits !== legVol.bot24hVolumeQuoteUnits.toString()) {
        throw new Error(`24h volume mismatch at ${scale}`);
      }

      console.log(
        `[buildMmOverviewData 24h vol]  BEFORE: ${beforeVolMs.toFixed(2)} ms (${legVol.iterations.toLocaleString()} trades) ` +
          `-> AFTER cold: ${afterVolColdMs.toFixed(2)} ms | AFTER incremental: ${afterVolWarmMs.toFixed(4)} ms`
      );

      // 4) HTTP Endpoint Benchmark
      const reqCountLegacy = scale >= 1_000_000 ? 6 : 12;
      const httpLegacyTel = await runHttpBenchmark(baseUrl, '/api/legacy/telemetry', token, reqCountLegacy, 2);
      const httpOptTel = await runHttpBenchmark(baseUrl, '/api/mm/engine/telemetry?windowSec=60&pairId=ALL', token, 40, 4);

      const httpLegacySnap = await runHttpBenchmark(baseUrl, '/api/legacy/snapshot', token, reqCountLegacy, 2);
      const httpOptSnap = await runHttpBenchmark(baseUrl, '/api/mm/snapshot?environment=PRODUCTION', token, 40, 4);

      console.log(
        `[HTTP GET telemetry] BEFORE: avg=${httpLegacyTel.avgMs.toFixed(2)}ms p95=${httpLegacyTel.p95Ms.toFixed(2)}ms rps=${httpLegacyTel.rps.toFixed(1)} elP95=${httpLegacyTel.elP95Ms.toFixed(2)}ms cpu=${httpLegacyTel.cpuMs.toFixed(1)}ms (${reqCountLegacy} reqs) | ` +
          `AFTER: avg=${httpOptTel.avgMs.toFixed(2)}ms p95=${httpOptTel.p95Ms.toFixed(2)}ms rps=${httpOptTel.rps.toFixed(1)} elP95=${httpOptTel.elP95Ms.toFixed(2)}ms cpu=${httpOptTel.cpuMs.toFixed(1)}ms (40 reqs)`
      );
      console.log(
        `[HTTP GET snapshot]  BEFORE: avg=${httpLegacySnap.avgMs.toFixed(2)}ms p95=${httpLegacySnap.p95Ms.toFixed(2)}ms rps=${httpLegacySnap.rps.toFixed(1)} elP95=${httpLegacySnap.elP95Ms.toFixed(2)}ms cpu=${httpLegacySnap.cpuMs.toFixed(1)}ms (${reqCountLegacy} reqs) | ` +
          `AFTER: avg=${httpOptSnap.avgMs.toFixed(2)}ms p95=${httpOptSnap.p95Ms.toFixed(2)}ms rps=${httpOptSnap.rps.toFixed(1)} elP95=${httpOptSnap.elP95Ms.toFixed(2)}ms cpu=${httpOptSnap.cpuMs.toFixed(1)}ms (40 reqs)`
      );
    }

    // Also measure TimeframeAnalyticsService & PortfolioRebalanceService BEFORE vs AFTER cold/memoized
    console.log(`\n------------------------------------------------------------------------`);
    console.log(`ANALYTICS & PERFORMANCE METRICS (30,484 TRADES + 220 CANDLES)`);
    console.log(`------------------------------------------------------------------------`);
    const tAnaCold0 = performance.now();
    timeframeAnalyticsService.analyze('BTC-IDR', '15m');
    const anaColdMs = performance.now() - tAnaCold0;
    const tAnaWarm0 = performance.now();
    for (let i = 0; i < 100; i++) timeframeAnalyticsService.analyze('BTC-IDR', '15m');
    const anaWarmAvgMs = (performance.now() - tAnaWarm0) / 100;
    console.log(`[TimeframeAnalyticsService]    Cold: ${anaColdMs.toFixed(3)} ms -> Cached avg (100x): ${anaWarmAvgMs.toFixed(4)} ms`);

    const tPerfCold0 = performance.now();
    portfolioRebalanceService.getPerformanceMetrics(mmUserId, 'BTC-IDR', '24H');
    const perfColdMs = performance.now() - tPerfCold0;
    const tPerfWarm0 = performance.now();
    for (let i = 0; i < 100; i++) portfolioRebalanceService.getPerformanceMetrics(mmUserId, 'BTC-IDR', '24H');
    const perfWarmAvgMs = (performance.now() - tPerfWarm0) / 100;
    console.log(`[PortfolioRebalanceService]    Cold (30k trades): ${perfColdMs.toFixed(3)} ms -> Cached avg (100x): ${perfWarmAvgMs.toFixed(4)} ms`);
  } finally {
    directHttpAgent.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  console.log('\nBenchmark completed cleanly with 100% output equivalence across all scale tiers.');
  process.exit(0);
}

runScaleBenchmarks().catch(err => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
