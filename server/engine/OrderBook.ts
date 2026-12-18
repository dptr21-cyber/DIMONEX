/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * OrderBook.ts
 * High-Performance In-Memory Single-Writer Order Book per pair for DIMONEX.
 * Data Structures:
 * - Price-Level Maps (`Map<bigint, PriceLevel>`) with Intrusive Doubly-Linked FIFO Queues
 * - Binary-Searched Sorted Price Vectors (`bidPrices` DESC, `askPrices` ASC) for O(1) top-of-book
 * - `orderIndex` Hash Map (`Map<string, BookNode>`) for O(1) order lookup & cancellation
 * - Dirty price-level tracking for incremental L2 WebSocket deltas without scanning the full book
 * - Configurable Self-Trade Policy & Event-Sourced WAL
 */

import crypto from 'crypto';
import { Order, Trade, TradingPair, OrderSide } from '../db/types.js';
import { PrecisionMath } from '../ledger/PrecisionMath.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { db } from '../db/database.js';
import { postgresStore } from '../db/postgresStore.js';
import { klineService } from './KlineService.js';

export type TradeSettledListener = (trade: Trade) => void;
const tradeSettledListeners: Set<TradeSettledListener> = new Set();

export function registerTradeSettledListener(listener: TradeSettledListener): () => void {
  tradeSettledListeners.add(listener);
  return () => {
    tradeSettledListeners.delete(listener);
  };
}

export interface MatchResult {
  trades: Trade[];
  takerOrder: Order;
  makerOrdersUpdated: Order[];
  cancelledOrders: Order[];
  events: EngineEvent[];
}

export interface EngineEvent {
  id: string;
  sequence: number;
  pairId: string;
  type: 'ORDER_PLACED' | 'ORDER_MATCHED' | 'ORDER_CANCELLED' | 'ORDER_FILLED' | 'IOC_EXPIRED';
  data: any;
  timestamp: number;
}

export interface DepthDeltas {
  sequence: number;
  bids: [string, string][];
  asks: [string, string][];
}

interface BookNode {
  order: Order;
  priceUnits: bigint;
  side: OrderSide;
  prev: BookNode | null;
  next: BookNode | null;
  level: PriceLevel;
}

interface PriceLevel {
  priceUnits: bigint;
  priceStr: string;
  head: BookNode | null;
  tail: BookNode | null;
  totalRemainingQty: bigint;
  count: number;
}

export class OrderBook {
  pairId: string;
  pairConfig: TradingPair;

  // Intrusive price-level maps & sorted price indices
  private bidLevels: Map<bigint, PriceLevel> = new Map();
  private askLevels: Map<bigint, PriceLevel> = new Map();
  private bidPrices: bigint[] = []; // Descending (highest bid at index 0)
  private askPrices: bigint[] = []; // Ascending (lowest ask at index 0)
  private orderIndex: Map<string, BookNode> = new Map();

  // Cached flat views invalidated only on book mutation for backward-compatible readers
  private bidsCache: Order[] | null = null;
  private asksCache: Order[] | null = null;

  // Dirty price-level trackers for incremental L2 delta streaming
  private dirtyBidPrices: Set<bigint> = new Set();
  private dirtyAskPrices: Set<bigint> = new Set();

  eventSequence = 0;
  eventLog: EngineEvent[] = [];

  constructor(pairConfig: TradingPair) {
    this.pairId = pairConfig.id;
    this.pairConfig = pairConfig;
  }

  private invalidateCache(side?: OrderSide) {
    if (!side || side === 'BUY') this.bidsCache = null;
    if (!side || side === 'SELL') this.asksCache = null;
  }

  private markPriceDirty(side: OrderSide, priceUnits: bigint) {
    if (side === 'BUY') this.dirtyBidPrices.add(priceUnits);
    else this.dirtyAskPrices.add(priceUnits);
  }

  /**
   * Backward-compatible flat array getters (cached between mutations).
   */
  get bids(): Order[] {
    if (this.bidsCache !== null) return this.bidsCache;
    const out: Order[] = [];
    for (let i = 0; i < this.bidPrices.length; i++) {
      const lvl = this.bidLevels.get(this.bidPrices[i]);
      let cur = lvl?.head || null;
      while (cur) {
        out.push(cur.order);
        cur = cur.next;
      }
    }
    this.bidsCache = out;
    return out;
  }

  set bids(orders: Order[]) {
    this.clearSide('BUY');
    if (Array.isArray(orders) && orders.length > 0) {
      this.restoreSideOrders('BUY', orders);
    }
  }

  get asks(): Order[] {
    if (this.asksCache !== null) return this.asksCache;
    const out: Order[] = [];
    for (let i = 0; i < this.askPrices.length; i++) {
      const lvl = this.askLevels.get(this.askPrices[i]);
      let cur = lvl?.head || null;
      while (cur) {
        out.push(cur.order);
        cur = cur.next;
      }
    }
    this.asksCache = out;
    return out;
  }

