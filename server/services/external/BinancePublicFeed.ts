/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * BinancePublicFeed.ts
 * Real-time public WebSocket feed adapter for Binance Spot.
 * Stream endpoints: wss://stream.binance.com:9443/ws or wss://data-stream.binance.vision/ws
 */

import WebSocket from 'ws';
import { 
  ExternalMarketDataProvider, 
  ExternalPriceTick, 
  ProviderConnectionStatus, 
  ProviderMetrics 
} from './ExternalFeedTypes.js';

export class BinancePublicFeed implements ExternalMarketDataProvider {
  public readonly id = 'binance' as const;
  public readonly name = 'Binance Spot Public Stream';

  private ws: WebSocket | null = null;
  private status: ProviderConnectionStatus = 'DISCONNECTED';
  private readonly pinnedSymbols: Set<string> = new Set(['USDTIDR']);
  private symbols: Set<string> = new Set(['BTCUSDT', 'ETHUSDT', 'USDTIDR']);
  private ticks: Map<string, ExternalPriceTick> = new Map();
  private tickListeners: Set<(tick: ExternalPriceTick) => void> = new Set();
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private maxLifetimeTimer: NodeJS.Timeout | null = null;
  private primaryUrl = 'wss://stream.binance.com:9443/ws';
  private fallbackUrl = 'wss://data-stream.binance.vision/ws';
  private useFallback = false;
  private intentionalDisconnect = false;

  private metrics: ProviderMetrics = {
    reconnectCount: 0,
    lastHeartbeat: Date.now(),
    messagesReceived: 0,
    lastMessageTimestamp: 0,
    avgLatencyMs: 0
  };

  constructor() {
    // Seed default initial baseline ticks
    this.seedBaselineTicks();
  }

  private seedBaselineTicks() {
    const now = Date.now();
    this.ticks.set('BTCUSDT', {
      provider: 'binance',
      symbol: 'BTCUSDT',
      lastPrice: 94850.00,
      bestBid: 94849.50,
      bestAsk: 94850.50,
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 15,
      isFresh: true,
      isValid: true
    });

    this.ticks.set('ETHUSDT', {
      provider: 'binance',
      symbol: 'ETHUSDT',
      lastPrice: 2840.00,
      bestBid: 2839.80,
      bestAsk: 2840.20,
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 18,
      isFresh: true,
      isValid: true
    });
  }

  public async connect(): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.intentionalDisconnect = false;
    this.status = 'CONNECTING';

    const url = this.useFallback ? this.fallbackUrl : this.primaryUrl;

    try {
      this.ws = new WebSocket(url, {
        handshakeTimeout: 5000,
        headers: {
          'User-Agent': 'DIMONEX-Market-Aggregator/1.0'
        }
      });

      this.ws.on('open', () => {
        this.status = 'CONNECTED';
        this.reconnectAttempts = 0;
        this.metrics.lastHeartbeat = Date.now();
        this.sendSubscriptions();
        this.startHeartbeat();
        this.schedule24hRefresh();
        void this.bootstrapUsdtIdrSnapshot(true);
      });

      this.ws.on('message', (data: WebSocket.Data) => {
        this.handleMessage(data);
      });

      // Binance WS sends ping frames every 20s-3m; reply promptly with identical payload in pong frame
      this.ws.on('ping', (payload: Buffer) => {
        this.metrics.lastHeartbeat = Date.now();
        try {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.pong(payload);
          }
        } catch {}
      });

      this.ws.on('pong', () => {
        this.metrics.lastHeartbeat = Date.now();
      });

      this.ws.on('error', (err: Error) => {
        this.metrics.lastError = err.message;
        this.status = 'ERROR';
        // Try switching to fallback endpoint next time
        this.useFallback = !this.useFallback;
      });

