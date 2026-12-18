// server/mmApiServer.ts
import "dotenv/config";
import crypto4 from "node:crypto";
import express from "express";
import http from "node:http";
import zlib from "node:zlib";
import { WebSocketServer as WebSocketServer2 } from "ws";

// server/middleware/cors.ts
var PRODUCTION_DEFAULT_ORIGINS = [
  "https://dimonex.fun",
  "https://www.dimonex.fun",
  "https://app.dimonex.fun",
  "https://console.dimonex.fun",
  "https://api.dimonex.fun"
];
function parseAllowedOrigins() {
  const configured = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  const list = [...PRODUCTION_DEFAULT_ORIGINS, ...configured];
  if (process.env.APP_URL && process.env.APP_URL !== "MY_APP_URL") {
    try {
      list.push(new URL(process.env.APP_URL).origin);
    } catch {
    }
  }
  return new Set(list);
}
var ALLOW_HEADERS = "Authorization, Content-Type, X-Requested-With, X-DIMONEX-APIKEY, X-DIMONEX-SIGNATURE, X-DIMONEX-TIMESTAMP, X-DIMONEX-NONCE, Cache-Control";
var ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
function isOriginAllowed(origin) {
  if (!origin) return false;
  const normalized = origin.trim().replace(/\/+$/, "");
  const allowed = parseAllowedOrigins();
  if (allowed.has(normalized) || allowed.has("*")) return true;
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:" && (host === "dimonex.fun" || host.endsWith(".dimonex.fun"))) {
      return true;
    }
    if (parsed.protocol === "https:" && host.endsWith(".run.app")) {
      return true;
    }
    if (host === "localhost" || host === "127.0.0.1" || host === "terminal9x.fun" || host.endsWith(".terminal9x.fun")) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
function createCorsMiddleware() {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", ALLOW_METHODS);
      res.setHeader("Access-Control-Allow-Headers", ALLOW_HEADERS);
      res.setHeader("Access-Control-Max-Age", "86400");
      return res.status(204).end();
    }
    next();
  };
}

// server/middleware/requestId.ts
import crypto from "node:crypto";
var SAFE_REQ_ID_RE = /^[A-Za-z0-9._:-]{4,64}$/;
function requestIdMiddleware(req, res, next) {
  const incoming = req.headers["x-request-id"];
  const cleanIncoming = typeof incoming === "string" && SAFE_REQ_ID_RE.test(incoming.trim()) ? incoming.trim() : null;
  const requestId = cleanIncoming || crypto.randomUUID().slice(0, 12);
  req.requestId = requestId;
  if (!res.headersSent) {
    res.setHeader("X-Request-Id", requestId);
  }
  next();
}

// server/routes/mmV1.ts
import { Router } from "express";

// server/auth/tokenVerifier.ts
import crypto2 from "node:crypto";

