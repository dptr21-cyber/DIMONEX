/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * FxConversionService.ts
 * USDT/IDR FX Conversion Engine with Admin Manual Overrides, CoinMarketCap Live Feed,
 * Configurable Sync Interval for API Quota Saving, Safeguards, and Cryptographic Audit History.
 * 
 * Formula Spot Price Conversion:
 * BTC/IDR = BTC/USDT × USDT/IDR
 * ETH/IDR = ETH/USDT × USDT/IDR
 * SOL/IDR = SOL/USDT × USDT/IDR
 */

import crypto from 'crypto';
import dns from 'node:dns';
import { db } from '../../db/database.js';
import {
  FxRateRecord,
  FxRateAuditEntry,
  FxConversionConfig,
  FxSourceMode,
  FxRateSource,
} from './ExternalFeedTypes.js';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const FX_FETCH_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'DIMONEX-FX-Engine/1.0',
};

export interface BinanceWsFxTickInfo {
  rate: number;
  bestBid?: number;
  bestAsk?: number;
  receivedAt: number;
  isFresh: boolean;
  isValid: boolean;
  wsStatus?: string;
  lastError?: string;
}

export class FxConversionService {
  private currentRate: FxRateRecord;
  private auditHistory: FxRateAuditEntry[] = [];
  private maxChangeWithoutConfirmPct = 10.0; // 10% max jump without explicit confirmation
  private config: FxConversionConfig;
  private backgroundTimer: NodeJS.Timeout | null = null;
  private cmcRateLimitedUntil = 0;
  private hasLoggedCmcQuota = false;
  private providerCooldownUntil: Map<string, number> = new Map();
  private providerCooldownLogged: Set<string> = new Set();
  private providerLastError: Map<string, string> = new Map();
  private lastCoinGeckoRate: number | null = null;
  private lastCoinGeckoFetchedAt = 0;
  private lastBinanceRestRate: number | null = null;
  private lastBinanceRestFetchedAt = 0;
  private binanceWsTickProvider: (() => BinanceWsFxTickInfo | null) | null = null;
  private binanceWsSnapshotRefresher: (() => Promise<BinanceWsFxTickInfo | null>) | null = null;
  private lastBinanceWsSyncAt = 0;
  private inFlightSyncPromise: Promise<{
    success: boolean;
    rateRecord?: FxRateRecord;
    error?: string;
    source?: string;
    cached?: boolean;
    message?: string;
  }> | null = null;

