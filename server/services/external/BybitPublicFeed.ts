/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * BybitPublicFeed.ts
 * Real-time public WebSocket feed adapter for Bybit Spot (v5 API).
 * Public endpoint: wss://stream.bybit.com/v5/public/spot
 */

import WebSocket from 'ws';
import { 
  ExternalMarketDataProvider, 
  ExternalPriceTick, 
  ProviderConnectionStatus, 
  ProviderMetrics 
} from './ExternalFeedTypes.js';

export class BybitPublicFeed implements ExternalMarketDataProvider {
  public readonly id = 'bybit' as const;
  public readonly name = 'Bybit Spot Public Stream';

  private ws: WebSocket | null = null;
  private status: ProviderConnectionStatus = 'DISCONNECTED';
  private symbols: Set<string> = new Set(['BTCUSDT', 'ETHUSDT']);
  private ticks: Map<string, ExternalPriceTick> = new Map();
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private endpoint = 'wss://stream.bybit.com/v5/public/spot';
  private intentionalDisconnect = false;

  private metrics: ProviderMetrics = {
    reconnectCount: 0,
    lastHeartbeat: Date.now(),
    messagesReceived: 0,
    lastMessageTimestamp: 0,
    avgLatencyMs: 0
  };

  constructor() {
    this.seedBaselineTicks();
  }

