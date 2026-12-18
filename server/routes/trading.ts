/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * trading.ts
 * Core trading REST endpoints: order placement, cancellation, depth, trades, and pairs.
 */

import { Router } from 'express';
import { requireAuth } from './auth.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { db } from '../db/database.js';
import { redisClient, RedisUnavailableError } from '../db/redisClient.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { getRequestId, sanitizeForLog } from '../middleware/requestId.js';
import { marketWsService } from '../websocket/MarketDataWs.js';
import { klineService } from '../engine/KlineService.js';
import { ensureScheduledPairEntry } from '../services/MarketLifecycleScheduler.js';
import { priceThresholdService } from '../services/PriceThresholdService.js';
import { ChartDrawingRecord } from '../db/types.js';

export const tradingRouter = Router();

const spotOrderRateLimiter = createRateLimiter({
  prefix: 'spot-order',
  limit: 120,
  windowMs: 10_000,
  keyByUser: true,
});

let cachedPairsPayload: { data: any[]; sig: string; expiresAt: number } | null = null;

// Get All Active Trading Pairs
tradingRouter.get('/pairs', async (_req, res) => {
  const latestTrade = db.trades.length > 0 ? db.trades[db.trades.length - 1] : null;
  const sig = `${db.tradingPairs.size}:${db.markets.size}:${db.listingRequests.size}:${db.assets.size}:${db.trades.length}:${latestTrade?.id || ''}`;
  const now = Date.now();
  if (cachedPairsPayload && cachedPairsPayload.sig === sig && now < cachedPairsPayload.expiresAt) {
    return res.json(cachedPairsPayload.data);
  }
  const redisKey = `dimonex:pairs:${sig}`;
  if (redisClient.isConnected()) {
    const cachedRedis = await redisClient.cacheGetJson<any[]>(redisKey);
    if (cachedRedis) {
      cachedPairsPayload = { data: cachedRedis, sig, expiresAt: now + 1500 };
      return res.json(cachedRedis);
    }
  }
  // Sync active markets from db.markets into db.tradingPairs if not already present
  for (const market of db.markets.values()) {
    if (market.status === 'ACTIVE' && !db.tradingPairs.has(market.id)) {
      const baseAsset = db.assets.get(market.baseAssetId);
      const quoteAsset = db.assets.get(market.quoteAssetId);
      if (baseAsset && quoteAsset) {
        const pair = {
          id: market.id,
          baseCurrency: baseAsset.symbol,
          quoteCurrency: quoteAsset.symbol,
          baseDecimals: baseAsset.decimals,
          quoteDecimals: quoteAsset.decimals,
          minOrderSize: market.minQuantity || '100000000',
          maxOrderSize: (10000000n * (10n ** BigInt(baseAsset.decimals))).toString(), // 10,000,000 tokens
          makerFeeBps: market.makerFeeBps,
          takerFeeBps: market.takerFeeBps,
          isActive: true,
          isHalted: false,
          lastPrice: '0',
          high24h: '0',
          low24h: '0',
          volume24h: '0',
          quoteVolume24h: '0',
          priceChange24h: '+0.00',
          priceChangePercent24h: '0.00'
        };
        db.tradingPairs.set(market.id, pair);
      }
    }
  }

  // Sync SCHEDULED initial listings so pre-launch pairs appear in Markets & Chart with Countdown Timer
  for (const listing of db.listingRequests.values()) {
    if (listing.status === 'SCHEDULED') {
      ensureScheduledPairEntry(listing);
    }
  }

  // Authoritatively compute rolling 24h stats from actual executed trades
  db.ensureAssetsForTradingPairs();
  db.recalculatePair24hStats();

  const assetsBySymbol = new Map(
    Array.from(db.assets.values()).map(a => [a.symbol.toUpperCase(), a])
  );

  const enrichedPairs = Array.from(db.tradingPairs.values()).map(pair => {
    const market = db.markets.get(pair.id);
    const listing = market
      ? db.listingRequests.get(market.listingRequestId)
      : Array.from(db.listingRequests.values()).find(l => {
          const base = db.assets.get(l.assetId);
          const quote = db.assets.get(l.quoteAssetId);
          return base && base.symbol === pair.baseCurrency && (!quote || quote.symbol === pair.quoteCurrency);
        });

    const baseAsset = assetsBySymbol.get(pair.baseCurrency.toUpperCase());
    const quoteAsset = assetsBySymbol.get(pair.quoteCurrency.toUpperCase());
    const isNew = pair.baseCurrency === 'SOL' || (listing !== undefined);
    const resolvedScheduledAt = listing?.status === 'SCHEDULED'
      ? (listing.scheduledAt || pair.scheduledAt)
      : pair.scheduledAt;

    const resolvedListingStatus = pair.isDelisted
      ? 'DELISTED'
      : listing?.status === 'SCHEDULED' && !pair.isActive
      ? 'SCHEDULED'
      : (listing?.status || (pair.isActive ? 'ACTIVE' : 'PREPARING'));

    return {
      ...pair,
      priceDecimals: pair.priceDecimals,
      tickSize: market?.tickSize || pair.tickSize || (pair.quoteCurrency === 'IDR' ? '100' : '1'),
      baseName: baseAsset?.name || pair.baseCurrency,
      baseLogoUrl: baseAsset?.logoUrl || '',
      quoteLogoUrl: quoteAsset?.logoUrl || '',
      isNewListing: isNew,
      listingStatus: resolvedListingStatus,
      depositEnabled: baseAsset?.depositEnabled ?? true,
      withdrawalEnabled: baseAsset?.withdrawalEnabled ?? true,
      depositOpenedAt: baseAsset?.depositOpenedAt || listing?.depositOpenedAt,
      withdrawalOpenedAt: baseAsset?.withdrawalOpenedAt || listing?.withdrawalOpenedAt,
      scheduledAt: resolvedScheduledAt,
      isDelisted: Boolean(pair.isDelisted),
      delistedAt: pair.delistedAt,
      delistScheduledAt: pair.delistScheduledAt,
      delistReason: pair.delistReason
    };
  });

  cachedPairsPayload = {
    data: enrichedPairs,
    sig,
    expiresAt: now + 1500,
  };
  void redisClient.cacheSetJson(redisKey, enrichedPairs, 1500);

  res.json(enrichedPairs);
});

