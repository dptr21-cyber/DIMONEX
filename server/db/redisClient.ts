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

interface MemoryCacheEntry {
  value: string;
  expiresAt: number;
}

interface MemoryRateEntry {
  count: number;
  resetAt: number;
}

class RedisCacheManager {
  private client: Redis | null = null;
  private enabled = false;
  private connected = false;
  private lastError: string | null = null;
  private lastSubscriberError: string | null = null;

  private memCache: Map<string, MemoryCacheEntry> = new Map();
  private memRateLimits: Map<string, MemoryRateEntry> = new Map();
  private memIdempLocks: Map<string, number> = new Map();
  private cleanupTimer: NodeJS.Timeout | null = null;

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
      connectTimeout: 3000,
      enableReadyCheck: true,
      retryStrategy: (times: number) => {
        if (this.lastError && /ENOTFOUND|EAI_AGAIN/i.test(this.lastError)) {
          return Math.min(times * 5000, 60_000);
        }
        return Math.min(times * 500, 15_000);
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
        console.log('[DIMONEX Redis] Terhubung & siap (cache + rate-limit + idempotency aktif).');
        if (this.pubsubHandlers.size > 0) {
          this.ensureSubscriber();
        }
      });

      this.client.on('close', () => {
        this.connected = false;
      });

      this.client.on('error', (err: Error) => {
        this.connected = false;
        const msg = err?.message || 'Redis connection unavailable';
        if (this.lastError !== msg) {
          this.lastError = msg;
          console.log('[DIMONEX Redis] Mode fallback memori aktif (Redis tidak terjangkau:', msg + ')');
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

  public getHealthSummary() {
    return {
      mode: this.isConnected() ? 'redis' : this.enabled ? 'redis-reconnecting-fallback' : 'memory-fallback',
      configured: this.enabled,
      connected: this.isConnected(),
    };
  }

  public async cacheGetJson<T>(key: string): Promise<T | null> {
    const now = Date.now();
    if (this.client && this.connected) {
      try {
        const raw = await this.client.get(key);
        if (!raw) return null;
        return JSON.parse(raw) as T;
      } catch {
        // Fallback to local cache check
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
        // Fallback to local limiter on transient Redis error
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
   * Distributed NX idempotency lock to guarantee duplicate order submissions cannot double-execute.
   */
  public async acquireIdempotencyLock(key: string, ttlMs = 15_000): Promise<boolean> {
    const safeTtl = Math.max(1000, ttlMs);
    if (this.client && this.connected) {
      try {
        const res = await this.client.set(`idemp:${key}`, '1', 'PX', safeTtl, 'NX');
        return res === 'OK';
      } catch {
        // Fallback to local map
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

  // Dedicated Redis Pub/Sub support for Core -> MM API real-time streaming
  private subscriber: Redis | null = null;
  private pubsubHandlers: Map<string, Set<(message: string) => void>> = new Map();

  private ensureSubscriber(): Redis | null {
    // Only spin up a dedicated Pub/Sub connection once primary Redis is verified ready.
    // When Redis is unreachable (e.g. ENOTFOUND in standalone preview), in-process fallback handles Pub/Sub cleanly.
    if (!this.client || !this.enabled || !this.connected) return null;
    if (this.subscriber) return this.subscriber;
    try {
      this.subscriber = this.client.duplicate();
      this.subscriber.on('error', (err: Error) => {
        const msg = err?.message || 'Redis PubSub unavailable';
        if (this.lastSubscriberError !== msg) {
          this.lastSubscriberError = msg;
          console.log('[DIMONEX Redis PubSub] Subscriber fallback aktif:', msg);
        }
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
        this.lastSubscriberError = null;
        if (!this.subscriber) return;
        for (const ch of this.pubsubHandlers.keys()) {
          this.subscriber.subscribe(ch).catch(() => {});
        }
      });
    } catch {
      this.subscriber = null;
    }
    return this.subscriber;
  }

  public async publish(channel: string, payload: unknown): Promise<void> {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    // Always notify local in-process subscribers when Redis is not connected (single-process / preview mode)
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
    if (this.subscriber) {
      try {
        await this.subscriber.quit();
      } catch {
        try { this.subscriber.disconnect(); } catch {}
      }
      this.subscriber = null;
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
