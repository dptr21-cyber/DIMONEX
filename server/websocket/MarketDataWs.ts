/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * MarketDataWs.ts
 * Real-time WebSocket market data gateway for DIMONEX.
 * Features:
 * - Token-verified authentication for private channels (orders:*, bots:*, modular_bots:*, notifications:*)
 * - Sequence-numbered snapshot + incremental L2 depth delta broadcasts
 * - Per-client backpressure protection & slow-client eviction (>2MB buffer)
 * - 15s ping/pong heartbeat reaper
 */

import { WebSocketServer, WebSocket } from 'ws';
import { matchingEngine } from '../engine/MatchingEngine.js';
import { db } from '../db/database.js';
import { AuthService } from '../auth/AuthService.js';
import { Trade, Order } from '../db/types.js';

interface ClientSubscription {
  ws: WebSocket;
  channels: Set<string>;
  userId?: string;
  userRole?: string;
  isAlive: boolean;
}

const SOFT_BUFFER_LIMIT_BYTES = 1024 * 1024; // 1 MB backpressure skip threshold
const HARD_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024; // 2 MB slow-client disconnect threshold

export class MarketDataWebSocketService {
  private wss: WebSocketServer | null = null;
  private clients: Set<ClientSubscription> = new Set();
  private depthInterval: NodeJS.Timeout | null = null;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private lastBroadcastDepthSeq: Map<string, number> = new Map();
  private botProvider?: (userId: string) => any[];
  private modularBotsProvider?: (userId: string) => any[];
  private slowClientsDropped = 0;

  setBotProvider(fn: (userId: string) => any[]) {
    this.botProvider = fn;
  }

  setModularBotsProvider(fn: (userId: string) => any[]) {
    this.modularBotsProvider = fn;
  }

  public getConnectionStats() {
    return {
      activeConnections: this.clients.size,
      slowClientsDropped: this.slowClientsDropped,
    };
  }

  private safeSend(client: ClientSubscription, message: string): boolean {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    const buffered = client.ws.bufferedAmount;
    if (buffered >= HARD_BUFFER_LIMIT_BYTES) {
      this.slowClientsDropped += 1;
      this.clients.delete(client);
      try {
        client.ws.terminate();
      } catch {}
      return false;
    }
    if (buffered >= SOFT_BUFFER_LIMIT_BYTES) {
      return false;
    }
    try {
      client.ws.send(message);
      return true;
    } catch {
      return false;
    }
  }

  private isPrivateChannel(channel: string): boolean {
    return (
      channel.startsWith('orders:') ||
      channel === 'orders' ||
      channel.startsWith('bots:') ||
      channel === 'bots' ||
      channel.startsWith('modular_bots:') ||
      channel === 'modular_bots' ||
      channel.startsWith('notifications:') ||
      channel === 'notifications'
    );
  }

  private authenticateSubscription(sub: ClientSubscription, token?: string): boolean {
    if (typeof token === 'string' && token.trim().length > 0) {
      const cleanToken = token.startsWith('Bearer ') ? token.slice(7).trim() : token.trim();
      const verified = AuthService.authenticateToken(cleanToken);
      if (verified) {
        sub.userId = verified.id;
        sub.userRole = (verified.role || '').toUpperCase();
        return true;
      }
      return false;
    }
    return Boolean(sub.userId);
  }

  private canSubscribePrivateChannel(sub: ClientSubscription, channel: string): boolean {
    if (!sub.userId) return false;
    const isAdmin = sub.userRole === 'ADMIN' || sub.userRole === 'SUPERADMIN';
    if (!channel.includes(':')) {
      return channel === 'bots' || channel === 'modular_bots'
        ? isAdmin || sub.userRole === 'MM'
        : isAdmin;
    }
    const targetUserId = channel.split(':')[1];
    return isAdmin || targetUserId === sub.userId;
  }