// server/db/redisClient.ts
import { Redis } from "ioredis";
import { performance as performance2 } from "node:perf_hooks";
var RedisUnavailableError = class extends Error {
  constructor(message = "Layanan sinkronisasi & kunci idempotensi (Redis) sedang tidak tersedia. Silakan coba lagi sebentar.") {
    super(message);
    this.statusCode = 503;
    this.code = "REDIS_UNAVAILABLE";
    this.name = "RedisUnavailableError";
  }
};
function computeRedisRetryDelay(times, lastError, jitterFactor) {
  const attempt = Math.max(1, Math.trunc(times));
  const isDnsError = Boolean(lastError && /ENOTFOUND|EAI_AGAIN/i.test(lastError));
  const baseMs = isDnsError ? Math.min(6e4, 5e3 * Math.pow(2, Math.min(attempt - 1, 4))) : Math.min(3e4, 500 * Math.pow(2, Math.min(attempt - 1, 6)));
  const randomRatio = typeof jitterFactor === "number" && Number.isFinite(jitterFactor) ? Math.max(0, Math.min(1, jitterFactor)) : Math.random();
  const multiplier = 0.75 + randomRatio * 0.5;
  return Math.max(250, Math.round(baseMs * multiplier));
}
var RedisCacheManager = class {
  constructor() {
    this.client = null;
    this.enabled = false;
    this.connected = false;
    this.subscriberConnected = false;
    this.lastError = null;
    this.lastSubscriberError = null;
    this.lastErrorLoggedAt = 0;
    this.lastSubErrorLoggedAt = 0;
    this.reconnectCount = 0;
    this.subscriberReconnectCount = 0;
    this.retryAttempt = 0;
    this.lastConnectedAt = null;
    this.lastDisconnectedAt = null;
    this.lastPingLatencyMs = null;
    this.lastPingAt = null;
    this.memCache = /* @__PURE__ */ new Map();
    this.memRateLimits = /* @__PURE__ */ new Map();
    this.memIdempLocks = /* @__PURE__ */ new Map();
    this.inFlightCacheLoads = /* @__PURE__ */ new Map();
    this.cleanupTimer = null;
    // Dedicated Redis Pub/Sub support for Core -> MM API real-time streaming
    this.subscriber = null;
    this.pubsubHandlers = /* @__PURE__ */ new Map();
    this.initClient();
    this.startMemoryCleanup();
  }
  initClient() {
    const redisUrl = (process.env.REDIS_URL || "").trim();
    const redisHost = (process.env.REDIS_HOST || "").trim();
    if (!redisUrl && !redisHost) {
      this.enabled = false;
      this.connected = false;
      return;
    }
    this.enabled = true;
    const commonOpts = {
      maxRetriesPerRequest: 1,
      connectTimeout: 3500,
      keepAlive: 1e4,
      noDelay: true,
      enableReadyCheck: true,
      enableAutoPipelining: true,
      retryStrategy: (times) => {
        this.retryAttempt = times;
        return computeRedisRetryDelay(times, this.lastError);
      }
    };
    try {
      if (redisUrl) {
        this.client = new Redis(redisUrl, commonOpts);
      } else {
        this.client = new Redis({
          host: redisHost,
          port: parseInt(process.env.REDIS_PORT || "6379", 10),
          password: process.env.REDIS_PASSWORD || void 0,
          db: parseInt(process.env.REDIS_DB || "0", 10),
          ...commonOpts
        });
      }
      this.client.on("ready", () => {
        this.connected = true;
        this.lastError = null;
        this.retryAttempt = 0;
        this.lastConnectedAt = Date.now();
        console.log("[DIMONEX Redis] Terhubung & siap (cache + rate-limit + idempotency aktif).");
        if (this.pubsubHandlers.size > 0) {
          this.ensureSubscriber();
        }
      });
      this.client.on("reconnecting", () => {
        this.reconnectCount += 1;
      });
      this.client.on("close", () => {
        if (this.connected) {
          this.lastDisconnectedAt = Date.now();
        }
        this.connected = false;
      });
      this.client.on("end", () => {
        if (this.connected) {
          this.lastDisconnectedAt = Date.now();
        }
        this.connected = false;
      });
      this.client.on("error", (err) => {
        if (this.connected) {
          this.lastDisconnectedAt = Date.now();
        }
        this.connected = false;
        const msg = err?.message || "Redis connection unavailable";
        const now = Date.now();
        if (this.lastError !== msg || now - this.lastErrorLoggedAt >= 3e4) {
          this.lastError = msg;
          this.lastErrorLoggedAt = now;
          console.warn("[DIMONEX Redis] Koneksi terganggu:", msg);
        } else {
          this.lastError = msg;
        }
      });
    } catch (err) {
      this.connected = false;
      this.lastError = err?.message || "Redis init error";
      this.client = null;
    }
  }
  startMemoryCleanup() {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [k, entry] of this.memCache.entries()) {
        if (entry.expiresAt <= now) this.memCache.delete(k);
      }
      for (const [k, entry] of this.memRateLimits.entries()) {
        if (entry.resetAt <= now) this.memRateLimits.delete(k);
      }
      for (const [k, exp] of this.memIdempLocks.entries()) {
        if (exp <= now) this.memIdempLocks.delete(k);
      }
      if (this.memCache.size > 5e3) {
        this.memCache.clear();
      }
    }, 3e4);
    this.cleanupTimer.unref?.();
  }
  isConfigured() {
    return this.enabled;
  }
  isConnected() {
    return this.connected && Boolean(this.client);
  }
  isSubscriberConnected() {
    return this.subscriberConnected && Boolean(this.subscriber);
  }
  getHealthSummary(includeDetails = false) {
    const mode = this.isConnected() ? "redis" : this.enabled ? "redis-reconnecting-degraded" : "memory-standalone";
    const base = {
      mode,
      configured: this.enabled,
      connected: this.isConnected(),
      subscriberConnected: this.isSubscriberConnected(),
      latencyMs: this.lastPingLatencyMs
    };
    if (!includeDetails) {
      return base;
    }
    return {
      ...base,
      reconnectCount: this.reconnectCount,
      subscriberReconnectCount: this.subscriberReconnectCount,
      retryAttempt: this.retryAttempt,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      lastPingAt: this.lastPingAt,
      lastError: this.lastError,
      lastSubscriberError: this.lastSubscriberError,
      pubsubChannelsCount: this.pubsubHandlers.size,
      memCacheEntries: this.memCache.size
    };
  }
  async pingHealth(timeoutMs = 1500) {
    if (!this.enabled) {
      return {
        configured: false,
        ok: true,
        mode: "memory-standalone",
        latencyMs: null,
        subscriberConnected: false
      };
    }
    if (!this.client || !this.connected) {
      return {
        configured: true,
        ok: false,
        mode: "redis-reconnecting-degraded",
        latencyMs: null,
        subscriberConnected: this.subscriberConnected,
        error: this.lastError || "Redis client not ready"
      };
    }
    const startNs = performance2.now();
    let timer = null;
    try {
      const pong = await Promise.race([
        this.client.ping(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Redis PING timeout after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        })
      ]);
      const latencyMs = Number((performance2.now() - startNs).toFixed(2));
      this.lastPingLatencyMs = latencyMs;
      this.lastPingAt = Date.now();
      return {
        configured: true,
        ok: pong === "PONG",
        mode: "redis",
        latencyMs,
        subscriberConnected: this.subscriberConnected
      };
    } catch (err) {
      const latencyMs = Number((performance2.now() - startNs).toFixed(2));
      return {
        configured: true,
        ok: false,
        mode: "redis-ping-failed",
        latencyMs,
        subscriberConnected: this.subscriberConnected,
        error: err?.message || "Redis PING error"
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async cacheGetJson(key) {
    const now = Date.now();
    if (this.client && this.connected) {
      try {
        const raw = await this.client.get(key);
        if (!raw) return null;
        return JSON.parse(raw);
      } catch {
      }
    }
    const local = this.memCache.get(key);
    if (!local) return null;
    if (local.expiresAt <= now) {
      this.memCache.delete(key);
      return null;
    }
    try {
      return JSON.parse(local.value);
    } catch {
      return null;
    }
  }
  /**
   * Single-flight read-through JSON cache helper preventing cache-stampede under concurrent misses.
   */
  async cacheGetOrLoadJson(key, ttlMs, loader) {
    const cached = await this.cacheGetJson(key);
    if (cached !== null) {
      return cached;
    }
    const existingFlight = this.inFlightCacheLoads.get(key);
    if (existingFlight) {
      return existingFlight;
    }
    const loadPromise = (async () => {
      const value = await loader();
      await this.cacheSetJson(key, value, ttlMs);
      return value;
    })().finally(() => {
      if (this.inFlightCacheLoads.get(key) === loadPromise) {
        this.inFlightCacheLoads.delete(key);
      }
    });
    this.inFlightCacheLoads.set(key, loadPromise);
    return loadPromise;
  }
  async cacheSetJson(key, value, ttlMs) {
    const safeTtl = Math.max(100, Math.round(ttlMs));
    let serialized = "";
    try {
      serialized = JSON.stringify(value);
    } catch {
      return;
    }
    this.memCache.set(key, {
      value: serialized,
      expiresAt: Date.now() + Math.min(safeTtl, 5e3)
    });
    if (this.client && this.connected) {
      try {
        await this.client.set(key, serialized, "PX", safeTtl);
      } catch {
      }
    }
  }
  async cacheDel(key) {
    this.memCache.delete(key);
    if (this.client && this.connected) {
      try {
        await this.client.del(key);
      } catch {
      }
    }
  }
  /**
   * Atomic sliding/fixed window rate limiter backed by Redis Lua or local fallback.
   */
  async checkRateLimit(key, limit, windowMs) {
    const now = Date.now();
    const safeWindow = Math.max(1e3, windowMs);
    if (this.client && this.connected) {
      try {
        const lua = `
          local current = redis.call("INCR", KEYS[1])
          if current == 1 then
            redis.call("PEXPIRE", KEYS[1], ARGV[1])
            return {current, tonumber(ARGV[1])}
          end
          local ttl = redis.call("PTTL", KEYS[1])
          if ttl < 0 then
            redis.call("PEXPIRE", KEYS[1], ARGV[1])
            ttl = tonumber(ARGV[1])
          end
          return {current, ttl}
        `;
        const res = await this.client.eval(lua, 1, `rl:${key}`, String(safeWindow));
        const count = Number(res?.[0] || 1);
        const ttl = Number(res?.[1] || safeWindow);
        return {
          allowed: count <= limit,
          remaining: Math.max(0, limit - count),
          resetMs: Math.max(0, ttl)
        };
      } catch {
      }
    }
    const existing = this.memRateLimits.get(key);
    if (!existing || existing.resetAt <= now) {
      this.memRateLimits.set(key, { count: 1, resetAt: now + safeWindow });
      return { allowed: true, remaining: Math.max(0, limit - 1), resetMs: safeWindow };
    }
    existing.count += 1;
    return {
      allowed: existing.count <= limit,
      remaining: Math.max(0, limit - existing.count),
      resetMs: Math.max(0, existing.resetAt - now)
    };
  }
  /**
   * Distributed NX idempotency lock to guarantee duplicate financial submissions cannot double-execute.
   *
   * FAIL-CLOSED SAFETY:
   * - When Redis IS configured (`this.enabled === true`) and `failClosedWhenConfigured` is true (default),
   *   refuse to fall back to single-node memory if Redis is unreachable or command fails -> throws RedisUnavailableError (HTTP 503).
   * - When Redis is NOT configured (`this.enabled === false`, standalone dev/sandbox), safely uses in-memory locks.
   */
  async acquireIdempotencyLock(key, ttlMs = 15e3, opts) {
    const safeTtl = Math.max(1e3, ttlMs);
    const failClosed = opts?.failClosedWhenConfigured !== false;
    if (this.enabled) {
      if (!this.client || !this.connected) {
        if (failClosed) {
          throw new RedisUnavailableError(
            `Redis idempotency lock unavailable (${this.lastError || "disconnected"})`
          );
        }
      } else {
        try {
          const res = await this.client.set(`idemp:${key}`, "1", "PX", safeTtl, "NX");
          return res === "OK";
        } catch (err) {
          if (failClosed) {
            throw new RedisUnavailableError(
              `Redis idempotency lock error (${err?.message || "command failed"})`
            );
          }
        }
      }
    }
    const now = Date.now();
    const existingExp = this.memIdempLocks.get(key);
    if (existingExp && existingExp > now) {
      return false;
    }
    this.memIdempLocks.set(key, now + safeTtl);
    return true;
  }
  async setFlagWithTtl(key, value, ttlMs) {
    const safeTtl = Math.max(1e3, Math.round(ttlMs));
    this.memCache.set(key, { value, expiresAt: Date.now() + safeTtl });
    if (this.client && this.connected) {
      try {
        await this.client.set(key, value, "PX", safeTtl);
      } catch {
      }
    }
  }
  async hasKey(key) {
    const now = Date.now();
    const local = this.memCache.get(key);
    if (local) {
      if (local.expiresAt > now) return true;
      this.memCache.delete(key);
    }
    if (this.client && this.connected) {
      try {
        const exists = await this.client.exists(key);
        return exists === 1;
      } catch {
      }
    }
    return false;
  }
  ensureSubscriber() {
    if (!this.client || !this.enabled || !this.connected) return null;
    if (this.subscriber) return this.subscriber;
    try {
      this.subscriber = this.client.duplicate();
      this.subscriber.on("error", (err) => {
        this.subscriberConnected = false;
        const msg = err?.message || "Redis PubSub unavailable";
        const now = Date.now();
        if (this.lastSubscriberError !== msg || now - this.lastSubErrorLoggedAt >= 3e4) {
          this.lastSubscriberError = msg;
          this.lastSubErrorLoggedAt = now;
          console.warn("[DIMONEX Redis PubSub] Gangguan subscriber:", msg);
        } else {
          this.lastSubscriberError = msg;
        }
      });
      this.subscriber.on("close", () => {
        this.subscriberConnected = false;
      });
      this.subscriber.on("end", () => {
        this.subscriberConnected = false;
      });
      this.subscriber.on("reconnecting", () => {
        this.subscriberReconnectCount += 1;
      });
      this.subscriber.on("message", (channel, message) => {
        const handlers = this.pubsubHandlers.get(channel);
        if (!handlers) return;
        for (const fn of handlers) {
          try {
            fn(message);
          } catch {
          }
        }
      });
      this.subscriber.on("ready", () => {
        this.subscriberConnected = true;
        this.lastSubscriberError = null;
        if (!this.subscriber) return;
        for (const ch of this.pubsubHandlers.keys()) {
          this.subscriber.subscribe(ch).catch(() => {
          });
        }
      });
    } catch {
      this.subscriberConnected = false;
      this.subscriber = null;
    }
    return this.subscriber;
  }
  async publish(channel, payload) {
    const hasLocal = (this.pubsubHandlers.get(channel)?.size || 0) > 0;
    const shouldPublishRedis = Boolean(this.client && this.connected);
    if (!hasLocal && !shouldPublishRedis) return;
    const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
    const localHandlers = this.pubsubHandlers.get(channel);
    if (localHandlers && (!this.client || !this.connected)) {
      for (const fn of localHandlers) {
        try {
          fn(serialized);
        } catch {
        }
      }
    }
    if (this.client && this.connected) {
      try {
        await this.client.publish(channel, serialized);
      } catch {
      }
    }
  }
  subscribe(channel, handler) {
    let set = this.pubsubHandlers.get(channel);
    const isNewChannel = !set;
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.pubsubHandlers.set(channel, set);
    }
    set.add(handler);
    const sub = this.ensureSubscriber();
    if (sub && isNewChannel && sub.status === "ready") {
      sub.subscribe(channel).catch(() => {
      });
    }
    return () => {
      const current = this.pubsubHandlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.pubsubHandlers.delete(channel);
        if (this.subscriber && this.subscriber.status === "ready") {
          this.subscriber.unsubscribe(channel).catch(() => {
          });
        }
      }
    };
  }
  async shutdown() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.inFlightCacheLoads.clear();
    if (this.subscriber) {
      try {
        await this.subscriber.quit();
      } catch {
        try {
          this.subscriber.disconnect();
        } catch {
        }
      }
      this.subscriber = null;
      this.subscriberConnected = false;
    }
    this.pubsubHandlers.clear();
    if (this.client) {
      try {
        await this.client.quit();
      } catch {
        try {
          this.client.disconnect();
        } catch {
        }
      }
      this.client = null;
      this.connected = false;
    }
  }
};
var redisClient = new RedisCacheManager();

