/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/routes/mmV1.ts
 * Versioned Market Maker API Router (/api/mm/v1/* + legacy /api/mm/* compatibility).
 * Runs independently in dimonex-mm-api WITHOUT instantiating ExchangeDatabase or MatchingEngine:
 * - Reads live snapshots/telemetry from Redis Read Models (pushed by Core)
 * - Reads historical orders/trades/balances from PostgreSQL (mmReadPg)
 * - Forwards all authoritative mutations & cold-cache fallbacks to Core via signed internal bridge
 */

import { Router, Request, Response, NextFunction } from 'express';
import {
  authenticateStatelessTokenAsync,
  extractTokenFromRequest,
} from '../auth/tokenVerifier.js';
import { redisClient } from '../db/redisClient.js';
import { mmReadPg } from '../db/mmReadPg.js';
import { forwardToCoreBridge } from '../services/MmCoreClient.js';
import { MM_REDIS_KEYS } from '../services/mmReadModelKeys.js';

export const mmV1Router = Router();

function isSuperRole(user: any): boolean {
  const role = String(user?.role || '').toUpperCase();
  return role === 'ADMIN' || role === 'SUPERADMIN';
}

function isMmOrAdminRole(user: any): boolean {
  const role = String(user?.role || '').toUpperCase();
  return role === 'MM' || role === 'ADMIN' || role === 'SUPERADMIN';
}

function canAccessBot(user: any, bot: any): boolean {
  return isSuperRole(user) || bot?.ownerUserId === user?.id;
}

async function authenticateMmRequest(req: Request, res: Response, next: NextFunction) {
  // 1. Check JWT / HttpOnly Session Cookie
  const token = extractTokenFromRequest(req);
  if (token) {
    const principal = await authenticateStatelessTokenAsync(token);
    if (!principal) {
      return res.status(401).json({ error: 'Sesi tidak valid atau kedaluwarsa' });
    }
    if (!isMmOrAdminRole(principal)) {
      return res.status(403).json({ error: 'Akses ditolak: Memerlukan hak akses Market Maker (MM) atau Administrator (ADMIN)' });
    }
    (req as any).user = principal;
    (req as any).token = token;
    return next();
  }

  // 2. Check HMAC API Key headers via Core verification endpoint
  const apiKey = req.headers['x-dimonex-apikey'] as string | undefined;
  const signature = req.headers['x-dimonex-signature'] as string | undefined;
  const timestamp = req.headers['x-dimonex-timestamp'] as string | undefined;
  if (apiKey && signature && timestamp) {
    const rawBody = typeof (req as any).rawBody === 'string'
      ? (req as any).rawBody
      : (req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : '');
    const check = await forwardToCoreBridge<{ valid?: boolean; user?: any; error?: string }>(
      'POST',
      '/verify-hmac',
      {
        apiKey,
        signature,
        timestamp,
        nonce: req.headers['x-dimonex-nonce'],
        method: req.method,
        originalUrl: req.originalUrl,
        rawBody,
        clientIp: req.ip || req.socket.remoteAddress || '',
      },
      'system',
      '/auth'
    );
    if (!check.ok || !check.data?.valid || !check.data.user) {
      return res.status(check.status || 401).json({ error: check.data?.error || 'HMAC verification failed' });
    }
    if (!isMmOrAdminRole(check.data.user)) {
      return res.status(403).json({ error: 'Akses ditolak: Memerlukan hak akses MM atau ADMIN' });
    }
    (req as any).user = check.data.user;
    return next();
  }

  return res.status(401).json({ error: 'Otorisasi diperlukan: Token tidak ditemukan' });
}

function requireAdminOnly(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user;
  if (!isSuperRole(user)) {
    return res.status(403).json({ error: 'Akses ditolak: Memerlukan hak akses administrator (ADMIN)' });
  }
  next();
}

async function getBotsFromReadModel(user: any): Promise<any[] | null> {
  const cached = await redisClient.cacheGetJson<{ bots: any[] }>(MM_REDIS_KEYS.bots);
  if (cached?.bots && Array.isArray(cached.bots)) {
    return isSuperRole(user)
      ? cached.bots
      : cached.bots.filter((b: any) => b.ownerUserId === user.id);
  }
  return null;
}

function forwardSubPath(req: Request, targetPath?: string): string {
  const base = targetPath || req.url;
  return base.startsWith('/') ? base : `/${base}`;
}

async function proxyToCore(req: Request, res: Response, targetSubPath?: string) {
  const user = (req as any).user;
  const subPath = forwardSubPath(req, targetSubPath);
  const result = await forwardToCoreBridge(
    req.method,
    subPath,
    req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
    user?.id || 'system',
    '/mm'
  );
  if (result.contentType && !result.contentType.includes('application/json') && result.rawText !== undefined) {
    res.status(result.status);
    res.setHeader('Content-Type', result.contentType);
    return res.send(result.rawText);
  }
  return res.status(result.status).json(result.data);
}

// =========================================================
// READ ENDPOINTS (Redis Read Models -> PostgreSQL -> Core fallback)
// =========================================================

// 1. GET /overview
mmV1Router.get('/overview', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  const risk = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.risk);

  if (bots && risk) {
    let activeBots = 0;
    let ordersSubmitted = 0;
    let ordersFilled = 0;
    let executedVolumeUnits = 0n;
    let totalTrades = 0;
    for (const b of bots) {
      if (b.status === 'RUNNING') activeBots++;
      ordersSubmitted += Number(b.stats?.ordersSubmitted || 0);
      ordersFilled += Number(b.stats?.ordersFilled || 0);
      totalTrades += Number(b.stats?.totalTrades || 0);
      try {
        executedVolumeUnits += BigInt(b.stats?.executedVolume || '0');
      } catch {}
    }

    const balances = (await mmReadPg.queryUserLedgerAccounts(user.id)) || [];
    const telemetry = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.telemetry(60, 'ALL'));
    // If Redis lacks 24h IDR volume or balances are unconfigured, enrich cleanly via Core snapshot fallback when needed
    if (balances.length > 0 || !mmReadPg.isConfigured()) {
      const cachedOverview = await redisClient.cacheGetJson<any>(`mm:rm:overview:${user.id}`);
      if (cachedOverview) {
        return res.json(cachedOverview);
      }
    }

    const fallback = await forwardToCoreBridge('GET', '/overview', undefined, user.id, '/mm');
    if (fallback.ok) {
      await redisClient.cacheSetJson(`mm:rm:overview:${user.id}`, fallback.data, 1500);
      return res.json(fallback.data);
    }

    return res.json({
      totalBots: bots.length,
      activeBots,
      ordersSubmitted,
      ordersFilled,
      executedVolumeBaseUnits: executedVolumeUnits.toString(),
      bot24hVolumeQuoteUnits: '0',
      bot24hVolumeFormattedIdr: 'Rp 0',
      bot24hTradesCount: totalTrades,
      totalTrades,
      killSwitchActive: Boolean(risk.isKillSwitchActive),
      riskControls: risk,
      balances,
      telemetrySummary: telemetry?.summary || null,
    });
  }

  return proxyToCore(req, res, '/overview');
});

