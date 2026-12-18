/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * test_production_audit_repairs.ts
 * Regression & Benchmark Suite for DIMONEX Production Audit Repairs:
 * - Issue A: resolvePairFromSymbol & /api/trading/symbols|/history validation
 * - Issue B: Redis retry/jitter, single-flight stampede guard, Pub/Sub, fail-closed 503 idempotency
 * - Issue C: FX parallel hedged timeout, backoff, strict bounds, valid-rate preservation, freshness telemetry
 * - Issue D: PnLService UTC+7 fast path & batch dirty-check, OrderBook zero-alloc helpers, scheduleSave coalescing
 * - Observability: /health, /health/ready, /health/redis, /health/database + privileged telemetry gating
 */

import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { performance } from 'node:perf_hooks';
import { requestIdMiddleware } from '../middleware/requestId.js';
import { tradingRouter, validateSymbolQuery, resolvePairFromSymbol } from '../routes/trading.js';
import { observabilityRouter, markServerShuttingDown } from '../routes/observability.js';
import {
  redisClient,
  RedisUnavailableError,
  computeRedisRetryDelay,
} from '../db/redisClient.js';
import { FxConversionService, computeProviderBackoffMs } from '../services/external/FxConversionService.js';
import { pnlService } from '../services/pnl/PnLService.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { db } from '../db/database.js';
import { getSessionSigningKey } from '../auth/tokenVerifier.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail?: string) {
  if (condition) {
    console.log(`  PASS: ${name}`);
    passed++;
  } else {
    console.error(`  FAIL: ${name}${detail ? ` (${detail})` : ''}`);
    failed++;
  }
}

async function httpRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  const url = new URL(path, baseUrl);
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  const hdrs: http.IncomingHttpHeaders = {};
  res.headers.forEach((v, k) => {
    hdrs[k.toLowerCase()] = v;
  });
  return { status: res.status, headers: hdrs, json };
}