      this.ws.on('close', (code, reason) => {
        this.cleanupSocket();
        this.status = 'DISCONNECTED';
        if (!this.intentionalDisconnect) {
          this.scheduleReconnect();
        }
      });
    } catch (err: any) {
      this.status = 'ERROR';
      this.metrics.lastError = err.message;
      this.scheduleReconnect();
    }
  }

  private lastUsdtIdrRestPollAt = 0;

  private startHeartbeat() {
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.pingInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.ping();
        const usdtTick = this.ticks.get('USDTIDR');
        if (!usdtTick || Date.now() - usdtTick.receivedAt >= 25_000) {
          void this.bootstrapUsdtIdrSnapshot(false);
        }
      }
    }, 15000);
    this.pingInterval.unref?.();
  }

  /**
   * Binance Spot WS does not emit an initial bookTicker/trade snapshot on SUBSCRIBE,
   * and USDTIDR can sit quiet for 30-90s between orderbook/trade changes.
   * Poll Binance Spot bookTicker on connect and during quiet intervals so USDTIDR stays live.
   */
  public async bootstrapUsdtIdrSnapshot(force = false): Promise<ExternalPriceTick | null> {
    const now = Date.now();
    if (!force && now - this.lastUsdtIdrRestPollAt < 20_000) {
      return this.getTick('USDTIDR');
    }
    this.lastUsdtIdrRestPollAt = now;

    const endpoints = [
      'https://api.binance.com/api/v3/ticker/bookTicker?symbol=USDTIDR',
      'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=USDTIDR',
    ];

    for (const endpoint of endpoints) {
      try {
        const res = await fetch(endpoint, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'DIMONEX-Market-Aggregator/1.0',
          },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const bestBid = parseFloat(data?.bidPrice);
        const bestAsk = parseFloat(data?.askPrice);
        const spreadValid = bestBid > 0 && bestAsk >= bestBid && (bestAsk - bestBid) / bestBid <= 0.10;
        const mid = spreadValid ? parseFloat(((bestBid + bestAsk) / 2).toFixed(2)) : 0;
        if (spreadValid && mid >= 1000 && mid <= 100000) {
          const ts = Date.now();
          const tick: ExternalPriceTick = {
            provider: 'binance',
            symbol: 'USDTIDR',
            lastPrice: mid,
            bestBid,
            bestAsk,
            exchangeTimestamp: ts,
            receivedAt: ts,
            latencyMs: Math.max(0, ts - now),
            isFresh: true,
            isValid: true,
          };
          this.ticks.set('USDTIDR', tick);
          this.metrics.lastMessageTimestamp = ts;
          this.emitTick(tick);
          return tick;
        }
      } catch (err: any) {
        this.metrics.lastError = err?.message || this.metrics.lastError;
      }
    }
    return this.getTick('USDTIDR');
  }

  private schedule24hRefresh() {
    if (this.maxLifetimeTimer) clearTimeout(this.maxLifetimeTimer);
    // Binance Spot WS connections have a 24-hour hard lifetime; reconnect cleanly at 23.5 hours
    this.maxLifetimeTimer = setTimeout(() => {
      if (!this.intentionalDisconnect) {
        void this.reconnect();
      }
    }, 23.5 * 60 * 60 * 1000);
    this.maxLifetimeTimer.unref?.();
  }

  private cleanupSocket() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.maxLifetimeTimer) {
      clearTimeout(this.maxLifetimeTimer);
      this.maxLifetimeTimer = null;
    }
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.removeAllListeners();
      sock.on('error', () => {});
      try {
        sock.terminate();
      } catch (_) {}
    }
  }

  public async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
    this.status = 'DISCONNECTED';
  }

  public async reconnect(): Promise<void> {
    await this.disconnect();
    await this.connect();
  }

  public subscribe(symbols: string[]): void {
    const added: string[] = [];
    symbols.forEach(s => {
      const upper = s.trim().toUpperCase();
      if (upper && !this.symbols.has(upper)) {
        this.symbols.add(upper);
        added.push(upper);
      }
    });
    if (added.length > 0 && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendStreamBatch('SUBSCRIBE', added);
    }
  }

  public syncSymbols(nextSymbols: string[]): void {
    const desired = new Set([
      ...nextSymbols.map(s => s.trim().toUpperCase()).filter(Boolean),
      ...this.pinnedSymbols
    ]);
    const toAdd: string[] = [];
    const toRemove: string[] = [];

    for (const sym of desired) {
      if (!this.symbols.has(sym)) toAdd.push(sym);
    }
    for (const sym of this.symbols) {
      if (!desired.has(sym)) toRemove.push(sym);
    }

    this.symbols = desired;

    for (const rem of toRemove) {
      this.ticks.delete(rem);
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (toRemove.length > 0) this.sendStreamBatch('UNSUBSCRIBE', toRemove);
      if (toAdd.length > 0) this.sendStreamBatch('SUBSCRIBE', toAdd);
    }
  }

  public onTick(listener: (tick: ExternalPriceTick) => void): () => void {
    this.tickListeners.add(listener);
    return () => {
      this.tickListeners.delete(listener);
    };
  }

  private emitTick(tick: ExternalPriceTick) {
    for (const listener of this.tickListeners) {
      try {
        listener(tick);
      } catch {}
    }
  }

  public getSubscribedSymbols(): string[] {
    return Array.from(this.symbols);
  }

  public seedInitialTick(symbol: string, lastPrice: number) {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !(lastPrice > 0) || this.ticks.has(sym)) return;
    const now = Date.now();
    this.ticks.set(sym, {
      provider: 'binance',
      symbol: sym,
      lastPrice,
      bestBid: lastPrice * 0.9999,
      bestAsk: lastPrice * 1.0001,
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 20,
      isFresh: true,
      isValid: true
    });
  }

  private sendStreamBatch(method: 'SUBSCRIBE' | 'UNSUBSCRIBE', targetSymbols: string[]) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || targetSymbols.length === 0) return;

    const streams: string[] = [];
    for (const sym of targetSymbols) {
      const lower = sym.toLowerCase();
      if (this.pinnedSymbols.has(sym)) {
        // USDTIDR is low-frequency on trades/bookTicker; depth5@1000ms guarantees 1s live WS bid/ask ticks
        streams.push(`${lower}@depth5@1000ms`);
        streams.push(`${lower}@bookTicker`);
        streams.push(`${lower}@ticker`);
        streams.push(`${lower}@aggTrade`);
        streams.push(`${lower}@miniTicker`);
      } else {
        streams.push(`${lower}@trade`);
        streams.push(`${lower}@bookTicker`);
      }
    }

    // Binance Spot WS allows max 10 incoming messages/sec; chunk cleanly & pace batches >1
    const chunkSize = 80;
    const totalChunks = Math.ceil(streams.length / chunkSize);
    for (let c = 0; c < totalChunks; c++) {
      const batch = streams.slice(c * chunkSize, (c + 1) * chunkSize);
      const sendBatch = () => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const payload = {
          method,
          params: batch,
          id: Date.now() + c
        };
        try {
          this.ws.send(JSON.stringify(payload));
        } catch (_) {}
      };
      if (c === 0) {
        sendBatch();
      } else {
        const t = setTimeout(sendBatch, c * 150);
        t.unref?.();
      }
    }
  }

  private sendSubscriptions() {
    this.sendStreamBatch('SUBSCRIBE', Array.from(this.symbols));
  }

  private handleMessage(data: WebSocket.Data) {
    try {
      const raw = JSON.parse(data.toString());
      this.metrics.messagesReceived++;
      const now = Date.now();
      this.metrics.lastMessageTimestamp = now;

      // Support both Raw (/ws) and Combined (/stream?streams=...) payloads
      const streamName: string = typeof raw?.stream === 'string' ? raw.stream : '';
      const msg = raw?.stream && raw?.data ? raw.data : raw;
      const streamSymbol = streamName ? streamName.split('@')[0].toUpperCase() : '';

      // Handle Partial Book Depth event (e.g. usdtidr@depth5@1000ms): { lastUpdateId, bids: [[p,q],...], asks: [[p,q],...] }
      if (Array.isArray(msg?.bids) && Array.isArray(msg?.asks) && msg.bids.length > 0 && msg.asks.length > 0) {
        const symbol = (msg.s || streamSymbol || 'USDTIDR').toUpperCase();
        const bestBid = parseFloat(msg.bids[0][0]);
        const bestAsk = parseFloat(msg.asks[0][0]);
        const isSpreadSane = symbol !== 'USDTIDR' || (bestBid > 0 && (bestAsk - bestBid) / bestBid <= 0.10 && bestBid >= 1000 && bestAsk <= 100000);
        const isBookValid = bestBid > 0 && bestAsk >= bestBid && isSpreadSane;
        if (isBookValid) {
          const mid = parseFloat(((bestBid + bestAsk) / 2).toFixed(2));
          const tick: ExternalPriceTick = {
            provider: 'binance',
            symbol,
            lastPrice: mid,
            bestBid,
            bestAsk,
            exchangeTimestamp: now,
            receivedAt: now,
            latencyMs: 15,
            isFresh: true,
            isValid: true,
          };
          this.ticks.set(symbol, tick);
          this.emitTick(tick);
        }
        return;
      }

      // Handle bookTicker event: { u: 400900217, s: "BNBUSDT", b: "25.35190000", B: "31.21000000", a: "25.36520000", A: "40.66000000" }
      if (msg.s && msg.b && msg.a && !msg.e) {
        const symbol = msg.s.toUpperCase();
        const bestBid = parseFloat(msg.b);
        const bestAsk = parseFloat(msg.a);
        const prev = this.ticks.get(symbol);
        const isSpreadSane = symbol !== 'USDTIDR' || (bestBid > 0 && (bestAsk - bestBid) / bestBid <= 0.10 && bestBid >= 1000 && bestAsk <= 100000);
        const isBookValid = bestBid > 0 && bestAsk >= bestBid && isSpreadSane;
        const lastPrice = (symbol === 'USDTIDR' && isBookValid)
          ? parseFloat(((bestBid + bestAsk) / 2).toFixed(2))
          : (prev?.lastPrice || (bestBid + bestAsk) / 2);

        const tick: ExternalPriceTick = {
          provider: 'binance',
          symbol,
          lastPrice,
          bestBid,
          bestAsk,
          exchangeTimestamp: now,
          receivedAt: now,
          latencyMs: 10,
          isFresh: true,
          isValid: isBookValid
        };
        if (tick.isValid) {
          this.ticks.set(symbol, tick);
          this.emitTick(tick);
        }
        return;
      }

      // Handle trade & aggTrade events: { e: "trade" | "aggTrade", E, s, p, T }
      if ((msg.e === 'trade' || msg.e === 'aggTrade') && msg.s && msg.p) {
        const symbol = msg.s.toUpperCase();
        const lastPrice = parseFloat(msg.p);
        const exchangeTime = Number(msg.T || msg.E || now);
        const latency = Math.max(0, now - exchangeTime);
        const prev = this.ticks.get(symbol);

        const tick: ExternalPriceTick = {
          provider: 'binance',
          symbol,
          lastPrice,
          bestBid: prev?.bestBid || (lastPrice * 0.9999),
          bestAsk: prev?.bestAsk || (lastPrice * 1.0001),
          exchangeTimestamp: exchangeTime,
          receivedAt: now,
          latencyMs: latency,
          isFresh: true,
          isValid: lastPrice > 0
        };
        if (tick.isValid) {
          this.ticks.set(symbol, tick);
          this.emitTick(tick);
        }
        return;
      }

      // Handle 24hrTicker event: { e: "24hrTicker", E, s, c, b, a }
      if (msg.e === '24hrTicker' && msg.s) {
        const symbol = msg.s.toUpperCase();
        const closePrice = parseFloat(msg.c);
        const bestBid = parseFloat(msg.b);
        const bestAsk = parseFloat(msg.a);
        const exchangeTime = Number(msg.E || now);
        const hasValidBook = bestBid > 0 && bestAsk >= bestBid &&
          (symbol !== 'USDTIDR' || ((bestAsk - bestBid) / bestBid <= 0.10 && bestBid >= 1000 && bestAsk <= 100000));
        const effectivePrice = (symbol === 'USDTIDR' && hasValidBook)
          ? parseFloat(((bestBid + bestAsk) / 2).toFixed(2))
          : closePrice;

        if (effectivePrice > 0) {
          const tick: ExternalPriceTick = {
            provider: 'binance',
            symbol,
            lastPrice: effectivePrice,
            bestBid: hasValidBook ? bestBid : effectivePrice,
            bestAsk: hasValidBook ? bestAsk : effectivePrice,
            exchangeTimestamp: exchangeTime,
            receivedAt: now,
            latencyMs: Math.max(0, now - exchangeTime),
            isFresh: true,
            isValid: true,
          };
          this.ticks.set(symbol, tick);
          this.emitTick(tick);
        }
        return;
      }

      // Handle 24hrMiniTicker event: { e: "24hrMiniTicker", E: 123456789, s: "USDTIDR", c: "18465.00", ... }
      if (msg.e === '24hrMiniTicker' && msg.s && msg.c) {
        const symbol = msg.s.toUpperCase();
        const closePrice = parseFloat(msg.c);
        const exchangeTime = Number(msg.E || now);
        const prev = this.ticks.get(symbol);
        const hasFreshBook = prev && (now - prev.receivedAt < 15000) && prev.bestBid > 0 && prev.bestAsk >= prev.bestBid;
        const effectivePrice = (symbol === 'USDTIDR' && hasFreshBook)
          ? parseFloat(((prev.bestBid + prev.bestAsk) / 2).toFixed(2))
          : closePrice;

        const tick: ExternalPriceTick = {
          provider: 'binance',
          symbol,
          lastPrice: effectivePrice,
          bestBid: prev?.bestBid || effectivePrice,
          bestAsk: prev?.bestAsk || effectivePrice,
          exchangeTimestamp: exchangeTime,
          receivedAt: now,
          latencyMs: Math.max(0, now - exchangeTime),
          isFresh: true,
          isValid: effectivePrice > 0
        };
        if (tick.isValid) {
          this.ticks.set(symbol, tick);
          this.emitTick(tick);
        }
      }
    } catch (_) {}
  }

  private scheduleReconnect() {
    if (this.intentionalDisconnect || this.reconnectTimer) return;
    this.reconnectAttempts++;
    this.metrics.reconnectCount++;

    // Exponential backoff: 1s, 2s, 4s, max 15s
    const backoffMs = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 15000);
    this.status = 'CONNECTING';

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {});
    }, backoffMs);
    this.reconnectTimer.unref?.();
  }

  public getConnectionStatus(): ProviderConnectionStatus {
    return this.status;
  }

  public getLatestPrice(symbol: string): number | null {
    const tick = this.getTick(symbol);
    return tick ? tick.lastPrice : null;
  }

  public getLatestBidAsk(symbol: string): { bid: number; ask: number } | null {
    const tick = this.getTick(symbol);
    if (!tick) return null;
    return { bid: tick.bestBid, ask: tick.bestAsk };
  }

  public getLastUpdateTimestamp(symbol: string): number | null {
    const tick = this.getTick(symbol);
    return tick ? tick.receivedAt : null;
  }

  public getMetrics(): ProviderMetrics {
    return { ...this.metrics };
  }

  public getTick(symbol: string): ExternalPriceTick | null {
    const sym = symbol.toUpperCase();
    const tick = this.ticks.get(sym);
    if (!tick) return null;

    // USDTIDR moves slower on Binance Spot; allow 120s window when WS/REST keepalive is active
    const maxAgeMs = sym === 'USDTIDR' ? 120_000 : 15_000;
    const age = Date.now() - tick.receivedAt;
    const isFresh = age < maxAgeMs;

    return {
      ...tick,
      isFresh
    };
  }

  /**
   * Test/Mock hook to update tick directly (used in automated tests or simulated feeds)
   */
  public updateMockTick(symbol: string, lastPrice: number, bid?: number, ask?: number) {
    const now = Date.now();
    this.ticks.set(symbol.toUpperCase(), {
      provider: 'binance',
      symbol: symbol.toUpperCase(),
      lastPrice,
      bestBid: bid ?? (lastPrice * 0.9999),
      bestAsk: ask ?? (lastPrice * 1.0001),
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 12,
      isFresh: true,
      isValid: true
    });
  }
}