  constructor() {
    const now = Date.now();
    // Default initial baseline rate before first live fetch resolves
    this.currentRate = {
      rate: 16350.00,
      source: 'SYSTEM_DEFAULT',
      updatedBy: 'system@dimonex.id',
      updatedAt: now,
      validUntil: now + 48 * 60 * 60 * 1000,
      isStale: false,
      notes: 'Initial production baseline USDT/IDR rate.'
    };

    // Default configuration: 15 minutes sync interval, AUTO (CoinGecko primary with Binance WS failover).
    this.config = {
      preferredSource: 'AUTO',
      syncIntervalMinutes: 15,
      isManualLocked: false,
      lastCmcFetchTimestamp: 0,
      nextCmcFetchTimestamp: 0,
      cmcApiCallsCount: 0,
      quotaSavedCount: 0
    };

    const initialAudit: FxRateAuditEntry = {
      id: `fx-audit-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      actor: 'system@dimonex.id',
      previousRate: 16350.00,
      newRate: 16350.00,
      percentChange: 0,
      source: 'SYSTEM_DEFAULT',
      notes: 'Initial baseline setup',
      hash: this.computeAuditHash('system@dimonex.id', 16350, 16350, now, 'SYSTEM_DEFAULT')
    };
    this.auditHistory.push(initialAudit);

    this.hydrateFromDatabase();
    this.startBackgroundSync();
  }

  public hydrateFromDatabase(): void {
    const saved = db.fxSettings;
    if (!saved) return;
    if (
      saved.preferredSource === 'AUTO' ||
      saved.preferredSource === 'COINGECKO' ||
      saved.preferredSource === 'BINANCE_WS' ||
      saved.preferredSource === 'COINMARKETCAP'
    ) {
      this.config.preferredSource = saved.preferredSource;
    }
    if (typeof saved.syncIntervalMinutes === 'number' && Number.isFinite(saved.syncIntervalMinutes)) {
      this.config.syncIntervalMinutes = Math.max(0, Math.trunc(saved.syncIntervalMinutes));
    }
    if (typeof saved.isManualLocked === 'boolean') {
      this.config.isManualLocked = saved.isManualLocked;
    }
    if (saved.currentRate && this.isValidIdrRate(saved.currentRate.rate)) {
      this.currentRate = {
        rate: saved.currentRate.rate,
        source: (saved.currentRate.source as FxRateSource) || 'SYSTEM_DEFAULT',
        updatedBy: saved.currentRate.updatedBy || 'system@dimonex.id',
        updatedAt: saved.currentRate.updatedAt || Date.now(),
        validUntil: saved.currentRate.validUntil || Date.now() + 24 * 60 * 60 * 1000,
        isStale: Date.now() > (saved.currentRate.validUntil || 0),
        notes: saved.currentRate.notes,
      };
    }
  }

  private persistFxSettings(): void {
    db.fxSettings = {
      preferredSource: this.config.preferredSource,
      syncIntervalMinutes: this.config.syncIntervalMinutes,
      isManualLocked: this.config.isManualLocked,
      currentRate: {
        rate: this.currentRate.rate,
        source: this.currentRate.source,
        updatedBy: this.currentRate.updatedBy,
        updatedAt: this.currentRate.updatedAt,
        validUntil: this.currentRate.validUntil,
        notes: this.currentRate.notes,
      },
    };
    db.scheduleSave();
  }

  /**
   * Cryptographic hash verification for immutable audit log integrity
   */
  private computeAuditHash(actor: string, prev: number, next: number, ts: number, source: string): string {
    return crypto.createHash('sha256')
      .update(`${actor}:${prev}:${next}:${ts}:${source}:dimonex-fx-v1`)
      .digest('hex');
  }

  /**
   * Background runner to periodically sync rate based on configured interval
   */
  private startBackgroundSync() {
    if (this.backgroundTimer) clearInterval(this.backgroundTimer);
    this.backgroundTimer = setInterval(async () => {
      const now = Date.now();
      if (!this.config.isManualLocked && this.config.syncIntervalMinutes > 0) {
        if (now >= this.config.nextCmcFetchTimestamp) {
          try {
            await this.fetchAndSyncLiveRate('system-cron@dimonex.id', 6, false);
          } catch (e: any) {
            console.warn('[FxConversionService] Background auto-sync tick failed:', e?.message);
          }
        }
      }
    }, 60000); // Check every 60 seconds (cache saver skips actual API calls within syncIntervalMinutes)
    this.backgroundTimer.unref?.();
  }

  public shutdown(): void {
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
  }

  public isCmcQuotaExhausted(now = Date.now()): boolean {
    return now < this.cmcRateLimitedUntil;
  }

  /**
   * Mark CoinMarketCap API key as quota-exhausted (defaults to 12 hours backoff).
   * Returns true only on the first transition into exhausted state so callers log once cleanly.
   */
  public markCmcQuotaExhausted(cooldownMs = 12 * 60 * 60 * 1000): boolean {
    const now = Date.now();
    const wasActive = now < this.cmcRateLimitedUntil;
    this.cmcRateLimitedUntil = Math.max(this.cmcRateLimitedUntil, now + cooldownMs);
    if (!wasActive && !this.hasLoggedCmcQuota) {
      this.hasLoggedCmcQuota = true;
      return true;
    }
    return false;
  }

  /**
   * Get current active FX rate record with freshness validation
   */
  public getCurrentRate(): FxRateRecord {
    const now = Date.now();
    const isExpired = now > this.currentRate.validUntil;
    return {
      ...this.currentRate,
      isStale: isExpired
    };
  }

  /**
   * Get current configuration
   */
  public getConfig(): FxConversionConfig {
    return { ...this.config };
  }

  /**
   * Update configuration (Preferred FX source, Sync interval, Manual lock)
   */
  public updateConfig(newConfig: Partial<FxConversionConfig>, actorEmail: string): FxConversionConfig {
    if (
      newConfig.preferredSource === 'AUTO' ||
      newConfig.preferredSource === 'COINGECKO' ||
      newConfig.preferredSource === 'BINANCE_WS' ||
      newConfig.preferredSource === 'COINMARKETCAP'
    ) {
      this.config.preferredSource = newConfig.preferredSource;
      this.config.lastError = undefined;
    }
    if (newConfig.syncIntervalMinutes !== undefined) {
      const minutes = Math.max(0, parseInt(String(newConfig.syncIntervalMinutes), 10));
      this.config.syncIntervalMinutes = Number.isFinite(minutes) ? minutes : 15;
      const now = Date.now();
      this.config.nextCmcFetchTimestamp = this.config.syncIntervalMinutes > 0 ? now + this.config.syncIntervalMinutes * 60 * 1000 : 0;
    }
    if (newConfig.isManualLocked !== undefined) {
      this.config.isManualLocked = Boolean(newConfig.isManualLocked);
    }

    db.auditLogs.unshift({
      id: `audit-${crypto.randomUUID().slice(0, 8)}`,
      actorId: actorEmail,
      action: 'FX_CONFIG_UPDATE',
      resource: 'USDT-IDR',
      details: `Konfigurasi FX diubah: Sumber = ${this.config.preferredSource}, Interval = ${this.config.syncIntervalMinutes} menit, Kunci Manual = ${this.config.isManualLocked}`,
      createdAt: Date.now()
    });
    this.persistFxSettings();

    return this.getConfig();
  }

  /**
   * Admin updates manual USDT/IDR rate
   */
  public updateManualRate(
    newRate: number, 
    actorEmail: string, 
    notes?: string, 
    validityHours = 24, 
    confirmOutOfBand = false
  ): { success: boolean; error?: string; rateRecord?: FxRateRecord } {
    if (isNaN(newRate) || newRate <= 0) {
      return { success: false, error: 'Kurs USDT/IDR harus berupa angka positif lebih dari 0.' };
    }

    const prevRate = this.currentRate.rate;
    const pctChange = Math.abs((newRate - prevRate) / prevRate) * 100;

    if (pctChange > this.maxChangeWithoutConfirmPct && !confirmOutOfBand) {
      return {
        success: false,
        error: `Perubahan kurs (${pctChange.toFixed(2)}%) melebihi batas toleransi ${this.maxChangeWithoutConfirmPct}%. Berikan konfirmasi untuk menyetujui deviasi besar ini.`
      };
    }

    const now = Date.now();
    const validUntil = now + Math.max(1, validityHours) * 60 * 60 * 1000;

    this.currentRate = {
      rate: parseFloat(newRate.toFixed(2)),
      source: 'MANUAL_ADMIN',
      updatedBy: actorEmail,
      updatedAt: now,
      validUntil,
      isStale: false,
      notes: notes || `Diperbarui secara manual oleh ${actorEmail}`
    };

    // Automatically lock manual override so automatic background CMC calls do not instantly overwrite
    this.config.isManualLocked = true;

    const auditEntry: FxRateAuditEntry = {
      id: `fx-audit-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      actor: actorEmail,
      previousRate: prevRate,
      newRate: this.currentRate.rate,
      percentChange: parseFloat(pctChange.toFixed(2)),
      source: 'MANUAL_ADMIN',
      notes: notes || 'Update manual via Admin / MM Console',
      hash: this.computeAuditHash(actorEmail, prevRate, this.currentRate.rate, now, 'MANUAL_ADMIN')
    };

    this.auditHistory.unshift(auditEntry);
    if (this.auditHistory.length > 200) this.auditHistory.pop();

    // Record in global audit logs
    db.auditLogs.unshift({
      id: `audit-${crypto.randomUUID().slice(0, 8)}`,
      actorId: actorEmail,
      action: 'FX_RATE_UPDATE',
      resource: 'USDT-IDR',
      details: `Kurs USDT/IDR diubah dari Rp ${prevRate.toLocaleString()} ke Rp ${this.currentRate.rate.toLocaleString()} (Δ ${pctChange.toFixed(2)}%). Berlaku sampai ${new Date(validUntil).toISOString()}`,
      createdAt: now
    });
    this.persistFxSettings();

    return { success: true, rateRecord: this.getCurrentRate() };
  }

