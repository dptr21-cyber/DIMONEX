/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * server/serverApp.ts
 * DIMONEX Full-Stack Server Application
 * Mounts Express API Gateway, WebSocket Server, and Vite Middlewares / static assets.
 */

import 'dotenv/config';
import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import dns from 'node:dns';
import zlib from 'node:zlib';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

import { authRouter } from './routes/auth.js';
import { kycRouter } from './routes/kyc.js';
import { tradingRouter } from './routes/trading.js';
import { walletRouter } from './routes/wallet.js';
import { apiKeyRouter } from './routes/apiKeys.js';
import { adminRouter } from './routes/admin.js';
import { listingRouter } from './routes/listing.js';
import { marketsRouter } from './routes/markets.js';
import { riskRouter } from './routes/risk.js';
import { botRouter, bootstrapBotsFromPostgres, flushBotsSync, stopAllVolumeBots } from './routes/bot.js';
import { volumeExecutionV2Router } from './routes/volumeExecutionV2.js';
import { volumeExecutionV2Service } from './services/bots/VolumeExecutionV2Service.js';
import { mmConsoleRouter } from './routes/mmConsole.js';
import { futuresRouter } from './routes/futures.js';
import { observabilityRouter, markServerShuttingDown } from './routes/observability.js';
import { marketWsService } from './websocket/MarketDataWs.js';
import { fxConversionService } from './services/external/FxConversionService.js';
import { db } from './db/database.js';
import { postgresStore } from './db/postgresStore.js';
import { redisClient, RedisUnavailableError } from './db/redisClient.js';
import { matchingEngine } from './engine/MatchingEngine.js';
import { klineService } from './engine/KlineService.js';
import { priceAggregatorService } from './services/external/PriceAggregatorService.js';
import { priceThresholdService } from './services/PriceThresholdService.js';
import { futuresEngine } from './services/FuturesEngine.js';
import { marketLifecycleScheduler } from './services/MarketLifecycleScheduler.js';
import { newsAdminRouter } from './routes/newsAdmin.js';
import { newsPublicRouter } from './routes/newsPublic.js';
import { notificationsRouter } from './routes/notifications.js';
import { newsCmsService } from './services/cms/NewsCmsService.js';
import { notificationBroadcastService } from './services/cms/NotificationBroadcastService.js';
import { rewardsRouter } from './routes/rewards.js';
import { rewardsAdminRouter } from './routes/rewardsAdmin.js';
import { earnRouter } from './routes/earn.js';
import { earnService } from './services/earn/EarnService.js';
import { copyTradingRouter } from './routes/copyTrading.js';
import { copyTradingService } from './services/copy/CopyTradingService.js';
import { pnlService } from './services/pnl/PnLService.js';
import { modularBotRouter } from './routes/modularBot.js';
import { modularBotOrchestrator } from './services/modularBot/ModularBotOrchestrator.js';
import { botWorkerManager } from './services/BotWorkerManager.js';
import { portfolioRebalanceService } from './services/rebalance/PortfolioRebalanceService.js';
import { createCorsMiddleware } from './middleware/cors.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { internalBridgeRouter } from './routes/internalBridge.js';
import { mmV1Router } from './routes/mmV1.js';
import { mmConsoleWsService } from './websocket/MmConsoleWs.js';
import { mmReadModelPublisher } from './services/MmReadModelPublisher.js';