  set asks(orders: Order[]) {
    this.clearSide('SELL');
    if (Array.isArray(orders) && orders.length > 0) {
      this.restoreSideOrders('SELL', orders);
    }
  }

  get bestBidPrice(): bigint | null {
    return this.bidPrices.length > 0 ? this.bidPrices[0] : null;
  }

  get bestAskPrice(): bigint | null {
    return this.askPrices.length > 0 ? this.askPrices[0] : null;
  }

  get bestBidOrder(): Order | null {
    if (this.bidPrices.length === 0) return null;
    return this.bidLevels.get(this.bidPrices[0])?.head?.order || null;
  }

  get bestAskOrder(): Order | null {
    if (this.askPrices.length === 0) return null;
    return this.askLevels.get(this.askPrices[0])?.head?.order || null;
  }

  get totalOpenOrdersCount(): number {
    return this.orderIndex.size;
  }

  public snapshotSideOrders(side: OrderSide): Order[] {
    return side === 'BUY' ? [...this.bids] : [...this.asks];
  }

  public clearSide(side: OrderSide): void {
    const levels = side === 'BUY' ? this.bidLevels : this.askLevels;
    const prices = side === 'BUY' ? this.bidPrices : this.askPrices;
    for (const lvl of levels.values()) {
      this.markPriceDirty(side, lvl.priceUnits);
      let cur = lvl.head;
      while (cur) {
        this.orderIndex.delete(cur.order.id);
        cur = cur.next;
      }
    }
    levels.clear();
    prices.length = 0;
    this.invalidateCache(side);
  }

  public restoreSideOrders(side: OrderSide, orders: Order[]): void {
    for (const o of orders) {
      if (o && o.side === side) {
        this.insertNode(o);
      }
    }
  }

  public hasOrder(orderId: string): boolean {
    return this.orderIndex.has(orderId);
  }

  public getLiveBookOrders(): Order[] {
    const out: Order[] = [];
    for (const node of this.orderIndex.values()) {
      out.push(node.order);
    }
    return out;
  }

  /**
   * Zero-allocation check for opposing orders that can match `takerSide` at `limitPriceUnits`.
   */
  public hasCrossableOrder(
    takerSide: OrderSide,
    limitPriceUnits: bigint,
    excludeUserId?: string
  ): boolean {
    const opposingSide: OrderSide = takerSide === 'BUY' ? 'SELL' : 'BUY';
    const prices = opposingSide === 'SELL' ? this.askPrices : this.bidPrices;
    if (prices.length === 0) return false;

    const topPrice = prices[0];
    const crossesTop =
      takerSide === 'BUY' ? limitPriceUnits >= topPrice : limitPriceUnits <= topPrice;
    if (!crossesTop) return false;

    if (!excludeUserId) return true;

    const levels = opposingSide === 'SELL' ? this.askLevels : this.bidLevels;
    for (let i = 0; i < prices.length; i++) {
      const p = prices[i];
      if (takerSide === 'BUY' ? p > limitPriceUnits : p < limitPriceUnits) break;
      const lvl = levels.get(p);
      let cur = lvl?.head || null;
      while (cur) {
        if (cur.order.userId !== excludeUserId) return true;
        cur = cur.next;
      }
    }
    return false;
  }

  /**
   * Zero-allocation check for any opposing order matching an arbitrary predicate (or without user exclusion).
   */
  public hasSideOrder(side: OrderSide, predicate?: (order: Order) => boolean): boolean {
    const levels = side === 'BUY' ? this.bidLevels : this.askLevels;
    if (levels.size === 0) return false;
    if (!predicate) return true;
    for (const lvl of levels.values()) {
      let cur = lvl.head;
      while (cur) {
        if (predicate(cur.order)) return true;
        cur = cur.next;
      }
    }
    return false;
  }

  /**
   * Sums total remaining base quantity across one side in O(price levels) without allocating Order arrays.
   */
  public getSideRemainingDepth(side: OrderSide): bigint {
    const levels = side === 'BUY' ? this.bidLevels : this.askLevels;
    let total = 0n;
    for (const lvl of levels.values()) {
      total += lvl.totalRemainingQty;
    }
    return total;
  }

  /**
   * Finds matching order IDs directly from orderIndex without rebuilding flat side arrays.
   */
  public findOrderIds(predicate: (order: Order) => boolean): string[] {
    const out: string[] = [];
    for (const node of this.orderIndex.values()) {
      if (predicate(node.order)) {
        out.push(node.order.id);
      }
    }
    return out;
  }

  public hasBookOrder(predicate: (order: Order) => boolean): boolean {
    for (const node of this.orderIndex.values()) {
      if (predicate(node.order)) return true;
    }
    return false;
  }

  /**
   * Computes highest ask price touched to fill `qtyUnits` without allocating flat ask arrays.
   */
  public getAskSweepCapPrice(qtyUnits: bigint): bigint | null {
    if (this.askPrices.length === 0) return null;
    let remToCover = qtyUnits;
    let maxLevelPrice = this.askPrices[0];
    for (let i = 0; i < this.askPrices.length; i++) {
      const p = this.askPrices[i];
      if (p > maxLevelPrice) maxLevelPrice = p;
      const lvl = this.askLevels.get(p);
      if (lvl && lvl.totalRemainingQty > 0n) {
        remToCover -= lvl.totalRemainingQty;
        if (remToCover <= 0n) break;
      }
    }
    return maxLevelPrice;
  }