  /**
   * Register reader & snapshot refresher for live Binance WebSocket USDTIDR ticks (injected by PriceAggregatorService)
   */
  public registerBinanceWsFxProvider(
    provider: () => BinanceWsFxTickInfo | null,
    refresher?: () => Promise<BinanceWsFxTickInfo | null>
  ): void {
    this.binanceWsTickProvider = provider;
    if (refresher) {
      this.binanceWsSnapshotRefresher = refresher;
    }
  }

  /**
   * Ingest incoming Binance WebSocket USDTIDR tick directly into FX rate engine.
   * Only applies automatically when preferredSource === 'BINANCE_WS' (or when AUTO is failing over from CoinGecko).
   */
  public ingestBinanceWsTick(rate: number, receivedAt = Date.now()): void {
    if (this.config.isManualLocked || !this.isValidIdrRate(rate)) return;

    const allowLiveWsOverwrite =
      this.config.preferredSource === 'BINANCE_WS' ||
      (this.config.preferredSource === 'AUTO' &&
        (this.currentRate.source === 'BINANCE_WS' ||
          this.currentRate.source === 'SYSTEM_DEFAULT' ||
          this.isProviderInCooldown('CoinGecko', receivedAt)));

    if (!allowLiveWsOverwrite) {
      return;
    }

    const prevRate = this.currentRate.rate;
    const pctChange = prevRate > 0 ? Math.abs((rate - prevRate) / prevRate) * 100 : 100;
    const isInitialOrSwitch = this.currentRate.source === 'SYSTEM_DEFAULT' || this.currentRate.source !== 'BINANCE_WS';
    const intervalElapsed = receivedAt - this.lastBinanceWsSyncAt >= 30_000;

    if (!isInitialOrSwitch && pctChange < 0.05 && !intervalElapsed) {
      return;
    }

    this.lastBinanceWsSyncAt = receivedAt;
    this.syncWithLiveRate(
      rate,
      'BINANCE_WS',
      'binance-ws@dimonex.id',
      6,
      'Disinkronkan real-time dari Binance WebSocket (USDTIDR)'
    );
  }