  initialize(wss: WebSocketServer) {
    this.wss = wss;

    wss.on('connection', (ws: WebSocket) => {
      const sub: ClientSubscription = { ws, channels: new Set(['ticker']), isAlive: true };
      this.clients.add(sub);

      ws.on('pong', () => {
        sub.isAlive = true;
      });

      // Send initial ticker snapshot
      this.safeSend(sub, JSON.stringify({
        type: 'snapshot',
        channel: 'ticker',
        data: Array.from(db.tradingPairs.values())
      }));

      ws.on('message', (message: string) => {
        try {
          const payload = JSON.parse(message.toString());
          if (!payload || typeof payload !== 'object') return;

          if (payload.action === 'ping') {
            this.safeSend(sub, JSON.stringify({ type: 'pong', ts: Date.now() }));
            return;
          }

          if (payload.action === 'auth' && typeof payload.token === 'string') {
            const ok = this.authenticateSubscription(sub, payload.token);
            this.safeSend(sub, JSON.stringify(
              ok
                ? { type: 'auth_ok', userId: sub.userId }
                : { type: 'error', code: 'UNAUTHORIZED', message: 'Invalid WebSocket authentication token' }
            ));
            return;
          }

          if (payload.action === 'subscribe' && typeof payload.channel === 'string') {
            const channel = payload.channel;

            if (payload.token) {
              this.authenticateSubscription(sub, payload.token);
            }

            if (this.isPrivateChannel(channel)) {
              if (!this.canSubscribePrivateChannel(sub, channel)) {
                this.safeSend(sub, JSON.stringify({
                  type: 'error',
                  code: 'UNAUTHORIZED',
                  channel,
                  message: 'Authentication required or unauthorized for private channel'
                }));
                return;
              }
            }

            sub.channels.add(channel);

            // Send immediate snapshot + seq if depth subscribed
            if (channel.startsWith('depth:')) {
              const pairId = channel.split(':')[1];
              const book = matchingEngine.getOrderBook(pairId);
              const depthData = book.getDepth(60);
              this.safeSend(sub, JSON.stringify({
                type: 'depth',
                pairId,
                channel,
                seq: book.eventSequence,
                data: depthData
              }));
            }

            // Send immediate bot snapshot if bot channel subscribed (only for verified user)
            if ((channel.startsWith('bots:') || channel === 'bots') && sub.userId) {
              const requestedId = channel.includes(':') ? channel.split(':')[1] : sub.userId;
              const isAdmin = sub.userRole === 'ADMIN' || sub.userRole === 'SUPERADMIN';
              const targetUserId = isAdmin ? requestedId : sub.userId;
              if (targetUserId && this.botProvider) {
                const userBots = this.botProvider(targetUserId);
                this.safeSend(sub, JSON.stringify({
                  type: 'bot_snapshot',
                  channel,
                  data: userBots
                }));
              }
            }

            if ((channel.startsWith('modular_bots:') || channel === 'modular_bots') && sub.userId) {
              const requestedId = channel.includes(':') ? channel.split(':')[1] : sub.userId;
              const isAdmin = sub.userRole === 'ADMIN' || sub.userRole === 'SUPERADMIN';
              const targetUserId = isAdmin ? requestedId : sub.userId;
              if (targetUserId && this.modularBotsProvider) {
                this.safeSend(sub, JSON.stringify({
                  type: 'modular_bot_snapshot',
                  channel,
                  data: this.modularBotsProvider(targetUserId)
                }));
              }
            }
          } else if (payload.action === 'unsubscribe' && typeof payload.channel === 'string') {
            sub.channels.delete(payload.channel);
          }
        } catch {
          // ignore malformed ws messages
        }
      });

      ws.on('close', () => {
        this.clients.delete(sub);
      });

      ws.on('error', () => {
        this.clients.delete(sub);
      });
    });

    // 15s WebSocket Ping/Pong Heartbeat Reaper
    this.heartbeatInterval = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          this.clients.delete(client);
          try {
            client.ws.terminate();
          } catch {}
          continue;
        }
        client.isAlive = false;
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.ping();
          }
        } catch {}
      }
    }, 15_000);
    this.heartbeatInterval.unref?.();

    // 250ms Periodic Depth broadcast (dirty-checked via OrderBook.eventSequence)
    this.depthInterval = setInterval(() => {
      this.broadcastPeriodicDepth();
    }, 250);
    this.depthInterval.unref?.();
  }

  private pendingDepthPairs: Set<string> = new Set();
  private depthFlushScheduled = false;

  public shutdown(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.depthInterval) {
      clearInterval(this.depthInterval);
      this.depthInterval = null;
    }
    this.pendingDepthPairs.clear();
    this.depthFlushScheduled = false;
  }

  private hasActiveChannelSubscribers(channel: string): boolean {
    if (this.clients.size === 0) return false;
    for (const client of this.clients) {
      if (client.channels.has(channel) && client.ws.readyState === WebSocket.OPEN) {
        return true;
      }
    }
    return false;
  }

  private broadcastPeriodicDepth() {
    if (this.clients.size === 0) return;

    for (const [pairId] of db.tradingPairs.entries()) {
      const channel = `depth:${pairId}`;
      let hasSubscribers = false;

      for (const client of this.clients) {
        if (client.channels.has(channel) && client.ws.readyState === WebSocket.OPEN) {
          hasSubscribers = true;
          break;
        }
      }

      if (hasSubscribers) {
        const book = matchingEngine.getOrderBook(pairId);
        const prevSeq = this.lastBroadcastDepthSeq.get(pairId);
        if (prevSeq !== undefined && prevSeq === book.eventSequence) {
          continue;
        }
        this.lastBroadcastDepthSeq.set(pairId, book.eventSequence);
        const depth = book.getDepth(60);
        const delta = book.consumeDepthDeltas();
        this.broadcast(channel, { type: 'depth', pairId, seq: book.eventSequence, delta, data: depth });
      }
    }
  }

  broadcastDepth(pairId: string) {
    if (this.clients.size === 0) return;
    if (!this.hasActiveChannelSubscribers(`depth:${pairId}`)) return;
    this.pendingDepthPairs.add(pairId);
    if (this.depthFlushScheduled) return;
    this.depthFlushScheduled = true;
    queueMicrotask(() => {
      this.depthFlushScheduled = false;
      if (this.clients.size === 0 || this.pendingDepthPairs.size === 0) {
        this.pendingDepthPairs.clear();
        return;
      }
      const pairs = Array.from(this.pendingDepthPairs);
      this.pendingDepthPairs.clear();
      for (const pid of pairs) {
        const channel = `depth:${pid}`;
        if (!this.hasActiveChannelSubscribers(channel)) continue;
        const book = matchingEngine.getOrderBook(pid);
        this.lastBroadcastDepthSeq.set(pid, book.eventSequence);
        const depth = book.getDepth(60);
        const delta = book.consumeDepthDeltas();
        this.broadcast(channel, { type: 'depth', pairId: pid, seq: book.eventSequence, delta, data: depth });
      }
    });
  }

  broadcastTicker(pair?: any) {
    if (pair && this.clients.size > 0) {
      this.broadcast('ticker', { type: 'ticker', pair });
    }
  }

  broadcastTickerSnapshot() {
    if (this.clients.size === 0) return;
    this.broadcast('ticker', {
      type: 'snapshot',
      data: Array.from(db.tradingPairs.values())
    });
  }

  broadcast(arg1: string | any, arg2?: any) {
    if (this.clients.size === 0) return;
    let channel: string;
    let payload: any;
    if (typeof arg1 === 'string') {
      channel = arg1;
      payload = arg2 || {};
    } else {
      payload = arg1 || {};
      channel = payload.channel || 'ticker';
    }
    const message = JSON.stringify({ channel, ...payload });
    for (const client of this.clients) {
      if (client.channels.has(channel) || channel === 'ticker') {
        this.safeSend(client, message);
      }
    }
  }

  broadcastTrade(trade: Trade) {
    if (this.clients.size === 0) return;
    this.broadcast(`trades:${trade.pairId}`, { type: 'trade', data: trade });
    this.broadcast(`kline:${trade.pairId}`, { type: 'kline', data: trade });
    this.broadcast('ticker', {
      type: 'ticker',
      pair: db.tradingPairs.get(trade.pairId)
    });

    // Notify authenticated owner(s) of fill
    for (const client of this.clients) {
      if (!client.userId) continue;
      if (client.userId === trade.makerUserId || client.userId === trade.takerUserId) {
        this.safeSend(client, JSON.stringify({
          type: 'trade_notification',
          channel: `orders:${client.userId}`,
          data: trade
        }));
      }
    }
  }

  broadcastOrderUpdate(order: Order) {
    if (this.clients.size === 0) return;
    const channel = `orders:${order.userId}`;
    let msg: string | null = null;
    for (const client of this.clients) {
      if (!client.userId) continue;
      const isAdmin = client.userRole === 'ADMIN' || client.userRole === 'SUPERADMIN';
      if (client.userId === order.userId || (isAdmin && client.channels.has(channel))) {
        if (msg === null) {
          msg = JSON.stringify({
            type: 'order_update',
            channel,
            data: order
          });
        }
        this.safeSend(client, msg);
      }
    }
  }

  broadcastBotUpdate(bot: any) {
    if (this.clients.size === 0) return;
    const channel = `bots:${bot.userId}`;
    let message: string | null = null;
    for (const client of this.clients) {
      if (!client.userId) continue;
      const isAdmin = client.userRole === 'ADMIN' || client.userRole === 'SUPERADMIN';
      if (
        client.userId === bot.userId ||
        client.channels.has(channel) ||
        (isAdmin && client.channels.has('bots'))
      ) {
        if (message === null) {
          message = JSON.stringify({
            type: 'bot_updated',
            channel,
            data: bot
          });
        }
        this.safeSend(client, message);
      }
    }
  }

  broadcastBotStopped(botId: string, userId: string, bot?: any) {
    if (this.clients.size === 0) return;
    const channel = `bots:${userId}`;
    let message: string | null = null;
    for (const client of this.clients) {
      if (!client.userId) continue;
      const isAdmin = client.userRole === 'ADMIN' || client.userRole === 'SUPERADMIN';
      if (
        client.userId === userId ||
        client.channels.has(channel) ||
        (isAdmin && client.channels.has('bots'))
      ) {
        if (message === null) {
          message = JSON.stringify({
            type: 'bot_stopped',
            channel,
            data: bot || { id: botId, status: 'STOPPED' }
          });
        }
        this.safeSend(client, message);
      }
    }
  }

  broadcastAssetsUpdated(assets: any[]) {
    if (this.clients.size === 0) return;
    const message = JSON.stringify({
      type: 'assets_updated',
      channel: 'ticker',
      data: assets
    });
    for (const client of this.clients) {
      this.safeSend(client, message);
    }
  }

  broadcastUserNotification(userId: string, notification: any) {
    if (this.clients.size === 0) return;
    const channel = `notifications:${userId}`;
    let message: string | null = null;
    for (const client of this.clients) {
      if (!client.userId) continue;
      if (client.userId === userId || client.channels.has(channel)) {
        if (message === null) {
          message = JSON.stringify({
            type: 'user_notification',
            channel,
            data: notification
          });
        }
        this.safeSend(client, message);
      }
    }
  }

  broadcastAnnouncementPublished(announcement: any) {
    if (this.clients.size === 0) return;
    const message = JSON.stringify({
      type: 'announcement_published',
      channel: 'announcements',
      data: announcement
    });
    for (const client of this.clients) {
      this.safeSend(client, message);
    }
  }

  broadcastModularBotUpdate(bot: any) {
    const channel = `modular_bots:${bot.ownerUserId}`;
    const message = JSON.stringify({
      type: 'modular_bot_updated',
      channel,
      data: bot,
    });
    for (const client of this.clients) {
      if (!client.userId) continue;
      const isAdmin = client.userRole === 'ADMIN' || client.userRole === 'SUPERADMIN';
      if (
        client.userId === bot.ownerUserId ||
        client.channels.has(channel) ||
        (isAdmin && client.channels.has('modular_bots'))
      ) {
        this.safeSend(client, message);
      }
    }
  }

  broadcastModularSignal(userId: string, signal: any) {
    const channel = `modular_bots:${userId}`;
    const message = JSON.stringify({
      type: 'modular_bot_signal',
      channel,
      data: signal,
    });
    for (const client of this.clients) {
      if (!client.userId) continue;
      const isAdmin = client.userRole === 'ADMIN' || client.userRole === 'SUPERADMIN';
      if (
        client.userId === userId ||
        client.channels.has(channel) ||
        (isAdmin && client.channels.has('modular_bots'))
      ) {
        this.safeSend(client, message);
      }
    }
  }

  broadcastModularExecution(userId: string, execution: any) {
    const channel = `modular_bots:${userId}`;
    const message = JSON.stringify({
      type: 'modular_bot_execution',
      channel,
      data: execution,
    });
    for (const client of this.clients) {
      if (!client.userId) continue;
      const isAdmin = client.userRole === 'ADMIN' || client.userRole === 'SUPERADMIN';
      if (
        client.userId === userId ||
        client.channels.has(channel) ||
        (isAdmin && client.channels.has('modular_bots'))
      ) {
        this.safeSend(client, message);
      }
    }
  }
}

export const marketWsService = new MarketDataWebSocketService();
