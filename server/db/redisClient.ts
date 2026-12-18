/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * redisClient.ts
 * High-speed Redis cache, distributed rate-limiter, and idempotency lock manager.
 * Automatically operates against Redis when REDIS_URL / REDIS_HOST is configured,
 * with a zero-dependency in-memory TTL fallback for single-node local previews.
 */

import { Redis } from 'ioredis';
import { performance } from 'node:perf_hooks';

interface MemoryCacheEntry {
  value: string;
  expiresAt: number;
}

interface MemoryRateEntry {
  count: number;
  resetAt: number;
}

export class RedisUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'REDIS_UNAVAILABLE';

  constructor(
    message = 'Layanan sinkronisasi & kunci idempotensi (Redis) sedang tidak tersedia. Silakan coba lagi sebentar.'
  ) {
    super(message);
    this.name = 'RedisUnavailableError';
  }
}

export function computeRedisRetryDelay(
  times: number,
  lastError?: string | null,
  jitterFactor?: number
): number {
  const attempt = Math.max(1, Math.trunc(times));
  const isDnsError = Boolean(lastError && /ENOTFOUND|EAI_AGAIN/i.test(lastError));
  const baseMs = isDnsError
    ? Math.min(60_000, 5000 * Math.pow(2, Math.min(attempt - 1, 4)))
    : Math.min(30_000, 500 * Math.pow(2, Math.min(attempt - 1, 6)));
  const randomRatio =
    typeof jitterFactor === 'number' && Number.isFinite(jitterFactor)
      ? Math.max(0, Math.min(1, jitterFactor))
      : Math.random();
  // +/-25% jitter prevents thundering herd across PM2 workers on reconnect
  const multiplier = 0.75 + randomRatio * 0.5;
  return Math.max(250, Math.round(baseMs * multiplier));
}

export interface RedisPingResult {
  configured: boolean;
  ok: boolean;
  mode: string;
  latencyMs: number | null;
  subscriberConnected: boolean;
  error?: string;
}

class RedisCacheManager {
  private client: Redis | null = null;
  private enabled = false;
  private connected = false;
  private subscriberConnected = false;
  private lastError: string | null = null;
  private lastSubscriberError: string | null = null;
  private lastErrorLoggedAt = 0;
  private lastSubErrorLoggedAt = 0;

  private reconnectCount = 0;
  private subscriberReconnectCount = 0;
  private retryAttempt = 0;
  private lastConnectedAt: number | null = null;
  private lastDisconnectedAt: number | null = null;
  private lastPingLatencyMs: number | null = null;
  private lastPingAt: number | null = null;

  private memCache: Map<string, MemoryCacheEntry> = new Map();
  private memRateLimits: Map<string, MemoryRateEntry> = new Map();
  private memIdempLocks: Map<string, number> = new Map();
  private inFlightCacheLoads: Map<string, Promise<unknown>> = new Map();
  private cleanupTimer: NodeJS.Timeout | null = null;

  // Dedicated Redis Pub/Sub support for Core -> MM API real-time streaming
  private subscriber: Redis | null = null;
  private pubsubHandlers: Map<string, Set<(message: string) => void>> = new Map();

  constructor() {
    this.initClient();
    this.startMemoryCleanup();
  }

