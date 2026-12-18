/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/services/MmReadModelPublisher.ts
 * Runs inside DIMONEX Core (dimonex-exchange) to project non-blocking MM read models
 * into Redis and emit real-time Redis Pub/Sub events for dimonex-mm-api & /ws/mm/v1.
 */

import { db } from '../db/database.js';
import { redisClient } from '../db/redisClient.js';
import { engineTelemetry } from '../engine/EngineTelemetry.js';
import { priceAggregatorService } from './external/PriceAggregatorService.js';
import { fxConversionService } from './external/FxConversionService.js';
import { priceThresholdService } from './PriceThresholdService.js';
import { MM_REDIS_KEYS, MM_PUBSUB_CHANNELS } from './mmReadModelKeys.js';

export { MM_REDIS_KEYS, MM_PUBSUB_CHANNELS };

class MmReadModelPublisher {
  private timer: NodeJS.Timeout | null = null;
  private isPublishing = false;
  private lastBotsVersion = -1;
  private lastBotsCount = -1;
  private lastRiskHash = '';
  private lastFxTimestamp = 0;
  private lastSlowSyncAt = 0;
  private lastPairsWriteAt = 0;

  public start(): void {
    if (this.timer) return;
    // Publish initial snapshot immediately, then every 1000ms
    void this.publishTick();
    this.timer = setInterval(() => {
      void this.publishTick();
    }, 1000);
    this.timer.unref?.();
    console.log('[DIMONEX Core] MmReadModelPublisher aktif (interval 1000ms -> Redis Read Models & Pub/Sub).');
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async publishBotUpdate(bot: any): Promise<void> {
    try {
      await redisClient.publish(MM_PUBSUB_CHANNELS.botUpdate, {
        type: 'bot_update',
        ts: Date.now(),
        bot,
      });
      await this.publishBotsSnapshot();
    } catch {}
  }

  public async publishBotLog(botId: string, log: any): Promise<void> {
    try {
      await redisClient.publish(MM_PUBSUB_CHANNELS.botLog, {
        type: 'bot_log',
        ts: Date.now(),
        botId,
        log,
      });
    } catch {}
  }

  public async publishThresholdEvent(event: any): Promise<void> {
    try {
      await redisClient.publish(MM_PUBSUB_CHANNELS.threshold, {
        type: 'threshold_triggered',
        ts: Date.now(),
        event,
      });
      const triggers = priceThresholdService.listTriggers();
      const events = priceThresholdService.listEvents(undefined, 80);
      await redisClient.cacheSetJson(MM_REDIS_KEYS.thresholds, { triggers, events, updatedAt: Date.now() }, 15_000);
    } catch {}
  }

  private async publishBotsSnapshot(): Promise<void> {
    const bots = Array.from(db.botInstances.values()).sort((a, b) => b.createdAt - a.createdAt);
    await redisClient.cacheSetJson(MM_REDIS_KEYS.bots, { bots, updatedAt: Date.now() }, 15_000);
    this.lastBotsVersion = db.botsVersion;
    this.lastBotsCount = db.botInstances.size;
  }

  private async publishTick(): Promise<void> {
    if (this.isPublishing) return;
    // Skip read-model Redis projections completely when Redis is disabled/disconnected
    // (local fallback HTTP callers hit Core /api/mm directly without reading Redis projections).
    if (!redisClient.isConnected()) return;
    this.isPublishing = true;
    try {
      const now = Date.now();
      // 1. Telemetry read model + Pub/Sub stream (standard 60s ALL window)
      const telemetry60 = engineTelemetry.getTelemetry(60, 'ALL');
      await Promise.all([
        redisClient.cacheSetJson(MM_REDIS_KEYS.telemetry(60, 'ALL'), telemetry60, 10_000),
        redisClient.publish(MM_PUBSUB_CHANNELS.telemetry, {
          type: 'telemetry',
          ts: now,
          windowSec: 60,
          pairId: 'ALL',
          data: telemetry60,
        }),
      ]);

      // 2. Bots snapshot if dirty
      if (this.lastBotsVersion !== db.botsVersion || this.lastBotsCount !== db.botInstances.size) {
        await this.publishBotsSnapshot();
      }

      // 3. Risk controls if dirty
      const riskStr = JSON.stringify(db.riskControls);
      if (riskStr !== this.lastRiskHash) {
        this.lastRiskHash = riskStr;
        await redisClient.cacheSetJson(MM_REDIS_KEYS.risk, db.riskControls, 15_000);
        await redisClient.publish(MM_PUBSUB_CHANNELS.risk, {
          type: 'risk_controls',
          ts: now,
          data: db.riskControls,
        });
      }

      // 4. FX rate (publish event immediately on change; refresh Redis cache every 5s or on change)
      const fxRate = fxConversionService.getCurrentRate();
      const fxChanged = Boolean(fxRate && fxRate.updatedAt !== this.lastFxTimestamp);
      if (fxChanged || now - this.lastSlowSyncAt >= 5_000) {
        this.lastSlowSyncAt = now;
        const fxStatusPayload = {
          effectiveRateIdr: fxRate.rate,
          source: fxRate.source,
          status: fxRate.isStale ? 'STALE' : 'ACTIVE',
          isStale: fxRate.isStale,
          updatedAt: fxRate.updatedAt,
          validUntil: fxRate.validUntil,
          updatedBy: fxRate.updatedBy,
          notes: fxRate.notes,
          currentRate: fxRate,
          config: fxConversionService.getConfig(),
          providerDiagnostics: fxConversionService.getProviderDiagnostics(),
          history: fxConversionService.getAuditHistory(),
        };
        if (fxChanged) {
          this.lastFxTimestamp = fxRate.updatedAt;
          await redisClient.publish(MM_PUBSUB_CHANNELS.fx, {
            type: 'fx_rate',
            ts: now,
            rateRecord: fxRate,
            status: fxStatusPayload,
          });
        }
        await redisClient.cacheSetJson(
          MM_REDIS_KEYS.fx,
          { rateRecord: fxRate, status: fxStatusPayload, updatedAt: now },
          15_000
        );

        const providersStatus = priceAggregatorService.getProvidersStatus();
        const whitelistItems = Array.from(db.externalWsWhitelist.values())
          .filter((entry) => entry.enabled)
          .map((entry) => {
            const snap = priceAggregatorService.getSymbolSnapshot(entry.symbol, 'AGGREGATED');
            return {
              ...entry,
              binancePrice: snap.binancePrice,
              bybitPrice: snap.bybitPrice,
              binanceFresh: snap.binanceFresh,
              bybitFresh: snap.bybitFresh,
            };
          });

        await redisClient.cacheSetJson(
          MM_REDIS_KEYS.externalFeeds,
          {
            ...providersStatus,
            items: whitelistItems,
            binanceStatus: priceAggregatorService.binance.getConnectionStatus(),
            bybitStatus: priceAggregatorService.bybit.getConnectionStatus(),
            whitelist: Array.from(db.externalWsWhitelist.values()),
            updatedAt: now,
          },
          15_000
        );
      }

      // 5. Thresholds + Pairs summary refreshed every 3s (10s TTL) instead of every 1s
      if (now - this.lastPairsWriteAt >= 3_000) {
        this.lastPairsWriteAt = now;
        await Promise.all([
          redisClient.cacheSetJson(
            MM_REDIS_KEYS.thresholds,
            {
              triggers: priceThresholdService.listTriggers(),
              events: priceThresholdService.listEvents(undefined, 80),
              updatedAt: now,
            },
            15_000
          ),
          redisClient.cacheSetJson(
            MM_REDIS_KEYS.pairs,
            Array.from(db.tradingPairs.values()),
            15_000
          ),
        ]);
      }
    } catch (err: any) {
      console.warn('[DIMONEX Core] MmReadModelPublisher tick warning:', err?.message || err);
    } finally {
      this.isPublishing = false;
    }
  }
}

export const mmReadModelPublisher = new MmReadModelPublisher();