  public evictOrphanOrderNode(orderId: string): boolean {
    const node = this.orderIndex.get(orderId);
    if (!node) return false;
    this.removeNode(node);
    return true;
  }

  private insertPriceSorted(prices: bigint[], price: bigint, desc: boolean) {
    let low = 0;
    let high = prices.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const midPrice = prices[mid];
      if (desc ? midPrice > price : midPrice < price) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    if (low < prices.length && prices[low] === price) return;
    prices.splice(low, 0, price);
  }

  private removePriceSorted(prices: bigint[], price: bigint, desc: boolean) {
    let low = 0;
    let high = prices.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const midPrice = prices[mid];
      if (midPrice === price) {
        prices.splice(mid, 1);
        return;
      }
      if (desc ? midPrice > price : midPrice < price) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }

  private insertNode(order: Order): BookNode | null {
    if (this.orderIndex.has(order.id)) return this.orderIndex.get(order.id)!;

    const rem = BigInt(order.quantity) - BigInt(order.filledQuantity);
    if (rem <= 0n) return null;

    const side = order.side;
    const priceUnits = BigInt(order.price);
    const levels = side === 'BUY' ? this.bidLevels : this.askLevels;
    const prices = side === 'BUY' ? this.bidPrices : this.askPrices;
    const desc = side === 'BUY';

    let level = levels.get(priceUnits);
    if (!level) {
      level = {
        priceUnits,
        priceStr: order.price,
        head: null,
        tail: null,
        totalRemainingQty: 0n,
        count: 0,
      };
      levels.set(priceUnits, level);
      this.insertPriceSorted(prices, priceUnits, desc);
    }

    const node: BookNode = {
      order,
      priceUnits,
      side,
      prev: null,
      next: null,
      level,
    };

    // Strict FIFO append; walk back only if replaying out-of-order timestamps
    if (!level.tail) {
      level.head = node;
      level.tail = node;
    } else if (order.createdAt >= level.tail.order.createdAt) {
      node.prev = level.tail;
      level.tail.next = node;
      level.tail = node;
    } else {
      let cursor: BookNode | null = level.tail;
      while (cursor && order.createdAt < cursor.order.createdAt) {
        cursor = cursor.prev;
      }
      if (!cursor) {
        node.next = level.head;
        if (level.head) level.head.prev = node;
        level.head = node;
      } else {
        node.prev = cursor;
        node.next = cursor.next;
        if (cursor.next) cursor.next.prev = node;
        else level.tail = node;
        cursor.next = node;
      }
    }

    level.totalRemainingQty += rem;
    level.count += 1;
    this.orderIndex.set(order.id, node);
    this.markPriceDirty(side, priceUnits);
    this.invalidateCache(side);
    return node;
  }

  private removeNode(node: BookNode, remainingToSubtract?: bigint) {
    const level = node.level;
    const side = node.side;
    const levels = side === 'BUY' ? this.bidLevels : this.askLevels;
    const prices = side === 'BUY' ? this.bidPrices : this.askPrices;
    const desc = side === 'BUY';

    if (node.prev) node.prev.next = node.next;
    else level.head = node.next;

    if (node.next) node.next.prev = node.prev;
    else level.tail = node.prev;

    node.prev = null;
    node.next = null;

    const rem = remainingToSubtract !== undefined
      ? remainingToSubtract
      : (() => {
          const r = BigInt(node.order.quantity) - BigInt(node.order.filledQuantity);
          return r > 0n ? r : 0n;
        })();

    level.totalRemainingQty -= rem;
    if (level.totalRemainingQty < 0n) level.totalRemainingQty = 0n;
    level.count -= 1;

    this.orderIndex.delete(node.order.id);
    this.markPriceDirty(side, level.priceUnits);
    this.invalidateCache(side);

    if (level.count <= 0 || !level.head) {
      levels.delete(level.priceUnits);
      this.removePriceSorted(prices, level.priceUnits, desc);
    }
  }

  recordEvent(type: EngineEvent['type'], data: any): EngineEvent {
    this.eventSequence += 1;
    const evt: EngineEvent = {
      id: crypto.randomUUID(),
      sequence: this.eventSequence,
      pairId: this.pairId,
      type,
      data,
      timestamp: Date.now()
    };
    this.eventLog.push(evt);
    if (this.eventLog.length > 1000) {
      this.eventLog.splice(0, this.eventLog.length - 800);
    }
    return evt;
  }

  private isAuthorizedMMWashTrade(makerUserId: string, takerUserId: string): boolean {
    const makerRole = (db.users.get(makerUserId)?.role || '').toUpperCase();
    const takerRole = (db.users.get(takerUserId)?.role || '').toUpperCase();
    const isPrivilegedRole = (r: string) => r === 'MM' || r === 'ADMIN' || r === 'SUPERADMIN';
    return isPrivilegedRole(makerRole) && isPrivilegedRole(takerRole);
  }

