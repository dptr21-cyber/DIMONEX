/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/tests/test_orderbook_precision.ts
 * Comprehensive verification suite for 18-decimal Order Book precision,
 * Display Precision dropdown resolution, zero-float sorting/grouping,
 * REST + WebSocket fidelity, and user preference persistence.
 */

import http from 'http';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  DISPLAY_PRECISION_OPTIONS,
  DISPLAY_PRECISION_VALUES,
  DisplayPrecision,
  normalizeDisplayPrecision,
  expandPlainDecimal,
  unitsToPlainDecimal,
  decimalToUnitsBigInt,
  compareDecimalStrings,
  comparePriceValues,
  countSignificantFractionalDecimals,
  getTickSizeDecimals,
  resolveOrderBookPrecision,
  formatExactPrice,
  computeOrderBookGroupingOptions,
} from '../../src/lib/orderBookPrecision.js';
import { formatQuotePrice, parseDecimalToUnits } from '../../src/lib/formatters.js';
import { db } from '../db/database.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { AuthService } from '../auth/AuthService.js';
import { authRouter } from '../routes/auth.js';
import { tradingRouter } from '../routes/trading.js';
import { marketsRouter } from '../routes/markets.js';
import { marketWsService } from '../websocket/MarketDataWs.js';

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

