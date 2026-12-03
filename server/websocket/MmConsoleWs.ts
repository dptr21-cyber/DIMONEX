/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/websocket/MmConsoleWs.ts
 * Dedicated Market Maker WebSocket Gateway (/ws/mm/v1) for console.dimonex.fun.
 * Runs inside dimonex-mm-api (and single-process preview), consuming Redis Pub/Sub
 * events from DIMONEX Core without touching Core's MatchingEngine memory.
 */

import type { IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  authenticateStatelessTokenAsync,
  extractTokenFromRequest,
} from '../auth/tokenVerifier.js';
import { redisClient } from '../db/redisClient.js';
import { MM_PUBSUB_CHANNELS, MM_REDIS_KEYS } from '../services/mmReadModelKeys.js';

interface MmWsClient {
  ws: WebSocket;
  userId?: string;
  userRole?: string;
  channels: Set<string>;
  isAlive: boolean;
}

const SOFT_BUFFER_LIMIT_BYTES = 1024 * 1024;
const HARD_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024;

function isMmOrAdminRole(role?: string): boolean {
  const r = String(role || '').toUpperCase();
  return r === 'MM' || r === 'ADMIN' || r === 'SUPERADMIN';
}

function isSuperRole(role?: string): boolean {
  const r = String(role || '').toUpperCase();
  return r === 'ADMIN' || r === 'SUPERADMIN';
}

export class MmConsoleWebSocketService {
  private wss: WebSocketServer | null = null;
  private clients: Set<MmWsClient> = new Set();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unsubscribers: Array<() => void> = [];
  private slowClientsDropped = 0;

  public getStats() {
    return {
      activeConnections: this.clients.size,
      slowClientsDropped: this.slowClientsDropped,
    };
  }