  /**
   * Sync USDT/IDR FX rate with CoinMarketCap live market price
   */
  public syncWithCoinMarketCap(
    cmcRate: number,
    actorEmail = 'system@dimonex.id',
    validityHours = 6
  ): { success: boolean; rateRecord: FxRateRecord } {
    return this.syncWithLiveRate(cmcRate, 'COINMARKETCAP', actorEmail, validityHours, 'Sinkronisasi kurs USDT/IDR dari CoinMarketCap live price feed');
  }

  /**
   * Sync USDT/IDR FX rate from an authoritative live market source
   */
  public syncWithLiveRate(
    liveRate: number,
    source: FxRateSource = 'COINMARKETCAP',
    actorEmail = 'system@dimonex.id',
    validityHours = 6,
    customNotes?: string
  ): { success: boolean; rateRecord: FxRateRecord } {
    const prevRate = this.currentRate.rate;
    const pctChange = prevRate > 0 ? Math.abs((liveRate - prevRate) / prevRate) * 100 : 0;
    const now = Date.now();
    const validUntil = now + Math.max(1, validityHours) * 60 * 60 * 1000;

    const sourceLabel =
      source === 'BINANCE_WS'
        ? 'Binance WebSocket (USDTIDR)'
        : source === 'COINGECKO'
          ? 'CoinGecko (tether/idr)'
          : source === 'INDODAX'
            ? 'Indodax Ticker'
            : source === 'LIVE_API'
              ? 'Live Forex API'
              : 'CoinMarketCap';

    const changedMeaningfully = pctChange >= 0.1 || source !== this.currentRate.source;
    this.currentRate = {
      rate: parseFloat(liveRate.toFixed(2)),
      source,
      updatedBy: actorEmail,
      updatedAt: now,
      validUntil,
      isStale: false,
      notes: customNotes || `Disinkronkan secara otomatis dari ${sourceLabel} live market stream`
    };
    this.config.lastError = undefined;

    if (changedMeaningfully) {
      const auditEntry: FxRateAuditEntry = {
        id: `fx-audit-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: now,
        actor: actorEmail,
        previousRate: prevRate,
        newRate: this.currentRate.rate,
        percentChange: parseFloat(pctChange.toFixed(2)),
        source,
        notes: customNotes || `Sinkronisasi kurs USDT/IDR dari ${sourceLabel}`,
        hash: this.computeAuditHash(actorEmail, prevRate, this.currentRate.rate, now, source)
      };

      this.auditHistory.unshift(auditEntry);
      if (this.auditHistory.length > 200) this.auditHistory.pop();

      db.auditLogs.unshift({
        id: `audit-${crypto.randomUUID().slice(0, 8)}`,
        actorId: actorEmail,
        action: 'FX_RATE_LIVE_SYNC',
        resource: 'USDT-IDR',
        details: `Kurs USDT/IDR disinkronkan dari ${sourceLabel}: Rp ${this.currentRate.rate.toLocaleString()} (Δ ${pctChange.toFixed(2)}%)`,
        createdAt: now
      });
      this.persistFxSettings();
    }

    return { success: true, rateRecord: this.getCurrentRate() };
  }

  private isValidIdrRate(rate: number): boolean {
    return Number.isFinite(rate) && rate >= 1000 && rate <= 100000;
  }

  private isProviderInCooldown(providerKey: string, now = Date.now()): boolean {
    return now < (this.providerCooldownUntil.get(providerKey) || 0);
  }

  private markProviderFailure(providerKey: string, errMsg: string, cooldownMs = 10 * 60 * 1000) {
    const now = Date.now();
    this.providerCooldownUntil.set(providerKey, now + cooldownMs);
    this.providerLastError.set(providerKey, errMsg);
    if (!this.providerCooldownLogged.has(providerKey)) {
      this.providerCooldownLogged.add(providerKey);
      console.log(`[FxConversionService] ${providerKey} unavailable (${errMsg}); backing off for ${Math.round(cooldownMs / 60000)}m and using alternate FX feeds.`);
    }
  }

  private markProviderHealthy(providerKey: string) {
    this.providerCooldownUntil.delete(providerKey);
    this.providerCooldownLogged.delete(providerKey);
    this.providerLastError.delete(providerKey);
  }

  public getProviderDiagnostics() {
    const now = Date.now();
    const wsTick = this.binanceWsTickProvider?.() || null;
    const cgCooldownUntil = this.providerCooldownUntil.get('CoinGecko') || 0;
    const binanceRestCooldownUntil = this.providerCooldownUntil.get('BinanceSpotRest') || 0;

    return {
      preferredSource: this.config.preferredSource,
      binanceWs: {
        symbol: 'USDTIDR',
        wsStatus: wsTick?.wsStatus || 'DISCONNECTED',
        rate: wsTick?.isValid ? wsTick.rate : this.lastBinanceRestRate,
        bestBid: wsTick?.bestBid ?? null,
        bestAsk: wsTick?.bestAsk ?? null,
        receivedAt: wsTick?.receivedAt || this.lastBinanceRestFetchedAt || null,
        ageMs: wsTick?.receivedAt ? Math.max(0, now - wsTick.receivedAt) : null,
        isFresh: Boolean(wsTick?.isFresh),
        isValid: Boolean(wsTick?.isValid),
        cooldownUntil: binanceRestCooldownUntil > now ? binanceRestCooldownUntil : null,
        lastError: wsTick?.lastError || this.providerLastError.get('BinanceSpotRest') || null,
      },
      coingecko: {
        status: cgCooldownUntil > now ? 'COOLDOWN' : this.lastCoinGeckoRate ? 'ONLINE' : 'READY',
        rate: this.lastCoinGeckoRate,
        fetchedAt: this.lastCoinGeckoFetchedAt || null,
        ageMs: this.lastCoinGeckoFetchedAt ? Math.max(0, now - this.lastCoinGeckoFetchedAt) : null,
        cooldownUntil: cgCooldownUntil > now ? cgCooldownUntil : null,
        lastError: this.providerLastError.get('CoinGecko') || null,
      },
      coinmarketcap: {
        status: this.isCmcQuotaExhausted(now) ? 'QUOTA_LIMIT' : 'READY',
        callsCount: this.config.cmcApiCallsCount,
        quotaExhaustedUntil: this.isCmcQuotaExhausted(now) ? this.cmcRateLimitedUntil : null,
        lastError: this.providerLastError.get('CoinMarketCap') || null,
      },
    };
  }

  private async fetchCoinGeckoRate(): Promise<number> {
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=idr', {
      headers: FX_FETCH_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rate = parseFloat(data?.tether?.idr);
    if (!this.isValidIdrRate(rate)) throw new Error('Invalid CoinGecko payload');
    this.lastCoinGeckoRate = rate;
    this.lastCoinGeckoFetchedAt = Date.now();
    this.markProviderHealthy('CoinGecko');
    return rate;
  }

  private async fetchBinanceSpotUsdtIdrRest(): Promise<number> {
    const endpoints = [
      'https://api.binance.com/api/v3/ticker/bookTicker?symbol=USDTIDR',
      'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=USDTIDR',
    ];
    let lastErr = 'Binance USDTIDR unreachable';
    for (const url of endpoints) {
      try {
        const res = await fetch(url, {
          headers: FX_FETCH_HEADERS,
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) {
          lastErr = `HTTP ${res.status}`;
          continue;
        }
        const data = await res.json();
        const bid = parseFloat(data?.bidPrice);
        const ask = parseFloat(data?.askPrice);
        if (bid > 0 && ask >= bid && (ask - bid) / bid <= 0.10) {
          const mid = parseFloat(((bid + ask) / 2).toFixed(2));
          if (this.isValidIdrRate(mid)) {
            this.lastBinanceRestRate = mid;
            this.lastBinanceRestFetchedAt = Date.now();
            this.markProviderHealthy('BinanceSpotRest');
            return mid;
          }
        }
        lastErr = 'Invalid or wide-spread Binance USDTIDR bookTicker';
      } catch (err: any) {
        lastErr = err?.message || 'Network error';
      }
    }
    throw new Error(lastErr);
  }

  /**
   * Fetch live USDT/IDR FX rate directly from external APIs with intelligent cache, single-flight lock & source routing.
   */
  public async fetchAndSyncLiveRate(
    actorEmail = 'system@dimonex.id',
    validityHours = 6,
    force = false,
    overrideSource?: FxSourceMode
  ): Promise<{ success: boolean; rateRecord?: FxRateRecord; error?: string; source?: string; cached?: boolean; message?: string }> {
    const now = Date.now();
    const activeMode: FxSourceMode = overrideSource || this.config.preferredSource || 'AUTO';

    // 1. Check if rate is manually locked by Admin
    if (this.config.isManualLocked && !force) {
      return {
        success: true,
        rateRecord: this.getCurrentRate(),
        source: 'MANUAL_ADMIN',
        cached: true,
        message: 'Kurs saat ini dikunci manual oleh Admin. Gunakan Sync Paksa atau buka kunci manual.'
      };
    }

    // 2. Check sync interval cooldown to conserve external REST API calls
    if (
      !force &&
      !overrideSource &&
      this.config.syncIntervalMinutes > 0 &&
      this.config.lastCmcFetchTimestamp > 0 &&
      this.currentRate.source !== 'SYSTEM_DEFAULT' &&
      now < this.config.nextCmcFetchTimestamp
    ) {
      if (activeMode === 'BINANCE_WS') {
        const wsTick = this.binanceWsTickProvider?.();
        if (wsTick && wsTick.isValid && wsTick.isFresh && this.isValidIdrRate(wsTick.rate)) {
          this.ingestBinanceWsTick(wsTick.rate, wsTick.receivedAt);
          return {
            success: true,
            rateRecord: this.getCurrentRate(),
            source: 'BINANCE_WS',
            cached: false,
            message: 'Menggunakan stream real-time Binance WebSocket (USDTIDR).'
          };
        }
      }
      this.config.quotaSavedCount++;
      return {
        success: true,
        rateRecord: this.getCurrentRate(),
        source: 'CACHE_SAVER',
        cached: true,
        message: `Menggunakan kurs ter-cache (Interval ${this.config.syncIntervalMinutes}m aktif. Panggilan REST dihemat).`
      };
    }

    if (this.inFlightSyncPromise && !overrideSource) {
      return this.inFlightSyncPromise;
    }

    const p = this.executeLiveRateFetch(actorEmail, validityHours, force, activeMode).finally(() => {
      if (this.inFlightSyncPromise === p) {
        this.inFlightSyncPromise = null;
      }
    });
    if (!overrideSource) {
      this.inFlightSyncPromise = p;
    }
    return p;
  }

  private async executeLiveRateFetch(
    actorEmail: string,
    validityHours: number,
    force: boolean,
    activeMode: FxSourceMode
  ): Promise<{ success: boolean; rateRecord?: FxRateRecord; error?: string; source?: string; cached?: boolean; message?: string }> {
    const now = Date.now();
    this.config.lastCmcFetchTimestamp = now;
    this.config.lastSyncAttemptAt = now;
    if (this.config.syncIntervalMinutes > 0) {
      this.config.nextCmcFetchTimestamp = now + this.config.syncIntervalMinutes * 60 * 1000;
    }

    // Helper: fetch fresh Binance WS or REST USDTIDR snapshot
    const tryBinanceWsOrRest = async (): Promise<{ rate: number; note: string } | null> => {
      let wsTick = this.binanceWsTickProvider?.() || null;
      if ((!wsTick || !wsTick.isFresh || !wsTick.isValid) && this.binanceWsSnapshotRefresher) {
        try {
          wsTick = await this.binanceWsSnapshotRefresher();
        } catch {}
      }
      if (wsTick && wsTick.isValid && wsTick.isFresh && this.isValidIdrRate(wsTick.rate)) {
        this.lastBinanceWsSyncAt = wsTick.receivedAt || Date.now();
        this.markProviderHealthy('BinanceSpotRest');
        return {
          rate: wsTick.rate,
          note: 'Disinkronkan real-time dari Binance WebSocket (USDTIDR)',
        };
      }
      try {
        const restRate = await this.fetchBinanceSpotUsdtIdrRest();
        return {
          rate: restRate,
          note: 'Disinkronkan dari Binance Spot USDTIDR bookTicker',
        };
      } catch (err: any) {
        this.markProviderFailure('BinanceSpotRest', err?.message || 'Binance USDTIDR error', 5 * 60 * 1000);
        return null;
      }
    };

    // If admin explicitly picked BINANCE_WS, prioritize Binance WS + Binance Spot USDTIDR snapshot first
    if (activeMode === 'BINANCE_WS') {
      const binRes = await tryBinanceWsOrRest();
      if (binRes) {
        const syncRes = this.syncWithLiveRate(binRes.rate, 'BINANCE_WS', actorEmail, validityHours, binRes.note);
        return { success: true, rateRecord: syncRes.rateRecord, source: 'BINANCE_WS', cached: false };
      }
    }

    // If admin explicitly picked COINMARKETCAP, try CMC Pro first
    if (activeMode === 'COINMARKETCAP' && (!this.isCmcQuotaExhausted(now) || force)) {
      const cmcRes = await this.tryCoinMarketCap(actorEmail, validityHours);
      if (cmcRes) return cmcRes;
    }

    // Build ordered REST/WS fallback chain based on preferred mode
    const coingeckoProvider = {
      key: 'CoinGecko',
      sourceName: 'COINGECKO',
      recordSource: 'COINGECKO' as FxRateSource,
      note: 'Disinkronkan dari CoinGecko Public Live Ticker API (tether/idr)',
      fetchRate: () => this.fetchCoinGeckoRate(),
    };

    const binanceProvider = {
      key: 'BinanceSpotRest',
      sourceName: 'BINANCE_WS',
      recordSource: 'BINANCE_WS' as FxRateSource,
      note: 'Disinkronkan dari Binance WebSocket / Spot (USDTIDR)',
      fetchRate: async () => {
        const res = await tryBinanceWsOrRest();
        if (!res) throw new Error(this.providerLastError.get('BinanceSpotRest') || 'Binance USDTIDR unavailable');
        return res.rate;
      },
    };

    const forexProviders = [
      {
        key: 'OpenExchangeRates',
        sourceName: 'OPEN_EXCHANGE_RATES',
        recordSource: 'LIVE_API' as FxRateSource,
        note: 'Disinkronkan dari Open Exchange Rates live USD/IDR forex API',
        fetchRate: async () => {
          const res = await fetch('https://open.er-api.com/v6/latest/USD', {
            headers: FX_FETCH_HEADERS,
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          return Number(data?.rates?.IDR);
        },
      },
      {
        key: 'CurrencyApiCDN',
        sourceName: 'CURRENCY_API_CDN',
        recordSource: 'LIVE_API' as FxRateSource,
        note: 'Disinkronkan dari Currency API CDN live USD/IDR feed',
        fetchRate: async () => {
          const res = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', {
            headers: FX_FETCH_HEADERS,
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          return Number(data?.usd?.idr);
        },
      },
      {
        key: 'FrankfurterECB',
        sourceName: 'FRANKFURTER_ECB',
        recordSource: 'LIVE_API' as FxRateSource,
        note: 'Disinkronkan dari Frankfurter ECB live USD/IDR forex API',
        fetchRate: async () => {
          const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=IDR', {
            headers: FX_FETCH_HEADERS,
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          return Number(data?.rates?.IDR);
        },
      },
    ];

    // AUTO & COINGECKO both start with CoinGecko (stable global aggregate) then fail over cleanly to Binance WS + Forex
    const providers = activeMode === 'BINANCE_WS'
      ? [coingeckoProvider, ...forexProviders]
      : [coingeckoProvider, binanceProvider, ...forexProviders];

    const orderedCandidates = [
      ...providers.filter(p => !this.isProviderInCooldown(p.key, now)),
      ...(force ? providers.filter(p => this.isProviderInCooldown(p.key, now)) : []),
    ];
    const candidates = orderedCandidates.length > 0 ? orderedCandidates : providers;

    for (const provider of candidates) {
      try {
        const price = await provider.fetchRate();
        if (this.isValidIdrRate(price)) {
          this.markProviderHealthy(provider.key);
          const syncRes = this.syncWithLiveRate(price, provider.recordSource, actorEmail, validityHours, provider.note);
          return { success: true, rateRecord: syncRes.rateRecord, source: provider.sourceName, cached: false };
        }
        this.markProviderFailure(provider.key, 'Invalid IDR rate payload');
      } catch (e: any) {
        this.markProviderFailure(provider.key, e?.message || 'Fetch error');
      }
    }

    // Last-resort CoinMarketCap Pro API if not already tried and not quota-exhausted
    if (activeMode !== 'COINMARKETCAP' && !this.isCmcQuotaExhausted(now)) {
      const cmcRes = await this.tryCoinMarketCap(actorEmail, validityHours);
      if (cmcRes) return cmcRes;
    }

    if (this.config.syncIntervalMinutes > 0) {
      this.config.nextCmcFetchTimestamp = Date.now() + 2 * 60 * 1000;
    }

    this.config.lastError = 'Semua sumber FX eksternal gagal merespons pada siklus terakhir.';
    console.warn('[FxConversionService] All external FX providers failed on this cycle; retaining current rate Rp', this.currentRate.rate);
    return { success: false, error: 'Gagal mengambil kurs real live USDT/IDR dari API eksternal.' };
  }

  private async tryCoinMarketCap(
    actorEmail: string,
    validityHours: number
  ): Promise<{ success: boolean; rateRecord?: FxRateRecord; source?: string; cached?: boolean } | null> {
    const cmcApiKey = (process.env.CMC_API_KEY || '').trim();
    if (!cmcApiKey) {
      this.markProviderFailure('CoinMarketCap', 'CMC_API_KEY not configured', 30 * 60 * 1000);
      return null;
    }
    this.config.cmcApiCallsCount++;
    try {
      const res = await fetch('https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest?symbol=USDT&convert=IDR', {
        headers: {
          'X-CMC_PRO_API_KEY': cmcApiKey,
          ...FX_FETCH_HEADERS,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        const price = Number(data?.data?.USDT?.quote?.IDR?.price);
        if (this.isValidIdrRate(price)) {
          this.hasLoggedCmcQuota = false;
          this.markProviderHealthy('CoinMarketCap');
          const syncRes = this.syncWithCoinMarketCap(price, actorEmail, validityHours);
          return { success: true, rateRecord: syncRes.rateRecord, source: 'COINMARKETCAP', cached: false };
        }
      } else if (res.status === 429 || res.status === 402 || res.status === 403) {
        this.markProviderFailure('CoinMarketCap', `HTTP ${res.status} Quota/Auth`, 12 * 60 * 60 * 1000);
        this.markCmcQuotaExhausted(12 * 60 * 60 * 1000);
      } else {
        this.markProviderFailure('CoinMarketCap', `HTTP ${res.status}`, 10 * 60 * 1000);
      }
    } catch (err: any) {
      this.markProviderFailure('CoinMarketCap', err?.message || 'CMC fetch error', 10 * 60 * 1000);
    }
    return null;
  }

  /**
   * Convert spot price using authoritative conversion formula:
   * Formula: [PAIR]/IDR = [PAIR]/USDT × USDT/IDR
   * Example: BTC/IDR = BTC/USDT × USDT/IDR
   */
  public convertSpotPair(baseCurrency: string, usdtPrice: number): {
    baseCurrency: string;
    usdtPrice: number;
    usdtIdrRate: number;
    idrPrice: number;
    formula: string;
    isStale: boolean;
  } {
    const fx = this.getCurrentRate();
    const idrPrice = Math.round(usdtPrice * fx.rate);
    const formula = `${baseCurrency.toUpperCase()}/IDR = ${baseCurrency.toUpperCase()}/USDT (${usdtPrice.toLocaleString()} USDT) × USDT/IDR (Rp ${fx.rate.toLocaleString('id-ID')}) = Rp ${idrPrice.toLocaleString('id-ID')}`;

    return {
      baseCurrency: baseCurrency.toUpperCase(),
      usdtPrice,
      usdtIdrRate: fx.rate,
      idrPrice,
      formula,
      isStale: fx.isStale
    };
  }

  /**
   * Convert USDT price to IDR quote price
   */
  public convertUsdtToIdr(usdtPrice: number): {
    idrPrice: number;
    isValid: boolean;
    reason?: string;
  } {
    const fx = this.getCurrentRate();
    if (fx.isStale) {
      return {
        idrPrice: 0,
        isValid: false,
        reason: 'Kurs USDT/IDR telah kedaluwarsa (STALE). Diperlukan konfirmasi pembaruan oleh Administrator.'
      };
    }
    const idrPrice = Math.round(usdtPrice * fx.rate);
    return {
      idrPrice,
      isValid: true
    };
  }

  /**
   * Convert target IDR base/quote pair symbol to external USDT symbol
   */
  public getExternalSymbolForPair(pairId: string): string | null {
    const upper = pairId.toUpperCase();
    if (upper === 'BTC-IDR') return 'BTCUSDT';
    if (upper === 'ETH-IDR') return 'ETHUSDT';
    if (upper === 'SOL-IDR') return 'SOLUSDT';
    if (upper === 'USDT-IDR') return 'USDTUSDT';
    return null;
  }

  public getAuditHistory(): FxRateAuditEntry[] {
    return [...this.auditHistory];
  }
}

export const fxConversionService = new FxConversionService();