  private seedBaselineTicks() {
    const now = Date.now();
    this.ticks.set('BTCUSDT', {
      provider: 'bybit',
      symbol: 'BTCUSDT',
      lastPrice: 94855.00,
      bestBid: 94854.00,
      bestAsk: 94856.00,
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 18,
      isFresh: true,
      isValid: true
    });

    this.ticks.set('ETHUSDT', {
      provider: 'bybit',
      symbol: 'ETHUSDT',
      lastPrice: 2840.50,
      bestBid: 2840.10,
      bestAsk: 2840.90,
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 20,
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

    try {
      this.ws = new WebSocket(this.endpoint, {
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
      });

      this.ws.on('message', (data: WebSocket.Data) => {
        this.handleMessage(data);
      });

      this.ws.on('pong', () => {
        this.metrics.lastHeartbeat = Date.now();
      });

      this.ws.on('error', (err: Error) => {
        this.metrics.lastError = err.message;
        this.status = 'ERROR';
      });

      this.ws.on('close', () => {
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

  private startHeartbeat() {
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.pingInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ op: 'ping' }));
          this.ws.ping();
        } catch (_) {}
      }
    }, 15000);
    this.pingInterval.unref?.();
  }

  private cleanupSocket() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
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
      this.sendTopicBatch('subscribe', added);
    }
  }

  public syncSymbols(nextSymbols: string[]): void {
    const desired = new Set(
      nextSymbols.map(s => s.trim().toUpperCase()).filter(Boolean)
    );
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
      if (toRemove.length > 0) this.sendTopicBatch('unsubscribe', toRemove);
      if (toAdd.length > 0) this.sendTopicBatch('subscribe', toAdd);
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
      provider: 'bybit',
      symbol: sym,
      lastPrice,
      bestBid: lastPrice * 0.9999,
      bestAsk: lastPrice * 1.0001,
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 22,
      isFresh: true,
      isValid: true
    });
  }

  private sendTopicBatch(op: 'subscribe' | 'unsubscribe', targetSymbols: string[]) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || targetSymbols.length === 0) return;

    const args: string[] = [];
    for (const sym of targetSymbols) {
      args.push(`tickers.${sym}`);
      args.push(`publicTrade.${sym}`);
    }

    // Bybit v5 Spot limits subscribe args array to max 10 topics per message
    const chunkSize = 10;
    for (let i = 0; i < args.length; i += chunkSize) {
      const payload = {
        op,
        args: args.slice(i, i + chunkSize)
      };
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (_) {}
    }
  }

  private sendSubscriptions() {
    this.sendTopicBatch('subscribe', Array.from(this.symbols));
  }

  private handleMessage(data: WebSocket.Data) {
    try {
      const msg = JSON.parse(data.toString());
      this.metrics.messagesReceived++;
      const now = Date.now();
      this.metrics.lastMessageTimestamp = now;

      // Handle Bybit op responses (e.g. { op: "pong" }, { ret_msg: "pong" })
      if (msg.op === 'pong' || msg.ret_msg === 'pong') {
        this.metrics.lastHeartbeat = now;
        return;
      }

      // Handle tickers.<symbol> topic: { topic: "tickers.BTCUSDT", data: { symbol: "BTCUSDT", lastPrice: "94850.00", bid1Price: "...", ask1Price: "..." }, ts: 123456789 }
      if (msg.topic && msg.topic.startsWith('tickers.') && msg.data) {
        const d = msg.data;
        const symbol = (d.symbol || msg.topic.split('.')[1]).toUpperCase();
        const lastPrice = parseFloat(d.lastPrice || '0');
        const bestBid = parseFloat(d.bid1Price || (lastPrice * 0.9999).toFixed(2));
        const bestAsk = parseFloat(d.ask1Price || (lastPrice * 1.0001).toFixed(2));
        const exchangeTime = Number(msg.ts || now);
        const latency = Math.max(0, now - exchangeTime);

        if (lastPrice > 0) {
          const tick: ExternalPriceTick = {
            provider: 'bybit',
            symbol,
            lastPrice,
            bestBid,
            bestAsk,
            exchangeTimestamp: exchangeTime,
            receivedAt: now,
            latencyMs: latency,
            isFresh: true,
            isValid: bestBid > 0 && bestAsk >= bestBid
          };
          this.ticks.set(symbol, tick);
        }
        return;
      }

      // Handle publicTrade.<symbol> topic: { topic: "publicTrade.BTCUSDT", data: [{ p: "94850.00", T: 123456789 }] }
      if (msg.topic && msg.topic.startsWith('publicTrade.') && Array.isArray(msg.data) && msg.data.length > 0) {
        const trade = msg.data[0];
        const symbol = (trade.s || msg.topic.split('.')[1]).toUpperCase();
        const lastPrice = parseFloat(trade.p);
        const exchangeTime = Number(trade.T || msg.ts || now);
        const latency = Math.max(0, now - exchangeTime);
        const prev = this.ticks.get(symbol);

        if (lastPrice > 0) {
          const tick: ExternalPriceTick = {
            provider: 'bybit',
            symbol,
            lastPrice,
            bestBid: prev?.bestBid || (lastPrice * 0.9999),
            bestAsk: prev?.bestAsk || (lastPrice * 1.0001),
            exchangeTimestamp: exchangeTime,
            receivedAt: now,
            latencyMs: latency,
            isFresh: true,
            isValid: true
          };
          this.ticks.set(symbol, tick);
        }
      }
    } catch (_) {}
  }

  private scheduleReconnect() {
    if (this.intentionalDisconnect || this.reconnectTimer) return;
    this.reconnectAttempts++;
    this.metrics.reconnectCount++;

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

    const age = Date.now() - tick.receivedAt;
    const isFresh = age < 15000;

    return {
      ...tick,
      isFresh
    };
  }

  /**
   * Test/Mock hook to update tick directly
   */
  public updateMockTick(symbol: string, lastPrice: number, bid?: number, ask?: number) {
    const now = Date.now();
    this.ticks.set(symbol.toUpperCase(), {
      provider: 'bybit',
      symbol: symbol.toUpperCase(),
      lastPrice,
      bestBid: bid ?? (lastPrice * 0.9999),
      bestAsk: ask ?? (lastPrice * 1.0001),
      exchangeTimestamp: now,
      receivedAt: now,
      latencyMs: 14,
      isFresh: true,
      isValid: true
    });
  }
}
