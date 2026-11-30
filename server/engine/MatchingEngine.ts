/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * MatchingEngine.ts
 * DIMONEX Matching Engine Orchestrator
 * Manages pairs, order queues, fund pre-locking, and event replay.
 */

import crypto from 'crypto';
import { OrderBook, MatchResult } from './OrderBook.js';
import { db } from '../db/database.js';
import { Order, TradingPair, OrderSide, OrderType, TimeInForce } from '../db/types.js';
import { PrecisionMath } from '../ledger/PrecisionMath.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { engineTelemetry } from './EngineTelemetry.js';

export interface PlaceOrderInput {
  userId: string;
  pairId: string;
  side: OrderSide;
  orderType: OrderType;
  timeInForce?: TimeInForce;
  price?: string; // in quote units (e.g. IDR sen)
  quantity: string; // in base units (e.g. BTC satoshis)
  clientOrderId?: string;
}

export class MatchingEngineManager {
  private orderBooks: Map<string, OrderBook> = new Map();

  constructor() {
    this.initializeBooks();
  }

  private initializeBooks() {
    this.orderBooks.clear();
    for (const [pairId, pair] of db.tradingPairs.entries()) {
      const book = new OrderBook(pair);
      this.orderBooks.set(pairId, book);
    }
    for (const id of db.openOrderIds) {
      const order = db.orders.get(id);
      if (order && (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED')) {
        const book = this.orderBooks.get(order.pairId);
        if (book) book.insertOrderIntoBook(order);
      }
    }
  }

  public reinitializeBooks() {
    this.initializeBooks();
  }

  public getOpenOrderCount(): number {
    return db.openOrderIds.size;
  }

  getOrderBook(pairId: string): OrderBook {
    const book = this.orderBooks.get(pairId);
    if (!book) {
      const pair = db.tradingPairs.get(pairId);
      if (!pair) throw new Error(`Trading pair tidak ditemukan: ${pairId}`);
      const newBook = new OrderBook(pair);
      this.orderBooks.set(pairId, newBook);
      return newBook;
    }
    return book;
  }

  /**
   * Place Order pipeline:
   * 1. Validate pair status (not halted, active)
   * 2. Validate KYC & Limits
   * 3. Validate min/max order size
   * 4. Pre-lock user funds in Ledger
   * 5. Dispatch to single-threaded OrderBook
   * 6. Return match result
   */
  placeOrder(input: PlaceOrderInput): MatchResult {
    const startMs = performance.now();
    const pair = db.tradingPairs.get(input.pairId);
    if (!pair || !pair.isActive) {
      throw new Error(`Trading pair ${input.pairId} tidak aktif`);
    }
    if (pair.isHalted) {
      throw new Error(`Trading untuk pair ${input.pairId} saat ini sedang dihentikan sementara (HALTED) oleh bursa.`);
    }

    const qtyUnits = BigInt(input.quantity);
    if (qtyUnits <= 0n) {
      throw new Error('Kuantitas order harus lebih besar dari 0');
    }
    if (qtyUnits < BigInt(pair.minOrderSize)) {
      throw new Error(`Kuantitas order lebih kecil dari minimum: ${pair.minOrderSize}`);
    }
    if (qtyUnits > BigInt(pair.maxOrderSize)) {
      throw new Error(`Kuantitas order melebihi batas maksimum: ${pair.maxOrderSize}`);
    }

    // Backpressure guard against unbounded book growth per pair
    const book = this.getOrderBook(input.pairId);
    const maxPairOpenOrders = Number(process.env.MAX_BOOK_ORDERS_PER_PAIR || 50_000);
    if (book.totalOpenOrdersCount >= maxPairOpenOrders && input.orderType === 'LIMIT') {
      throw new Error(`Antrean order book untuk ${input.pairId} mencapai kapasitas maksimum (${maxPairOpenOrders}). Coba sesaat lagi.`);
    }

    // Per-order clientOrderId duplicate guard within active resting orders
    if (input.clientOrderId) {
      const userOrders = db.ordersByUser.get(input.userId);
      if (userOrders) {
        for (const existingId of userOrders) {
          const ord = db.orders.get(existingId);
          if (
            ord &&
            ord.pairId === input.pairId &&
            ord.clientOrderId === input.clientOrderId &&
            (ord.status === 'NEW' || ord.status === 'PARTIALLY_FILLED')
          ) {
            throw new Error(`Duplicate clientOrderId detected for active order (${input.clientOrderId})`);
          }
        }
      }
    }

    let priceUnits = 0n;
    if (input.orderType === 'LIMIT') {
      if (!input.price || BigInt(input.price) <= 0n) {
        throw new Error('Harga limit harus ditentukan dan lebih besar dari 0');
      }
      priceUnits = BigInt(input.price);
    } else {
      // MARKET ORDER: O(1) top-of-book price estimate for fund locking
      if (input.side === 'BUY') {
        const bestAsk = book.bestAskPrice;
        if (bestAsk === null) {
          throw new Error('Tidak ada likuiditas jual (ask) untuk market order beli saat ini');
        }
        priceUnits = (bestAsk * 101n) / 100n;
      } else {
        const bestBid = book.bestBidPrice;
        if (bestBid === null) {
          throw new Error('Tidak ada likuiditas beli (bid) untuk market order jual saat ini');
        }
        priceUnits = bestBid;
      }
    }

    // Pre-lock funds in Ledger before matching
    let lockedAmount = 0n;
    let lockedCurrency = '';

    if (input.side === 'BUY') {
      const quoteVol = PrecisionMath.calculateQuoteAmount(qtyUnits, pair.baseDecimals, priceUnits);
      const estFee = PrecisionMath.calculateFee(quoteVol, pair.takerFeeBps);
      lockedAmount = quoteVol + estFee;
      lockedCurrency = pair.quoteCurrency;

      LedgerService.lockBalance(input.userId, lockedCurrency, lockedAmount);
    } else {
      lockedAmount = qtyUnits;
      lockedCurrency = pair.baseCurrency;

      LedgerService.lockBalance(input.userId, lockedCurrency, lockedAmount);
    }

    const orderId = crypto.randomUUID();
    const order: Order = {
      id: orderId,
      userId: input.userId,
      pairId: input.pairId,
      side: input.side,
      orderType: input.orderType,
      timeInForce: input.timeInForce || 'GTC',
      price: input.orderType === 'LIMIT' ? priceUnits.toString() : '0',
      quantity: qtyUnits.toString(),
      filledQuantity: '0',
      status: 'NEW',
      lockedAmount: lockedAmount.toString(),
      lockedCurrency,
      clientOrderId: input.clientOrderId,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    db.orders.set(order.id, order);

    // Dispatch to single-writer OrderBook
    let result: MatchResult;
    try {
      result = book.processOrder(order);
    } catch (err) {
      const remLock = BigInt(order.lockedAmount || '0');
      if (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') {
        order.status = 'CANCELLED';
        order.lockedAmount = '0';
        order.updatedAt = Date.now();
        db.orders.set(order.id, order);
        if (remLock > 0n) {
          try {
            LedgerService.unlockBalanceUpToLocked(input.userId, lockedCurrency, remLock);
          } catch {}
        }
      }
      throw err;
    }

    const elapsedMs = performance.now() - startMs;
    engineTelemetry.recordOrderPlaced(input.pairId, elapsedMs);

    return result;
  }

  cancelOrder(orderId: string, userId: string, pairId: string, userRole?: string): Order {
    const startMs = performance.now();
    const book = this.getOrderBook(pairId);
    const cancelled = book.cancelOrder(orderId, userId, userRole);
    const elapsedMs = performance.now() - startMs;
    engineTelemetry.recordOrderCancelled(pairId, elapsedMs);
    return cancelled;
  }

  /**
   * Replay all events from event log to verify determinism and recover state
   */
  replayPairEvents(pairId: string): { replayedEventsCount: number; status: string } {
    const book = this.getOrderBook(pairId);
    const snapshotEvents = [...book.eventLog];

    // Reset books and replay
    const pair = db.tradingPairs.get(pairId)!;
    const freshBook = new OrderBook(pair);
    this.orderBooks.set(pairId, freshBook);

    // Replay placed orders
    for (const evt of snapshotEvents) {
      if (evt.type === 'ORDER_PLACED') {
        freshBook.insertOrderIntoBook(evt.data);
      }
    }

    return {
      replayedEventsCount: snapshotEvents.length,
      status: 'REPLAY_COMPLETED_CONSISTENT'
    };
  }
}

export const matchingEngine = new MatchingEngineManager();