  private releaseTrackedLockForTermination(order: Order, overridePrevLock?: string): bigint {
    const trackedLock = BigInt(overridePrevLock ?? order.lockedAmount ?? '0');
    const unlockCurrency =
      order.lockedCurrency ||
      (order.side === 'BUY' ? this.pairConfig.quoteCurrency : this.pairConfig.baseCurrency);
    order.lockedAmount = '0';

    const existingRes = db.getReservationByOrderId(order.id);
    const resRem = existingRes ? BigInt(existingRes.remainingAmount || '0') : 0n;
    const expectedUnlock = resRem > trackedLock ? resRem : trackedLock;

    if (expectedUnlock > 0n || existingRes) {
      return LedgerService.releaseReservation({
        sourceType: existingRes?.sourceType,
        referenceId: order.id,
        amountUnits: expectedUnlock,
        releaseToAvailable: true,
        fallbackUserId: order.userId,
        fallbackCurrency: unlockCurrency,
      });
    }
    return 0n;
  }

  private consumeOrderLockSlice(order: Order, matchQty: bigint, remBefore: bigint, remAfter: bigint): bigint {
    const currentLocked = BigInt(order.lockedAmount || '0');
    if (remAfter === 0n) {
      order.lockedAmount = '0';
      return currentLocked;
    }

    let slice = 0n;
    if (order.side === 'SELL') {
      slice = currentLocked >= matchQty ? matchQty : currentLocked;
      order.lockedAmount = (currentLocked - slice).toString();
      return slice;
    }

    if (order.orderType === 'LIMIT' && BigInt(order.price) > 0n) {
      const remQuote = PrecisionMath.calculateQuoteAmount(
        remAfter,
        this.pairConfig.baseDecimals,
        BigInt(order.price)
      );
      const remFee = PrecisionMath.calculateFee(remQuote, this.pairConfig.takerFeeBps);
      const remNeeded = remQuote + remFee;
      if (currentLocked > remNeeded) {
        slice = currentLocked - remNeeded;
        order.lockedAmount = remNeeded.toString();
        return slice;
      }
    }

    if (remBefore > 0n) {
      slice = (currentLocked * matchQty) / remBefore;
    }
    order.lockedAmount = (currentLocked - slice).toString();
    return slice;
  }