async function runTests() {
  console.log('========================================================================');
  console.log(' DIMONEX 18-DECIMAL ORDER BOOK PRECISION & DISPLAY DROPDOWN TEST SUITE  ');
  console.log('========================================================================\n');

  // ---------------------------------------------------------------------------
  // SECTION 1: Zero-Float Formatting & All 6 High-Precision Edge Cases
  // ---------------------------------------------------------------------------
  console.log('--- Section 1: Pure BigInt/String 18-Decimal Formatting ---');

  const testCases = [
    { decimal: '0.000000000000000321', units18: '321', sigDec: 18 },
    { decimal: '0.000000000000000001', units18: '1', sigDec: 18 },
    { decimal: '0.000000000000000999', units18: '999', sigDec: 18 },
    { decimal: '0.000000000000001000', units18: '1000', sigDec: 15 },
    { decimal: '0.000000000123456789', units18: '123456789', sigDec: 18 },
    { decimal: '1.000000000000000001', units18: '1000000000000000001', sigDec: 18 },
  ];

  for (const tc of testCases) {
    const parsedUnits = decimalToUnitsBigInt(tc.decimal, 18);
    const roundTrip = formatExactPrice(parsedUnits.toString(), {
      internalDecimals: 18,
      targetDecimals: 18,
      isIDR: false,
      includeCurrency: false,
      preserveSignificantDigits: true,
    });
    const noSci = !/[eE][+-]?\d+/.test(roundTrip);
    assert(
      parsedUnits.toString() === tc.units18 && roundTrip === tc.decimal && noSci,
      `1a. Exact 18-decimal roundtrip for ${tc.decimal}`,
      `got units=${parsedUnits.toString()}, formatted=${roundTrip}`
    );
  }

  // Ensure formatQuotePrice never truncates 1.000000000000000001 or 0.000000000000000321
  const fq1 = formatQuotePrice('1000000000000000001', 'USDT', 18, false);
  const fq2 = formatQuotePrice('321', 'USDT', 18, false);
  assert(
    fq1 === '1.000000000000000001' && fq2 === '0.000000000000000321',
    '1b. formatQuotePrice preserves full 18 decimals for >=1 and <1 prices without truncation',
    `fq1=${fq1}, fq2=${fq2}`
  );

  // Ensure accidental scientific strings expand cleanly without Number()
  const sciExpanded = expandPlainDecimal('3.21e-16');
  const sciUnits = parseDecimalToUnits('3.21e-16', 18);
  assert(
    sciExpanded === '0.000000000000000321' && sciUnits === 321n,
    '1c. Scientific notation input expands losslessly via string shifting (no Number())',
    `expanded=${sciExpanded}, units=${sciUnits.toString()}`
  );

  // Ensure dropdown includes all 10 required options
  assert(
    DISPLAY_PRECISION_OPTIONS.length === 10 &&
      DISPLAY_PRECISION_OPTIONS[0].value === 'auto' &&
      DISPLAY_PRECISION_VALUES.join(',') === '2,4,6,8,10,12,14,16,18',
    '1d. Display Precision dropdown exposes Auto + 2..18 even decimal options'
  );

  // ---------------------------------------------------------------------------
  // SECTION 2: Generic Pair Precision Resolution & Auto-Protection
  // ---------------------------------------------------------------------------
  console.log('\n--- Section 2: Pair Precision Resolution & Auto-Protection ---');

  const pepePair = {
    quoteCurrency: 'USDT',
    quoteDecimals: 18,
    priceDecimals: 18,
    tickSize: '1',
    lastPrice: '321',
  };
  const btcUsdtPair = {
    quoteCurrency: 'USDT',
    quoteDecimals: 6,
    tickSize: '10000', // 0.01 USDT
    lastPrice: '68500250000', // 68500.25 USDT
  };

  // Auto on PEPE-USDT
  const pepeAuto = resolveOrderBookPrecision(pepePair, 'auto', ['321', '999', '1000', '1000000000000000001']);
  assert(
    pepeAuto.effectivePrecision === 18 && !pepeAuto.wasAutoAdjusted && pepeAuto.tickPrecision === 18,
    '2a. Auto resolves to 18 decimals for PEPE/USDT (tickSize=1 at 18 dec)',
    `effective=${pepeAuto.effectivePrecision}`
  );

  // Manual lower selections on PEPE-USDT automatically upgrade to minimumRequiredPrecision (18)
  for (const lowPrec of [2, 4, 6, 8, 10, 12, 14, 16] as DisplayPrecision[]) {
    const res = resolveOrderBookPrecision(pepePair, lowPrec, ['321']);
    assert(
      res.effectivePrecision === 18 && res.wasAutoAdjusted === true,
      `2b. Manual ${lowPrec} decimals on PEPE/USDT safely upgrades to 18 decimals`,
      `effective=${res.effectivePrecision}, wasAutoAdjusted=${res.wasAutoAdjusted}`
    );
  }

  // Auto on BTC-USDT uses its configured 2-decimal tick precision (68,500.25)
  const btcAuto = resolveOrderBookPrecision(btcUsdtPair, 'auto', ['68500250000', '68510000000']);
  assert(
    btcAuto.effectivePrecision === 2 && !btcAuto.wasAutoAdjusted,
    '2c. Auto preserves BTC/USDT existing 2-decimal tick precision',
    `effective=${btcAuto.effectivePrecision}`
  );

  // Manual 6 or 8 decimals on BTC-USDT works immediately without altering values
  const btcManual8 = resolveOrderBookPrecision(btcUsdtPair, 8, ['68500250000']);
  const btcFormatted8 = formatExactPrice('68500250000', {
    internalDecimals: 6,
    targetDecimals: btcManual8.effectivePrecision,
    includeCurrency: false,
  });
  assert(
    btcManual8.effectivePrecision === 8 && btcFormatted8 === '68,500.25000000',
    '2d. Manual 8 decimals on BTC/USDT formats cleanly with trailing zeros',
    `formatted=${btcFormatted8}`
  );

  // Adjacent prices at 18th decimal remain distinguishable
  const adj1 = formatExactPrice('321', { internalDecimals: 18, targetDecimals: pepeAuto.effectivePrecision });
  const adj2 = formatExactPrice('322', { internalDecimals: 18, targetDecimals: pepeAuto.effectivePrecision });
  assert(adj1 !== adj2 && adj1 === '0.000000000000000321' && adj2 === '0.000000000000000322', '2e. Adjacent 18-decimal prices remain distinct');

  // Numeric sorting (not lexicographical) & BigInt grouping
  const unsorted = ['1000', '200', '321', '1', '1000000000000000001'];
  const sortedAsc = [...unsorted].sort((a, b) => comparePriceValues(a, b));
  const sortedDesc = [...unsorted].sort((a, b) => -comparePriceValues(a, b));
  const decUnsorted = ['0.000000000000001000', '0.000000000000000321', '1.000000000000000001', '0.000000000000000001'];
  const decSortedAsc = [...decUnsorted].sort((a, b) => compareDecimalStrings(a, b));
  assert(
    sortedAsc.join(',') === '1,200,321,1000,1000000000000000001' &&
      sortedDesc[0] === '1000000000000000001' &&
      decSortedAsc[0] === '0.000000000000000001' &&
      decSortedAsc[3] === '1.000000000000000001',
    '2f. Numeric sorting handles integer units and 18-decimal strings without lexicographical bugs'
  );

  const pepeGrouping = computeOrderBookGroupingOptions(321n, 18, false);
  assert(
    pepeGrouping.length === 5 &&
      pepeGrouping[0].value === 'exact' &&
      decimalToUnitsBigInt(pepeGrouping[1].value, 18) === 10n,
    '2g. Dynamic BigInt grouping computes valid sub-1e-16 bucket steps for 18-decimal meme pairs',
    JSON.stringify(pepeGrouping)
  );

  assert(
    getTickSizeDecimals('0.000000000000000001', 18) === 18 &&
      getTickSizeDecimals('1', 18) === 18 &&
      countSignificantFractionalDecimals('0.000000000000001000') === 15,
    '2h. Tick size & significant decimal helpers parse both integer units and decimal strings accurately'
  );

  // ---------------------------------------------------------------------------
  // SECTION 3: Backend Persistence, REST API & Live WebSocket Pipeline
  // ---------------------------------------------------------------------------
  console.log('\n--- Section 3: Backend Matching Engine, REST & WebSocket Precision ---');

  // Create isolated PEPE-USDT 18-decimal pair in-memory (do NOT save to disk)
  const origScheduleSave = db.scheduleSave.bind(db);
  const origSaveToDisk = db.saveToDisk.bind(db);
  db.scheduleSave = () => {};
  db.saveToDisk = () => true;

  const testPairId = 'PEPE-USDT';
  const prevPepeAsset = db.assets.get('PEPE');
  const prevPepePair = db.tradingPairs.get(testPairId);
  const prevPepeMarket = db.markets.get(testPairId);

  db.assets.set('PEPE', {
    id: 'PEPE',
    symbol: 'PEPE',
    name: 'Pepe',
    assetType: 'TOKEN',
    decimals: 8,
    network: 'ETHEREUM',
    status: 'ACTIVE',
    depositEnabled: true,
    withdrawalEnabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  db.tradingPairs.set(testPairId, {
    id: testPairId,
    baseCurrency: 'PEPE',
    quoteCurrency: 'USDT',
    baseDecimals: 8,
    quoteDecimals: 18,
    priceDecimals: 18,
    tickSize: '1',
    minOrderSize: '100000000', // 1 PEPE
    maxOrderSize: '1000000000000000000000',
    makerFeeBps: 10,
    takerFeeBps: 20,
    isActive: true,
    isHalted: false,
    lastPrice: '321',
    high24h: '999',
    low24h: '1',
    volume24h: '0',
    priceChange24h: '+0.00',
  });

  db.markets.set(testPairId, {
    id: testPairId,
    baseAssetId: 'PEPE',
    quoteAssetId: 'USDT',
    listingRequestId: 'test-listing-pepe-usdt',
    symbol: testPairId,
    status: 'ACTIVE',
    tickSize: '1',
    lotSize: '100000000',
    minQuantity: '100000000',
    minNotional: '1',
    makerFeeBps: 10,
    takerFeeBps: 20,
    activatedAt: Date.now(),
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  // Verify database healing preserves PEPE-USDT 18 decimals while keeping BTC-USDT at 6 decimals
  db.ensureAssetsForTradingPairs();
  const pepeAfterHeal = db.tradingPairs.get(testPairId);
  const btcAfterHeal = db.tradingPairs.get('BTC-USDT');
  assert(
    pepeAfterHeal?.quoteDecimals === 18 && btcAfterHeal?.quoteDecimals === 6,
    '3a. Database pair normalization preserves 18-decimal custom USDT pairs while keeping BTC-USDT at 6 decimals',
    `pepe=${pepeAfterHeal?.quoteDecimals}, btc=${btcAfterHeal?.quoteDecimals}`
  );

  // Start ephemeral Express + WS server for API & WS roundtrip check
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/trading', tradingRouter);
  app.use('/api/markets', marketsRouter);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  marketWsService.initialize(wss);

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as any;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}/ws`;

  const user1Id = 'usr-user1-0000-0000-000000000001';
  const user2Id = 'usr-user2-0000-0000-000000000002';
  const u1Obj = db.users.get(user1Id)!;
  const prevU1Prefs = u1Obj.preferences ? { ...u1Obj.preferences } : undefined;
  const authToken = AuthService.issueToken(u1Obj, 'Precision Test Suite', '127.0.0.1');

  // Give test balances for PEPE & USDT (in-memory only, not saved to disk)
  const u1Usdt = db.createOrGetAccount(user1Id, 'USDT');
  const prevU1UsdtAvail = u1Usdt.balanceAvailable;
  u1Usdt.balanceAvailable = (BigInt(u1Usdt.balanceAvailable) + 1000000000000000000000n).toString();
  const u2Pepe = db.createOrGetAccount(user2Id, 'PEPE');
  const prevU2PepeAvail = u2Pepe.balanceAvailable;
  u2Pepe.balanceAvailable = (BigInt(u2Pepe.balanceAvailable) + 100000000000000n).toString();

  const placedOrderIds: Array<{ id: string; userId: string }> = [];

  try {
    // Place high-precision bids and asks on PEPE-USDT without crossing
    const bidPrices = ['1', '321']; // 0.000000000000000001 and 0.000000000000000321
    const askPrices = ['999', '1000', '123456789', '1000000000000000001'];

    for (const p of bidPrices) {
      const res = await fetch(`${baseUrl}/api/trading/order`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          pairId: testPairId,
          side: 'BUY',
          orderType: 'LIMIT',
          timeInForce: 'GTC',
          price: p,
          quantity: '1000000000', // 10 PEPE
        }),
      });
      const json: any = await res.json();
      assert(
        res.ok && json.order?.price === p,
        `3b. REST order placement accepts exact 18-decimal bid price unit=${p}`
      );
      if (json.order?.id) placedOrderIds.push({ id: json.order.id, userId: user1Id });
    }

    for (const p of askPrices) {
      const res = matchingEngine.placeOrder({
        userId: user2Id,
        pairId: testPairId,
        side: 'SELL',
        orderType: 'LIMIT',
        timeInForce: 'GTC',
        price: p,
        quantity: '1000000000', // 10 PEPE
      });
      placedOrderIds.push({ id: res.takerOrder.id, userId: user2Id });
    }

    // Verify GET /api/trading/pairs metadata
    const pairsResp = await fetch(`${baseUrl}/api/trading/pairs`);
    const pairsJson = (await pairsResp.json()) as any[];
    const pepeFromApi = pairsJson.find(p => p.id === testPairId);
    assert(
      pepeFromApi?.quoteDecimals === 18 &&
        pepeFromApi?.priceDecimals === 18 &&
        pepeFromApi?.tickSize === '1',
      '3c. GET /api/trading/pairs exposes 18-decimal quoteDecimals, priceDecimals, and tickSize',
      JSON.stringify({
        quoteDecimals: pepeFromApi?.quoteDecimals,
        priceDecimals: pepeFromApi?.priceDecimals,
        tickSize: pepeFromApi?.tickSize,
      })
    );

    // Verify GET /api/markets metadata
    const marketsResp = await fetch(`${baseUrl}/api/markets/${testPairId}`);
    const marketsJson: any = await marketsResp.json();
    assert(
      marketsJson?.market?.quoteDecimals === 18 && marketsJson?.market?.tickSize === '1',
      '3d. GET /api/markets/:symbol exposes exact 18-decimal market precision'
    );

    // Verify GET /api/trading/depth/PEPE-USDT exact string delivery
    const depthResp = await fetch(`${baseUrl}/api/trading/depth/${testPairId}`);
    const depthJson: any = await depthResp.json();
    const bidOrderOk = depthJson.bids?.[0]?.[0] === '321' && depthJson.bids?.[1]?.[0] === '1';
    const askOrderOk =
      depthJson.asks?.[0]?.[0] === '999' &&
      depthJson.asks?.[1]?.[0] === '1000' &&
      depthJson.asks?.[2]?.[0] === '123456789' &&
      depthJson.asks?.[3]?.[0] === '1000000000000000001';
    assert(
      bidOrderOk && askOrderOk && depthJson.spread === '678',
      '3e. REST L2 depth returns exact unrounded 18-decimal price strings & spread',
      JSON.stringify({ bids: depthJson.bids, asks: depthJson.asks, spread: depthJson.spread })
    );

    // Verify live WebSocket depth:PEPE-USDT preserves exact strings
    const wsDepth: any = await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('WS timeout'));
      }, 4000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ action: 'subscribe', channel: `depth:${testPairId}` }));
      });
      ws.on('message', raw => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'depth' && msg.pairId === testPairId) {
            clearTimeout(timer);
            ws.close();
            resolve(msg.data);
          }
        } catch {}
      });
      ws.on('error', err => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert(
      wsDepth?.bids?.[0]?.[0] === '321' &&
        wsDepth?.asks?.[0]?.[0] === '999' &&
        wsDepth?.asks?.[3]?.[0] === '1000000000000000001',
      '3f. WebSocket depth stream preserves 18-decimal strings without scientific notation or truncation'
    );

    // Verify preference persistence via PUT /api/auth/preferences and GET /api/auth/me
    const putPrefRes = await fetch(`${baseUrl}/api/auth/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ orderBookDisplayPrecision: 18 }),
    });
    const putPrefJson: any = await putPrefRes.json();
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const meJson: any = await meRes.json();

    assert(
      putPrefRes.ok &&
        putPrefJson.preferences?.orderBookDisplayPrecision === 18 &&
        meJson.preferences?.orderBookDisplayPrecision === 18 &&
        normalizeDisplayPrecision(meJson.preferences?.orderBookDisplayPrecision) === 18,
      '3g. User orderBookDisplayPrecision preference persists cleanly via /api/auth/preferences & /api/auth/me'
    );

    // Invalid display precision rejected cleanly
    const badPrefRes = await fetch(`${baseUrl}/api/auth/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ orderBookDisplayPrecision: 7 }),
    });
    assert(badPrefRes.status === 400, '3h. Invalid display precision (e.g. 7) is rejected with HTTP 400');

    // Reset user pref back to auto
    await fetch(`${baseUrl}/api/auth/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ orderBookDisplayPrecision: 'auto' }),
    });
  } finally {
    // Cleanup temporary test orders & in-memory state cleanly
    for (const item of placedOrderIds) {
      try {
        matchingEngine.cancelOrder(item.id, item.userId, testPairId);
      } catch {}
    }
    u1Usdt.balanceAvailable = prevU1UsdtAvail;
    u2Pepe.balanceAvailable = prevU2PepeAvail;
    if (prevU1Prefs) {
      u1Obj.preferences = prevU1Prefs;
    } else {
      delete u1Obj.preferences;
    }
    db.sessions.delete(authToken);

    if (prevPepeAsset) db.assets.set('PEPE', prevPepeAsset);
    else db.assets.delete('PEPE');
    if (prevPepePair) db.tradingPairs.set(testPairId, prevPepePair);
    else db.tradingPairs.delete(testPairId);
    if (prevPepeMarket) db.markets.set(testPairId, prevPepeMarket);
    else db.markets.delete(testPairId);

    db.scheduleSave = origScheduleSave;
    db.saveToDisk = origSaveToDisk;

    marketWsService.shutdown();
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  console.log('\n========================================================================');
  console.log(` ORDER BOOK PRECISION TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runTests().catch(err => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
