/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * benchmark_matching_engine.ts
 * High-throughput benchmark for DIMONEX single-writer OrderBook & MatchingEngine.
 * Measures limit insertion, cross-matching, partial-fill, and O(1) cancel latency
 * (OPS, TPS, p50/p95/p99 ms, heap delta) and verifies double-entry ledger invariants.
 */

import { db } from '../db/database.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { engineTelemetry } from '../engine/EngineTelemetry.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runBenchmark() {
  console.log('================================================================');
  console.log('   DIMONEX MATCHING ENGINE & LEDGER THROUGHPUT BENCHMARK        ');
  console.log('================================================================\n');

  const pairId = `BENCH-IDR-${Date.now()}`;
  db.tradingPairs.set(pairId, {
    id: pairId,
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

  const mmMakerId = `bench-maker-${Date.now()}`;
  const mmTakerId = `bench-taker-${Date.now()}`;

  // Register ephemeral MM users so authorized wash/cross & clean isolation work identically to MM flow
  for (const id of [mmMakerId, mmTakerId]) {
    db.users.set(id, {
      id,
      email: `${id}@bench.local`,
      passwordHash: '00',
      passwordSalt: '00',
      role: 'MM',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    LedgerService.deposit(id, 'IDR', 10_000_000_000_000_000n, `bench-dep-idr-${id}`, `bench-dep-idr-${id}`);
    LedgerService.deposit(id, 'BTC', 1_000_000_000_000n, `bench-dep-btc-${id}`, `bench-dep-btc-${id}`);
  }

  const book = matchingEngine.getOrderBook(pairId);
  const baseBid = 100_000_000_000n;
  const baseAsk = 250_000_000_000n;

  const heapBeforeMb = process.memoryUsage().heapUsed / (1024 * 1024);

  // ------------------------------------------------------------------
  // Phase 1: 5,000 Resting Limit Orders (2,500 Bids + 2,500 Asks across 500 levels)
  // ------------------------------------------------------------------
  const limitOrdersCount = 5000;
  const placedIds: string[] = [];
  const limitLatencies: number[] = [];

  const t1Start = performance.now();
  for (let i = 0; i < limitOrdersCount; i++) {
    const isBuy = i % 2 === 0;
    const levelOffset = BigInt((i % 250) * 100_000);
    const price = isBuy ? (baseBid - levelOffset).toString() : (baseAsk + levelOffset).toString();
    const s = performance.now();
    const res = matchingEngine.placeOrder({
      userId: mmMakerId,
      pairId,
      side: isBuy ? 'BUY' : 'SELL',
      orderType: 'LIMIT',
      price,
      quantity: '100000', // 0.001 BTC
    });
    limitLatencies.push(performance.now() - s);
    placedIds.push(res.takerOrder.id);
  }
  const t1ElapsedMs = performance.now() - t1Start;
  limitLatencies.sort((a, b) => a - b);

  // ------------------------------------------------------------------
  // Phase 2: 2,500 O(1) Cancellations from middle/back of price queues
  // ------------------------------------------------------------------
  const cancelCount = 2500;
  const cancelLatencies: number[] = [];
  const t2Start = performance.now();
  for (let i = 0; i < cancelCount; i++) {
    const id = placedIds[i];
    const s = performance.now();
    matchingEngine.cancelOrder(id, mmMakerId, pairId, 'MM');
    cancelLatencies.push(performance.now() - s);
  }
  const t2ElapsedMs = performance.now() - t2Start;
  cancelLatencies.sort((a, b) => a - b);

  // ------------------------------------------------------------------
  // Phase 3: 3,000 Crossing Matches + Partial Fills
  // ------------------------------------------------------------------
  // Seed tight resting asks strictly inside a dedicated price band
  const crossAskPrice = (baseBid + 50_000_000n).toString();
  const makerAskCount = 1500;
  for (let i = 0; i < makerAskCount; i++) {
    matchingEngine.placeOrder({
      userId: mmMakerId,
      pairId,
      side: 'SELL',
      orderType: 'LIMIT',
      price: crossAskPrice,
      quantity: '200000', // 0.002 BTC each
    });
  }

  const matchOrdersCount = 3000;
  let totalTradesExecuted = 0;
  const matchLatencies: number[] = [];
  const t3Start = performance.now();
  for (let i = 0; i < matchOrdersCount; i++) {
    const s = performance.now();
    const res = matchingEngine.placeOrder({
      userId: mmTakerId,
      pairId,
      side: 'BUY',
      orderType: 'LIMIT',
      price: crossAskPrice,
      quantity: '100000', // 0.001 BTC -> 2 taker fills per maker ask (partial fill + fill)
    });
    matchLatencies.push(performance.now() - s);
    totalTradesExecuted += res.trades.length;
  }
  const t3ElapsedMs = performance.now() - t3Start;
  matchLatencies.sort((a, b) => a - b);

  // Clean remaining resting benchmark orders
  for (let i = cancelCount; i < placedIds.length; i++) {
    try {
      matchingEngine.cancelOrder(placedIds[i], mmMakerId, pairId, 'MM');
    } catch {}
  }

  const heapAfterMb = process.memoryUsage().heapUsed / (1024 * 1024);
  const invariants = LedgerService.verifyGlobalInvariants();
  const telemetry = engineTelemetry.getTelemetry(60, pairId);

  console.log('1. Limit Order Insertion (5,000 orders across 250 levels/side):');
  console.log(
    `   Throughput: ${((limitOrdersCount / t1ElapsedMs) * 1000).toFixed(0)} orders/sec | Total: ${t1ElapsedMs.toFixed(1)} ms`
  );
  console.log(
    `   Latency (ms): p50=${percentile(limitLatencies, 50).toFixed(4)}, p95=${percentile(limitLatencies, 95).toFixed(4)}, p99=${percentile(limitLatencies, 99).toFixed(4)}`
  );

  console.log('\n2. Order Cancellation (2,500 O(1) doubly-linked unlinks):');
  console.log(
    `   Throughput: ${((cancelCount / t2ElapsedMs) * 1000).toFixed(0)} cancels/sec | Total: ${t2ElapsedMs.toFixed(1)} ms`
  );
  console.log(
    `   Latency (ms): p50=${percentile(cancelLatencies, 50).toFixed(4)}, p95=${percentile(cancelLatencies, 95).toFixed(4)}, p99=${percentile(cancelLatencies, 99).toFixed(4)}`
  );

  console.log('\n3. Crossing Match + Partial-Fill Settlement (3,000 taker orders):');
  console.log(
    `   Throughput: ${((matchOrdersCount / t3ElapsedMs) * 1000).toFixed(0)} orders/sec | Trades: ${totalTradesExecuted} (${((totalTradesExecuted / t3ElapsedMs) * 1000).toFixed(0)} trades/sec) | Total: ${t3ElapsedMs.toFixed(1)} ms`
  );
  console.log(
    `   Latency (ms): p50=${percentile(matchLatencies, 50).toFixed(4)}, p95=${percentile(matchLatencies, 95).toFixed(4)}, p99=${percentile(matchLatencies, 99).toFixed(4)}`
  );

  console.log('\n4. Memory & Financial Integrity:');
  console.log(
    `   Heap Before: ${heapBeforeMb.toFixed(2)} MB | Heap After: ${heapAfterMb.toFixed(2)} MB | Delta: ${(heapAfterMb - heapBeforeMb).toFixed(2)} MB`
  );
  console.log(`   Remaining Open Orders in Book (${pairId}): ${book.totalOpenOrdersCount}`);
  console.log(`   Engine Telemetry Total Orders Tracked: ${telemetry.summary.totalOrdersProcessed}`);
  console.log(`   Global Double-Entry Invariant Consistent: ${invariants.isConsistent}`);

  if (!invariants.isConsistent) {
    console.error('CRITICAL FAILURE: Ledger invariant broken during benchmark!', invariants.errors);
    process.exit(1);
  }
  process.exit(0);
}

runBenchmark().catch(err => {
  console.error('Benchmark fatal error:', err);
  process.exit(1);
});
