/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/mmApiServer.ts
 * Standalone DIMONEX Market Maker Console API & WebSocket Process (dimonex-mm-api).
 * - Independently restartable without interrupting DIMONEX Core (dimonex-exchange)
 * - Serves /api/mm/v1/* (and /api/mm/* compatibility) + /ws/mm/v1
 * - Zero direct mutation of Core MatchingEngine or ExchangeDatabase memory
 */

import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import zlib from 'node:zlib';
import { WebSocketServer } from 'ws';
import { createCorsMiddleware } from './middleware/cors.js';
import { mmV1Router } from './routes/mmV1.js';
import { mmConsoleWsService } from './websocket/MmConsoleWs.js';
import { redisClient } from './db/redisClient.js';
import { mmReadPg } from './db/mmReadPg.js';

export async function startMmApiServer() {
  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);

  const PORT = parseInt(process.env.MM_API_PORT || process.env.PORT || '3001', 10);

  app.use(createCorsMiddleware());

  app.use((req, res, next) => {
    try {
      decodeURIComponent(req.path);
      next();
    } catch {
      res.status(400).json({ error: 'Malformed URI', status: 400 });
    }
  });

  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        if (buf && buf.length > 0) {
          (req as any).rawBody = buf.toString('utf8');
        }
      },
    })
  );

  // Gzip compression for /api JSON responses >= 1KB
  app.use('/api', (req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (!acceptEnc.includes('gzip')) return next();
    const origJson = res.json.bind(res);
    res.json = ((body: any) => {
      try {
        if (res.headersSent) return origJson(body);
        const jsonStr = JSON.stringify(body);
        if (!jsonStr || jsonStr.length < 1024) return origJson(body);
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

  const wss = new WebSocketServer({ server, path: '/ws/mm/v1' });
  wss.on('error', (err: any) => {
    console.error('[DIMONEX MM API] WebSocket Server error:', err?.message || err);
  });
  mmConsoleWsService.initialize(wss);

  app.get('/health', (_req, res) => {
    res.json({
      service: 'dimonex-mm-api',
      status: 'HEALTHY',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      redis: redisClient.getHealthSummary(),
      postgresReadPoolConfigured: mmReadPg.isConfigured(),
      websocket: mmConsoleWsService.getStats(),
    });
  });

  app.get('/metrics', (_req, res) => {
    const mem = process.memoryUsage();
    const wsStats = mmConsoleWsService.getStats();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(
      `dimonex_mm_api_uptime_seconds ${Math.floor(process.uptime())}\n` +
        `dimonex_mm_api_rss_bytes ${mem.rss}\n` +
        `dimonex_mm_api_heap_used_bytes ${mem.heapUsed}\n` +
        `dimonex_mm_api_ws_connections ${wsStats.activeConnections}\n` +
        `dimonex_mm_api_ws_slow_dropped_total ${wsStats.slowClientsDropped}\n`
    );
  });

  app.use('/api/mm/v1', mmV1Router);
  app.use('/api/mm', mmV1Router);
  app.use('/api/bot/mm', mmV1Router);

  app.all('*', (req, res) => {
    res.status(404).json({
      error: `MM API route not found: ${req.method} ${req.path}`,
      status: 404,
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[DIMONEX MM API] Listening on http://0.0.0.0:${PORT} (/api/mm/v1 & /ws/mm/v1)`);
  });

  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[DIMONEX MM API] Received ${signal}, shutting down cleanly...`);
    const forceExit = setTimeout(() => process.exit(0), 5000);
    forceExit.unref?.();

    mmConsoleWsService.shutdown();
    try { wss.close(); } catch {}
    await Promise.allSettled([mmReadPg.shutdown(), redisClient.shutdown()]);

    try {
      server.close(() => {
        clearTimeout(forceExit);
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

startMmApiServer().catch((err) => {
  console.error('[DIMONEX MM API] Fatal startup error:', err);
  process.exit(1);
});
