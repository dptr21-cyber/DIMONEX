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
import crypto from 'node:crypto';
import express, { Request } from 'express';
import http from 'node:http';
import zlib from 'node:zlib';
import { WebSocketServer } from 'ws';
import { createCorsMiddleware } from './middleware/cors.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { mmV1Router } from './routes/mmV1.js';
import { mmConsoleWsService } from './websocket/MmConsoleWs.js';
import { redisClient } from './db/redisClient.js';
import { mmReadPg } from './db/mmReadPg.js';
import {
  extractTokenFromRequest,
  getSessionSigningKey,
  isTokenRevokedDistributed,
  verifyStatelessToken,
} from './auth/tokenVerifier.js';

function expectedMmInternalSecret(): string {
  const configured = (process.env.INTERNAL_CORE_SECRET || '').trim();
  if (configured.length >= 24) return configured;
  return crypto.createHash('sha256').update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest('hex');
}

async function hasMmPrivilegedHealthAccess(req: Request): Promise<boolean> {
  const internalHeader = typeof req.headers['x-internal-ipc-secret'] === 'string'
    ? req.headers['x-internal-ipc-secret'].trim()
    : '';
  if (internalHeader) {
    const expected = expectedMmInternalSecret();
    const gotBuf = Buffer.from(internalHeader, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (gotBuf.length === expBuf.length && crypto.timingSafeEqual(gotBuf, expBuf)) {
      return true;
    }
  }
  const token = extractTokenFromRequest(req);
  if (!token) return false;
  if (await isTokenRevokedDistributed(token)) return false;
  const payload = verifyStatelessToken(token);
  if (!payload) return false;
  const role = String(payload.role || '').toUpperCase();
  return role === 'ADMIN' || role === 'SUPERADMIN';
}

export async function startMmApiServer() {
  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);
  let isShuttingDown = false;

  const PORT = parseInt(process.env.MM_API_PORT || process.env.PORT || '3001', 10);

  app.use(createCorsMiddleware());
  app.use(requestIdMiddleware);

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

  app.get('/health', async (req, res) => {
    const includeDetails = await hasMmPrivilegedHealthAccess(req);
    const [redisPing, pgPing] = await Promise.all([
      redisClient.pingHealth(1200),
      mmReadPg.pingHealth(1200),
    ]);
    const healthy = !isShuttingDown && (!redisPing.configured || redisPing.ok) && (!pgPing.configured || pgPing.ok);
    res.status(isShuttingDown ? 503 : 200).json({
      service: 'dimonex-mm-api',
      status: isShuttingDown ? 'SHUTTING_DOWN' : healthy ? 'HEALTHY' : 'DEGRADED',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      redis: {
        ...redisClient.getHealthSummary(includeDetails),
        pingOk: redisPing.ok,
        latencyMs: redisPing.latencyMs,
        ...(includeDetails && redisPing.error ? { pingError: redisPing.error } : {}),
      },
      postgresRead: {
        configured: pgPing.configured,
        ok: pgPing.ok,
        mode: pgPing.mode,
        latencyMs: pgPing.latencyMs,
        ...(includeDetails && pgPing.error ? { error: pgPing.error } : {}),
      },
      websocket: mmConsoleWsService.getStats(),
    });
  });

  app.get('/health/ready', async (_req, res) => {
    if (isShuttingDown) {
      return res.status(503).json({
        service: 'dimonex-mm-api',
        ready: false,
        reason: 'SHUTTING_DOWN',
        timestamp: new Date().toISOString(),
      });
    }
    const [redisPing, pgPing] = await Promise.all([
      redisClient.pingHealth(1200),
      mmReadPg.pingHealth(1200),
    ]);
    const ready = (!redisPing.configured || redisPing.ok) && (!pgPing.configured || pgPing.ok);
    res.status(ready ? 200 : 503).json({
      service: 'dimonex-mm-api',
      ready,
      timestamp: new Date().toISOString(),
      dependencies: {
        redis: { configured: redisPing.configured, ok: redisPing.ok, latencyMs: redisPing.latencyMs },
        postgres: { configured: pgPing.configured, ok: pgPing.ok, latencyMs: pgPing.latencyMs },
      },
    });
  });

  app.get('/health/redis', async (req, res) => {
    const includeDetails = await hasMmPrivilegedHealthAccess(req);
    const ping = await redisClient.pingHealth(1500);
    const { configured: _c, mode: _m, latencyMs: _l, subscriberConnected: _s, ...summaryExtra } =
      redisClient.getHealthSummary(includeDetails);
    res.status(!ping.configured || ping.ok ? 200 : 503).json({
      service: 'dimonex-mm-api',
      status: !ping.configured ? 'STANDALONE' : ping.ok ? 'HEALTHY' : 'UNAVAILABLE',
      timestamp: new Date().toISOString(),
      configured: ping.configured,
      ok: ping.ok,
      mode: ping.mode,
      latencyMs: ping.latencyMs,
      subscriberConnected: ping.subscriberConnected,
      ...summaryExtra,
      ...(includeDetails && ping.error ? { error: ping.error } : {}),
    });
  });

  app.get('/health/database', async (req, res) => {
    const includeDetails = await hasMmPrivilegedHealthAccess(req);
    const ping = await mmReadPg.pingHealth(1500);
    res.status(!ping.configured || ping.ok ? 200 : 503).json({
      service: 'dimonex-mm-api',
      status: !ping.configured ? 'CORE_BRIDGE_FALLBACK' : ping.ok ? 'HEALTHY' : 'UNAVAILABLE',
      timestamp: new Date().toISOString(),
      configured: ping.configured,
      ok: ping.ok,
      mode: ping.mode,
      latencyMs: ping.latencyMs,
      ...(includeDetails && ping.error ? { error: ping.error } : {}),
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