// server/auth/tokenVerifier.ts
var SESSION_COOKIE_NAME = "dimonex_session";
var SESSION_SECRET = (() => {
  const configured = (process.env.SESSION_SECRET || "").trim();
  if (configured.length >= 32) return configured;
  if (process.env.NODE_ENV === "production") {
    console.warn(
      "[DIMONEX Auth] WARNING: SESSION_SECRET is unset or <32 chars; generating ephemeral runtime key (tokens will not survive restarts)."
    );
  }
  return configured || crypto2.randomBytes(32).toString("hex");
})();
function getSessionSigningKey() {
  return SESSION_SECRET;
}
var localRevokedTokens = /* @__PURE__ */ new Map();
function hashTokenForRevocation(token) {
  return crypto2.createHash("sha256").update(token).digest("hex");
}
function isTokenRevokedSync(token) {
  if (!token || typeof token !== "string") return false;
  const hash = hashTokenForRevocation(token);
  const exp = localRevokedTokens.get(hash);
  if (!exp) return false;
  if (exp <= Date.now()) {
    localRevokedTokens.delete(hash);
    return false;
  }
  return true;
}
async function isTokenRevokedDistributed(token) {
  if (isTokenRevokedSync(token)) return true;
  const hash = hashTokenForRevocation(token);
  return redisClient.hasKey(`revoked:token:${hash}`);
}
function verifyStatelessToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  if (isTokenRevokedSync(token)) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadEncoded, signature] = parts;
  try {
    const expectedSig = crypto2.createHmac("sha256", SESSION_SECRET).update(payloadEncoded).digest("base64url");
    if (signature.length !== expectedSig.length) return null;
    if (!crypto2.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) return null;
    const payload = JSON.parse(Buffer.from(payloadEncoded, "base64url").toString("utf-8"));
    if (!payload || typeof payload.exp !== "number" || payload.exp <= Date.now() || !payload.userId) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
async function authenticateStatelessTokenAsync(token) {
  const payload = verifyStatelessToken(token);
  if (!payload) return null;
  if (await isTokenRevokedDistributed(token)) return null;
  return {
    id: payload.userId,
    email: payload.email,
    role: payload.role,
    status: "active"
  };
}
function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  const pairs = cookieHeader.split(";");
  for (const part of pairs) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}
function extractTokenFromRequest(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && bearer !== "null" && bearer !== "undefined") return bearer;
  }
  const cookies = parseCookies(typeof req.headers?.cookie === "string" ? req.headers.cookie : void 0);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  return cookieToken ? cookieToken.trim() : null;
}