export async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);

  // In AI Studio Cloud Run multi-container deployment, nginx-container binds to 8080,
  // while app-container must listen on 3000. If process.env.PORT is 8080, we must NOT
  // bind to 8080 (nginx conflict), but listen on port 3000.
  const portArgIdx = process.argv.indexOf('--port');
  const portVal = portArgIdx !== -1 ? process.argv[portArgIdx + 1] : undefined;
  const PORT = parseInt(
    portVal || (process.env.PORT && process.env.PORT !== '8080' ? process.env.PORT : '3000'),
    10
  );

  app.use(createCorsMiddleware());
  app.use(requestIdMiddleware);

  // Reject malformed percent-encoded URLs early (prevents URIError stacktrace spam from internet scanners like /%c0)
  app.use((req, res, next) => {
    try {
      decodeURIComponent(req.path);
      next();
    } catch {
      res.status(400).json({ error: 'Malformed URI', status: 400 });
    }
  });

  // JSON Body Parser (10mb limit supports base64-encoded 5 MB cover & asset image uploads; preserves rawBody for HMAC verification)
  app.use(express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      if (buf && buf.length > 0) {
        (req as any).rawBody = buf.toString('utf8');
      }
    },
  }));

  // Lightweight gzip compression for /api JSON payloads >= 1KB (reduces bandwidth & queue time)
  app.use('/api', (req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (!acceptEnc.includes('gzip')) return next();
    const origJson = res.json.bind(res);
    res.json = ((body: any) => {
      try {
        if (res.headersSent) return origJson(body);
        const jsonStr = JSON.stringify(body);
        if (!jsonStr || jsonStr.length < 1024) {
          return origJson(body);
        }
        zlib.gzip(Buffer.from(jsonStr, 'utf-8'), (err, gz) => {
          if (err || res.headersSent) {
            if (!res.headersSent) origJson(body);
            return;
          }
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Length', String(gz.length));
          res.end(gz);
        });
        return res;
      } catch {
        return origJson(body);
      }
    }) as any;
    next();
  });

  // WebSocket Servers for Exchange Market Data (/ws) and MM Console (/ws/mm/v1) using explicit upgrade dispatch
  const wss = new WebSocketServer({ noServer: true });
  const mmWss = new WebSocketServer({ noServer: true });
  wss.on('error', (err: any) => {
    console.error('[DIMONEX] WebSocket Server error:', err?.message || err);
  });
  mmWss.on('error', (err: any) => {
    console.error('[DIMONEX MM WS] WebSocket Server error:', err?.message || err);
  });
  marketWsService.initialize(wss);
  mmConsoleWsService.initialize(mmWss);

  server.on('upgrade', (request, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {}
    if (pathname === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (pathname === '/ws/mm/v1') {
      mmWss.handleUpgrade(request, socket, head, (ws) => {
        mmWss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  // Internal signed Core bridge for standalone dimonex-mm-api process
  app.use('/internal/core', internalBridgeRouter);

  // Mount API Endpoints
  app.use('/api/auth', authRouter);
  app.use('/api/kyc', kycRouter);
  app.use('/api/trading', tradingRouter);
  app.use('/api/markets', marketsRouter);
  app.use('/api/wallet', walletRouter);
  app.use('/api/api-keys', apiKeyRouter);
  app.use('/api/admin/listings', listingRouter);
  app.use('/api/listing', listingRouter);
  app.use('/api/admin/rewards', rewardsAdminRouter);
  app.use('/api/admin', newsAdminRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/public', newsPublicRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/rewards', rewardsRouter);
  app.use('/api/earn', earnRouter);
  app.use('/api/copy-trading', copyTradingRouter);
  app.use('/api/risk', riskRouter);
  app.use('/api/bot/volume-v2', volumeExecutionV2Router);
  app.use('/api/modular-bots', modularBotRouter);
  app.use('/api/bot', botRouter);
  app.use('/api/mm/v1', mmV1Router);
  app.use('/api/mm', mmConsoleRouter);
  app.use('/api/bot/mm', mmConsoleRouter);
  app.use('/api/futures', futuresRouter);
  app.use('/', observabilityRouter); // /metrics, /health, /api/ledger/verify-invariants

  // Explicit JSON 404 for any unhandled /api/* routes so they never fall through into SPA HTML
  app.all('/api/*', (req, res) => {
    res.status(404).json({
      error: `API route not found: ${req.method} ${req.path}`,
      status: 404
    });
  });

  // Explicit robots.txt route for search engines and Cloud Run probes
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain');
    res.send('User-agent: *\nDisallow: /api/\nDisallow: /admin\nAllow: /\n');
  });

  // Check if built static assets exist
  const distPath = path.resolve(process.cwd(), 'dist');
  const indexPath = path.resolve(distPath, 'index.html');
  const distExists = fs.existsSync(indexPath);

  if (distExists) {
    // Serve pre-built static assets when dist exists
    app.use(express.static(distPath));
    app.get('*', (req, res, next) => {
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath, (err) => {
          if (err && !res.headersSent) {
            next(err);
          }
        });
      } else {
        next();
      }
    });
  } else {
    // Dynamically initialize Vite middleware in parallel so HTTP port binds immediately without startup timeouts
    console.log('[DIMONEX] dist/index.html not found, initializing Vite middleware...');
    const vitePromise = createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    vitePromise.catch(err => {
      console.error('[DIMONEX] Vite middleware initialization failed:', err);
    });
    app.use((req, res, next) => {
      vitePromise
        .then(vite => vite.middlewares(req, res, next))
        .catch(next);
    });
  }

  // Global Error Handler to catch any file/route issues gracefully
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.code === 'ECONNABORTED' || err?.message === 'Request aborted' || req.aborted) {
      return;
    }
    if (res.headersSent) return next(err);

    if (err instanceof RedisUnavailableError || err?.statusCode === 503) {
      return res.status(503).json({
        error: 'Layanan sementara tidak tersedia (Redis lock unavailable)',
        code: 'REDIS_UNAVAILABLE',
        status: 503,
      });
    }

    const status = Number(err?.status || err?.statusCode || 500);
    if (status >= 400 && status < 500) {
      return res.status(status).json({
        error: err?.type === 'encoding.unsupported'
          ? 'Unsupported Content-Encoding'
          : status === 413
            ? 'Payload Too Large'
            : 'Bad Request',
        status
      });
    }

    console.error('[DIMONEX Server Error]:', err);
    res.status(500).json({ error: 'Internal Server Error', message: err?.message || 'Server error' });
  });

  server.on('error', (err: any) => {
    console.error('[DIMONEX] HTTP Server error:', err);
  });

  try {
    await db.bootstrapPostgresPersistence();
    fxConversionService.hydrateFromDatabase();
    await klineService.syncWithPostgres();
    await bootstrapBotsFromPostgres();
    matchingEngine.reinitializeBooks();
    const recovery = matchingEngine.recoverAndVerifyBooks();
    console.log(
      `[DIMONEX] Book recovery verified: pairs=${recovery.pairsChecked}, openOrdersInDb=${recovery.openOrdersInDb}, inserted=${recovery.ordersInserted}, orphansEvicted=${recovery.orphanBookNodesRemoved}`
    );
  } catch (err: any) {
    console.warn('[DIMONEX] PostgreSQL bootstrap fallback ke disk/memory:', err?.message || err);
    try {
      matchingEngine.recoverAndVerifyBooks();
    } catch {}
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[DIMONEX] Full-Stack Exchange Engine listening on http://0.0.0.0:${PORT} (Mode: ${distExists ? 'PRODUCTION / STATIC' : 'DEVELOPMENT / VITE'})`);

    // Sync curated Admin WebSocket whitelist into Binance & Bybit feeds
    const binanceWsSymbols = db.getEnabledExternalWsSymbols('binance');
    const bybitWsSymbols = db.getEnabledExternalWsSymbols('bybit');
    priceAggregatorService.syncWhitelistSymbols(binanceWsSymbols, bybitWsSymbols);

    // Defer external FX sync and WS catalog initial tick seeding slightly so port binding stays instant
    setTimeout(() => {
      fxConversionService.fetchAndSyncLiveRate('system@dimonex.id', 12).then(res => {
        if (res.success && res.rateRecord) {
          console.log(`[DIMONEX FX Engine] Real live USDT/IDR FX rate loaded from ${res.source}: Rp ${res.rateRecord.rate.toLocaleString()}`);
        }
      }).catch(err => {
        console.warn('[DIMONEX FX Engine] Initial FX rate sync failed:', err.message);
      });

      for (const entry of db.externalWsWhitelist.values()) {
        if (entry.enabled) {
          priceAggregatorService.seedSymbolFromCatalog(entry.symbol, entry.providers).catch(() => {});
        }
      }
    }, 1500);

    // Start Price Threshold Alert Engine, Real Perpetual Futures Engine, Market Lifecycle Scheduler,
    // News CMS Scheduler, and Global Notification Outbox Broadcast Worker (with crash recovery)
    priceThresholdService.start();
    futuresEngine.start();
    marketLifecycleScheduler.start();
    newsCmsService.startScheduler();
    notificationBroadcastService.start();
    volumeExecutionV2Service.startRecoveryScheduler();
    earnService.startScheduler();
    copyTradingService.start();
    pnlService.startScheduler();
    modularBotOrchestrator.startRecovery();
    mmReadModelPublisher.start();
  });

  // Clean graceful shutdown for Docker / PM2 / Cloud Run SIGTERM & SIGINT
  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    markServerShuttingDown(true);
    console.log(`[DIMONEX] Received ${signal}, stopping workers, flushing state, and shutting down cleanly...`);
    const forceExitTimer = setTimeout(() => process.exit(0), 8000);
    forceExitTimer.unref?.();

    // 1. Stop all background schedulers, bot workers, and WS broadcast timers first
    try {
      botWorkerManager.shutdownAll();
      stopAllVolumeBots();
      volumeExecutionV2Service.shutdown();
      modularBotOrchestrator.shutdown();
      portfolioRebalanceService.stop();
      futuresEngine.stop();
      priceThresholdService.stop();
      marketLifecycleScheduler.stop();
      newsCmsService.stopScheduler();
      notificationBroadcastService.stop();
      earnService.stopScheduler();
      copyTradingService.stop();
      pnlService.stopScheduler();
      mmReadModelPublisher.stop();
      mmConsoleWsService.shutdown();
      fxConversionService.shutdown();
      marketWsService.shutdown();
    } catch {}

    // 2. Disconnect external market feeds (Binance/Bybit WS & CMC poller)
    try {
      await Promise.race([
        priceAggregatorService.shutdown(),
        new Promise<void>((resolve) => setTimeout(resolve, 1500).unref?.()),
      ]);
    } catch {}

    // 3. Flush disk snapshots synchronously and await final PostgreSQL snapshots if active
    try {
      db.flushSync();
      flushBotsSync();
      klineService.flushSync();
    } catch {}

    try {
      if (postgresStore.isReady()) {
        await Promise.race([
          Promise.allSettled([
            db.saveToDiskAsync(),
            klineService.saveToDiskAsync(),
          ]),
          new Promise<void>((resolve) => setTimeout(resolve, 3500).unref?.()),
        ]);
      }
      await Promise.allSettled([
        postgresStore.shutdown(),
        redisClient.shutdown(),
      ]);
    } catch {}

    // 4. Terminate WebSocket clients and close HTTP server
    try {
      for (const client of wss.clients) {
        try { client.terminate(); } catch {}
      }
      wss.close();
    } catch {}
    try {
      server.close(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
      (server as any).closeAllConnections?.();
    } catch {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
  process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
}

// Auto-start if executed directly
startServer().catch(err => {
  console.error('[DIMONEX] Failed to launch server:', err);
  process.exit(1);
});