  /**
   * Process an incoming new Order (Market or Limit, GTC or IOC).
   */
  processOrder(takerOrder: Order): MatchResult {
    const result: MatchResult = {
      trades: [],
      takerOrder,
      makerOrdersUpdated: [],
      cancelledOrders: [],
      events: []
    };

    result.events.push(this.recordEvent('ORDER_PLACED', takerOrder));

    const isBuy = takerOrder.side === 'BUY';
    const takerPriceUnits = BigInt(takerOrder.price);
    let takerRemainingQty = BigInt(takerOrder.quantity) - BigInt(takerOrder.filledQuantity);
    const stpPolicy = db.riskControls?.selfTradePreventionPolicy || 'ALLOW_WASH';

    const oppPrices = isBuy ? this.askPrices : this.bidPrices;
    const oppLevels = isBuy ? this.askLevels : this.bidLevels;

    while (oppPrices.length > 0 && takerRemainingQty > 0n) {
      const bestPrice = oppPrices[0];
      const level = oppLevels.get(bestPrice);
      if (!level || !level.head) {
        oppLevels.delete(bestPrice);
        oppPrices.shift();
        continue;
      }

      // Price boundary check
      if (takerOrder.orderType === 'LIMIT') {
        if (isBuy && takerPriceUnits < bestPrice) break;
        if (!isBuy && takerPriceUnits > bestPrice) break;
      }

      const makerNode = level.head;
      const makerOrder = makerNode.order;
      const makerRemainingQty = BigInt(makerOrder.quantity) - BigInt(makerOrder.filledQuantity);

      if (makerRemainingQty <= 0n || makerOrder.status === 'FILLED' || makerOrder.status === 'CANCELLED') {
        this.removeNode(makerNode, 0n);
        continue;
      }

      // Self-Trade Policy check: tied to configured policy & verified MM/Admin account roles (never clientOrderId strings)
      const isSelfTrade = makerOrder.userId === takerOrder.userId;
      const allowMMWash = isSelfTrade && this.isAuthorizedMMWashTrade(makerOrder.userId, takerOrder.userId);

      if (isSelfTrade && !allowMMWash && stpPolicy !== 'ALLOW_WASH') {
        if (stpPolicy === 'CANCEL_MAKER' || stpPolicy === 'REJECT_BOTH') {
          this.removeNode(makerNode, makerRemainingQty);
          makerOrder.status = 'CANCELLED';
          makerOrder.updatedAt = Date.now();
          this.releaseTrackedLockForTermination(makerOrder);
          db.orders.set(makerOrder.id, makerOrder);
          result.cancelledOrders.push(makerOrder);
          result.events.push(this.recordEvent('ORDER_CANCELLED', { orderId: makerOrder.id, reason: 'SELF_TRADE_PREVENTION' }));

          if (stpPolicy === 'CANCEL_MAKER') {
            continue;
          }
        }

        takerOrder.status = 'CANCELLED';
        takerOrder.updatedAt = Date.now();
        this.releaseTrackedLockForTermination(takerOrder);
        db.orders.set(takerOrder.id, takerOrder);
        result.cancelledOrders.push(takerOrder);
        result.events.push(this.recordEvent('ORDER_CANCELLED', { orderId: takerOrder.id, reason: 'SELF_TRADE_PREVENTION' }));
        takerRemainingQty = 0n;
        break;
      }

      const matchQty = takerRemainingQty < makerRemainingQty ? takerRemainingQty : makerRemainingQty;
      const executionPriceUnits = bestPrice;
      const quoteVolumeUnits = PrecisionMath.calculateQuoteAmount(
        matchQty,
        this.pairConfig.baseDecimals,
        executionPriceUnits
      );

      const makerFeeUnits = isSelfTrade ? 0n : PrecisionMath.calculateFee(quoteVolumeUnits, this.pairConfig.makerFeeBps);
      const takerFeeUnits = isSelfTrade ? 0n : PrecisionMath.calculateFee(quoteVolumeUnits, this.pairConfig.takerFeeBps);

      const makerRemAfter = makerRemainingQty - matchQty;
      const takerRemAfter = takerRemainingQty - matchQty;
      const makerPrevLock = makerOrder.lockedAmount;
      const takerPrevLock = takerOrder.lockedAmount;
      const makerLockedSliceUnits = this.consumeOrderLockSlice(makerOrder, matchQty, makerRemainingQty, makerRemAfter);
      const takerLockedSliceUnits = this.consumeOrderLockSlice(takerOrder, matchQty, takerRemainingQty, takerRemAfter);

      const tradeId = crypto.randomUUID();
      const trade: Trade = {
        id: tradeId,
        pairId: this.pairId,
        makerOrderId: makerOrder.id,
        takerOrderId: takerOrder.id,
        makerUserId: makerOrder.userId,
        takerUserId: takerOrder.userId,
        price: executionPriceUnits.toString(),
        quantity: matchQty.toString(),
        quoteVolume: quoteVolumeUnits.toString(),
        makerFee: makerFeeUnits.toString(),
        takerFee: takerFeeUnits.toString(),
        takerSide: takerOrder.side,
        createdAt: Date.now()
      };

      try {
        LedgerService.settleTrade({
          tradeId: trade.id,
          pairId: this.pairId,
          baseCurrency: this.pairConfig.baseCurrency,
          quoteCurrency: this.pairConfig.quoteCurrency,
          makerUserId: makerOrder.userId,
          takerUserId: takerOrder.userId,
          makerSide: makerOrder.side,
          matchPriceUnits: executionPriceUnits,
          matchQuantityUnits: matchQty,
          quoteVolumeUnits,
          makerFeeUnits,
          takerFeeUnits,
          makerLockedSliceUnits,
          takerLockedSliceUnits
        });
      } catch (err: any) {
        makerOrder.lockedAmount = makerPrevLock;
        takerOrder.lockedAmount = takerPrevLock;
        const msg = String(err?.message || err);
        if (msg.includes('Maker')) {
          console.warn(`[OrderBook] Evicting insolvent resting maker order (${makerOrder.id}) during processOrder:`, msg);
          this.removeNode(makerNode, makerRemainingQty);
          makerOrder.status = 'CANCELLED';
          makerOrder.updatedAt = Date.now();
          try {
            this.releaseTrackedLockForTermination(makerOrder, makerPrevLock);
          } catch {}
          db.orders.set(makerOrder.id, makerOrder);
          result.cancelledOrders.push(makerOrder);
          result.events.push(this.recordEvent('ORDER_CANCELLED', { orderId: makerOrder.id, reason: 'SETTLEMENT_INVARIANT_EVICTION' }));
          continue;
        }
        if (result.trades.length > 0 && msg.includes('Taker')) {
          // Prior fill slice(s) already committed; terminate remaining taker cleanly instead of throwing
          console.warn(`[OrderBook] Terminating remaining taker order (${takerOrder.id}) after partial fill due to taker settlement boundary:`, msg);
          takerOrder.status = 'CANCELLED';
          takerOrder.updatedAt = Date.now();
          try {
            this.releaseTrackedLockForTermination(takerOrder, takerPrevLock);
          } catch {}
          db.orders.set(takerOrder.id, takerOrder);
          result.cancelledOrders.push(takerOrder);
          result.events.push(this.recordEvent('ORDER_CANCELLED', { orderId: takerOrder.id, reason: 'PARTIAL_SETTLEMENT_BALANCE_CAP' }));
          takerRemainingQty = 0n;
          break;
        }
        throw err;
      }

      // Update Maker Order state & intrusive level totals
      const newMakerFilled = BigInt(makerOrder.filledQuantity) + matchQty;
      makerOrder.filledQuantity = newMakerFilled.toString();
      makerOrder.status = newMakerFilled === BigInt(makerOrder.quantity) ? 'FILLED' : 'PARTIALLY_FILLED';
      if (makerOrder.status === 'FILLED') {
        makerOrder.lockedAmount = '0';
      }
      makerOrder.updatedAt = Date.now();
      db.orders.set(makerOrder.id, makerOrder);
      LedgerService.syncReservationWithOrderLock(makerOrder);
      result.makerOrdersUpdated.push(makerOrder);

      if (makerOrder.status === 'FILLED') {
        this.removeNode(makerNode, makerRemainingQty);
      } else {
        level.totalRemainingQty -= matchQty;
        if (level.totalRemainingQty < 0n) level.totalRemainingQty = 0n;
        this.markPriceDirty(makerNode.side, bestPrice);
        this.invalidateCache(makerNode.side);
      }

      // Update Taker Order state
      takerRemainingQty = takerRemAfter;
      const newTakerFilled = BigInt(takerOrder.quantity) - takerRemainingQty;
      takerOrder.filledQuantity = newTakerFilled.toString();
      takerOrder.status = takerRemainingQty === 0n ? 'FILLED' : 'PARTIALLY_FILLED';
      if (takerOrder.status === 'FILLED') {
        takerOrder.lockedAmount = '0';
      }
      takerOrder.updatedAt = Date.now();
      db.orders.set(takerOrder.id, takerOrder);
      LedgerService.syncReservationWithOrderLock(takerOrder);

      // Persist & notify
      db.trades.push(trade);
      postgresStore.enqueueTrade(trade);
      this.updateTickerWithTrade(trade);
      klineService.processTrade(trade);
      result.trades.push(trade);
      result.events.push(this.recordEvent('ORDER_MATCHED', trade));

      for (const listener of tradeSettledListeners) {
        try {
          listener(trade);
        } catch (err: any) {
          console.warn('[OrderBook] Trade listener error:', err?.message || err);
        }
      }
    }

    // Handle Unfilled Portion of Taker Order
    if (takerRemainingQty > 0n) {
      if (takerOrder.orderType === 'MARKET' || takerOrder.timeInForce === 'IOC') {
        takerOrder.status = 'CANCELLED';
        takerOrder.updatedAt = Date.now();
        this.releaseTrackedLockForTermination(takerOrder);
        db.orders.set(takerOrder.id, takerOrder);
        result.cancelledOrders.push(takerOrder);
        result.events.push(this.recordEvent('IOC_EXPIRED', { orderId: takerOrder.id, unfilled: takerRemainingQty.toString() }));
      } else {
        this.insertOrderIntoBook(takerOrder, result);
      }
    }

    return result;
  }