// server/db/mmReadPg.ts
import { Pool } from "pg";
var MmReadPgClient = class {
  constructor() {
    this.pool = null;
    this.enabled = false;
    this.initPool();
  }
  initPool() {
    const host = (process.env.POSTGRES_HOST || "").trim();
    const databaseUrl = (process.env.DATABASE_URL || "").trim();
    if (!host && !databaseUrl) {
      this.enabled = false;
      return;
    }
    this.enabled = true;
    const baseOpts = {
      max: Math.max(2, parseInt(process.env.MM_POSTGRES_POOL_MAX || "10", 10) || 10),
      idleTimeoutMillis: 6e4,
      connectionTimeoutMillis: 1e4,
      statement_timeout: 15e3,
      query_timeout: 15e3,
      keepAlive: true,
      allowExitOnIdle: true,
      ssl: process.env.POSTGRES_SSL === "true" ? { rejectUnauthorized: false } : false
    };
    try {
      this.pool = host ? new Pool({
        host,
        port: parseInt(process.env.POSTGRES_PORT || "5432", 10) || 5432,
        database: process.env.POSTGRES_DB || "dimonex",
        user: process.env.POSTGRES_USER || "dimonex",
        password: process.env.POSTGRES_PASSWORD || "",
        ...baseOpts
      }) : new Pool({
        connectionString: databaseUrl,
        ...baseOpts
      });
      this.pool.on("error", (err) => {
        console.warn("[DIMONEX MM PG] Read pool error:", err.message);
      });
    } catch {
      this.pool = null;
      this.enabled = false;
    }
  }
  isConfigured() {
    return this.enabled && Boolean(this.pool);
  }
  async pingHealth(timeoutMs = 1500) {
    if (!this.enabled || !this.pool) {
      return {
        configured: false,
        ok: true,
        mode: "core-bridge-fallback",
        latencyMs: null
      };
    }
    const startNs = performance.now();
    let timer = null;
    try {
      await Promise.race([
        this.pool.query("SELECT 1"),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MM PG SELECT 1 timeout after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        })
      ]);
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      return { configured: true, ok: true, mode: "postgresql-read-pool", latencyMs };
    } catch (err) {
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      return {
        configured: true,
        ok: false,
        mode: "postgresql-read-degraded",
        latencyMs,
        error: err?.message || "MM PG ping failed"
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async queryOrdersByIdsOrBotPrefix(orderIds, limit = 200) {
    if (!this.pool) return null;
    try {
      const safeLimit = Math.min(1e3, Math.max(1, limit));
      const res = orderIds.length > 0 ? await this.pool.query(
        `SELECT id, user_id AS "userId", pair_id AS "pairId", side, order_type AS "orderType",
                    time_in_force AS "timeInForce", price, quantity, filled_quantity AS "filledQuantity",
                    status, locked_amount AS "lockedAmount", locked_currency AS "lockedCurrency",
                    client_order_id AS "clientOrderId", created_at AS "createdAt", updated_at AS "updatedAt"
             FROM orders
             WHERE id = ANY($1::text[]) OR client_order_id LIKE 'bot-%'
             ORDER BY created_at DESC
             LIMIT $2`,
        [orderIds.slice(0, 5e3), safeLimit]
      ) : await this.pool.query(
        `SELECT id, user_id AS "userId", pair_id AS "pairId", side, order_type AS "orderType",
                    time_in_force AS "timeInForce", price, quantity, filled_quantity AS "filledQuantity",
                    status, locked_amount AS "lockedAmount", locked_currency AS "lockedCurrency",
                    client_order_id AS "clientOrderId", created_at AS "createdAt", updated_at AS "updatedAt"
             FROM orders
             WHERE client_order_id LIKE 'bot-%'
             ORDER BY created_at DESC
             LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map((r) => ({
        ...r,
        createdAt: Number(r.createdAt),
        updatedAt: Number(r.updatedAt)
      }));
    } catch {
      return null;
    }
  }
  async queryTradesByOrderIds(orderIds, pairId, limit = 100) {
    if (!this.pool || orderIds.length === 0) return null;
    try {
      const safeLimit = Math.min(1e3, Math.max(1, limit));
      const idsSlice = orderIds.slice(0, 5e3);
      const res = pairId ? await this.pool.query(
        `SELECT id, pair_id AS "pairId", maker_order_id AS "makerOrderId", taker_order_id AS "takerOrderId",
                    maker_user_id AS "makerUserId", taker_user_id AS "takerUserId", price, quantity,
                    quote_volume AS "quoteVolume", maker_fee AS "makerFee", taker_fee AS "takerFee",
                    taker_side AS "takerSide", created_at AS "createdAt"
             FROM trades
             WHERE pair_id = $2 AND (maker_order_id = ANY($1::text[]) OR taker_order_id = ANY($1::text[]))
             ORDER BY created_at DESC
             LIMIT $3`,
        [idsSlice, pairId, safeLimit]
      ) : await this.pool.query(
        `SELECT id, pair_id AS "pairId", maker_order_id AS "makerOrderId", taker_order_id AS "takerOrderId",
                    maker_user_id AS "makerUserId", taker_user_id AS "takerUserId", price, quantity,
                    quote_volume AS "quoteVolume", maker_fee AS "makerFee", taker_fee AS "takerFee",
                    taker_side AS "takerSide", created_at AS "createdAt"
             FROM trades
             WHERE maker_order_id = ANY($1::text[]) OR taker_order_id = ANY($1::text[])
             ORDER BY created_at DESC
             LIMIT $2`,
        [idsSlice, safeLimit]
      );
      return res.rows.map((r) => ({ ...r, createdAt: Number(r.createdAt) }));
    } catch {
      return null;
    }
  }
  async queryUserLedgerAccounts(userId) {
    if (!this.pool) return null;
    try {
      const res = await this.pool.query(
        `SELECT id, user_id AS "userId", currency, balance_available AS "balanceAvailable",
                balance_locked AS "balanceLocked", version, updated_at AS "updatedAt"
         FROM ledger_accounts
         WHERE user_id = $1`,
        [userId]
      );
      return res.rows.map((r) => ({
        ...r,
        version: Number(r.version),
        updatedAt: Number(r.updatedAt)
      }));
    } catch {
      return null;
    }
  }
  async shutdown() {
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {
      }
      this.pool = null;
    }
  }
};
var mmReadPg = new MmReadPgClient();

// server/services/MmCoreClient.ts
import crypto3 from "node:crypto";
function getInternalCoreBaseUrl() {
  const configured = (process.env.CORE_INTERNAL_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "");
  const corePort = process.env.CORE_PORT || process.env.PORT || "3000";
  return `http://127.0.0.1:${corePort}`;
}
function getInternalSecret() {
  const configured = (process.env.INTERNAL_CORE_SECRET || "").trim();
  if (configured.length >= 24) return configured;
  return crypto3.createHash("sha256").update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest("hex");
}
function signRequest(method, fullPathWithQuery, rawBody, timestamp, actorUserId) {
  const payload = `${method.toUpperCase()}:${fullPathWithQuery}:${timestamp}:${actorUserId}:${rawBody}`;
  return crypto3.createHmac("sha256", getInternalSecret()).update(payload).digest("hex");
}
async function forwardToCoreBridge(method, mmSubPathWithQuery, body, actorUserId, mountPrefix = "/mm") {
  const normalizedSub = mmSubPathWithQuery.startsWith("/") ? mmSubPathWithQuery : `/${mmSubPathWithQuery}`;
  const fullPath = `/internal/core${mountPrefix === "/auth" ? "/mm/auth" : mountPrefix}${normalizedSub}`;
  const url = `${getInternalCoreBaseUrl()}${fullPath}`;
  const timestamp = String(Date.now());
  const hasBody = method.toUpperCase() !== "GET" && method.toUpperCase() !== "HEAD" && body !== void 0;
  const rawBody = hasBody ? JSON.stringify(body) : "";
  const signature = signRequest(method, fullPath, rawBody, timestamp, actorUserId || "system");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15e3);
  timer.unref?.();
  try {
    const res = await fetch(url, {
      method: method.toUpperCase(),
      headers: {
        ...hasBody ? { "Content-Type": "application/json" } : {},
        "X-Internal-Timestamp": timestamp,
        "X-Internal-Actor-Id": actorUserId || "system",
        "X-Internal-Signature": signature
      },
      body: hasBody ? rawBody : void 0,
      signal: controller.signal
    });
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const json = await res.json();
      return { ok: res.ok, status: res.status, data: json, contentType };
    }
    const text = await res.text();
    return { ok: res.ok, status: res.status, data: text, contentType, rawText: text };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      data: { error: `DIMONEX Core bridge unavailable: ${err?.message || "connection failed"}` }
    };
  } finally {
    clearTimeout(timer);
  }
}

// server/services/mmReadModelKeys.ts
var MM_REDIS_KEYS = {
  telemetry: (windowSec, pairId) => `mm:rm:telemetry:${windowSec}:${pairId}`,
  bots: "mm:rm:bots:all",
  risk: "mm:rm:risk",
  thresholds: "mm:rm:thresholds",
  externalFeeds: "mm:rm:external_feeds",
  fx: "mm:rm:fx",
  pairs: "mm:rm:pairs"
};
var MM_PUBSUB_CHANNELS = {
  telemetry: "dimonex:mm:telemetry",
  botUpdate: "dimonex:mm:bot_update",
  botLog: "dimonex:mm:bot_log",
  risk: "dimonex:mm:risk",
  threshold: "dimonex:mm:threshold",
  fx: "dimonex:mm:fx"
};

// server/routes/mmV1.ts
var mmV1Router = Router();
function isSuperRole(user) {
  const role = String(user?.role || "").toUpperCase();
  return role === "ADMIN" || role === "SUPERADMIN";
}
function isMmOrAdminRole(user) {
  const role = String(user?.role || "").toUpperCase();
  return role === "MM" || role === "ADMIN" || role === "SUPERADMIN";
}
function canAccessBot(user, bot) {
  return isSuperRole(user) || bot?.ownerUserId === user?.id;
}
async function authenticateMmRequest(req, res, next) {
  const token = extractTokenFromRequest(req);
  if (token) {
    const principal = await authenticateStatelessTokenAsync(token);
    if (!principal) {
      return res.status(401).json({ error: "Sesi tidak valid atau kedaluwarsa" });
    }
    if (!isMmOrAdminRole(principal)) {
      return res.status(403).json({ error: "Akses ditolak: Memerlukan hak akses Market Maker (MM) atau Administrator (ADMIN)" });
    }
    req.user = principal;
    req.token = token;
    return next();
  }
  const apiKey = req.headers["x-dimonex-apikey"];
  const signature = req.headers["x-dimonex-signature"];
  const timestamp = req.headers["x-dimonex-timestamp"];
  if (apiKey && signature && timestamp) {
    const rawBody = typeof req.rawBody === "string" ? req.rawBody : req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : "";
    const check = await forwardToCoreBridge(
      "POST",
      "/verify-hmac",
      {
        apiKey,
        signature,
        timestamp,
        nonce: req.headers["x-dimonex-nonce"],
        method: req.method,
        originalUrl: req.originalUrl,
        rawBody,
        clientIp: req.ip || req.socket.remoteAddress || ""
      },
      "system",
      "/auth"
    );
    if (!check.ok || !check.data?.valid || !check.data.user) {
      return res.status(check.status || 401).json({ error: check.data?.error || "HMAC verification failed" });
    }
    if (!isMmOrAdminRole(check.data.user)) {
      return res.status(403).json({ error: "Akses ditolak: Memerlukan hak akses MM atau ADMIN" });
    }
    req.user = check.data.user;
    return next();
  }
  return res.status(401).json({ error: "Otorisasi diperlukan: Token tidak ditemukan" });
}
function requireAdminOnly(req, res, next) {
  const user = req.user;
  if (!isSuperRole(user)) {
    return res.status(403).json({ error: "Akses ditolak: Memerlukan hak akses administrator (ADMIN)" });
  }
  next();
}
async function getBotsFromReadModel(user) {
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.bots);
  if (cached?.bots && Array.isArray(cached.bots)) {
    return isSuperRole(user) ? cached.bots : cached.bots.filter((b) => b.ownerUserId === user.id);
  }
  return null;
}
function forwardSubPath(req, targetPath) {
  const base = targetPath || req.url;
  return base.startsWith("/") ? base : `/${base}`;
}
async function proxyToCore(req, res, targetSubPath) {
  const user = req.user;
  const subPath = forwardSubPath(req, targetSubPath);
  const result = await forwardToCoreBridge(
    req.method,
    subPath,
    req.method === "GET" || req.method === "HEAD" ? void 0 : req.body,
    user?.id || "system",
    "/mm"
  );
  if (result.contentType && !result.contentType.includes("application/json") && result.rawText !== void 0) {
    res.status(result.status);
    res.setHeader("Content-Type", result.contentType);
    return res.send(result.rawText);
  }
  return res.status(result.status).json(result.data);
}
mmV1Router.get("/overview", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  const risk = await redisClient.cacheGetJson(MM_REDIS_KEYS.risk);
  if (bots && risk) {
    let activeBots = 0;
    let ordersSubmitted = 0;
    let ordersFilled = 0;
    let executedVolumeUnits = 0n;
    let totalTrades = 0;
    for (const b of bots) {
      if (b.status === "RUNNING") activeBots++;
      ordersSubmitted += Number(b.stats?.ordersSubmitted || 0);
      ordersFilled += Number(b.stats?.ordersFilled || 0);
      totalTrades += Number(b.stats?.totalTrades || 0);
      try {
        executedVolumeUnits += BigInt(b.stats?.executedVolume || "0");
      } catch {
      }
    }
    const balances = await mmReadPg.queryUserLedgerAccounts(user.id) || [];
    const telemetry = await redisClient.cacheGetJson(MM_REDIS_KEYS.telemetry(60, "ALL"));
    if (balances.length > 0 || !mmReadPg.isConfigured()) {
      const cachedOverview = await redisClient.cacheGetJson(`mm:rm:overview:${user.id}`);
      if (cachedOverview) {
        return res.json(cachedOverview);
      }
    }
    const fallback = await forwardToCoreBridge("GET", "/overview", void 0, user.id, "/mm");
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
      bot24hVolumeQuoteUnits: "0",
      bot24hVolumeFormattedIdr: "Rp 0",
      bot24hTradesCount: totalTrades,
      totalTrades,
      killSwitchActive: Boolean(risk.isKillSwitchActive),
      riskControls: risk,
      balances,
      telemetrySummary: telemetry?.summary || null
    });
  }
  return proxyToCore(req, res, "/overview");
});
async function handleListBots(req, res) {
  const user = req.user;
  const cached = await getBotsFromReadModel(user);
  if (cached) {
    const { environment, botType, status, pairId } = req.query;
    let list = cached;
    if (environment) list = list.filter((b) => b.environment === environment);
    if (botType) list = list.filter((b) => b.botType === botType);
    if (status) list = list.filter((b) => b.status === status);
    if (pairId) list = list.filter((b) => b.pairId === pairId);
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json(list);
  }
  return proxyToCore(req, res, `/instances${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`);
}
mmV1Router.get("/bots", authenticateMmRequest, handleListBots);
mmV1Router.get("/instances", authenticateMmRequest, handleListBots);
mmV1Router.get("/bots/:id", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.bots);
  const found = cached?.bots?.find((b) => b.id === req.params.id);
  if (found) {
    if (!canAccessBot(user, found)) {
      return res.status(403).json({ error: "Akses ditolak: Bot ini bukan milik Anda." });
    }
    return res.json(found);
  }
  const coreRes = await forwardToCoreBridge("GET", "/instances", void 0, user.id, "/mm");
  if (!coreRes.ok) return res.status(coreRes.status).json(coreRes.data);
  const bot = Array.isArray(coreRes.data) ? coreRes.data.find((b) => b.id === req.params.id) : null;
  if (!bot) return res.status(404).json({ error: "Bot tidak ditemukan" });
  return res.json(bot);
});
mmV1Router.get("/bots/:id/orders", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || "200"), 10) || 200));
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b) => b.id === req.params.id);
  if (bots && !bot) {
    return res.status(404).json({ error: "Bot tidak ditemukan atau akses ditolak." });
  }
  if (bot && mmReadPg.isConfigured()) {
    const orderIds = Array.isArray(bot.deployedOrderIds) ? bot.deployedOrderIds : [];
    if (orderIds.length > 0) {
      const pgOrders = await mmReadPg.queryOrdersByIdsOrBotPrefix(orderIds, limit);
      if (pgOrders) {
        const orderSet = new Set(orderIds);
        const filtered = pgOrders.filter((o) => orderSet.has(o.id) || o.clientOrderId?.includes(bot.id));
        if (filtered.length > 0) return res.json(filtered.slice(0, limit));
      }
    }
  }
  const coreRes = await forwardToCoreBridge("GET", "/orders", void 0, user.id, "/mm");
  if (!coreRes.ok) return res.status(coreRes.status).json(coreRes.data);
  const deployed = new Set(Array.isArray(bot?.deployedOrderIds) ? bot.deployedOrderIds : []);
  const orders = Array.isArray(coreRes.data) ? (deployed.size > 0 ? coreRes.data.filter((o) => deployed.has(o.id) || o.clientOrderId?.includes(req.params.id)) : coreRes.data).slice(0, limit) : [];
  return res.json(orders);
});
mmV1Router.get("/bots/:id/trades", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || "100"), 10) || 100));
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b) => b.id === req.params.id);
  if (bots && !bot) {
    return res.status(404).json({ error: "Bot tidak ditemukan atau akses ditolak." });
  }
  if (bot && mmReadPg.isConfigured()) {
    const orderIds = Array.isArray(bot.deployedOrderIds) ? bot.deployedOrderIds : [];
    if (orderIds.length > 0) {
      const pgTrades = await mmReadPg.queryTradesByOrderIds(orderIds, bot.pairId, limit);
      if (pgTrades && pgTrades.length > 0) return res.json(pgTrades);
    }
  }
  const coreRes = await forwardToCoreBridge("GET", "/trades", void 0, user.id, "/mm");
  if (!coreRes.ok) return res.status(coreRes.status).json(coreRes.data);
  const deployed = new Set(Array.isArray(bot?.deployedOrderIds) ? bot.deployedOrderIds : []);
  const trades = Array.isArray(coreRes.data) ? (deployed.size > 0 ? coreRes.data.filter((t) => deployed.has(t.makerOrderId) || deployed.has(t.takerOrderId)) : coreRes.data).slice(0, limit) : [];
  return res.json(trades);
});
mmV1Router.get("/bots/:id/monitoring", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b) => b.id === req.params.id);
  if (bot && bot.botType === "ADVANCED_MM") {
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
        updatedAt: bot.updatedAt
      }
    });
  }
  return proxyToCore(req, res, `/advanced-bot/${encodeURIComponent(req.params.id)}/monitoring`);
});
mmV1Router.get(
  "/advanced-bot/:id/monitoring",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res)
);
mmV1Router.get("/bots/:id/analytics", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  const bot = bots?.find((b) => b.id === req.params.id);
  if (bots && !bot) {
    return res.status(404).json({ error: "Bot tidak ditemukan atau akses ditolak." });
  }
  const pairId = bot?.pairId || String(req.query.pairId || "BTC-IDR");
  const tf = String(req.query.timeframe || "15m");
  const [analyticsRes, perfRes] = await Promise.all([
    forwardToCoreBridge("GET", `/analytics/${encodeURIComponent(pairId)}?timeframe=${encodeURIComponent(tf)}`, void 0, user.id, "/mm"),
    forwardToCoreBridge("GET", `/performance/metrics?pairId=${encodeURIComponent(pairId)}&timeframe=24H`, void 0, user.id, "/mm")
  ]);
  return res.json({
    success: true,
    botId: req.params.id,
    pairId,
    timeframe: tf,
    stats: bot?.stats || null,
    marketAnalytics: analyticsRes.ok ? analyticsRes.data : null,
    performance: perfRes.ok ? perfRes.data : null
  });
});
mmV1Router.get("/analytics", authenticateMmRequest, (req, res) => {
  const pairId = String(req.query.pairId || "BTC-IDR");
  const tf = String(req.query.timeframe || "15m");
  return proxyToCore(req, res, `/analytics/${encodeURIComponent(pairId)}?timeframe=${encodeURIComponent(tf)}`);
});
mmV1Router.get("/analytics/:pairId", (req, res) => proxyToCore(req, res));
async function handleGetTelemetry(req, res) {
  const user = req.user;
  const windowSec = Math.min(180, Math.max(15, Number(req.query.windowSec) || 60));
  const pairId = req.query.pairId || "ALL";
  const cacheKey = MM_REDIS_KEYS.telemetry(windowSec, pairId);
  const cached = await redisClient.cacheGetJson(cacheKey);
  if (cached && cached.summary) {
    return res.json({ success: true, ...cached });
  }
  const coreRes = await forwardToCoreBridge(
    "GET",
    `/engine/telemetry?windowSec=${windowSec}&pairId=${encodeURIComponent(pairId)}`,
    void 0,
    user.id,
    "/mm"
  );
  if (coreRes.ok && coreRes.data) {
    await redisClient.cacheSetJson(cacheKey, coreRes.data, 1e3);
  }
  return res.status(coreRes.status).json(coreRes.data);
}
mmV1Router.get("/telemetry", authenticateMmRequest, handleGetTelemetry);
mmV1Router.get("/engine/telemetry", authenticateMmRequest, handleGetTelemetry);
async function handleGetPerformance(req, res) {
  const user = req.user;
  const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  const cacheKey = `mm:rm:perf:${user.id}:${qs}`;
  const cached = await redisClient.cacheGetJson(cacheKey);
  if (cached) return res.json(cached);
  const coreRes = await forwardToCoreBridge("GET", `/performance/metrics${qs}`, void 0, user.id, "/mm");
  if (coreRes.ok) {
    await redisClient.cacheSetJson(cacheKey, coreRes.data, 2e3);
  }
  return res.status(coreRes.status).json(coreRes.data);
}
mmV1Router.get("/performance", authenticateMmRequest, handleGetPerformance);
mmV1Router.get("/performance/metrics", authenticateMmRequest, handleGetPerformance);
async function handleGetActivity(req, res) {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  if (bots) {
    const combined = [];
    for (const bot of bots) {
      for (const log of bot.logs || []) {
        combined.push({
          timestamp: log.timestamp,
          botId: bot.id,
          botName: bot.name,
          botType: bot.botType,
          message: log.message,
          type: log.type
        });
      }
    }
    combined.sort((a, b) => b.timestamp - a.timestamp);
    return res.json(combined.slice(0, 300));
  }
  return proxyToCore(req, res, "/activity-all");
}
mmV1Router.get("/activity", authenticateMmRequest, handleGetActivity);
mmV1Router.get("/activity-all", authenticateMmRequest, handleGetActivity);
mmV1Router.get("/instance/:id/logs", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  if (bots) {
    const bot = bots.find((b) => b.id === req.params.id);
    if (!bot) return res.json([]);
    return res.json(bot.logs || []);
  }
  return proxyToCore(req, res);
});
mmV1Router.get("/risk-controls", authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.risk);
  if (cached) return res.json(cached);
  return proxyToCore(req, res);
});
mmV1Router.get("/thresholds", authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.thresholds);
  if (cached) {
    const env = req.query.environment;
    const pairId = req.query.pairId;
    const triggers = (cached.triggers || []).filter(
      (t) => (!env || t.environment === env) && (!pairId || t.pairId === pairId)
    );
    const events = (cached.events || []).filter((e) => !env || e.environment === env).slice(0, 80);
    return res.json({ success: true, triggers, events });
  }
  return proxyToCore(req, res);
});
mmV1Router.get("/external-feeds", authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.externalFeeds);
  if (cached?.binance) {
    return res.json({
      success: true,
      binance: cached.binance,
      bybit: cached.bybit,
      cmc: cached.cmc,
      config: cached.config,
      fxRate: cached.fxRate,
      updatedAt: cached.updatedAt
    });
  }
  return proxyToCore(req, res);
});
mmV1Router.get("/external-feeds/whitelist", authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.externalFeeds);
  if (cached?.items) {
    return res.json({
      success: true,
      items: cached.items,
      binanceStatus: cached.binanceStatus,
      bybitStatus: cached.bybitStatus
    });
  }
  return proxyToCore(req, res);
});
mmV1Router.get("/fx-rate", authenticateMmRequest, async (req, res) => {
  return proxyToCore(req, res);
});
mmV1Router.get("/fx-status", authenticateMmRequest, async (req, res) => {
  const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.fx);
  if (cached?.status) {
    return res.json({ success: true, ...cached.status });
  }
  return proxyToCore(req, res);
});
mmV1Router.get("/orders", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  if (bots && mmReadPg.isConfigured()) {
    const orderIds = [];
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
mmV1Router.get("/trades", authenticateMmRequest, async (req, res) => {
  const user = req.user;
  const bots = await getBotsFromReadModel(user);
  if (bots && mmReadPg.isConfigured()) {
    const orderIds = [];
    for (const b of bots) {
      if (Array.isArray(b.deployedOrderIds)) {
        for (const id of b.deployedOrderIds) orderIds.push(id);
      }
    }
    if (orderIds.length > 0) {
      const rows = await mmReadPg.queryTradesByOrderIds(orderIds, void 0, 100);
      if (rows && rows.length > 0) return res.json(rows);
    }
  }
  return proxyToCore(req, res);
});
mmV1Router.get("/snapshot", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/rebalance/status", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/rebalance/history", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/advanced-bot/list", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/csv/export", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/smart-hft/backtest/datasets", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/smart-hft/backtest/history", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.get("/reference-prices", (req, res) => proxyToCore(req, res));
mmV1Router.get("/smart-hft/patterns", (req, res) => proxyToCore(req, res));
mmV1Router.get("/smart-hft/python-script", (req, res) => proxyToCore(req, res));
mmV1Router.post("/bots", authenticateMmRequest, (req, res) => {
  const botType = String(req.body?.botType || "").toUpperCase();
  const routeByType = {
    ORDER_BOT: "/order-bot/create",
    VOLUME_BOT: "/volume-bot/create",
    VOLUME_SPREAD_BOT: "/volume-spread-bot/create",
    PRICE_FOLLOWER: "/price-follower/create",
    DEPTH_LIQUIDITY: "/depth-liquidity/create",
    MOVEMENT_DEPTH_LIQUIDITY: "/movement-depth/create",
    QUANT_HFT_MM: "/quant-hft/create",
    SMART_HFT_LADDER: "/smart-hft/create",
    ADVANCED_MM: "/advanced-bot/create"
  };
  const target = routeByType[botType];
  if (!target) {
    return res.status(400).json({ error: `botType tidak didukung: ${botType || "empty"}` });
  }
  return proxyToCore(req, res, target);
});
mmV1Router.post(
  "/bots/:id/start",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/start`)
);
mmV1Router.post(
  "/bots/:id/pause",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/pause`)
);
mmV1Router.post(
  "/bots/:id/resume",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/resume`)
);
mmV1Router.post(
  "/bots/:id/stop",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/stop`)
);
mmV1Router.post(
  "/bots/:id/update",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/update`)
);
mmV1Router.post(
  "/bots/:id/validate",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/validate`)
);
mmV1Router.post(
  "/bots/:id/refresh-liquidity",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/refresh-liquidity`)
);
mmV1Router.post(
  "/bots/:id/reset-anchor",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/reset-anchor`)
);
mmV1Router.post("/bots/:id/clone", authenticateMmRequest, (req, res) => {
  req.body = { ...req.body || {}, sourceBotId: req.body?.sourceBotId || req.params.id };
  return proxyToCore(req, res, "/instance/clone");
});
mmV1Router.post(
  "/bots/:id/delete",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}/delete`)
);
mmV1Router.delete(
  "/bots/:id",
  authenticateMmRequest,
  (req, res) => proxyToCore(req, res, `/instance/${encodeURIComponent(req.params.id)}`)
);
mmV1Router.post("/order-bot/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/volume-bot/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/volume-spread-bot/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/price-follower/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/depth-liquidity/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/movement-depth/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/quant-hft/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/smart-hft/preview", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/smart-hft/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/smart-hft/backtest/run", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/clone", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/update", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/validate", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/start", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/pause", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/resume", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/stop", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/delete", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.delete("/instance/:id", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/refresh-liquidity", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/instance/:id/reset-anchor", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/advanced-bot/create", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/advanced-bot/:id/update", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/advanced-bot/:id/start", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/advanced-bot/:id/pause", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/advanced-bot/:id/reprice-now", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/advanced-bot/:id/emergency-halt", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/risk-controls/update", authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post("/kill-switch", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/kill-switch/reset", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/csv/import-preview", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/csv/import-confirm", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/external-feeds/reconnect", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/external-feeds/config", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/fx-rate", authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post("/fx-rate/config", authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post("/fx-rate/update", authenticateMmRequest, requireAdminOnly, (req, res) => proxyToCore(req, res));
mmV1Router.post("/fx-rate/sync-cmc", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/fx-rate/sync-live", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/rebalance/config", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/rebalance/execute-now", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/thresholds", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.put("/thresholds/:id", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.delete("/thresholds/:id", authenticateMmRequest, (req, res) => proxyToCore(req, res));
mmV1Router.post("/thresholds/:id/test", authenticateMmRequest, (req, res) => proxyToCore(req, res));

// server/websocket/MmConsoleWs.ts
import { WebSocket } from "ws";
var SOFT_BUFFER_LIMIT_BYTES = 1024 * 1024;
var HARD_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024;
function isMmOrAdminRole2(role) {
  const r = String(role || "").toUpperCase();
  return r === "MM" || r === "ADMIN" || r === "SUPERADMIN";
}
function isSuperRole2(role) {
  const r = String(role || "").toUpperCase();
  return r === "ADMIN" || r === "SUPERADMIN";
}
var MmConsoleWebSocketService = class {
  constructor() {
    this.wss = null;
    this.clients = /* @__PURE__ */ new Set();
    this.heartbeatTimer = null;
    this.unsubscribers = [];
    this.slowClientsDropped = 0;
  }
  getStats() {
    return {
      activeConnections: this.clients.size,
      slowClientsDropped: this.slowClientsDropped
    };
  }
  safeSend(client, payload) {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    const buffered = client.ws.bufferedAmount;
    if (buffered >= HARD_BUFFER_LIMIT_BYTES) {
      this.slowClientsDropped += 1;
      this.clients.delete(client);
      try {
        client.ws.terminate();
      } catch {
      }
      return false;
    }
    if (buffered >= SOFT_BUFFER_LIMIT_BYTES) return false;
    try {
      const msg = typeof payload === "string" ? payload : JSON.stringify(payload);
      client.ws.send(msg);
      return true;
    } catch {
      return false;
    }
  }
  initialize(wss) {
    this.wss = wss;
    wss.on("connection", async (ws, req) => {
      const client = {
        ws,
        channels: /* @__PURE__ */ new Set(),
        isAlive: true
      };
      this.clients.add(client);
      ws.on("pong", () => {
        client.isAlive = true;
      });
      const urlObj = (() => {
        try {
          return new URL(req.url || "/", "http://localhost");
        } catch {
          return null;
        }
      })();
      const queryToken = urlObj?.searchParams.get("token") || void 0;
      const initialToken = queryToken || extractTokenFromRequest(req);
      if (initialToken) {
        const principal = await authenticateStatelessTokenAsync(initialToken);
        if (principal && isMmOrAdminRole2(principal.role)) {
          client.userId = principal.id;
          client.userRole = principal.role.toUpperCase();
          this.safeSend(client, { type: "auth_ok", userId: client.userId, role: client.userRole });
        }
      }
      ws.on("message", async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (!msg || typeof msg !== "object") return;
          if (msg.action === "ping") {
            this.safeSend(client, { type: "pong", ts: Date.now() });
            return;
          }
          if (msg.action === "auth" && typeof msg.token === "string") {
            const clean = msg.token.startsWith("Bearer ") ? msg.token.slice(7).trim() : msg.token.trim();
            const principal = await authenticateStatelessTokenAsync(clean);
            if (!principal || !isMmOrAdminRole2(principal.role)) {
              this.safeSend(client, {
                type: "error",
                code: "UNAUTHORIZED",
                message: "MM or Admin authentication required for /ws/mm/v1"
              });
              return;
            }
            client.userId = principal.id;
            client.userRole = principal.role.toUpperCase();
            this.safeSend(client, { type: "auth_ok", userId: client.userId, role: client.userRole });
            return;
          }
          if (msg.action === "subscribe" && typeof msg.channel === "string") {
            if (typeof msg.token === "string" && !client.userId) {
              const clean = msg.token.startsWith("Bearer ") ? msg.token.slice(7).trim() : msg.token.trim();
              const principal = await authenticateStatelessTokenAsync(clean);
              if (principal && isMmOrAdminRole2(principal.role)) {
                client.userId = principal.id;
                client.userRole = principal.role.toUpperCase();
              }
            }
            if (!client.userId || !isMmOrAdminRole2(client.userRole)) {
              this.safeSend(client, {
                type: "error",
                code: "UNAUTHORIZED",
                channel: msg.channel,
                message: "Authenticate with MM/ADMIN token before subscribing"
              });
              return;
            }
            const channel = msg.channel.trim();
            client.channels.add(channel);
            if (channel === "telemetry" || channel.startsWith("telemetry:")) {
              const snap = await redisClient.cacheGetJson(MM_REDIS_KEYS.telemetry(60, "ALL"));
              if (snap) {
                this.safeSend(client, {
                  type: "telemetry",
                  channel,
                  ts: Date.now(),
                  data: snap
                });
              }
            } else if (channel === "bots") {
              const cached = await redisClient.cacheGetJson(MM_REDIS_KEYS.bots);
              if (cached?.bots) {
                const visible = isSuperRole2(client.userRole) ? cached.bots : cached.bots.filter((b) => b.ownerUserId === client.userId);
                this.safeSend(client, { type: "bots_snapshot", channel, ts: Date.now(), data: visible });
              }
            } else if (channel === "risk") {
              const risk = await redisClient.cacheGetJson(MM_REDIS_KEYS.risk);
              if (risk) {
                this.safeSend(client, { type: "risk_controls", channel, ts: Date.now(), data: risk });
              }
            } else if (channel === "fx") {
              const fx = await redisClient.cacheGetJson(MM_REDIS_KEYS.fx);
              if (fx) {
                this.safeSend(client, { type: "fx_rate", channel, ts: Date.now(), ...fx });
              }
            }
          } else if (msg.action === "unsubscribe" && typeof msg.channel === "string") {
            client.channels.delete(msg.channel);
          }
        } catch {
        }
      });
      ws.on("close", () => this.clients.delete(client));
      ws.on("error", () => this.clients.delete(client));
    });
    this.unsubscribers.push(
      redisClient.subscribe(MM_PUBSUB_CHANNELS.telemetry, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole2(c.userRole)) continue;
          if (c.channels.has("telemetry") || c.channels.has("telemetry:ALL")) {
            this.safeSend(c, raw);
          }
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.botUpdate, (raw) => {
        if (this.clients.size === 0) return;
        try {
          const parsed = JSON.parse(raw);
          const ownerId = parsed?.bot?.ownerUserId;
          for (const c of this.clients) {
            if (!c.userId || !isMmOrAdminRole2(c.userRole)) continue;
            if (!c.channels.has("bots") && !c.channels.has(`bot:${parsed?.bot?.id}`)) continue;
            if (isSuperRole2(c.userRole) || ownerId === c.userId) {
              this.safeSend(c, raw);
            }
          }
        } catch {
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.botLog, (raw) => {
        if (this.clients.size === 0) return;
        try {
          const parsed = JSON.parse(raw);
          for (const c of this.clients) {
            if (!c.userId || !isMmOrAdminRole2(c.userRole)) continue;
            if (c.channels.has("logs") || c.channels.has(`bot:${parsed?.botId}`)) {
              this.safeSend(c, raw);
            }
          }
        } catch {
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.risk, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole2(c.userRole)) continue;
          if (c.channels.has("risk")) this.safeSend(c, raw);
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.threshold, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole2(c.userRole)) continue;
          if (c.channels.has("thresholds")) this.safeSend(c, raw);
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.fx, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole2(c.userRole)) continue;
          if (c.channels.has("fx")) this.safeSend(c, raw);
        }
      })
    );
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          this.clients.delete(client);
          try {
            client.ws.terminate();
          } catch {
          }
          continue;
        }
        client.isAlive = false;
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.ping();
          }
        } catch {
        }
      }
    }, 15e3);
    this.heartbeatTimer.unref?.();
  }
  shutdown() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {
      }
    }
    this.unsubscribers = [];
    for (const client of this.clients) {
      try {
        client.ws.terminate();
      } catch {
      }
    }
    this.clients.clear();
  }
};
var mmConsoleWsService = new MmConsoleWebSocketService();

// server/mmApiServer.ts
function expectedMmInternalSecret() {
  const configured = (process.env.INTERNAL_CORE_SECRET || "").trim();
  if (configured.length >= 24) return configured;
  return crypto4.createHash("sha256").update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest("hex");
}
async function hasMmPrivilegedHealthAccess(req) {
  const internalHeader = typeof req.headers["x-internal-ipc-secret"] === "string" ? req.headers["x-internal-ipc-secret"].trim() : "";
  if (internalHeader) {
    const expected = expectedMmInternalSecret();
    const gotBuf = Buffer.from(internalHeader, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (gotBuf.length === expBuf.length && crypto4.timingSafeEqual(gotBuf, expBuf)) {
      return true;
    }
  }
  const token = extractTokenFromRequest(req);
  if (!token) return false;
  if (await isTokenRevokedDistributed(token)) return false;
  const payload = verifyStatelessToken(token);
  if (!payload) return false;
  const role = String(payload.role || "").toUpperCase();
  return role === "ADMIN" || role === "SUPERADMIN";
}
async function startMmApiServer() {
  const app = express();
  app.set("trust proxy", 1);
  const server = http.createServer(app);
  let isShuttingDown = false;
  const PORT = parseInt(process.env.MM_API_PORT || process.env.PORT || "3001", 10);
  app.use(createCorsMiddleware());
  app.use(requestIdMiddleware);
  app.use((req, res, next) => {
    try {
      decodeURIComponent(req.path);
      next();
    } catch {
      res.status(400).json({ error: "Malformed URI", status: 400 });
    }
  });
  app.use(
    express.json({
      limit: "5mb",
      verify: (req, _res, buf) => {
        if (buf && buf.length > 0) {
          req.rawBody = buf.toString("utf8");
        }
      }
    })
  );
  app.use("/api", (req, res, next) => {
    const acceptEnc = String(req.headers["accept-encoding"] || "");
    if (!acceptEnc.includes("gzip")) return next();
    const origJson = res.json.bind(res);
    res.json = ((body) => {
      try {
        if (res.headersSent) return origJson(body);
        const jsonStr = JSON.stringify(body);
        if (!jsonStr || jsonStr.length < 1024) return origJson(body);
        zlib.gzip(Buffer.from(jsonStr, "utf-8"), (err, gz) => {
          if (err || res.headersSent) {
            if (!res.headersSent) origJson(body);
            return;
          }
          res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Vary", "Accept-Encoding");
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Content-Length", String(gz.length));
          res.end(gz);
        });
        return res;
      } catch {
        return origJson(body);
      }
    });
    next();
  });
  const wss = new WebSocketServer2({ server, path: "/ws/mm/v1" });
  wss.on("error", (err) => {
    console.error("[DIMONEX MM API] WebSocket Server error:", err?.message || err);
  });
  mmConsoleWsService.initialize(wss);
  app.get("/health", async (req, res) => {
    const includeDetails = await hasMmPrivilegedHealthAccess(req);
    const [redisPing, pgPing] = await Promise.all([
      redisClient.pingHealth(1200),
      mmReadPg.pingHealth(1200)
    ]);
    const healthy = !isShuttingDown && (!redisPing.configured || redisPing.ok) && (!pgPing.configured || pgPing.ok);
    res.status(isShuttingDown ? 503 : 200).json({
      service: "dimonex-mm-api",
      status: isShuttingDown ? "SHUTTING_DOWN" : healthy ? "HEALTHY" : "DEGRADED",
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      redis: {
        ...redisClient.getHealthSummary(includeDetails),
        pingOk: redisPing.ok,
        latencyMs: redisPing.latencyMs,
        ...includeDetails && redisPing.error ? { pingError: redisPing.error } : {}
      },
      postgresRead: {
        configured: pgPing.configured,
        ok: pgPing.ok,
        mode: pgPing.mode,
        latencyMs: pgPing.latencyMs,
        ...includeDetails && pgPing.error ? { error: pgPing.error } : {}
      },
      websocket: mmConsoleWsService.getStats()
    });
  });
  app.get("/health/ready", async (_req, res) => {
    if (isShuttingDown) {
      return res.status(503).json({
        service: "dimonex-mm-api",
        ready: false,
        reason: "SHUTTING_DOWN",
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    const [redisPing, pgPing] = await Promise.all([
      redisClient.pingHealth(1200),
      mmReadPg.pingHealth(1200)
    ]);
    const ready = (!redisPing.configured || redisPing.ok) && (!pgPing.configured || pgPing.ok);
    res.status(ready ? 200 : 503).json({
      service: "dimonex-mm-api",
      ready,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      dependencies: {
        redis: { configured: redisPing.configured, ok: redisPing.ok, latencyMs: redisPing.latencyMs },
        postgres: { configured: pgPing.configured, ok: pgPing.ok, latencyMs: pgPing.latencyMs }
      }
    });
  });
  app.get("/health/redis", async (req, res) => {
    const includeDetails = await hasMmPrivilegedHealthAccess(req);
    const ping = await redisClient.pingHealth(1500);
    const { configured: _c, mode: _m, latencyMs: _l, subscriberConnected: _s, ...summaryExtra } = redisClient.getHealthSummary(includeDetails);
    res.status(!ping.configured || ping.ok ? 200 : 503).json({
      service: "dimonex-mm-api",
      status: !ping.configured ? "STANDALONE" : ping.ok ? "HEALTHY" : "UNAVAILABLE",
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      configured: ping.configured,
      ok: ping.ok,
      mode: ping.mode,
      latencyMs: ping.latencyMs,
      subscriberConnected: ping.subscriberConnected,
      ...summaryExtra,
      ...includeDetails && ping.error ? { error: ping.error } : {}
    });
  });
  app.get("/health/database", async (req, res) => {
    const includeDetails = await hasMmPrivilegedHealthAccess(req);
    const ping = await mmReadPg.pingHealth(1500);
    res.status(!ping.configured || ping.ok ? 200 : 503).json({
      service: "dimonex-mm-api",
      status: !ping.configured ? "CORE_BRIDGE_FALLBACK" : ping.ok ? "HEALTHY" : "UNAVAILABLE",
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      configured: ping.configured,
      ok: ping.ok,
      mode: ping.mode,
      latencyMs: ping.latencyMs,
      ...includeDetails && ping.error ? { error: ping.error } : {}
    });
  });
  app.get("/metrics", (_req, res) => {
    const mem = process.memoryUsage();
    const wsStats = mmConsoleWsService.getStats();
    res.setHeader("Content-Type", "text/plain; version=0.0.4");
    res.send(
      `dimonex_mm_api_uptime_seconds ${Math.floor(process.uptime())}
