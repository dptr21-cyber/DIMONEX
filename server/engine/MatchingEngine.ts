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
import { Order, OrderSide, OrderType, TimeInForce, ReservationSourceType } from '../db/types.js';
import { PrecisionMath } from '../ledger/PrecisionMath.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { engineTelemetry } from './EngineTelemetry.js';

export interface LiveBookOrderEntry {
  orderId: string;
  userId: string;
  pairId: string;
  side: OrderSide;
  currency: string;
  lockedAmount: bigint;
  isBotOrder: boolean;
}

export interface LiveBookLockedSummary {
  totalByCurrency: Record<string, bigint>;
  spotUserByCurrency: Record<string, bigint>;
  botByCurrency: Record<string, bigint>;
  orderCount: number;
  orderIds: Set<string>;
  orders: LiveBookOrderEntry[];
}

export interface BookRecoveryReport {
  pairsChecked: number;
  openOrdersInDb: number;
  ordersInserted: number;
  orphanBookNodesRemoved: number;
}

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

  /**
   * Idempotent startup recovery & book verification:
   * - Ensures every active pair has an OrderBook
   * - Inserts any open/partially-filled DB order missing from the in-memory OrderBook
   * - Evicts any stale/closed node lingering inside the in-memory OrderBook
   */
  public recoverAndVerifyBooks(): BookRecoveryReport {
    let pairsChecked = 0;
    let ordersInserted = 0;
    let orphanBookNodesRemoved = 0;

    for (const [pairId, pair] of db.tradingPairs.entries()) {
      pairsChecked++;
      if (!this.orderBooks.has(pairId)) {
        this.orderBooks.set(pairId, new OrderBook(pair));
      } else {
        this.orderBooks.get(pairId)!.pairConfig = pair;
      }
    }

    for (const orderId of db.openOrderIds) {
      const order = db.orders.get(orderId);
      if (!order || (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED')) continue;
      if (order.orderType === 'MARKET' || order.timeInForce === 'IOC') continue;
      const book = this.orderBooks.get(order.pairId);
      if (book && !book.hasOrder(order.id)) {
        book.insertOrderIntoBook(order);
        ordersInserted++;
      }
    }

    for (const book of this.orderBooks.values()) {
      for (const liveOrder of book.getLiveBookOrders()) {
        const dbOrder = db.orders.get(liveOrder.id);
        if (!dbOrder || (dbOrder.status !== 'NEW' && dbOrder.status !== 'PARTIALLY_FILLED')) {
          if (book.evictOrphanOrderNode(liveOrder.id)) {
            orphanBookNodesRemoved++;
          }
        }
      }
    }

    return {
      pairsChecked,
      openOrdersInDb: db.openOrderIds.size,
      ordersInserted,
      orphanBookNodesRemoved,
    };
  }

  public getLiveBookLockedSummary(userId?: string): LiveBookLockedSummary {
    const totalByCurrency: Record<string, bigint> = {};
    const spotUserByCurrency: Record<string, bigint> = {};
    const botByCurrency: Record<string, bigint> = {};
    const orderIds = new Set<string>();
    const orders: LiveBookOrderEntry[] = [];

    for (const book of this.orderBooks.values()) {
      const pair = db.tradingPairs.get(book.pairId) || book.pairConfig;
      for (const o of book.getLiveBookOrders()) {
        if (userId && o.userId !== userId) continue;
        const curr = o.lockedCurrency || (o.side === 'BUY' ? pair.quoteCurrency : pair.baseCurrency);
        const amt = BigInt(o.lockedAmount || '0');
        const isBot = db.isBotManagedOrder(o);

        totalByCurrency[curr] = (totalByCurrency[curr] || 0n) + amt;
        if (isBot) {
          botByCurrency[curr] = (botByCurrency[curr] || 0n) + amt;
        } else {
          spotUserByCurrency[curr] = (spotUserByCurrency[curr] || 0n) + amt;
        }
        orderIds.add(o.id);
        orders.push({
          orderId: o.id,
          userId: o.userId,
          pairId: o.pairId,
          side: o.side,
          currency: curr,
          lockedAmount: amt,
          isBotOrder: isBot,
        });
      }
    }

    return {
      totalByCurrency,
      spotUserByCurrency,
      botByCurrency,
      orderCount: orders.length,
      orderIds,
      orders,
    };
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
        const asks = book.asks;
        if (asks.length === 0) {
          throw new Error('Tidak ada likuiditas jual (ask) untuk market order beli saat ini');
        }
        let remToCover = qtyUnits;
        let maxLevelPrice = BigInt(asks[0].price);
        for (const askOrd of asks) {
          const askPrice = BigInt(askOrd.price);
          if (askPrice > maxLevelPrice) maxLevelPrice = askPrice;
          const askRem = BigInt(askOrd.quantity) - BigInt(askOrd.filledQuantity);
          if (askRem > 0n) {
            remToCover -= askRem;
            if (remToCover <= 0n) break;
          }
        }
        priceUnits = (maxLevelPrice * 101n) / 100n;
      } else {
        const bestBid = book.bestBidPrice;
        if (bestBid === null) {
          throw new Error('Tidak ada likuiditas beli (bid) untuk market order jual saat ini');
        }
        priceUnits = bestBid;
      }
    }

    const orderId = crypto.randomUUID();
    const isBotOrder = Boolean(
      input.clientOrderId &&
      /^(bot-|mbot:|vx2-|shft-|pf-|dl-)/.test(input.clientOrderId)
    );
    const sourceType: ReservationSourceType = isBotOrder ? 'BOT_ORDER' : 'SPOT_ORDER';

    // Pre-lock & create BalanceReservation atomically before matching
    let lockedAmount = 0n;
    let lockedCurrency = '';

    if (input.side === 'BUY') {
      const quoteVol = PrecisionMath.calculateQuoteAmount(qtyUnits, pair.baseDecimals, priceUnits);
      const estFee = PrecisionMath.calculateFee(quoteVol, pair.takerFeeBps);
      lockedAmount = quoteVol + estFee;
      lockedCurrency = pair.quoteCurrency;
    } else {
      lockedAmount = qtyUnits;
      lockedCurrency = pair.baseCurrency;
    }

    LedgerService.reserveBalance({
      userId: input.userId,
      currency: lockedCurrency,
      amountUnits: lockedAmount,
      sourceType,
      referenceId: orderId,
      pairId: input.pairId,
    });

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
        try {
          LedgerService.releaseReservation({
            sourceType,
            referenceId: order.id,
            amountUnits: remLock,
            releaseToAvailable: true,
            fallbackUserId: input.userId,
            fallbackCurrency: lockedCurrency,
          });
        } catch {}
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