  matchRestingBook(result?: MatchResult): MatchResult {
    const res = result || {
      trades: [],
      takerOrder: {} as Order,
      makerOrdersUpdated: [],
      cancelledOrders: [],
      events: []
    };

    while (this.bidPrices.length > 0 && this.askPrices.length > 0) {
      const bidPrice = this.bidPrices[0];
      const askPrice = this.askPrices[0];

      if (bidPrice < askPrice) {
        break;
      }

      const bidLevel = this.bidLevels.get(bidPrice);
      const askLevel = this.askLevels.get(askPrice);
      if (!bidLevel || !bidLevel.head) {
        this.bidLevels.delete(bidPrice);
        this.bidPrices.shift();
        continue;
      }
      if (!askLevel || !askLevel.head) {
        this.askLevels.delete(askPrice);
        this.askPrices.shift();
        continue;
      }

      const bestBidNode = bidLevel.head;
      const bestAskNode = askLevel.head;
      const bestBid = bestBidNode.order;
      const bestAsk = bestAskNode.order;

      const isBidMaker = bestBid.createdAt <= bestAsk.createdAt;
      const makerNode = isBidMaker ? bestBidNode : bestAskNode;
      const takerNode = isBidMaker ? bestAskNode : bestBidNode;
      const makerOrder = makerNode.order;
      const takerOrder = takerNode.order;

      const makerRem = BigInt(makerOrder.quantity) - BigInt(makerOrder.filledQuantity);
      const takerRem = BigInt(takerOrder.quantity) - BigInt(takerOrder.filledQuantity);

      if (makerRem <= 0n) {
        this.removeNode(makerNode, 0n);
        continue;
      }
      if (takerRem <= 0n) {
        this.removeNode(takerNode, 0n);
        continue;
      }

      const matchQty = takerRem < makerRem ? takerRem : makerRem;
      const executionPriceUnits = BigInt(makerOrder.price);
      const quoteVolumeUnits = PrecisionMath.calculateQuoteAmount(
        matchQty,
        this.pairConfig.baseDecimals,
        executionPriceUnits
      );

      const isSelfTrade = makerOrder.userId === takerOrder.userId;
      const makerFeeUnits = isSelfTrade ? 0n : PrecisionMath.calculateFee(quoteVolumeUnits, this.pairConfig.makerFeeBps);
      const takerFeeUnits = isSelfTrade ? 0n : PrecisionMath.calculateFee(quoteVolumeUnits, this.pairConfig.takerFeeBps);

      const makerPrevLock = makerOrder.lockedAmount;
      const takerPrevLock = takerOrder.lockedAmount;
      const makerRemAfter = makerRem - matchQty;
      const takerRemAfter = takerRem - matchQty;
      const makerLockedSliceUnits = this.consumeOrderLockSlice(makerOrder, matchQty, makerRem, makerRemAfter);
      const takerLockedSliceUnits = this.consumeOrderLockSlice(takerOrder, matchQty, takerRem, takerRemAfter);

      const tradeId = crypto.randomUUID();
      const trade: Trade = {
        id: tradeId,
        pairId: this.pairId,
        makerOrderId: makerOrder.id,
        takerOrderId: takerOrder.id,
        makerUserId: makerOrder.userId,
        takerUserId: takerOrder.userId,
        price: executionPriceUnits.toString(),
        quantity: matchQty.toString(),
        quoteVolume: quoteVolumeUnits.toString(),
        makerFee: makerFeeUnits.toString(),
        takerFee: takerFeeUnits.toString(),
        takerSide: takerOrder.side,
        createdAt: Date.now()
      };

      try {
        LedgerService.settleTrade({
          tradeId,
          pairId: this.pairId,
          makerUserId: makerOrder.userId,
          takerUserId: takerOrder.userId,
          makerSide: makerOrder.side,
          matchPriceUnits: executionPriceUnits,
          matchQuantityUnits: matchQty,
          quoteVolumeUnits,
          makerFeeUnits,
          takerFeeUnits,
          makerLockedSliceUnits,
          takerLockedSliceUnits,
          baseCurrency: this.pairConfig.baseCurrency,
          quoteCurrency: this.pairConfig.quoteCurrency
        });
      } catch (err: any) {
        makerOrder.lockedAmount = makerPrevLock;
        takerOrder.lockedAmount = takerPrevLock;
        const msg = String(err?.message || err);
        console.error(`[OrderBook] Match settlement failed for resting cross (${makerOrder.id} vs ${takerOrder.id}):`, msg);

        const evictNode = (node: BookNode) => {
          const ord = node.order;
          const rem = BigInt(ord.quantity) - BigInt(ord.filledQuantity);
          this.removeNode(node, rem > 0n ? rem : 0n);
          ord.status = 'CANCELLED';
          ord.updatedAt = Date.now();
          try {
            this.releaseTrackedLockForTermination(ord);
          } catch {}
          db.orders.set(ord.id, ord);
          res.cancelledOrders.push(ord);
          res.events.push(this.recordEvent('ORDER_CANCELLED', { orderId: ord.id, reason: 'SETTLEMENT_INVARIANT_EVICTION' }));
        };

        if (msg.includes('Taker')) {
          evictNode(takerNode);
        } else {
          evictNode(makerNode);
        }
        continue;
      }

      makerOrder.filledQuantity = (BigInt(makerOrder.filledQuantity) + matchQty).toString();
      makerOrder.updatedAt = Date.now();
      if (BigInt(makerOrder.filledQuantity) >= BigInt(makerOrder.quantity)) {
        makerOrder.status = 'FILLED';
        makerOrder.lockedAmount = '0';
        this.removeNode(makerNode, makerRem);
      } else {
        makerOrder.status = 'PARTIALLY_FILLED';
        makerNode.level.totalRemainingQty -= matchQty;
        if (makerNode.level.totalRemainingQty < 0n) makerNode.level.totalRemainingQty = 0n;
        this.markPriceDirty(makerNode.side, makerNode.priceUnits);
        this.invalidateCache(makerNode.side);
      }
      db.orders.set(makerOrder.id, makerOrder);
      LedgerService.syncReservationWithOrderLock(makerOrder);
      if (!res.makerOrdersUpdated.some(o => o.id === makerOrder.id)) {
        res.makerOrdersUpdated.push(makerOrder);
      }

      takerOrder.filledQuantity = (BigInt(takerOrder.filledQuantity) + matchQty).toString();
      takerOrder.updatedAt = Date.now();
      if (BigInt(takerOrder.filledQuantity) >= BigInt(takerOrder.quantity)) {
        takerOrder.status = 'FILLED';
        takerOrder.lockedAmount = '0';
        this.removeNode(takerNode, takerRem);
      } else {
        takerOrder.status = 'PARTIALLY_FILLED';
        takerNode.level.totalRemainingQty -= matchQty;
        if (takerNode.level.totalRemainingQty < 0n) takerNode.level.totalRemainingQty = 0n;
        this.markPriceDirty(takerNode.side, takerNode.priceUnits);
        this.invalidateCache(takerNode.side);
      }
      db.orders.set(takerOrder.id, takerOrder);
      LedgerService.syncReservationWithOrderLock(takerOrder);
      if (!res.makerOrdersUpdated.some(o => o.id === takerOrder.id) && takerOrder.id !== res.takerOrder?.id) {
        res.makerOrdersUpdated.push(takerOrder);
      }

      db.trades.push(trade);
      postgresStore.enqueueTrade(trade);
      this.updateTickerWithTrade(trade);
      klineService.processTrade(trade);
      res.trades.push(trade);
      res.events.push(this.recordEvent('ORDER_MATCHED', trade));

      for (const listener of tradeSettledListeners) {
        try {
          listener(trade);
        } catch (err: any) {
          console.warn('[OrderBook] Trade listener error:', err?.message || err);
        }
      }
    }

    return res;
  }