  private initClient() {
    const redisUrl = (process.env.REDIS_URL || '').trim();
    const redisHost = (process.env.REDIS_HOST || '').trim();

    if (!redisUrl && !redisHost) {
      this.enabled = false;
      this.connected = false;
      return;
    }

    this.enabled = true;
    const commonOpts = {
      maxRetriesPerRequest: 1,
      connectTimeout: 3500,
      keepAlive: 10_000,
      noDelay: true,
      enableReadyCheck: true,
      enableAutoPipelining: true,
      retryStrategy: (times: number) => {
        this.retryAttempt = times;
        return computeRedisRetryDelay(times, this.lastError);
      },
    };

    try {
      if (redisUrl) {
        this.client = new Redis(redisUrl, commonOpts);
      } else {
        this.client = new Redis({
          host: redisHost,
          port: parseInt(process.env.REDIS_PORT || '6379', 10),
          password: process.env.REDIS_PASSWORD || undefined,
          db: parseInt(process.env.REDIS_DB || '0', 10),
          ...commonOpts,
        });
      }

      this.client.on('ready', () => {
        this.connected = true;
        this.lastError = null;
        this.retryAttempt = 0;
        this.lastConnectedAt = Date.now();
        console.log('[DIMONEX Redis] Terhubung & siap (cache + rate-limit + idempotency aktif).');
        if (this.pubsubHandlers.size > 0) {
          this.ensureSubscriber();
        }
      });

      this.client.on('reconnecting', () => {
        this.reconnectCount += 1;
      });

      this.client.on('close', () => {
        if (this.connected) {
          this.lastDisconnectedAt = Date.now();
        }
        this.connected = false;
      });

      this.client.on('end', () => {
        if (this.connected) {
          this.lastDisconnectedAt = Date.now();
        }
        this.connected = false;
      });

      this.client.on('error', (err: Error) => {
        if (this.connected) {
          this.lastDisconnectedAt = Date.now();
        }
        this.connected = false;
        const msg = err?.message || 'Redis connection unavailable';
        const now = Date.now();
        if (this.lastError !== msg || now - this.lastErrorLoggedAt >= 30_000) {
          this.lastError = msg;
          this.lastErrorLoggedAt = now;
          console.warn('[DIMONEX Redis] Koneksi terganggu:', msg);
        } else {
          this.lastError = msg;
        }
      });
    } catch (err: any) {
      this.connected = false;
      this.lastError = err?.message || 'Redis init error';
      this.client = null;
    }
  }