// Get Ticker for a pair (maintained in O(1) by DatabaseStore.recordTradeFor24hStats)
tradingRouter.get('/ticker/:pairId', (req, res) => {
  const pair = db.tradingPairs.get(req.params.pairId);
  if (!pair) return res.status(404).json({ error: 'Pair tidak ditemukan' });
  const market = db.markets.get(pair.id);
  res.json({
    ...pair,
    tickSize: market?.tickSize || pair.tickSize || (pair.quoteCurrency === 'IDR' ? '100' : '1'),
  });
});

// Get L2 Order Book Depth
tradingRouter.get('/depth/:pairId', async (req, res) => {
  try {
    const pairId = req.params.pairId;
    const depthCacheKey = `depth:${pairId}`;
    if (redisClient.isConnected()) {
      const cached = await redisClient.cacheGetJson(depthCacheKey);
      if (cached) {
        return res.json(cached);
      }
    }
    const book = matchingEngine.getOrderBook(pairId);
    const depth = book.getDepth(100);
    if (redisClient.isConnected()) {
      void redisClient.cacheSetJson(depthCacheKey, depth, 250);
    }
    res.json(depth);
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

// Get Recent Trades for a pair (reverse scan for O(recent) performance)
tradingRouter.get('/trades/:pairId', (req, res) => {
  const pairId = req.params.pairId;
  const pairTrades = [];
  for (let i = db.trades.length - 1; i >= 0; i--) {
    const t = db.trades[i];
    if (t && t.pairId === pairId) {
      pairTrades.push(t);
      if (pairTrades.length >= 50) break;
    }
  }
  res.json(pairTrades);
});

// Get Real Candlestick (OHLCV) History for a pair (supports standard array, pagination & Datafeed)
tradingRouter.get('/candles/:pairId', (req, res) => {
  try {
    const pairId = req.params.pairId;
    const resOrTf = (req.query.timeframe as string) || (req.query.resolution as string) || '15m';
    const rawLimit = req.query.limit ? Number(req.query.limit) : (req.query.countback ? Number(req.query.countback) : 300);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.trunc(rawLimit))) : 300;
    const rawFrom = req.query.from !== undefined ? Number(req.query.from) : undefined;
    const fromSec = rawFrom !== undefined && Number.isFinite(rawFrom) ? Math.trunc(rawFrom) : undefined;
    const rawToVal = req.query.to ?? req.query.before;
    const rawTo = rawToVal !== undefined ? Number(rawToVal) : undefined;
    const toSec = rawTo !== undefined && Number.isFinite(rawTo) ? Math.trunc(rawTo) : undefined;

    const candles = klineService.getBars(pairId, resOrTf, fromSec, toSec, limit);

    if (req.query.format === 'udf') {
      if (!candles || candles.length === 0) {
        return res.json({ s: 'no_data', nextTime: undefined });
      }
      return res.json({
        s: 'ok',
        t: candles.map(c => c.time),
        o: candles.map(c => c.open),
        h: candles.map(c => c.high),
        l: candles.map(c => c.low),
        c: candles.map(c => c.close),
        v: candles.map(c => c.volume)
      });
    }

    if (req.query.paginated === '1' || req.query.paginated === 'true') {
      return res.json({
        candles,
        oldestTime: candles.length > 0 ? candles[0].time : null,
        newestTime: candles.length > 0 ? candles[candles.length - 1].time : null,
        hasMore: candles.length >= limit,
      });
    }

    res.json(candles);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// TradingView UDF Server Time
tradingRouter.get('/time', (_req, res) => {
  res.send(Math.floor(Date.now() / 1000).toString());
});

// TradingView UDF Configuration
tradingRouter.get('/config', (_req, res) => {
  res.json({
    supports_search: true,
    supports_group_request: false,
    supports_marks: false,
    supports_timescale_marks: false,
    supports_time: true,
    exchanges: [
      { value: 'DIMONEX', name: 'DIMONEX Exchange', desc: 'DIMONEX Centralized Exchange' }
    ],
    symbols_types: [
      { name: 'crypto', value: 'crypto' }
    ],
    supported_resolutions: ['1', '3', '5', '15', '30', '60', '120', '240', '360', '720', '1D', '1W', '1M']
  });
});

const VALID_SYMBOL_CHARS_RE = /^[A-Za-z0-9:/_ -]{2,40}$/;

export function validateSymbolQuery(
  raw: unknown
): { ok: true; symbol: string } | { ok: false; reason: string; rawType: string } {
  const rawType = Array.isArray(raw) ? 'array' : raw === null ? 'null' : typeof raw;
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: raw === undefined ? 'missing_symbol' : `non_string_${rawType}`,
      rawType,
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty_symbol', rawType };
  }
  if (trimmed.length > 40) {
    return { ok: false, reason: 'symbol_too_long', rawType };
  }
  if (!VALID_SYMBOL_CHARS_RE.test(trimmed)) {
    return { ok: false, reason: 'invalid_symbol_characters', rawType };
  }
  return { ok: true, symbol: trimmed };
}

// Strict safe symbol resolver (never throws TypeError on undefined/non-string inputs and never silently falls back to BTC-IDR)
export function resolvePairFromSymbol(sym: unknown) {
  if (typeof sym !== 'string') {
    return null;
  }
  const stripped = sym.replace(/^DIMONEX:/i, '').trim();
  if (!stripped || stripped.length > 40 || !VALID_SYMBOL_CHARS_RE.test(stripped)) {
    return null;
  }

  const normalizedUpper = stripped.replace(/[/_\s]+/g, '-').toUpperCase();
  const directMatch = db.tradingPairs.get(normalizedUpper) || db.tradingPairs.get(stripped);
  if (directMatch) return directMatch;

  const targetHyphen = normalizedUpper.toLowerCase();
  const targetCompact = normalizedUpper.replace(/-/g, '').toLowerCase();

  for (const p of db.tradingPairs.values()) {
    if (!p || typeof p.id !== 'string' || typeof p.baseCurrency !== 'string' || typeof p.quoteCurrency !== 'string') {
      continue;
    }
    const pIdLower = p.id.toLowerCase();
    const pPairLower = `${p.baseCurrency}-${p.quoteCurrency}`.toLowerCase();
    const pCompactLower = `${p.baseCurrency}${p.quoteCurrency}`.toLowerCase();
    if (
      pIdLower === targetHyphen ||
      pPairLower === targetHyphen ||
      pCompactLower === targetCompact
    ) {
      return p;
    }
  }

  return null;
}

// TradingView UDF Symbol Search
tradingRouter.get('/search', (req, res) => {
  const requestId = getRequestId(req);
  const rawQuery = req.query.query;
  if (rawQuery !== undefined && typeof rawQuery !== 'string') {
    console.warn('[DIMONEX Trading] Invalid search query parameter', {
      requestId,
      route: req.originalUrl || '/api/trading/search',
      rawType: Array.isArray(rawQuery) ? 'array' : typeof rawQuery,
      query: sanitizeForLog(rawQuery),
    });
    return res.status(400).json({ error: 'Invalid query parameter', requestId });
  }
  const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 40).toLowerCase() : '';
  const results = Array.from(db.tradingPairs.values())
    .filter(
      p =>
        !query ||
        String(p.id || '').toLowerCase().includes(query) ||
        String(p.baseCurrency || '').toLowerCase().includes(query)
    )
    .map(p => ({
      symbol: p.id,
      full_name: `DIMONEX:${p.id}`,
      description: `${p.baseCurrency}/${p.quoteCurrency} Spot`,
      exchange: 'DIMONEX',
      ticker: p.id,
      type: 'crypto'
    }));
  res.json(results);
});

// TradingView UDF Symbol Resolve
tradingRouter.get('/symbols', (req, res) => {
  const requestId = getRequestId(req);
  const validation = validateSymbolQuery(req.query.symbol);
  if (!validation.ok) {
    console.warn('[DIMONEX Trading] Invalid or missing symbol on /symbols', {
      requestId,
      route: '/api/trading/symbols',
      reason: validation.reason,
      rawType: validation.rawType,
      symbol: sanitizeForLog(req.query.symbol),
      ip: req.ip,
    });
    return res.status(400).json({
      s: 'error',
      error: 'Invalid or missing symbol parameter',
      errmsg: 'Invalid or missing symbol parameter',
      requestId,
    });
  }

  const pair = resolvePairFromSymbol(validation.symbol);
  if (!pair) {
    return res.status(404).json({
      s: 'error',
      error: 'Unknown symbol',
      errmsg: 'Unknown symbol',
      requestId,
    });
  }

  const baseAsset = db.assets.get(pair.baseCurrency) || Array.from(db.assets.values()).find(a => a.symbol === pair.baseCurrency);
  const minMov = 1;
  const quoteDec = pair.quoteDecimals !== undefined && pair.quoteDecimals !== null ? pair.quoteDecimals : (pair.quoteCurrency === 'IDR' ? 2 : 6);
  const priceScale = pair.quoteCurrency === 'IDR' ? 1 : Math.pow(10, Math.min(8, Math.max(2, quoteDec)));

  res.json({
    name: pair.id,
    ticker: pair.id,
    description: `${pair.baseCurrency}/${pair.quoteCurrency} Spot Market`,
    type: 'crypto',
    session: '24x7',
    exchange: 'DIMONEX',
    listed_exchange: 'DIMONEX',
    timezone: 'Asia/Jakarta',
    minmov: minMov,
    pricescale: priceScale,
    minmov2: 0,
    fractional: false,
    has_intraday: true,
    supported_resolutions: ['1', '3', '5', '15', '30', '60', '120', '240', '360', '720', '1D', '1W', '1M'],
    intraday_multipliers: ['1', '3', '5', '15', '30', '60', '120', '240', '360', '720'],
    has_empty_bars: true,
    has_no_volume: false,
    volume_precision: baseAsset?.decimals || 4,
    data_status: 'streaming',
    currency_code: pair.quoteCurrency
  });
});

// TradingView UDF History
tradingRouter.get('/history', (req, res) => {
  const requestId = getRequestId(req);
  try {
    const validation = validateSymbolQuery(req.query.symbol);
    if (!validation.ok) {
      console.warn('[DIMONEX Trading] Invalid or missing symbol on /history', {
        requestId,
        route: '/api/trading/history',
        reason: validation.reason,
        rawType: validation.rawType,
        symbol: sanitizeForLog(req.query.symbol),
        ip: req.ip,
      });
      return res.status(400).json({
        s: 'error',
        error: 'Invalid or missing symbol parameter',
        errmsg: 'Invalid or missing symbol parameter',
        requestId,
      });
    }

    const pair = resolvePairFromSymbol(validation.symbol);
    if (!pair) {
      return res.status(404).json({
        s: 'error',
        error: 'Unknown symbol',
        errmsg: 'Unknown symbol',
        requestId,
      });
    }

    const resolution = typeof req.query.resolution === 'string' && req.query.resolution.trim()
      ? req.query.resolution.trim()
      : '15';
    const rawFrom = req.query.from !== undefined ? Number(req.query.from) : undefined;
    const fromSec = rawFrom !== undefined && Number.isFinite(rawFrom) ? Math.trunc(rawFrom) : undefined;
    const rawTo = req.query.to !== undefined ? Number(req.query.to) : undefined;
    const toSec = rawTo !== undefined && Number.isFinite(rawTo) ? Math.trunc(rawTo) : undefined;
    const rawCountback = req.query.countback !== undefined ? Number(req.query.countback) : 300;
    const countback = Number.isFinite(rawCountback) ? Math.max(1, Math.min(1000, Math.trunc(rawCountback))) : 300;

    const candles = klineService.getBars(pair.id, resolution, fromSec, toSec, countback);

    if (!candles || candles.length === 0) {
      return res.json({ s: 'no_data' });
    }

    res.json({
      s: 'ok',
      t: candles.map(c => c.time),
      o: candles.map(c => c.open),
      h: candles.map(c => c.high),
      l: candles.map(c => c.low),
      c: candles.map(c => c.close),
      v: candles.map(c => c.volume)
    });
  } catch (err: any) {
    res.status(500).json({ s: 'error', errmsg: err.message, requestId });
  }
});

// Place New Order
tradingRouter.post('/order', requireAuth, spotOrderRateLimiter, async (req, res) => {
  try {
    const user = (req as any).user;
    const { pairId, side, orderType, timeInForce, price, quantity, clientOrderId } = req.body;

    if (!pairId || !side || !orderType || !quantity) {
      return res.status(400).json({ error: 'Parameter order tidak lengkap' });
    }
    if (side !== 'BUY' && side !== 'SELL') {
      return res.status(400).json({ error: 'Parameter side harus BUY atau SELL' });
    }
    if (orderType !== 'LIMIT' && orderType !== 'MARKET') {
      return res.status(400).json({ error: 'Parameter orderType harus LIMIT atau MARKET' });
    }
    const tif = timeInForce === undefined ? 'GTC' : timeInForce;
    if (tif !== 'GTC' && tif !== 'IOC') {
      return res.status(400).json({ error: 'Parameter timeInForce harus GTC atau IOC' });
    }
    const qtyStr = String(quantity).trim();
    if (!/^\d+$/.test(qtyStr) || BigInt(qtyStr) <= 0n) {
      return res.status(400).json({ error: 'Parameter quantity harus berupa string integer unit positif yang valid' });
    }
    let priceStr: string | undefined;
    if (orderType === 'LIMIT') {
      priceStr = price !== undefined && price !== null ? String(price).trim() : '';
      if (!/^\d+$/.test(priceStr) || BigInt(priceStr) <= 0n) {
        return res.status(400).json({ error: 'Order LIMIT memerlukan parameter price berupa integer unit positif yang valid' });
      }
    } else if (price !== undefined && price !== null && String(price).trim() !== '') {
      const pCheck = String(price).trim();
      if (!/^\d+$/.test(pCheck)) {
        return res.status(400).json({ error: 'Format price tidak valid' });
      }
      priceStr = pCheck;
    }

    const idempRaw = (req.headers['x-idempotency-key'] as string) || (typeof clientOrderId === 'string' ? clientOrderId.trim() : '');
    if (idempRaw) {
      const acquired = await redisClient.acquireIdempotencyLock(`order:${user.id}:${pairId}:${idempRaw}`, 5000);
      if (!acquired) {
        return res.status(409).json({
          error: 'Order duplikat terdeteksi dalam jeda singkat (idempotency protection).'
        });
      }
    }

    const targetPair = db.tradingPairs.get(pairId);
    if (targetPair?.isDelisted) {
      return res.status(400).json({
        error: `Market ${pairId} telah di-delisting dari bursa dan tidak lagi menerima order baru.`
      });
    }
    if (targetPair && !targetPair.isActive && targetPair.scheduledAt && targetPair.scheduledAt > Date.now()) {
      return res.status(400).json({
        error: `Market ${pairId} dijadwalkan listing pada ${new Date(targetPair.scheduledAt).toLocaleString('id-ID')}. Trading akan dibuka otomatis setelah countdown selesai.`
      });
    }

    const result = matchingEngine.placeOrder({
      userId: user.id,
      pairId: String(pairId),
      side,
      orderType,
      timeInForce: tif,
      price: priceStr,
      quantity: qtyStr,
      clientOrderId: typeof clientOrderId === 'string' ? clientOrderId : undefined
    });

    // Invalidate cached depth (and pairs payload if trade executed)
    void redisClient.cacheDel(`depth:${pairId}`);
    if (result.trades.length > 0) {
      cachedPairsPayload = null;
    }

    // Broadcast trades via WebSocket
    for (const trade of result.trades) {
      marketWsService.broadcastTrade(trade);
    }

    // Broadcast user order status
    marketWsService.broadcastOrderUpdate(result.takerOrder);
    for (const maker of result.makerOrdersUpdated) {
      marketWsService.broadcastOrderUpdate(maker);
    }

    // Immediately broadcast updated depth to all subscribers
    marketWsService.broadcastDepth(pairId);

    db.scheduleSave();

    res.json({
      success: true,
      order: result.takerOrder,
      trades: result.trades,
      cancelledOrders: result.cancelledOrders
    });
  } catch (err: any) {
    if (err instanceof RedisUnavailableError) {
      return res.status(503).json({
        error: err.message,
        code: err.code,
        requestId: getRequestId(req),
      });
    }
    res.status(400).json({ error: err.message });
  }
});

// Helper for cancelling an order
function performCancelOrder(orderId: string, user: any, pairId?: string) {
  const existingOrder = db.orders.get(orderId);
  const resolvedPairId = existingOrder?.pairId || pairId;

  if (!resolvedPairId) {
    throw new Error('orderId tidak ditemukan atau pairId tidak tersedia');
  }

  const cancelledOrder = matchingEngine.cancelOrder(orderId, user.id, resolvedPairId, user.role);
  void redisClient.cacheDel(`depth:${resolvedPairId}`);
  marketWsService.broadcastOrderUpdate(cancelledOrder);

  // Immediately broadcast updated depth to all subscribers
  marketWsService.broadcastDepth(resolvedPairId);

  db.scheduleSave();
  return cancelledOrder;
}

// Cancel Order via DELETE /order/:orderId
tradingRouter.delete('/order/:orderId', requireAuth, (req, res) => {
  try {
    const user = (req as any).user;
    const orderId = req.params.orderId;
    const pairId = (req.query.pairId as string) || (req.body?.pairId as string);

    const cancelledOrder = performCancelOrder(orderId, user, pairId);

    res.json({
      success: true,
      message: 'Order berhasil dibatalkan',
      order: cancelledOrder
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Cancel Order via POST /order/cancel
tradingRouter.post('/order/cancel', requireAuth, (req, res) => {
  try {
    const user = (req as any).user;
    const { orderId, pairId } = req.body;

    if (!orderId) {
      return res.status(400).json({ error: 'orderId wajib diisi' });
    }

    const cancelledOrder = performCancelOrder(orderId, user, pairId);

    res.json({
      success: true,
      message: 'Order berhasil dibatalkan',
      order: cancelledOrder
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Get Open Orders for Authenticated User
tradingRouter.get('/orders/open', requireAuth, (req, res) => {
  const user = (req as any).user;
  const role = (user.role || '').toUpperCase();
  const isMMOrAdmin = role === 'MM' || role === 'ADMIN' || role === 'SUPERADMIN';
  const limit = Math.min(500, Math.max(20, parseInt(String(req.query.limit || '200'), 10) || 200));

  const userOpenOrders = db.getUserOpenOrders(user.id, isMMOrAdmin);
  userOpenOrders.sort((a, b) => b.createdAt - a.createdAt);

  res.json(userOpenOrders.length > limit ? userOpenOrders.slice(0, limit) : userOpenOrders);
});

// Get Order History for Authenticated User
tradingRouter.get('/orders/history', requireAuth, (req, res) => {
  const user = (req as any).user;
  const limit = Math.min(200, Math.max(10, parseInt(String(req.query.limit || '100'), 10) || 100));
  const userOrders = db.getUserOrders(user.id);
  userOrders.sort((a, b) => b.createdAt - a.createdAt);

  res.json(userOrders.slice(0, limit));
});

// Get Public External Reference Price for Chart Benchmark Overlay
tradingRouter.get('/reference-price/:pairId', async (req, res) => {
  try {
    const { priceAggregatorService } = await import('../services/external/PriceAggregatorService.js');
    const ref = priceAggregatorService.getReferencePrice(req.params.pairId);
    res.json(ref);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get Authenticated User's Executed Trades & Real Average Entry Position on a Pair (for Chart Overlays)
tradingRouter.get('/my-trades/:pairId', requireAuth, (req, res) => {
  const user = (req as any).user;
  const pairId = req.params.pairId;
  const pair = db.tradingPairs.get(pairId);
  if (!pair) return res.status(404).json({ error: 'Pair tidak ditemukan' });

  const myTrades = db.trades
    .filter(t => t.pairId === pairId && (t.makerUserId === user.id || t.takerUserId === user.id))
    .slice(-150);

  // Compute exact BigInt weighted average BUY entry & net base position from user's fills
  let buyQtyUnits = 0n;
  let buyQuoteUnits = 0n;
  let sellQtyUnits = 0n;

  const formattedTrades = myTrades.map(t => {
    const isTaker = t.takerUserId === user.id;
    const side: 'BUY' | 'SELL' = isTaker
      ? t.takerSide
      : t.takerSide === 'BUY'
      ? 'SELL'
      : 'BUY';
    const qty = BigInt(t.quantity || '0');
    const qVol = BigInt(t.quoteVolume || '0');
    if (side === 'BUY') {
      buyQtyUnits += qty;
      buyQuoteUnits += qVol;
    } else {
      sellQtyUnits += qty;
    }
    return {
      id: t.id,
      pairId: t.pairId,
      side,
      price: t.price,
      quantity: t.quantity,
      quoteVolume: t.quoteVolume,
      createdAt: t.createdAt,
    };
  });

  const scale = 10n ** BigInt(pair.baseDecimals || 8);
  const avgEntryPriceUnits = buyQtyUnits > 0n ? ((buyQuoteUnits * scale) / buyQtyUnits).toString() : '0';
  const netPositionUnits = (buyQtyUnits - sellQtyUnits).toString();

  res.json({
    pairId,
    trades: formattedTrades,
    avgEntryPriceUnits,
    netPositionUnits,
  });
});

// Chart Drawings Persistence per Authenticated User + Pair
const VALID_DRAWING_TOOLS = new Set([
  'TREND_LINE',
  'HORIZONTAL_LINE',
  'VERTICAL_LINE',
  'RAY',
  'RECTANGLE',
  'BRUSH',
  'TEXT',
  'FIB_RETRACEMENT',
  'FIB_EXTENSION',
  'PRICE_RANGE',
]);

tradingRouter.get('/chart-drawings/:pairId', requireAuth, (req, res) => {
  const user = (req as any).user;
  const key = `${user.id}:${req.params.pairId}`;
  res.json(db.chartDrawings.get(key) || []);
});

tradingRouter.put('/chart-drawings/:pairId', requireAuth, (req, res) => {
  const user = (req as any).user;
  const pairId = req.params.pairId;
  const items = Array.isArray(req.body?.drawings) ? req.body.drawings : Array.isArray(req.body) ? req.body : null;
  if (!items) {
    return res.status(400).json({ error: 'Payload drawings harus berupa array.' });
  }
  if (items.length > 200) {
    return res.status(400).json({ error: 'Maksimal 200 drawing per pair.' });
  }

  const now = Date.now();
  const sanitized: ChartDrawingRecord[] = [];
  for (const raw of items) {
    if (!raw || !VALID_DRAWING_TOOLS.has(raw.tool) || !Array.isArray(raw.points) || raw.points.length === 0) {
      continue;
    }
    const cleanPoints = raw.points
      .slice(0, 500)
      .filter((pt: any) => typeof pt?.time === 'number' && Number.isFinite(pt.time) && typeof pt?.price === 'number' && Number.isFinite(pt.price))
      .map((pt: any) => ({ time: Math.round(pt.time), price: pt.price }));
    if (cleanPoints.length === 0) continue;

    sanitized.push({
      id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id.slice(0, 64) : `drw-${now}-${sanitized.length}`,
      userId: user.id,
      pairId,
      tool: raw.tool,
      points: cleanPoints,
      color: typeof raw.color === 'string' ? raw.color.slice(0, 24) : '#8DA5B1',
      lineWidth: typeof raw.lineWidth === 'number' ? Math.max(1, Math.min(6, raw.lineWidth)) : 2,
      text: typeof raw.text === 'string' ? raw.text.slice(0, 120) : undefined,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
      updatedAt: now,
    });
  }

  db.chartDrawings.set(`${user.id}:${pairId}`, sanitized);
  db.scheduleSave();
  res.json({ success: true, drawings: sanitized });
});

tradingRouter.delete('/chart-drawings/:pairId', requireAuth, (req, res) => {
  const user = (req as any).user;
  db.chartDrawings.delete(`${user.id}:${req.params.pairId}`);
  db.scheduleSave();
  res.json({ success: true, drawings: [] });
});

// User Chart Price Alerts (Strictly ALERT-ONLY action='NONE', Scoped by userId)
tradingRouter.get('/price-alerts/:pairId', requireAuth, (req, res) => {
  const user = (req as any).user;
  const list = priceThresholdService
    .listTriggers(undefined, req.params.pairId)
    .filter(t => t.createdBy === user.id && t.action === 'NONE');
  res.json(list);
});

tradingRouter.post('/price-alerts', requireAuth, (req, res) => {
  try {
    const user = (req as any).user;
    const { pairId, condition, thresholdPrice, name } = req.body || {};
    if (!pairId || !thresholdPrice) {
      return res.status(400).json({ error: 'pairId dan thresholdPrice wajib diisi.' });
    }
    const trigger = priceThresholdService.createTrigger({
      name: name || `Alert ${pairId} @ ${thresholdPrice}`,
      pairId,
      environment: 'PRODUCTION',
      condition: condition === 'BELOW_OR_EQUAL' || condition === 'CROSS_DOWN' || condition === 'CROSS_UP' ? condition : 'ABOVE_OR_EQUAL',
      thresholdPrice: String(thresholdPrice),
      soundEnabled: true,
      soundTone: 'CHIME',
      action: 'NONE', // Regular user alerts NEVER manipulate MM bots
      autoResetAfterCooldown: false,
      createdBy: user.id,
    });
    res.status(201).json({ success: true, alert: trigger });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Gagal membuat price alert' });
  }
});

tradingRouter.delete('/price-alerts/:id', requireAuth, (req, res) => {
  const user = (req as any).user;
  const existing = priceThresholdService.listTriggers().find(t => t.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Alert tidak ditemukan.' });
  if (existing.createdBy !== user.id) {
    return res.status(403).json({ error: 'Tidak diizinkan menghapus alert pengguna lain.' });
  }
  priceThresholdService.deleteTrigger(req.params.id);
  res.json({ success: true });
});