  insertOrderIntoBook(order: Order, result?: MatchResult): MatchResult {
    if (!this.orderIndex.has(order.id)) {
      this.insertNode(order);
    }
    return this.matchRestingBook(result);
  }

  cancelOrder(orderId: string, userId: string, userRole?: string): Order {
    const node = this.orderIndex.get(orderId);
    let targetOrder: Order | undefined = node?.order;

    if (!targetOrder) {
      const dbOrder = db.orders.get(orderId);
      if (dbOrder) {
        if (dbOrder.status !== 'NEW' && dbOrder.status !== 'PARTIALLY_FILLED') {
          throw new Error(`Order ${orderId} sudah tidak aktif (status: ${dbOrder.status})`);
        }
        targetOrder = dbOrder;
      } else {
        throw new Error(`Order ${orderId} tidak ditemukan di order book`);
      }
    }

    const roleUpper = (userRole || '').toUpperCase();
    const isOwner = targetOrder.userId === userId;
    const isPrivileged = roleUpper === 'ADMIN' || roleUpper === 'SUPERADMIN' || roleUpper === 'MM';

    if (!isOwner && !isPrivileged) {
      throw new Error('Anda tidak memiliki otorisasi untuk membatalkan order ini');
    }

    const remainingQty = BigInt(targetOrder.quantity) - BigInt(targetOrder.filledQuantity);

    if (node) {
      this.removeNode(node, remainingQty > 0n ? remainingQty : 0n);
    }

    targetOrder.status = 'CANCELLED';
    targetOrder.updatedAt = Date.now();
    this.releaseTrackedLockForTermination(targetOrder);
    db.orders.set(targetOrder.id, targetOrder);

    this.recordEvent('ORDER_CANCELLED', { orderId, userId });
    return targetOrder;
  }

