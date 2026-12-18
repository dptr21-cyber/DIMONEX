/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * observability.ts
 * Prometheus metrics, event-loop delay telemetry, system health checks, and Ledger Invariant verifier.
 */

import crypto from 'node:crypto';
import { Router, Request } from 'express';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { db } from '../db/database.js';
import { LedgerService } from '../ledger/LedgerService.js';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { engineTelemetry } from '../engine/EngineTelemetry.js';
import { postgresStore } from '../db/postgresStore.js';
import { redisClient } from '../db/redisClient.js';
import { marketWsService } from '../websocket/MarketDataWs.js';
import { requireAdmin } from './auth.js';
import {
  extractTokenFromRequest,
  getSessionSigningKey,
  isTokenRevokedDistributed,
  verifyStatelessToken,
} from '../auth/tokenVerifier.js';
import { fxConversionService } from '../services/external/FxConversionService.js';

export const observabilityRouter = Router();

let serverShuttingDown = false;
export function markServerShuttingDown(value = true): void {
  serverShuttingDown = value;
}

function expectedInternalHealthSecret(): string {
  const configured = (process.env.INTERNAL_CORE_SECRET || '').trim();
  if (configured.length >= 24) return configured;
  return crypto.createHash('sha256').update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest('hex');
}

async function hasPrivilegedHealthAccess(req: Request): Promise<boolean> {
  const internalHeader = typeof req.headers['x-internal-ipc-secret'] === 'string'
    ? req.headers['x-internal-ipc-secret'].trim()
    : '';
  if (internalHeader) {
    const expected = expectedInternalHealthSecret();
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

const loopHistogram = monitorEventLoopDelay({ resolution: 20 });
loopHistogram.enable();
let lastElu = performance.eventLoopUtilization();

function getPerformanceSnapshot() {
  const mem = process.memoryUsage();
  const elu = performance.eventLoopUtilization(lastElu);
  lastElu = performance.eventLoopUtilization();

  const elP50Ms = Number((loopHistogram.percentile(50) / 1e6).toFixed(3));
  const elP95Ms = Number((loopHistogram.percentile(95) / 1e6).toFixed(3));
  const elP99Ms = Number((loopHistogram.percentile(99) / 1e6).toFixed(3));
  loopHistogram.reset();

  return {
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    externalBytes: mem.external,
    eventLoopUtilization: Number((elu.utilization || 0).toFixed(4)),
    eventLoopDelayMs: {
      p50: Number.isFinite(elP50Ms) ? elP50Ms : 0,
      p95: Number.isFinite(elP95Ms) ? elP95Ms : 0,
      p99: Number.isFinite(elP99Ms) ? elP99Ms : 0,
    },
  };
}

// Health Check Endpoint (summary by default; detailed telemetry for Admin or internal IPC)
observabilityRouter.get('/health', async (req, res) => {
  const includeDetails = await hasPrivilegedHealthAccess(req);
  const [invariantCheck, redisPing, pgPing] = await Promise.all([
    Promise.resolve(LedgerService.verifyGlobalInvariants()),
    redisClient.pingHealth(1200),
    postgresStore.pingHealth(1200),
  ]);
  const perf = getPerformanceSnapshot();
  const wsStats = marketWsService.getConnectionStats();
  const pgSummary = postgresStore.getHealthSummary(includeDetails);
  const redisSummary = redisClient.getHealthSummary(includeDetails);
  const fxRate = fxConversionService.getCurrentRate();

  const infraOk =
    (!redisPing.configured || redisPing.ok) &&
    (!pgPing.configured || pgPing.ok);
  const isHealthy = !serverShuttingDown && invariantCheck.isConsistent && infraOk;

  res.status(serverShuttingDown ? 503 : 200).json({
    service: 'dimonex-exchange',
    status: serverShuttingDown ? 'SHUTTING_DOWN' : isHealthy ? 'HEALTHY' : 'DEGRADED',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    invariants: {
      isConsistent: invariantCheck.isConsistent,
      ...(includeDetails ? { errors: invariantCheck.errors } : { errorCount: invariantCheck.errors.length }),
    },
    engine: {
      pairsActive: Array.from(db.tradingPairs.values()).filter(p => p.isActive && !p.isHalted).length,
      openOrders: matchingEngine.getOpenOrderCount(),
      totalTradesExecuted: db.trades.length,
    },
    fx: {
      rate: fxRate?.rate ?? null,
      source: fxRate?.source ?? null,
      freshnessStatus: fxRate?.freshnessStatus ?? null,
      ageMs: fxRate?.ageMs ?? null,
      lastSuccessfulUpdateAt: fxRate?.lastSuccessfulUpdateAt ?? null,
      ...(includeDetails ? { providerDiagnostics: fxConversionService.getProviderDiagnostics() } : {}),
    },
    websocket: wsStats,
    runtime: includeDetails
      ? perf
      : {
          rssBytes: perf.rssBytes,
          heapUsedBytes: perf.heapUsedBytes,
          eventLoopUtilization: perf.eventLoopUtilization,
        },
    infrastructure: {
      postgres: {
        ...pgSummary,
        pingOk: pgPing.ok,
        latencyMs: pgPing.latencyMs,
        ...(includeDetails && pgPing.error ? { pingError: pgPing.error } : {}),
      },
      redis: {
        ...redisSummary,
        pingOk: redisPing.ok,
        latencyMs: redisPing.latencyMs,
        ...(includeDetails && redisPing.error ? { pingError: redisPing.error } : {}),
      },
    },
  });
});

// Kubernetes / Load Balancer Readiness Probe (503 during shutdown or if configured DB/Redis down)
observabilityRouter.get('/health/ready', async (_req, res) => {
  if (serverShuttingDown) {
    return res.status(503).json({
      service: 'dimonex-exchange',
      ready: false,
      reason: 'SHUTTING_DOWN',
      timestamp: new Date().toISOString(),
    });
  }
  const [redisPing, pgPing] = await Promise.all([
    redisClient.pingHealth(1200),
    postgresStore.pingHealth(1200),
  ]);
  const redisReady = !redisPing.configured || redisPing.ok;
  const pgReady = !pgPing.configured || pgPing.ok;
  const ready = redisReady && pgReady;
  res.status(ready ? 200 : 503).json({
    service: 'dimonex-exchange',
    ready,
    timestamp: new Date().toISOString(),
    dependencies: {
      redis: { configured: redisPing.configured, ok: redisPing.ok, latencyMs: redisPing.latencyMs },
      postgres: { configured: pgPing.configured, ok: pgPing.ok, latencyMs: pgPing.latencyMs },
    },
  });
});

// Active Redis Health Probe
observabilityRouter.get('/health/redis', async (req, res) => {
  const includeDetails = await hasPrivilegedHealthAccess(req);
  const ping = await redisClient.pingHealth(1500);
  const { configured: _c, mode: _m, latencyMs: _l, subscriberConnected: _s, ...summaryExtra } =
    redisClient.getHealthSummary(includeDetails);
  const httpStatus = !ping.configured || ping.ok ? 200 : 503;
  res.status(httpStatus).json({
    service: 'dimonex-exchange',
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

// Active PostgreSQL Health Probe
observabilityRouter.get('/health/database', async (req, res) => {
  const includeDetails = await hasPrivilegedHealthAccess(req);
  const ping = await postgresStore.pingHealth(1500);
  const { configured: _c, mode: _m, ...summaryExtra } = postgresStore.getHealthSummary(includeDetails);
  const httpStatus = !ping.configured || ping.ok ? 200 : 503;
  res.status(httpStatus).json({
    service: 'dimonex-exchange',
    status: !ping.configured ? 'JSON_FALLBACK' : ping.ok ? 'HEALTHY' : 'UNAVAILABLE',
    timestamp: new Date().toISOString(),
    configured: ping.configured,
    ok: ping.ok,
    mode: ping.mode,
    latencyMs: ping.latencyMs,
    ...summaryExtra,
    ...(includeDetails && ping.error ? { error: ping.error } : {}),
  });
});

// Prometheus Standard /metrics Endpoint
observabilityRouter.get('/metrics', (_req, res) => {
  const openOrdersCount = matchingEngine.getOpenOrderCount();
  const invariant = LedgerService.verifyGlobalInvariants();
  const perf = getPerformanceSnapshot();
  const wsStats = marketWsService.getConnectionStats();
  const pgSummary = postgresStore.getHealthSummary();
  const tel = engineTelemetry.getTelemetry(60, 'ALL').summary;

  const pgQueueDepth =
    pgSummary.pendingBatchQueue.orders +
    pgSummary.pendingBatchQueue.trades +
    pgSummary.pendingBatchQueue.accounts +
    pgSummary.pendingBatchQueue.ledgerEntries +
    pgSummary.pendingBatchQueue.journals +
    pgSummary.pendingBatchQueue.auditLogs;

  const metrics = `# HELP dimonex_uptime_seconds Process uptime in seconds
# TYPE dimonex_uptime_seconds gauge
dimonex_uptime_seconds ${Math.floor(process.uptime())}

# HELP dimonex_users_total Total registered users
# TYPE dimonex_users_total gauge
dimonex_users_total ${db.users.size}

# HELP dimonex_orders_open Current count of open orders in memory
# TYPE dimonex_orders_open gauge
dimonex_orders_open ${openOrdersCount}

# HELP dimonex_trades_total Total trades executed by matching engine
# TYPE dimonex_trades_total counter
dimonex_trades_total ${db.trades.length}

# HELP dimonex_ledger_accounts_total Total active ledger accounts
# TYPE dimonex_ledger_accounts_total gauge
dimonex_ledger_accounts_total ${db.ledgerAccounts.size}

# HELP dimonex_invariants_valid 1 if sum(debit)==sum(credit) and zero overdraft, 0 otherwise
# TYPE dimonex_invariants_valid gauge
dimonex_invariants_valid ${invariant.isConsistent ? 1 : 0}

# HELP dimonex_engine_ops_current Current matching engine orders per second
# TYPE dimonex_engine_ops_current gauge
dimonex_engine_ops_current ${tel.currentOps}

# HELP dimonex_engine_tps_current Current matching engine trades per second
# TYPE dimonex_engine_tps_current gauge
dimonex_engine_tps_current ${tel.currentTradesPerSec}

# HELP dimonex_matching_latency_p50_ms Matching engine 50th percentile latency in ms
# TYPE dimonex_matching_latency_p50_ms gauge
dimonex_matching_latency_p50_ms ${tel.p50LatencyMs}

# HELP dimonex_matching_latency_p95_ms Matching engine 95th percentile latency in ms
# TYPE dimonex_matching_latency_p95_ms gauge
dimonex_matching_latency_p95_ms ${tel.p95LatencyMs}

# HELP dimonex_matching_latency_p99_ms Matching engine 99th percentile latency in ms
# TYPE dimonex_matching_latency_p99_ms gauge
dimonex_matching_latency_p99_ms ${tel.p99LatencyMs}

# HELP dimonex_event_loop_utilization Node.js event loop utilization ratio (0..1)
# TYPE dimonex_event_loop_utilization gauge
dimonex_event_loop_utilization ${perf.eventLoopUtilization}

# HELP dimonex_event_loop_delay_p95_ms Node.js event loop delay p95 in ms
# TYPE dimonex_event_loop_delay_p95_ms gauge
dimonex_event_loop_delay_p95_ms ${perf.eventLoopDelayMs.p95}

# HELP dimonex_event_loop_delay_p99_ms Node.js event loop delay p99 in ms
# TYPE dimonex_event_loop_delay_p99_ms gauge
dimonex_event_loop_delay_p99_ms ${perf.eventLoopDelayMs.p99}

# HELP dimonex_process_rss_bytes Resident Set Size memory in bytes
# TYPE dimonex_process_rss_bytes gauge
dimonex_process_rss_bytes ${perf.rssBytes}

# HELP dimonex_process_heap_used_bytes V8 heap used in bytes
# TYPE dimonex_process_heap_used_bytes gauge
dimonex_process_heap_used_bytes ${perf.heapUsedBytes}

# HELP dimonex_ws_connections_active Active WebSocket connections
# TYPE dimonex_ws_connections_active gauge
dimonex_ws_connections_active ${wsStats.activeConnections}

# HELP dimonex_ws_slow_clients_dropped_total Slow WebSocket clients evicted due to backpressure
# TYPE dimonex_ws_slow_clients_dropped_total counter
dimonex_ws_slow_clients_dropped_total ${wsStats.slowClientsDropped}

# HELP dimonex_pg_queue_depth Pending vectorized write-behind rows awaiting Postgres flush
# TYPE dimonex_pg_queue_depth gauge
dimonex_pg_queue_depth ${pgQueueDepth}

# HELP dimonex_pg_batches_committed_total Total committed PostgreSQL batches
# TYPE dimonex_pg_batches_committed_total counter
dimonex_pg_batches_committed_total ${pgSummary.totalBatchesCommitted}

# HELP dimonex_pg_rows_persisted_total Total rows persisted to PostgreSQL
# TYPE dimonex_pg_rows_persisted_total counter
dimonex_pg_rows_persisted_total ${pgSummary.totalRowsPersisted}
`;

  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.send(metrics);
});

// Explicit Ledger Invariant Verification API (Admin-only)
observabilityRouter.get('/api/ledger/verify-invariants', requireAdmin, (_req, res) => {
  const check = LedgerService.verifyGlobalInvariants();
  res.json(check);
});