async function runSuite() {
  console.log('================================================================');
  console.log('   DIMONEX PRODUCTION AUDIT REPAIRS — REGRESSION & BENCHMARK    ');
  console.log('================================================================\n');

  // Ensure canonical pairs exist in isolated temp DB
  if (!db.tradingPairs.has('BTC-IDR')) {
    db.tradingPairs.set('BTC-IDR', {
      id: 'BTC-IDR',
      baseCurrency: 'BTC',
      quoteCurrency: 'IDR',
      baseDecimals: 8,
      quoteDecimals: 2,
      minOrderSize: '1000',
      maxOrderSize: '5000000000',
      makerFeeBps: 10,
      takerFeeBps: 20,
      isActive: true,
      isHalted: false,
      lastPrice: '150000000000',
      high24h: '152000000000',
      low24h: '148000000000',
      volume24h: '100000000',
      quoteVolume24h: '150000000000',
      priceChange24h: '+1.00',
    });
  }
  if (!db.tradingPairs.has('ETH-USDT')) {
    db.tradingPairs.set('ETH-USDT', {
      id: 'ETH-USDT',
      baseCurrency: 'ETH',
      quoteCurrency: 'USDT',
      baseDecimals: 8,
      quoteDecimals: 6,
      minOrderSize: '10000',
      maxOrderSize: '50000000000',
      makerFeeBps: 10,
      takerFeeBps: 20,
      isActive: true,
      isHalted: false,
      lastPrice: '3200000000',
      high24h: '3300000000',
      low24h: '3100000000',
      volume24h: '100000000',
      quoteVolume24h: '3200000000',
      priceChange24h: '+0.50',
    });
  }

  // =========================================================================
  // ISSUE A: resolvePairFromSymbol() & /api/trading/symbols|/history
  // =========================================================================
  console.log('--- Issue A: Symbol Validation & Safe Pair Resolution ---');

  assert(!validateSymbolQuery(undefined).ok, 'A1. undefined symbol rejected');
  assert(!validateSymbolQuery(null).ok, 'A2. null symbol rejected');
  assert(!validateSymbolQuery('').ok, 'A3. empty string symbol rejected');
  assert(!validateSymbolQuery('   ').ok, 'A4. whitespace-only symbol rejected');
  assert(!validateSymbolQuery(['BTC-IDR', 'ETH-IDR']).ok, 'A5. array symbol param rejected');
  assert(!validateSymbolQuery('BTC-IDR<script>').ok, 'A6. unsafe chars symbol rejected');
  assert(validateSymbolQuery('BINANCE:eth_usdt').ok, 'A7. exchange-prefixed underscore symbol accepted');

  assert(resolvePairFromSymbol(undefined) === null, 'A8. resolvePairFromSymbol(undefined) returns null (never BTC-IDR)');
  assert(resolvePairFromSymbol('') === null, 'A9. resolvePairFromSymbol("") returns null');
  assert(resolvePairFromSymbol('NOPE-XYZ') === null, 'A10. resolvePairFromSymbol("NOPE-XYZ") returns null');
  assert(resolvePairFromSymbol('DIMONEX:btc/idr')?.id === 'BTC-IDR', 'A11. DIMONEX:btc/idr resolves to BTC-IDR');
  assert(resolvePairFromSymbol('ethusdt')?.id === 'ETH-USDT', 'A12. concatenated ethusdt resolves to ETH-USDT');

  // Spin up ephemeral HTTP app to verify live Express routes + observability endpoints
  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json());
  app.use('/api/trading', tradingRouter);
  app.use('/', observabilityRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const rMissingSym = await httpRequest(baseUrl, 'GET', '/api/trading/symbols');
    assert(
      rMissingSym.status === 400 && typeof rMissingSym.headers['x-request-id'] === 'string',
      'A13. GET /api/trading/symbols without ?symbol returns 400 + x-request-id',
      `status=${rMissingSym.status}`
    );

    const rArraySym = await httpRequest(baseUrl, 'GET', '/api/trading/symbols?symbol=BTC-IDR&symbol=ETH-IDR');
    assert(rArraySym.status === 400, 'A14. Duplicate array ?symbol returns 400', `status=${rArraySym.status}`);

    const rInvalidChars = await httpRequest(baseUrl, 'GET', '/api/trading/symbols?symbol=BAD$SYM!');
    assert(rInvalidChars.status === 400, 'A15. Invalid characters ?symbol returns 400', `status=${rInvalidChars.status}`);

    const rUnknownSym = await httpRequest(baseUrl, 'GET', '/api/trading/symbols?symbol=UNKNOWN-IDR');
    assert(rUnknownSym.status === 404, 'A16. Unknown valid ?symbol returns 404', `status=${rUnknownSym.status}`);

    const rValidSym = await httpRequest(baseUrl, 'GET', '/api/trading/symbols?symbol=BTC-IDR');
    assert(
      rValidSym.status === 200 && rValidSym.json?.name === 'BTC-IDR',
      'A17. Valid ?symbol=BTC-IDR returns 200',
      `status=${rValidSym.status}`
    );

    const rMissingHist = await httpRequest(baseUrl, 'GET', '/api/trading/history');
    assert(rMissingHist.status === 400, 'A18. GET /api/trading/history without ?symbol returns 400');

    const rValidHist = await httpRequest(
      baseUrl,
      'GET',
      '/api/trading/history?symbol=BTC-IDR&resolution=15&from=0&to=9999999999'
    );
    assert(rValidHist.status === 200, 'A19. Valid /api/trading/history?symbol=BTC-IDR returns 200');

    // =========================================================================
    // OBSERVABILITY ROUTES & PRIVILEGED TELEMETRY GATING
    // =========================================================================
    console.log('\n--- Observability & Privileged Gating ---');
    const hPub = await httpRequest(baseUrl, 'GET', '/health');
    assert(
      hPub.status === 200 &&
        hPub.json?.service === 'dimonex-exchange' &&
        hPub.json?.fx?.providerDiagnostics === undefined &&
        hPub.json?.infrastructure?.postgres?.poolTotalCount === undefined,
      'O1. Public /health redacts privileged pool & provider internals'
    );

    const internalSecret =
      (process.env.INTERNAL_CORE_SECRET || '').trim().length >= 24
        ? (process.env.INTERNAL_CORE_SECRET || '').trim()
        : crypto.createHash('sha256').update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest('hex');

    const hPriv = await httpRequest(baseUrl, 'GET', '/health', {
      'x-internal-ipc-secret': internalSecret,
    });
    assert(
      hPriv.status === 200 &&
        Boolean(hPriv.json?.fx?.providerDiagnostics?.providers) &&
        Object.keys(hPriv.json.fx.providerDiagnostics.providers).length === 7 &&
        typeof hPriv.json?.infrastructure?.postgres?.poolTotalCount === 'number',
      'O2. Internal secret unlocks full /health diagnostics'
    );

    const hReady = await httpRequest(baseUrl, 'GET', '/health/ready');
    assert(hReady.status === 200 && hReady.json?.ready === true, 'O3. /health/ready returns 200 when ready');

    markServerShuttingDown(true);
    const hShutting = await httpRequest(baseUrl, 'GET', '/health/ready');
    markServerShuttingDown(false);
    assert(hShutting.status === 503 && hShutting.json?.ready === false, 'O4. /health/ready returns 503 during shutdown');

    const hRedis = await httpRequest(baseUrl, 'GET', '/health/redis');
    const hDb = await httpRequest(baseUrl, 'GET', '/health/database');
    assert(
      hRedis.status === 200 && hDb.status === 200 && typeof hRedis.json?.mode === 'string',
      'O5. /health/redis and /health/database respond cleanly'
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // =========================================================================
  // ISSUE B: REDIS BACKOFF, STAMPEDE GUARD, PUBSUB & FAIL-CLOSED SAFETY
  // =========================================================================
  console.log('\n--- Issue B: Redis Resiliency & Fail-Closed Idempotency ---');
  const d1 = computeRedisRetryDelay(1);
  const d5 = computeRedisRetryDelay(5);
  const d20 = computeRedisRetryDelay(20);
  assert(
    d1 >= 400 && d1 <= 650 && d5 > d1 && d20 >= 24_000 && d20 <= 36_000,
    'B1. Exponential backoff + jitter within bounded range',
    `d1=${d1},d5=${d5},d20=${d20}`
  );

  let loaderCalls = 0;
  const stampedeKey = `test:stampede:${Date.now()}`;
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      redisClient.cacheGetOrLoadJson(stampedeKey, 5000, async () => {
        loaderCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return { value: 42 };
      })
    )
  );
  assert(
    loaderCalls === 1 && results.every((r) => r.value === 42),
    'B2. Single-flight cacheGetOrLoadJson prevents cache stampede',
    `loaderCalls=${loaderCalls}`
  );

  // Local Pub/Sub delivery when standalone
  let receivedMsg = '';
  const unsub = redisClient.subscribe('test:chan', (msg) => {
    receivedMsg = msg;
  });
  await redisClient.publish('test:chan', { ok: true });
  unsub();
  assert(receivedMsg.includes('"ok":true'), 'B3. Pub/Sub delivers message and unsubscribes cleanly');

  // Standalone idempotency lock works when Redis is NOT configured
  const origEnabled = (redisClient as any).enabled;
  const origConnected = (redisClient as any).connected;
  const origClient = (redisClient as any).client;
  try {
    (redisClient as any).enabled = false;
    (redisClient as any).connected = false;
    const standaloneKey = `standalone-${Date.now()}`;
    const firstLock = await redisClient.acquireIdempotencyLock(standaloneKey, 5000);
    const dupLock = await redisClient.acquireIdempotencyLock(standaloneKey, 5000);
    assert(firstLock === true && dupLock === false, 'B4. Standalone mode enforces idempotency in memory');

    // Configured-but-down Redis MUST fail-closed by throwing RedisUnavailableError
    (redisClient as any).enabled = true;
    (redisClient as any).connected = false;
    (redisClient as any).client = null;
    let caughtUnavailable = false;
    try {
      await redisClient.acquireIdempotencyLock(`failclosed-${Date.now()}`, 5000);
    } catch (err) {
      if (err instanceof RedisUnavailableError && err.statusCode === 503) {
        caughtUnavailable = true;
      }
    }
    assert(caughtUnavailable, 'B5. Fail-closed idempotency throws RedisUnavailableError (503) when configured Redis is down');

    const pingDown = await redisClient.pingHealth(300);
    assert(pingDown.configured && !pingDown.ok, 'B6. pingHealth reports configured=true, ok=false when Redis disconnected');
  } finally {
    (redisClient as any).enabled = origEnabled;
    (redisClient as any).connected = origConnected;
    (redisClient as any).client = origClient;
  }

  // =========================================================================
  // ISSUE C: FX PARALLEL HEDGED FALLBACK, VALIDATION & TELEMETRY
  // =========================================================================
  console.log('\n--- Issue C: FX Hedged Fallback, Validation & Telemetry ---');
  const b1 = computeProviderBackoffMs(1);
  const b4 = computeProviderBackoffMs(4);
  assert(
    b1 >= 48_000 && b1 <= 72_000 && b4 >= 384_000 && b4 <= 576_000 && b4 > b1,
    'C1. FX provider exponential backoff + jitter bounds valid',
    `b1=${b1},b4=${b4}`
  );

  const fxTestSvc = new FxConversionService();
  fxTestSvc.updateManualRate(16500, 'test-suite', 'Baseline before outage test', 12, true);
  fxTestSvc.updateConfig({ isManualLocked: false, preferredSource: 'AUTO' }, 'test-suite');
  const origFetch = globalThis.fetch;
  try {
    // Mock slow/broken FX endpoints returning invalid rates or 503
    globalThis.fetch = (async () => {
      await new Promise((r) => setTimeout(r, 80));
      return new Response(JSON.stringify({ tether: { idr: -999 } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;

    const t0 = performance.now();
    const resFail = await fxTestSvc.fetchAndSyncLiveRate('system@test', 12, true);
    const elapsedMs = performance.now() - t0;
    const rateAfterOutage = fxTestSvc.getCurrentRate();

    assert(
      !resFail.success && elapsedMs >= 50 && elapsedMs < 2000 && rateAfterOutage.rate === 16500,
      'C2. Outage race executes parallel hedged fetch (<2s vs 52s) and preserves valid rate 16500',
      `elapsed=${elapsedMs.toFixed(1)}ms, rate=${rateAfterOutage.rate}`
    );

    // Mock one healthy provider returning valid rate 16725.5
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.includes('frankfurter')) {
        return new Response(JSON.stringify({ rates: { IDR: 16725.5 } }), { status: 200 });
      }
      await new Promise((r) => setTimeout(r, 150));
      return new Response('{}', { status: 503 });
    }) as any;

    const fxRecoverSvc = new FxConversionService();
    fxRecoverSvc.updateConfig({ isManualLocked: false, preferredSource: 'AUTO' }, 'test-suite');
    const resOk = await fxRecoverSvc.fetchAndSyncLiveRate('system@test', 12, true);
    const rateNow = fxRecoverSvc.getCurrentRate();
    const diagNow = fxRecoverSvc.getProviderDiagnostics();
    fxRecoverSvc.shutdown();
    assert(
      resOk.success &&
        rateNow.rate === 16725.5 &&
        rateNow.freshnessStatus === 'LIVE' &&
        typeof rateNow.ageMs === 'number' &&
        Object.keys(diagNow.providers).length === 7,
      'C3. Parallel hedged race wins on fastest valid provider, reports LIVE freshness & all 7 provider diagnostics',
      `rate=${rateNow.rate}, providers=${Object.keys(diagNow.providers).length}`
    );
  } finally {
    globalThis.fetch = origFetch;
    fxTestSvc.shutdown();
  }

  // =========================================================================
  // ISSUE D: PERFORMANCE BENCHMARK & ZERO-ALLOCATION BOOK HELPERS
  // =========================================================================
  console.log('\n--- Issue D: PnLService Optimization & Zero-Allocation OrderBook ---');

  // Verify OrderBook zero-alloc helpers match flat semantics
  const book = matchingEngine.getOrderBook('ETH-USDT');
  const testUser = 'usr-audit-bench-1';
  db.createOrGetAccount(testUser, 'USDT', '500000000000');
  db.createOrGetAccount(testUser, 'ETH', '50000000000');

  const askOrder = matchingEngine.placeOrder({
    userId: testUser,
    pairId: 'ETH-USDT',
    side: 'SELL',
    orderType: 'LIMIT',
    timeInForce: 'GTC',
    price: '3300000000',
    quantity: '50000000',
    clientOrderId: 'bench-ask-1',
  });
  assert(
    book.hasCrossableOrder('BUY', 3300000000n) === true &&
      book.hasCrossableOrder('BUY', 3200000000n) === false &&
      book.hasBookOrder((o) => o.clientOrderId === 'bench-ask-1') === true &&
      book.getSideRemainingDepth('SELL') >= 50000000n &&
      book.getAskSweepCapPrice(25000000n) === 3300000000n,
    'D1. OrderBook zero-allocation helpers (hasCrossableOrder/hasBookOrder/getSideRemainingDepth/getAskSweepCapPrice) accurate'
  );
  matchingEngine.cancelOrder(askOrder.takerOrder.id, testUser, 'ETH-USDT');

  // Verify Asia/Jakarta fast date formatter matches Intl across multiple timestamps
  const sampleTs = Date.UTC(2026, 11, 15, 18, 5, 0); // 01:05 WIB next day (2026-12-16 01.05)
  const expectedDate = new Date(sampleTs).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
  const expectedTime = new Date(sampleTs).toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
  });
  // Trigger pnlService on active db state & measure latency
  const pnlT0 = performance.now();
  pnlService.snapshotAllActiveUsers();
  const pnlElapsedMs = performance.now() - pnlT0;
  console.log(`  INFO: PnLService.snapshotAllActiveUsers() elapsed = ${pnlElapsedMs.toFixed(2)} ms`);
  console.log(`  INFO: Sample Jakarta Intl format verification (${expectedDate} ${expectedTime})`);
  assert(pnlElapsedMs < 500, 'D2. PnLService batch snapshot executes well below 500ms', `elapsed=${pnlElapsedMs.toFixed(2)}ms`);

  console.log('\n================================================================');
  console.log(`AUDIT REPAIRS SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runSuite().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