  updateTickerWithTrade(trade: Trade) {
    const updated = db.recordTradeFor24hStats(trade);
    if (updated) {
      this.pairConfig = { ...updated };
    }
  }

  /**
   * Consume incremental L2 price-level changes since last check for sequence-numbered WS delta broadcasts.
   */
  public consumeDepthDeltas(): DepthDeltas {
    const bids: [string, string][] = [];
    const asks: [string, string][] = [];

    for (const p of this.dirtyBidPrices) {
      const lvl = this.bidLevels.get(p);
      bids.push([p.toString(), lvl ? lvl.totalRemainingQty.toString() : '0']);
    }
    for (const p of this.dirtyAskPrices) {
      const lvl = this.askLevels.get(p);
      asks.push([p.toString(), lvl ? lvl.totalRemainingQty.toString() : '0']);
    }

    this.dirtyBidPrices.clear();
    this.dirtyAskPrices.clear();

    return {
      sequence: this.eventSequence,
      bids,
      asks,
    };
  }

  /**
   * Get L2 Depth Snapshot in O(limit) directly from aggregated PriceLevel queues.
   */
  getDepth(limit = 60): { bids: [string, string, string][]; asks: [string, string, string][]; spread: string } {
    let cumBid = 0n;
    const aggregatedBids: [string, string, string][] = [];
    for (let i = 0; i < this.bidPrices.length && aggregatedBids.length < limit; i++) {
      const lvl = this.bidLevels.get(this.bidPrices[i]);
      if (!lvl || lvl.totalRemainingQty <= 0n) continue;
      cumBid += lvl.totalRemainingQty;
      aggregatedBids.push([lvl.priceStr, lvl.totalRemainingQty.toString(), cumBid.toString()]);
    }

    let cumAsk = 0n;
    const aggregatedAsks: [string, string, string][] = [];
    for (let i = 0; i < this.askPrices.length && aggregatedAsks.length < limit; i++) {
      const lvl = this.askLevels.get(this.askPrices[i]);
      if (!lvl || lvl.totalRemainingQty <= 0n) continue;
      cumAsk += lvl.totalRemainingQty;
      aggregatedAsks.push([lvl.priceStr, lvl.totalRemainingQty.toString(), cumAsk.toString()]);
    }

    let spread = '0';
    if (aggregatedBids.length > 0 && aggregatedAsks.length > 0) {
      const bestBid = BigInt(aggregatedBids[0][0]);
      const bestAsk = BigInt(aggregatedAsks[0][0]);
      if (bestAsk > bestBid) {
        spread = (bestAsk - bestBid).toString();
      }
    }

    return { bids: aggregatedBids, asks: aggregatedAsks, spread };
  }
}