dimonex_mm_api_rss_bytes ${mem.rss}
dimonex_mm_api_heap_used_bytes ${mem.heapUsed}
dimonex_mm_api_ws_connections ${wsStats.activeConnections}
dimonex_mm_api_ws_slow_dropped_total ${wsStats.slowClientsDropped}
`
    );
  });
  app.use("/api/mm/v1", mmV1Router);
  app.use("/api/mm", mmV1Router);
  app.use("/api/bot/mm", mmV1Router);
  app.all("*", (req, res) => {
    res.status(404).json({
      error: `MM API route not found: ${req.method} ${req.path}`,
      status: 404
    });
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[DIMONEX MM API] Listening on http://0.0.0.0:${PORT} (/api/mm/v1 & /ws/mm/v1)`);
  });
  const gracefulShutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[DIMONEX MM API] Received ${signal}, shutting down cleanly...`);
    const forceExit = setTimeout(() => process.exit(0), 5e3);
    forceExit.unref?.();
    mmConsoleWsService.shutdown();
    try {
      wss.close();
    } catch {
    }
    await Promise.allSettled([mmReadPg.shutdown(), redisClient.shutdown()]);
    try {
      server.close(() => {
        clearTimeout(forceExit);
        process.exit(0);
      });
      server.closeAllConnections?.();
    } catch {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => {
    void gracefulShutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void gracefulShutdown("SIGTERM");
  });
}
startMmApiServer().catch((err) => {
  console.error("[DIMONEX MM API] Fatal startup error:", err);
  process.exit(1);
});
export {
  startMmApiServer
};
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/middleware/cors.ts
 * Strict multi-domain CORS middleware for DIMONEX domains:
 * - https://dimonex.fun
 * - https://app.dimonex.fun
 * - https://console.dimonex.fun
 * plus configurable ALLOWED_ORIGINS and local/preview development origins.
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/middleware/requestId.ts
 * Request correlation ID middleware and safe log-sanitization helpers.
 * Never logs Authorization headers, cookies, passwords, API secrets, or tokens.
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * redisClient.ts
 * High-speed Redis cache, distributed rate-limiter, and idempotency lock manager.
 * Automatically operates against Redis when REDIS_URL / REDIS_HOST is configured,
 * with a zero-dependency in-memory TTL fallback for single-node local previews.
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/auth/tokenVerifier.ts
 * Pure cryptographic HMAC-SHA256 token verification, cookie extraction, and
 * Redis-backed distributed revocation — intentionally decoupled from ExchangeDatabase
 * so independent services (e.g. dimonex-mm-api) never instantiate a second DB singleton.
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/db/mmReadPg.ts
 * Lightweight read-only PostgreSQL pool strictly for dimonex-mm-api.
 * Never mutates financial tables or instantiates ExchangeDatabase.
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/services/MmCoreClient.ts
 * Signed internal HTTP client used by dimonex-mm-api to send authoritative
 * MM mutations and cold-cache read fallbacks to DIMONEX Core (dimonex-exchange).
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/services/mmReadModelKeys.ts
 * Pure Redis key and Pub/Sub channel constants shared between DIMONEX Core
 * and DIMONEX MM API without importing ExchangeDatabase or MatchingEngine.
 */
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
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/websocket/MmConsoleWs.ts
 * Dedicated Market Maker WebSocket Gateway (/ws/mm/v1) for console.dimonex.fun.
 * Runs inside dimonex-mm-api (and single-process preview), consuming Redis Pub/Sub
 * events from DIMONEX Core without touching Core's MatchingEngine memory.
 */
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