// 2. GET /bots & GET /instances
async function handleListBots(req: Request, res: Response) {
  const user = (req as any).user;
  const cached = await getBotsFromReadModel(user);
  if (cached) {
    const { environment, botType, status, pairId } = req.query;
    let list = cached;
    if (environment) list = list.filter((b: any) => b.environment === environment);
    if (botType) list = list.filter((b: any) => b.botType === botType);
    if (status) list = list.filter((b: any) => b.status === status);
    if (pairId) list = list.filter((b: any) => b.pairId === pairId);
    list.sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json(list);
  }
  return proxyToCore(req, res, `/instances${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
}
mmV1Router.get('/bots', authenticateMmRequest, handleListBots);
mmV1Router.get('/instances', authenticateMmRequest, handleListBots);

// 3. GET /bots/:id
mmV1Router.get('/bots/:id', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const cached = await redisClient.cacheGetJson<{ bots: any[] }>(MM_REDIS_KEYS.bots);
  const found = cached?.bots?.find((b: any) => b.id === req.params.id);
  if (found) {
    if (!canAccessBot(user, found)) {
      return res.status(403).json({ error: 'Akses ditolak: Bot ini bukan milik Anda.' });
    }
    return res.json(found);
  }
  // Fallback: fetch filtered instances from Core
  const coreRes = await forwardToCoreBridge<any[]>('GET', '/instances', undefined, user.id, '/mm');
  if (!coreRes.ok) return res.status(coreRes.status).json(coreRes.data);
  const bot = Array.isArray(coreRes.data) ? coreRes.data.find((b: any) => b.id === req.params.id) : null;
  if (!bot) return res.status(404).json({ error: 'Bot tidak ditemukan' });
  return res.json(bot);
});

// 4. GET /bots/:id/orders
mmV1Router.get('/bots/:id/orders', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || '200'), 10) || 200));
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b: any) => b.id === req.params.id);
  if (bots && !bot) {
    return res.status(404).json({ error: 'Bot tidak ditemukan atau akses ditolak.' });
  }
  if (bot && mmReadPg.isConfigured()) {
    const orderIds = Array.isArray(bot.deployedOrderIds) ? bot.deployedOrderIds : [];
    if (orderIds.length > 0) {
      const pgOrders = await mmReadPg.queryOrdersByIdsOrBotPrefix(orderIds, limit);
      if (pgOrders) {
        const orderSet = new Set(orderIds);
        const filtered = pgOrders.filter((o: any) => orderSet.has(o.id) || o.clientOrderId?.includes(bot.id));
        if (filtered.length > 0) return res.json(filtered.slice(0, limit));
      }
    }
  }
  const coreRes = await forwardToCoreBridge<any[]>('GET', '/orders', undefined, user.id, '/mm');
  if (!coreRes.ok) return res.status(coreRes.status).json(coreRes.data);
  const deployed = new Set(Array.isArray(bot?.deployedOrderIds) ? bot.deployedOrderIds : []);
  const orders = Array.isArray(coreRes.data)
    ? (deployed.size > 0
        ? coreRes.data.filter((o: any) => deployed.has(o.id) || o.clientOrderId?.includes(req.params.id))
        : coreRes.data
      ).slice(0, limit)
    : [];
  return res.json(orders);
});

// 5. GET /bots/:id/trades
mmV1Router.get('/bots/:id/trades', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || '100'), 10) || 100));
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b: any) => b.id === req.params.id);
  if (bots && !bot) {
    return res.status(404).json({ error: 'Bot tidak ditemukan atau akses ditolak.' });
  }
  if (bot && mmReadPg.isConfigured()) {
    const orderIds = Array.isArray(bot.deployedOrderIds) ? bot.deployedOrderIds : [];
    if (orderIds.length > 0) {
      const pgTrades = await mmReadPg.queryTradesByOrderIds(orderIds, bot.pairId, limit);
      if (pgTrades && pgTrades.length > 0) return res.json(pgTrades);
    }
  }
  const coreRes = await forwardToCoreBridge<any[]>('GET', '/trades', undefined, user.id, '/mm');
  if (!coreRes.ok) return res.status(coreRes.status).json(coreRes.data);
  const deployed = new Set(Array.isArray(bot?.deployedOrderIds) ? bot.deployedOrderIds : []);
  const trades = Array.isArray(coreRes.data)
    ? (deployed.size > 0
        ? coreRes.data.filter((t: any) => deployed.has(t.makerOrderId) || deployed.has(t.takerOrderId))
        : coreRes.data
      ).slice(0, limit)
    : [];
  return res.json(trades);
});

// 6. GET /bots/:id/monitoring & /advanced-bot/:id/monitoring
mmV1Router.get('/bots/:id/monitoring', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b: any) => b.id === req.params.id);
  if (bot && bot.botType === 'ADVANCED_MM') {
    return proxyToCore(req, res, `/advanced-bot/${encodeURIComponent(req.params.id)}/monitoring`);
  }
  if (bot) {
    return res.json({
      success: true,
      monitoring: {
        botId: bot.id,
        name: bot.name,
        pairId: bot.pairId,
        botType: bot.botType,
        status: bot.status,
        environment: bot.environment,
        stats: bot.stats,
        openDeployedOrdersCount: Array.isArray(bot.deployedOrderIds) ? bot.deployedOrderIds.length : 0,
        recentLogs: Array.isArray(bot.logs) ? bot.logs.slice(0, 30) : [],
        updatedAt: bot.updatedAt,
      },
    });
  }
  return proxyToCore(req, res, `/advanced-bot/${encodeURIComponent(req.params.id)}/monitoring`);
});
mmV1Router.get('/advanced-bot/:id/monitoring', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res)
);

// 7. GET /bots/:id/analytics & /analytics & /analytics/:pairId
mmV1Router.get('/bots/:id/analytics', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b: any) => b.id === req.params.id);
  if (bots && !bot) {
    return res.status(404).json({ error: 'Bot tidak ditemukan atau akses ditolak.' });
  }
  const pairId = bot?.pairId || String(req.query.pairId || 'BTC-IDR');
  const tf = String(req.query.timeframe || '15m');
  const [analyticsRes, perfRes] = await Promise.all([
    forwardToCoreBridge('GET', `/analytics/${encodeURIComponent(pairId)}?timeframe=${encodeURIComponent(tf)}`, undefined, user.id, '/mm'),
    forwardToCoreBridge('GET', `/performance/metrics?pairId=${encodeURIComponent(pairId)}&timeframe=24H`, undefined, user.id, '/mm'),
  ]);
  return res.json({
    success: true,
    botId: req.params.id,
    pairId,
    timeframe: tf,
    stats: bot?.stats || null,
    marketAnalytics: analyticsRes.ok ? analyticsRes.data : null,
    performance: perfRes.ok ? perfRes.data : null,
  });
});

mmV1Router.get('/analytics', authenticateMmRequest, (req, res) => {
  const pairId = String(req.query.pairId || 'BTC-IDR');
  const tf = String(req.query.timeframe || '15m');
  return proxyToCore(req, res, `/analytics/${encodeURIComponent(pairId)}?timeframe=${encodeURIComponent(tf)}`);
});
mmV1Router.get('/analytics/:pairId', (req, res) => proxyToCore(req, res));

// 8. GET /telemetry & /engine/telemetry (Redis Read Model first, Core cached fallback)
async function handleGetTelemetry(req: Request, res: Response) {
  const user = (req as any).user;
  const windowSec = Math.min(180, Math.max(15, Number(req.query.windowSec) || 60));
  const pairId = (req.query.pairId as string) || 'ALL';
  const cacheKey = MM_REDIS_KEYS.telemetry(windowSec, pairId);

  const cached = await redisClient.cacheGetJson<any>(cacheKey);
  if (cached && cached.summary) {
    return res.json({ success: true, ...cached });
  }

  const coreRes = await forwardToCoreBridge(
    'GET',
    `/engine/telemetry?windowSec=${windowSec}&pairId=${encodeURIComponent(pairId)}`,
    undefined,
    user.id,
    '/mm'
  );
  if (coreRes.ok && coreRes.data) {
    await redisClient.cacheSetJson(cacheKey, coreRes.data, 1000);
  }
  return res.status(coreRes.status).json(coreRes.data);
}
mmV1Router.get('/telemetry', authenticateMmRequest, handleGetTelemetry);
mmV1Router.get('/engine/telemetry', authenticateMmRequest, handleGetTelemetry);

// 9. GET /performance & /performance/metrics
async function handleGetPerformance(req: Request, res: Response) {
  const user = (req as any).user;
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const cacheKey = `mm:rm:perf:${user.id}:${qs}`;
  const cached = await redisClient.cacheGetJson<any>(cacheKey);
  if (cached) return res.json(cached);

  const coreRes = await forwardToCoreBridge('GET', `/performance/metrics${qs}`, undefined, user.id, '/mm');
  if (coreRes.ok) {
    await redisClient.cacheSetJson(cacheKey, coreRes.data, 2000);
  }
  return res.status(coreRes.status).json(coreRes.data);
}
mmV1Router.get('/performance', authenticateMmRequest, handleGetPerformance);
mmV1Router.get('/performance/metrics', authenticateMmRequest, handleGetPerformance);

// 10. GET /activity & /activity-all & /instance/:id/logs
async function handleGetActivity(req: Request, res: Response) {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  if (bots) {
    const combined: any[] = [];
    for (const bot of bots) {
      for (const log of bot.logs || []) {
        combined.push({
          timestamp: log.timestamp,
          botId: bot.id,
          botName: bot.name,
          botType: bot.botType,
          message: log.message,
          type: log.type,
        });
      }
    }
    combined.sort((a, b) => b.timestamp - a.timestamp);
    return res.json(combined.slice(0, 300));
  }
  return proxyToCore(req, res, '/activity-all');
}
mmV1Router.get('/activity', authenticateMmRequest, handleGetActivity);
mmV1Router.get('/activity-all', authenticateMmRequest, handleGetActivity);
mmV1Router.get('/instance/:id/logs', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  if (bots) {
    const bot = bots.find((b: any) => b.id === req.params.id);
    if (!bot) return res.json([]);
    return res.json(bot.logs || []);
  }
  return proxyToCore(req, res);
});

// 11. Risk Controls, Thresholds, External Feeds, FX Rate, Orders, Trades, Rebalance, Snapshot
mmV1Router.get('/risk-controls', authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.risk);
  if (cached) return res.json(cached);
  return proxyToCore(req, res);
});

mmV1Router.get('/thresholds', authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson<{ triggers: any[]; events: any[] }>(MM_REDIS_KEYS.thresholds);
  if (cached) {
    const env = req.query.environment as string | undefined;
    const pairId = req.query.pairId as string | undefined;
    const triggers = (cached.triggers || []).filter(
      (t: any) => (!env || t.environment === env) && (!pairId || t.pairId === pairId)
    );
    const events = (cached.events || []).filter((e: any) => !env || e.environment === env).slice(0, 80);
    return res.json({ success: true, triggers, events });
  }
  return proxyToCore(req, res);
});

mmV1Router.get('/external-feeds', authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.externalFeeds);
  if (cached?.binance) {
    return res.json({
      success: true,
      binance: cached.binance,
      bybit: cached.bybit,
      cmc: cached.cmc,
      config: cached.config,
      fxRate: cached.fxRate,
      updatedAt: cached.updatedAt,
    });
  }
  return proxyToCore(req, res);
});

mmV1Router.get('/external-feeds/whitelist', authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.externalFeeds);
  if (cached?.items) {
    return res.json({
      success: true,
      items: cached.items,
      binanceStatus: cached.binanceStatus,
      bybitStatus: cached.bybitStatus,
    });
  }
  return proxyToCore(req, res);
});

mmV1Router.get('/fx-rate', authenticateMmRequest, async (req, res) => {
  // Always proxy /fx-rate when rich spotFormulas & live referencePrices are needed, or use Core
  return proxyToCore(req, res);
});

mmV1Router.get('/fx-status', authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.fx);
  if (cached?.status) {
    return res.json({ success: true, ...cached.status });
  }
  return proxyToCore(req, res);
});

mmV1Router.get('/orders', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  if (bots && mmReadPg.isConfigured()) {
    const orderIds: string[] = [];
    for (const b of bots) {
      if (Array.isArray(b.deployedOrderIds)) {
        for (const id of b.deployedOrderIds) orderIds.push(id);
      }
    }
    const rows = await mmReadPg.queryOrdersByIdsOrBotPrefix(orderIds, 200);
    if (rows && rows.length > 0) return res.json(rows);
  }
  return proxyToCore(req, res);
});

mmV1Router.get('/trades', authenticateMmRequest, async (req, res) => {
  const user = (req as any).user;
  const bots = await getBotsFromReadModel(user);
  if (bots && mmReadPg.isConfigured()) {
    const orderIds: string[] = [];
    for (const b of bots) {
      if (Array.isArray(b.deployedOrderIds)) {
        for (const id of b.deployedOrderIds) orderIds.push(id);
      }
    }
    if (orderIds.length > 0) {
      const rows = await mmReadPg.queryTradesByOrderIds(orderIds, undefined, 100);
      if (rows && rows.length > 0) return res.json(rows);
    }
  }
  return proxyToCore(req, res);
});

mmV1Router.get('/snapshot', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/rebalance/status', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/rebalance/history', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/advanced-bot/list', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/csv/export', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/smart-hft/backtest/datasets', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/smart-hft/backtest/history', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get('/reference-prices', (req, res) => proxyToCore(req, res));
mmV1Router.get('/smart-hft/patterns', (req, res) => proxyToCore(req, res));
mmV1Router.get('/smart-hft/python-script', (req, res) => proxyToCore(req, res));

// =========================================================
// WRITE / LIFECYCLE COMMANDS (Auth + RBAC here -> atomic execution in Core)
// =========================================================

// Canonical /api/mm/v1/bots lifecycle & create routes
mmV1Router.post('/bots', authenticateMmRequest, (req, res) => {
  const botType = String(req.body?.botType || '').toUpperCase();
  const routeByType: Record<string, string> = {
    ORDER_BOT: '/order-bot/create',
    VOLUME_BOT: '/volume-bot/create',
    VOLUME_SPREAD_BOT: '/volume-spread-bot/create',
    PRICE_FOLLOWER: '/price-follower/create',
    DEPTH_LIQUIDITY: '/depth-liquidity/create',
    MOVEMENT_DEPTH_LIQUIDITY: '/movement-depth/create',
    QUANT_HFT_MM: '/quant-hft/create',
    SMART_HFT_LADDER: '/smart-hft/create',
    ADVANCED_MM: '/advanced-bot/create',
  };
  const target = routeByType[botType];
  if (!target) {
    return res.status(400).json({ error: `botType tidak didukung: ${botType || 'empty'}` });
  }
  return proxyToCore(req, res, target);
});

mmV1Router.post('/bots/:id/start', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/start`)
);
mmV1Router.post('/bots/:id/pause', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/pause`)
);
mmV1Router.post('/bots/:id/resume', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/resume`)
);
mmV1Router.post('/bots/:id/stop', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/stop`)
);
mmV1Router.post('/bots/:id/update', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/update`)
);
mmV1Router.post('/bots/:id/validate', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/validate`)
);
mmV1Router.post('/bots/:id/refresh-liquidity', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/refresh-liquidity`)
);
mmV1Router.post('/bots/:id/reset-anchor', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/reset-anchor`)
);
mmV1Router.post('/bots/:id/clone', authenticateMmRequest, (req, res) => {
  req.body = { ...(req.body || {}), sourceBotId: req.body?.sourceBotId || req.params.id };
  return proxyToCore(req, res, '/instance/clone');
});
mmV1Router.post('/bots/:id/delete', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/delete`)
);
mmV1Router.delete('/bots/:id', authenticateMmRequest, (req, res) =>
  proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}`)
);

// Direct proxy for all legacy & specialized MM Console write endpoints
mmV1Router.post('/order-bot/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/volume-bot/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/volume-spread-bot/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/price-follower/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/depth-liquidity/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/movement-depth/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/quant-hft/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/smart-hft/preview', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/smart-hft/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/smart-hft/backtest/run', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/instance/clone', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/update', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/validate', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/start', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/pause', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/resume', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/stop', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/delete', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.delete('/instance/:id', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/refresh-liquidity', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/instance/:id/reset-anchor', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/advanced-bot/create', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/advanced-bot/:id/update', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/advanced-bot/:id/start', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/advanced-bot/:id/pause', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/advanced-bot/:id/reprice-now', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/advanced-bot/:id/emergency-halt', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/risk-controls/update', authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post('/kill-switch', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/kill-switch/reset', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/csv/import-preview', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/csv/import-confirm', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/external-feeds/reconnect', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/external-feeds/config', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/fx-rate', authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post('/fx-rate/config', authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post('/fx-rate/update', authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post('/fx-rate/sync-cmc', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/fx-rate/sync-live', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/rebalance/config', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/rebalance/execute-now', authenticateMmRequest, (req, res) => proxyToCore(req, res));

mmV1Router.post('/thresholds', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.put('/thresholds/:id', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.delete('/thresholds/:id', authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post('/thresholds/:id/test', authenticateMmRequest, (req, res) => proxyToCore(req, res));