  private safeSend(client: MmWsClient, payload: unknown): boolean {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    const buffered = client.ws.bufferedAmount;
    if (buffered >= HARD_BUFFER_LIMIT_BYTES) {
      this.slowClientsDropped += 1;
      this.clients.delete(client);
      try { client.ws.terminate(); } catch {}
      return false;
    }
    if (buffered >= SOFT_BUFFER_LIMIT_BYTES) return false;
    try {
      const msg = typeof payload === 'string' ? payload : JSON.stringify(payload);
      client.ws.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  public initialize(wss: WebSocketServer): void {
    this.wss = wss;

    wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
      const client: MmWsClient = {
        ws,
        channels: new Set(),
        isAlive: true,
      };
      this.clients.add(client);

      ws.on('pong', () => {
        client.isAlive = true;
      });

      // Attempt cookie / Authorization / query-token authentication on handshake
      const urlObj = (() => {
        try {
          return new URL(req.url || '/', 'http://localhost');
        } catch {
          return null;
        }
      })();
      const queryToken = urlObj?.searchParams.get('token') || undefined;
      const initialToken = queryToken || extractTokenFromRequest(req);
      if (initialToken) {
        const principal = await authenticateStatelessTokenAsync(initialToken);
        if (principal && isMmOrAdminRole(principal.role)) {
          client.userId = principal.id;
          client.userRole = principal.role.toUpperCase();
          this.safeSend(client, { type: 'auth_ok', userId: client.userId, role: client.userRole });
        }
      }

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (!msg || typeof msg !== 'object') return;

          if (msg.action === 'ping') {
            this.safeSend(client, { type: 'pong', ts: Date.now() });
            return;
          }

          if (msg.action === 'auth' && typeof msg.token === 'string') {
            const clean = msg.token.startsWith('Bearer ') ? msg.token.slice(7).trim() : msg.token.trim();
            const principal = await authenticateStatelessTokenAsync(clean);
            if (!principal || !isMmOrAdminRole(principal.role)) {
              this.safeSend(client, {
                type: 'error',
                code: 'UNAUTHORIZED',
                message: 'MM or Admin authentication required for /ws/mm/v1',
              });
              return;
            }
            client.userId = principal.id;
            client.userRole = principal.role.toUpperCase();
            this.safeSend(client, { type: 'auth_ok', userId: client.userId, role: client.userRole });
            return;
          }

          if (msg.action === 'subscribe' && typeof msg.channel === 'string') {
            if (typeof msg.token === 'string' && !client.userId) {
              const clean = msg.token.startsWith('Bearer ') ? msg.token.slice(7).trim() : msg.token.trim();
              const principal = await authenticateStatelessTokenAsync(clean);
              if (principal && isMmOrAdminRole(principal.role)) {
                client.userId = principal.id;
                client.userRole = principal.role.toUpperCase();
              }
            }

            if (!client.userId || !isMmOrAdminRole(client.userRole)) {
              this.safeSend(client, {
                type: 'error',
                code: 'UNAUTHORIZED',
                channel: msg.channel,
                message: 'Authenticate with MM/ADMIN token before subscribing',
              });
              return;
            }

            const channel = msg.channel.trim();
            client.channels.add(channel);

            // Immediate initial snapshot from Redis read model
            if (channel === 'telemetry' || channel.startsWith('telemetry:')) {
              const snap = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.telemetry(60, 'ALL'));
              if (snap) {
                this.safeSend(client, {
                  type: 'telemetry',
                  channel,
                  ts: Date.now(),
                  data: snap,
                });
              }
            } else if (channel === 'bots') {
              const cached = await redisClient.cacheGetJson<{ bots: any[] }>(MM_REDIS_KEYS.bots);
              if (cached?.bots) {
                const visible = isSuperRole(client.userRole)
                  ? cached.bots
                  : cached.bots.filter((b: any) => b.ownerUserId === client.userId);
                this.safeSend(client, { type: 'bots_snapshot', channel, ts: Date.now(), data: visible });
              }
            } else if (channel === 'risk') {
              const risk = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.risk);
              if (risk) {
                this.safeSend(client, { type: 'risk_controls', channel, ts: Date.now(), data: risk });
              }
            } else if (channel === 'fx') {
              const fx = await redisClient.cacheGetJson<any>(MM_REDIS_KEYS.fx);
              if (fx) {
                this.safeSend(client, { type: 'fx_rate', channel, ts: Date.now(), ...fx });
              }
            }
          } else if (msg.action === 'unsubscribe' && typeof msg.channel === 'string') {
            client.channels.delete(msg.channel);
          }
        } catch {}
      });

      ws.on('close', () => this.clients.delete(client));
      ws.on('error', () => this.clients.delete(client));
    });

    // Subscribe to Redis Pub/Sub streams emitted by DIMONEX Core
    this.unsubscribers.push(
      redisClient.subscribe(MM_PUBSUB_CHANNELS.telemetry, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole(c.userRole)) continue;
          if (c.channels.has('telemetry') || c.channels.has('telemetry:ALL')) {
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
            if (!c.userId || !isMmOrAdminRole(c.userRole)) continue;
            if (!c.channels.has('bots') && !c.channels.has(`bot:${parsed?.bot?.id}`)) continue;
            if (isSuperRole(c.userRole) || ownerId === c.userId) {
              this.safeSend(c, raw);
            }
          }
        } catch {}
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.botLog, (raw) => {
        if (this.clients.size === 0) return;
        try {
          const parsed = JSON.parse(raw);
          for (const c of this.clients) {
            if (!c.userId || !isMmOrAdminRole(c.userRole)) continue;
            if (c.channels.has('logs') || c.channels.has(`bot:${parsed?.botId}`)) {
              this.safeSend(c, raw);
            }
          }
        } catch {}
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.risk, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole(c.userRole)) continue;
          if (c.channels.has('risk')) this.safeSend(c, raw);
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.threshold, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole(c.userRole)) continue;
          if (c.channels.has('thresholds')) this.safeSend(c, raw);
        }
      }),
      redisClient.subscribe(MM_PUBSUB_CHANNELS.fx, (raw) => {
        if (this.clients.size === 0) return;
        for (const c of this.clients) {
          if (!c.userId || !isMmOrAdminRole(c.userRole)) continue;
          if (c.channels.has('fx')) this.safeSend(c, raw);
        }
      })
    );

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          this.clients.delete(client);
          try { client.ws.terminate(); } catch {}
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
    this.heartbeatTimer.unref?.();
  }

  public shutdown(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const unsub of this.unsubscribers) {
      try { unsub(); } catch {}
    }
    this.unsubscribers = [];
    for (const client of this.clients) {
      try { client.ws.terminate(); } catch {}
    }
    this.clients.clear();
  }
}

export const mmConsoleWsService = new MmConsoleWebSocketService();