  private startMemoryCleanup() {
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
      // Cap fallback cache size to prevent unbounded memory growth
      if (this.memCache.size > 5000) {
        this.memCache.clear();
      }
    }, 30_000);
    this.cleanupTimer.unref?.();
  }

  public isConfigured(): boolean {
    return this.enabled;
  }

  public isConnected(): boolean {
    return this.connected && Boolean(this.client);
  }

  public isSubscriberConnected(): boolean {
    return this.subscriberConnected && Boolean(this.subscriber);
  }

  public getHealthSummary(includeDetails = false) {
    const mode = this.isConnected()
      ? 'redis'
      : this.enabled
        ? 'redis-reconnecting-degraded'
        : 'memory-standalone';
    const base = {
      mode,
      configured: this.enabled,
      connected: this.isConnected(),
      subscriberConnected: this.isSubscriberConnected(),
      latencyMs: this.lastPingLatencyMs,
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
      memCacheEntries: this.memCache.size,
    };
  }

  public async pingHealth(timeoutMs = 1500): Promise<RedisPingResult> {
    if (!this.enabled) {
      return {
        configured: false,
        ok: true,
        mode: 'memory-standalone',
        latencyMs: null,
        subscriberConnected: false,
      };
    }
    if (!this.client || !this.connected) {
      return {
        configured: true,
        ok: false,
        mode: 'redis-reconnecting-degraded',
        latencyMs: null,
        subscriberConnected: this.subscriberConnected,
        error: this.lastError || 'Redis client not ready',
      };
    }

    const startNs = performance.now();
    let timer: NodeJS.Timeout | null = null;
    try {
      const pong = await Promise.race<string>([
        this.client.ping(),
        new Promise<string>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Redis PING timeout after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      this.lastPingLatencyMs = latencyMs;
      this.lastPingAt = Date.now();
      return {
        configured: true,
        ok: pong === 'PONG',
        mode: 'redis',
        latencyMs,
        subscriberConnected: this.subscriberConnected,
      };
    } catch (err: any) {
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      return {
        configured: true,
        ok: false,
        mode: 'redis-ping-failed',
        latencyMs,
        subscriberConnected: this.subscriberConnected,
        error: err?.message || 'Redis PING error',
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public async cacheGetJson<T>(key: string): Promise<T | null> {
    const now = Date.now();
    if (this.client && this.connected) {
      try {
        const raw = await this.client.get(key);
        if (!raw) return null;
        return JSON.parse(raw) as T;
      } catch {
        // Fallback to local L1 cache check on transient read failure
      }
    }
    const local = this.memCache.get(key);
    if (!local) return null;
    if (local.expiresAt <= now) {
      this.memCache.delete(key);
      return null;
    }
    try {
      return JSON.parse(local.value) as T;
    } catch {
      return null;
    }
  }

  /**
   * Single-flight read-through JSON cache helper preventing cache-stampede under concurrent misses.
   */
  public async cacheGetOrLoadJson<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>
  ): Promise<T> {
    const cached = await this.cacheGetJson<T>(key);
    if (cached !== null) {
      return cached;
    }
    const existingFlight = this.inFlightCacheLoads.get(key) as Promise<T> | undefined;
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

  public async cacheSetJson(key: string, value: unknown, ttlMs: number): Promise<void> {
    const safeTtl = Math.max(100, Math.round(ttlMs));
    let serialized = '';
    try {
      serialized = JSON.stringify(value);
    } catch {
      return;
    }

    // Always keep ultra-fast local L1 entry when TTL is short or as fallback
    this.memCache.set(key, {
      value: serialized,
      expiresAt: Date.now() + Math.min(safeTtl, 5000),
    });

    if (this.client && this.connected) {
      try {
        await this.client.set(key, serialized, 'PX', safeTtl);
      } catch {}
    }
  }

  public async cacheDel(key: string): Promise<void> {
    this.memCache.delete(key);
    if (this.client && this.connected) {
      try {
        await this.client.del(key);
      } catch {}
    }
  }

  /**
   * Atomic sliding/fixed window rate limiter backed by Redis Lua or local fallback.
   */
  public async checkRateLimit(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<{ allowed: boolean; remaining: number; resetMs: number }> {
    const now = Date.now();
    const safeWindow = Math.max(1000, windowMs);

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
        const res = (await this.client.eval(lua, 1, `rl:${key}`, String(safeWindow))) as [number, number];
        const count = Number(res?.[0] || 1);
        const ttl = Number(res?.[1] || safeWindow);
        return {
          allowed: count <= limit,
          remaining: Math.max(0, limit - count),
          resetMs: Math.max(0, ttl),
        };
      } catch {
        // Fallback to local limiter on transient Redis error (never block read traffic for rate-limit read glitches)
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
      resetMs: Math.max(0, existing.resetAt - now),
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
  public async acquireIdempotencyLock(
    key: string,
    ttlMs = 15_000,
    opts?: { failClosedWhenConfigured?: boolean }
  ): Promise<boolean> {
    const safeTtl = Math.max(1000, ttlMs);
    const failClosed = opts?.failClosedWhenConfigured !== false;

    if (this.enabled) {
      if (!this.client || !this.connected) {
        if (failClosed) {
          throw new RedisUnavailableError(
            `Redis idempotency lock unavailable (${this.lastError || 'disconnected'})`
          );
        }
      } else {
        try {
          const res = await this.client.set(`idemp:${key}`, '1', 'PX', safeTtl, 'NX');
          return res === 'OK';
        } catch (err: any) {
          if (failClosed) {
            throw new RedisUnavailableError(
              `Redis idempotency lock error (${err?.message || 'command failed'})`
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

  public async setFlagWithTtl(key: string, value: string, ttlMs: number): Promise<void> {
    const safeTtl = Math.max(1000, Math.round(ttlMs));
    this.memCache.set(key, { value, expiresAt: Date.now() + safeTtl });
    if (this.client && this.connected) {
      try {
        await this.client.set(key, value, 'PX', safeTtl);
      } catch {}
    }
  }

  public async hasKey(key: string): Promise<boolean> {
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
      } catch {}
    }
    return false;
  }

  private ensureSubscriber(): Redis | null {
    // Only spin up a dedicated Pub/Sub connection once primary Redis is verified ready.
    // When Redis is unreachable (e.g. standalone preview without Redis), in-process fallback handles Pub/Sub cleanly.
    if (!this.client || !this.enabled || !this.connected) return null;
    if (this.subscriber) return this.subscriber;
    try {
      this.subscriber = this.client.duplicate();
      this.subscriber.on('error', (err: Error) => {
        this.subscriberConnected = false;
        const msg = err?.message || 'Redis PubSub unavailable';
        const now = Date.now();
        if (this.lastSubscriberError !== msg || now - this.lastSubErrorLoggedAt >= 30_000) {
          this.lastSubscriberError = msg;
          this.lastSubErrorLoggedAt = now;
          console.warn('[DIMONEX Redis PubSub] Gangguan subscriber:', msg);
        } else {
          this.lastSubscriberError = msg;
        }
      });
      this.subscriber.on('close', () => {
        this.subscriberConnected = false;
      });
      this.subscriber.on('end', () => {
        this.subscriberConnected = false;
      });
      this.subscriber.on('reconnecting', () => {
        this.subscriberReconnectCount += 1;
      });
      this.subscriber.on('message', (channel: string, message: string) => {
        const handlers = this.pubsubHandlers.get(channel);
        if (!handlers) return;
        for (const fn of handlers) {
          try {
            fn(message);
          } catch {}
        }
      });
      this.subscriber.on('ready', () => {
        this.subscriberConnected = true;
        this.lastSubscriberError = null;
        if (!this.subscriber) return;
        for (const ch of this.pubsubHandlers.keys()) {
          this.subscriber.subscribe(ch).catch(() => {});
        }
      });
    } catch {
      this.subscriberConnected = false;
      this.subscriber = null;
    }
    return this.subscriber;
  }

  public async publish(channel: string, payload: unknown): Promise<void> {
    const hasLocal = (this.pubsubHandlers.get(channel)?.size || 0) > 0;
    const shouldPublishRedis = Boolean(this.client && this.connected);
    if (!hasLocal && !shouldPublishRedis) return;

    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    // Notify local in-process subscribers when Redis is not connected (single-process / preview mode)
    const localHandlers = this.pubsubHandlers.get(channel);
    if (localHandlers && (!this.client || !this.connected)) {
      for (const fn of localHandlers) {
        try {
          fn(serialized);
        } catch {}
      }
    }
    if (this.client && this.connected) {
      try {
        await this.client.publish(channel, serialized);
      } catch {}
    }
  }

  public subscribe(channel: string, handler: (message: string) => void): () => void {
    let set = this.pubsubHandlers.get(channel);
    const isNewChannel = !set;
    if (!set) {
      set = new Set();
      this.pubsubHandlers.set(channel, set);
    }
    set.add(handler);

    const sub = this.ensureSubscriber();
    if (sub && isNewChannel && sub.status === 'ready') {
      sub.subscribe(channel).catch(() => {});
    }

    return () => {
      const current = this.pubsubHandlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.pubsubHandlers.delete(channel);
        if (this.subscriber && this.subscriber.status === 'ready') {
          this.subscriber.unsubscribe(channel).catch(() => {});
        }
      }
    };
  }

  public async shutdown(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.inFlightCacheLoads.clear();
    if (this.subscriber) {
      try {
        await this.subscriber.quit();
      } catch {
        try { this.subscriber.disconnect(); } catch {}
      }
      this.subscriber = null;
      this.subscriberConnected = false;
    }
    this.pubsubHandlers.clear();
    if (this.client) {
      try {
        await this.client.quit();
      } catch {
        try { this.client.disconnect(); } catch {}
      }
      this.client = null;
      this.connected = false;
    }
  }
}

export const redisClient = new RedisCacheManager();
