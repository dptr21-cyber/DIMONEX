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
import { performance } from 'node:perf_hooks';
import { db } from '../../db/database.js';
import {
  FxRateRecord,
  FxRateAuditEntry,
  FxConversionConfig,
  FxSourceMode,
  FxRateSource,
  FxFreshnessStatus,
} from './ExternalFeedTypes.js';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const FX_FETCH_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'DIMONEX-FX-Engine/1.0',
};

const FX_REQUEST_TIMEOUT_MS = Math.max(
  1000,
  parseInt(process.env.FX_PROVIDER_TIMEOUT_MS || '3500', 10) || 3500
);

export type FxProviderKey =
  | 'BinanceWS'
  | 'BinanceSpotRest'
  | 'CoinGecko'
  | 'OpenExchangeRates'
  | 'CurrencyApiCDN'
  | 'FrankfurterECB'
  | 'CoinMarketCap';

export interface FxProviderTelemetryState {
  key: FxProviderKey;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  backoffUntil: number;
  lastError: string | null;
  lastRate: number | null;
}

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

export function computeProviderBackoffMs(
  consecutiveFailures: number,
  isQuotaError = false,
  jitterFactor?: number
): number {
  if (isQuotaError) {
    return 12 * 60 * 60 * 1000;
  }
  const exp = Math.min(Math.max(0, consecutiveFailures - 1), 6);
  const baseMs = Math.min(60 * 60 * 1000, 60_000 * Math.pow(2, exp)); // 1m, 2m, 4m, 8m, 16m, 32m, 60m
  const ratio =
    typeof jitterFactor === 'number' && Number.isFinite(jitterFactor)
      ? Math.max(0, Math.min(1, jitterFactor))
      : Math.random();
  return Math.max(30_000, Math.round(baseMs * (0.8 + ratio * 0.4)));
}

export class FxConversionService {
  private currentRate: FxRateRecord;
  private auditHistory: FxRateAuditEntry[] = [];
  private maxChangeWithoutConfirmPct = 10.0; // 10% max jump without explicit confirmation
  private config: FxConversionConfig;
  private backgroundTimer: NodeJS.Timeout | null = null;
  private cmcRateLimitedUntil = 0;
  private hasLoggedCmcQuota = false;
  private lastSuccessfulLiveUpdateAt: number | null = null;
  private providerStates: Map<FxProviderKey, FxProviderTelemetryState> = new Map();
  private providerCooldownLogged: Set<string> = new Set();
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
    this.initProviderStates();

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

    // Default configuration: 15 minutes sync interval, AUTO (CoinGecko primary with hedged failover).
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

  private initProviderStates(): void {
    const keys: FxProviderKey[] = [
      'BinanceWS',
      'BinanceSpotRest',
      'CoinGecko',
      'OpenExchangeRates',
      'CurrencyApiCDN',
      'FrankfurterECB',
      'CoinMarketCap',
    ];
    for (const key of keys) {
      this.providerStates.set(key, {
        key,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastLatencyMs: null,
        consecutiveFailures: 0,
        backoffUntil: 0,
        lastError: null,
        lastRate: null,
      });
    }
  }

  private getProviderState(key: FxProviderKey): FxProviderTelemetryState {
    let state = this.providerStates.get(key);
    if (!state) {
      state = {
        key,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastLatencyMs: null,
        consecutiveFailures: 0,
        backoffUntil: 0,
        lastError: null,
        lastRate: null,
      };
      this.providerStates.set(key, state);
    }
    return state;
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
      const updAt = saved.currentRate.updatedAt || Date.now();
      this.currentRate = {
        rate: saved.currentRate.rate,
        source: (saved.currentRate.source as FxRateSource) || 'SYSTEM_DEFAULT',
        updatedBy: saved.currentRate.updatedBy || 'system@dimonex.id',
        updatedAt: updAt,
        validUntil: saved.currentRate.validUntil || Date.now() + 24 * 60 * 60 * 1000,
        isStale: Date.now() > (saved.currentRate.validUntil || 0),
        notes: saved.currentRate.notes,
      };
      if (this.currentRate.source !== 'SYSTEM_DEFAULT') {
        this.lastSuccessfulLiveUpdateAt = updAt;
      }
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
   * Get current active FX rate record with honest age & freshness telemetry
   */
  public getCurrentRate(): FxRateRecord {
    const now = Date.now();
    const ageMs = Math.max(0, now - (this.currentRate.updatedAt || now));
    const ttlMs = Math.max(1, (this.currentRate.validUntil || now) - (this.currentRate.updatedAt || now));
    const isExpired = now > this.currentRate.validUntil;
    const freshnessStatus: FxFreshnessStatus = isExpired
      ? 'STALE'
      : ageMs >= Math.min(30 * 60 * 1000, Math.round(ttlMs * 0.75)) &&
          this.currentRate.source !== 'MANUAL_ADMIN'
        ? 'AGING'
        : 'LIVE';

    return {
      ...this.currentRate,
      isStale: isExpired,
      ageMs,
      freshnessStatus,
      lastSuccessfulUpdateAt: this.lastSuccessfulLiveUpdateAt ?? this.currentRate.updatedAt,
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
    if (!this.isValidIdrRate(newRate)) {
      return {
        success: false,
        error: 'Kurs USDT/IDR harus berupa angka valid antara Rp 5.000 hingga Rp 50.000.',
      };
    }

    const prevRate = this.currentRate.rate;
    const pctChange = prevRate > 0 ? Math.abs((newRate - prevRate) / prevRate) * 100 : 0;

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
    this.lastSuccessfulLiveUpdateAt = now;

    // Automatically lock manual override so automatic background calls do not instantly overwrite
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

    const st = this.getProviderState('BinanceWS');
    st.lastAttemptAt = receivedAt;
    st.lastSuccessAt = receivedAt;
    st.consecutiveFailures = 0;
    st.backoffUntil = 0;
    st.lastError = null;
    st.lastRate = rate;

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
   * Sync USDT/IDR FX rate from an authoritative live market source (validating bounds before mutating active rate)
   */
  public syncWithLiveRate(
    liveRate: number,
    source: FxRateSource = 'COINMARKETCAP',
    actorEmail = 'system@dimonex.id',
    validityHours = 6,
    customNotes?: string
  ): { success: boolean; rateRecord: FxRateRecord } {
    if (!this.isValidIdrRate(liveRate)) {
      this.config.lastError = `Ignored out-of-band/invalid FX rate (${String(liveRate)}) from ${source}`;
      return { success: false, rateRecord: this.getCurrentRate() };
    }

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
    this.lastSuccessfulLiveUpdateAt = now;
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

  public isValidIdrRate(rate: number): boolean {
    return typeof rate === 'number' && Number.isFinite(rate) && rate >= 5000 && rate <= 50000;
  }

  private isProviderInCooldown(providerKey: FxProviderKey, now = Date.now()): boolean {
    return now < this.getProviderState(providerKey).backoffUntil;
  }

  private markProviderFailure(
    providerKey: FxProviderKey,
    errMsg: string,
    opts?: { latencyMs?: number | null; fixedCooldownMs?: number; isQuota?: boolean }
  ) {
    const now = Date.now();
    const state = this.getProviderState(providerKey);
    state.lastAttemptAt = now;
    state.lastFailureAt = now;
    if (opts?.latencyMs !== undefined) state.lastLatencyMs = opts.latencyMs;
    state.consecutiveFailures += 1;
    state.lastError = errMsg;

    const backoffMs =
      opts?.fixedCooldownMs !== undefined
        ? opts.fixedCooldownMs
        : computeProviderBackoffMs(state.consecutiveFailures, opts?.isQuota);
    state.backoffUntil = now + backoffMs;

    if (!this.providerCooldownLogged.has(providerKey)) {
      this.providerCooldownLogged.add(providerKey);
      console.warn(
        `[FxConversionService] ${providerKey} unavailable (${errMsg}); exponential backoff ${Math.round(backoffMs / 1000)}s (failures=${state.consecutiveFailures}).`
      );
    }
  }

  private markProviderHealthy(
    providerKey: FxProviderKey,
    rate?: number,
    latencyMs?: number | null
  ) {
    const now = Date.now();
    const state = this.getProviderState(providerKey);
    state.lastAttemptAt = now;
    state.lastSuccessAt = now;
    if (latencyMs !== undefined) state.lastLatencyMs = latencyMs;
    if (rate !== undefined && this.isValidIdrRate(rate)) state.lastRate = rate;
    state.consecutiveFailures = 0;
    state.backoffUntil = 0;
    state.lastError = null;
    this.providerCooldownLogged.delete(providerKey);
  }

  private formatProviderDiag(key: FxProviderKey, now: number) {
    const st = this.getProviderState(key);
    const isCooldown = st.backoffUntil > now;
    const isUnconfigured =
      key === 'CoinMarketCap' && !(process.env.CMC_API_KEY || '').trim();
    return {
      key,
      status: isUnconfigured
        ? 'UNCONFIGURED'
        : key === 'CoinMarketCap' && this.isCmcQuotaExhausted(now)
          ? 'QUOTA_LIMIT'
          : isCooldown
            ? 'COOLDOWN'
            : st.lastSuccessAt
              ? 'HEALTHY'
              : 'IDLE',
      rate: st.lastRate,
      lastAttemptAt: st.lastAttemptAt,
      lastSuccessAt: st.lastSuccessAt,
      lastFailureAt: st.lastFailureAt,
      lastLatencyMs: st.lastLatencyMs,
      consecutiveFailures: st.consecutiveFailures,
      cooldownUntil: isCooldown ? st.backoffUntil : null,
      lastError: st.lastError,
    };
  }

  public getProviderDiagnostics() {
    const now = Date.now();
    const wsTick = this.binanceWsTickProvider?.() || null;
    const cgState = this.getProviderState('CoinGecko');
    const binRestState = this.getProviderState('BinanceSpotRest');
    const cmcState = this.getProviderState('CoinMarketCap');

    const providers = {
      BinanceWS: this.formatProviderDiag('BinanceWS', now),
      BinanceSpotRest: this.formatProviderDiag('BinanceSpotRest', now),
      CoinGecko: this.formatProviderDiag('CoinGecko', now),
      OpenExchangeRates: this.formatProviderDiag('OpenExchangeRates', now),
      CurrencyApiCDN: this.formatProviderDiag('CurrencyApiCDN', now),
      FrankfurterECB: this.formatProviderDiag('FrankfurterECB', now),
      CoinMarketCap: this.formatProviderDiag('CoinMarketCap', now),
    };

    return {
      preferredSource: this.config.preferredSource,
      currentRate: this.getCurrentRate(),
      providers,
      // Backward-compatible top-level summary fields for existing MM UI & publisher consumers
      binanceWs: {
        symbol: 'USDTIDR',
        wsStatus: wsTick?.wsStatus || 'DISCONNECTED',
        rate: wsTick?.isValid ? wsTick.rate : binRestState.lastRate,
        bestBid: wsTick?.bestBid ?? null,
        bestAsk: wsTick?.bestAsk ?? null,
        receivedAt: wsTick?.receivedAt || binRestState.lastSuccessAt || null,
        ageMs: wsTick?.receivedAt ? Math.max(0, now - wsTick.receivedAt) : null,
        isFresh: Boolean(wsTick?.isFresh),
        isValid: Boolean(wsTick?.isValid),
        lastLatencyMs: binRestState.lastLatencyMs,
        consecutiveFailures: binRestState.consecutiveFailures,
        cooldownUntil: binRestState.backoffUntil > now ? binRestState.backoffUntil : null,
        lastError: wsTick?.lastError || binRestState.lastError || null,
      },
      coingecko: {
        status: cgState.backoffUntil > now ? 'COOLDOWN' : cgState.lastRate ? 'ONLINE' : 'READY',
        rate: cgState.lastRate,
        fetchedAt: cgState.lastSuccessAt,
        ageMs: cgState.lastSuccessAt ? Math.max(0, now - cgState.lastSuccessAt) : null,
        lastLatencyMs: cgState.lastLatencyMs,
        consecutiveFailures: cgState.consecutiveFailures,
        cooldownUntil: cgState.backoffUntil > now ? cgState.backoffUntil : null,
        lastError: cgState.lastError,
      },
      coinmarketcap: {
        status: !(process.env.CMC_API_KEY || '').trim()
          ? 'UNCONFIGURED'
          : this.isCmcQuotaExhausted(now)
            ? 'QUOTA_LIMIT'
            : cmcState.backoffUntil > now
              ? 'COOLDOWN'
              : 'READY',
        callsCount: this.config.cmcApiCallsCount,
        quotaExhaustedUntil: this.isCmcQuotaExhausted(now) ? this.cmcRateLimitedUntil : null,
        lastLatencyMs: cmcState.lastLatencyMs,
        consecutiveFailures: cmcState.consecutiveFailures,
        lastError: cmcState.lastError,
      },
    };
  }

  private async fetchCoinGeckoRate(): Promise<{ rate: number; latencyMs: number }> {
    const startNs = performance.now();
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=idr', {
      headers: FX_FETCH_HEADERS,
      signal: AbortSignal.timeout(FX_REQUEST_TIMEOUT_MS),
    });
    const latencyMs = Number((performance.now() - startNs).toFixed(2));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rate = parseFloat(data?.tether?.idr);
    if (!this.isValidIdrRate(rate)) throw new Error('Invalid CoinGecko payload');
    return { rate, latencyMs };
  }

  private async fetchBinanceSpotUsdtIdrRest(): Promise<{ rate: number; latencyMs: number }> {
    const endpoints = [
      'https://api.binance.com/api/v3/ticker/bookTicker?symbol=USDTIDR',
      'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=USDTIDR',
    ];
    const results = await Promise.allSettled(
      endpoints.map(async (url) => {
        const startNs = performance.now();
        const res = await fetch(url, {
          headers: FX_FETCH_HEADERS,
          signal: AbortSignal.timeout(FX_REQUEST_TIMEOUT_MS),
        });
        const latencyMs = Number((performance.now() - startNs).toFixed(2));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const bid = parseFloat(data?.bidPrice);
        const ask = parseFloat(data?.askPrice);
        if (bid > 0 && ask >= bid && (ask - bid) / bid <= 0.10) {
          const mid = parseFloat(((bid + ask) / 2).toFixed(2));
          if (this.isValidIdrRate(mid)) {
            return { rate: mid, latencyMs };
          }
        }
        throw new Error('Invalid or wide-spread Binance USDTIDR bookTicker');
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled') return r.value;
    }
    const firstErr = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    throw new Error(firstErr?.reason?.message || 'Binance USDTIDR unreachable');
  }

  /**
   * Fetch live USDT/IDR FX rate directly from external APIs with intelligent cache, single-flight lock & hedged failover.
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

  private async runProviderProbe(provider: {
    key: FxProviderKey;
    sourceName: string;
    recordSource: FxRateSource;
    note: string;
    fetchRate: () => Promise<{ rate: number; latencyMs: number }>;
  }): Promise<{ rate: number; latencyMs: number; provider: typeof provider }> {
    const startNs = performance.now();
    try {
      const result = await provider.fetchRate();
      if (!this.isValidIdrRate(result.rate)) {
        const latencyMs = result.latencyMs || Number((performance.now() - startNs).toFixed(2));
        this.markProviderFailure(provider.key, 'Invalid IDR rate payload', { latencyMs });
        throw new Error('Invalid IDR rate payload');
      }
      this.markProviderHealthy(provider.key, result.rate, result.latencyMs);
      return { rate: result.rate, latencyMs: result.latencyMs, provider };
    } catch (err: any) {
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      this.markProviderFailure(provider.key, err?.message || 'Fetch error', { latencyMs });
      throw err;
    }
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

    const tryBinanceWsOrRest = async (): Promise<{ rate: number; note: string; latencyMs: number } | null> => {
      let wsTick = this.binanceWsTickProvider?.() || null;
      if ((!wsTick || !wsTick.isFresh || !wsTick.isValid) && this.binanceWsSnapshotRefresher) {
        try {
          wsTick = await this.binanceWsSnapshotRefresher();
        } catch {}
      }
      if (wsTick && wsTick.isValid && wsTick.isFresh && this.isValidIdrRate(wsTick.rate)) {
        this.lastBinanceWsSyncAt = wsTick.receivedAt || Date.now();
        this.markProviderHealthy('BinanceWS', wsTick.rate, 0);
        return {
          rate: wsTick.rate,
          latencyMs: 0,
          note: 'Disinkronkan real-time dari Binance WebSocket (USDTIDR)',
        };
      }
      try {
        const restRes = await this.fetchBinanceSpotUsdtIdrRest();
        this.markProviderHealthy('BinanceSpotRest', restRes.rate, restRes.latencyMs);
        return {
          rate: restRes.rate,
          latencyMs: restRes.latencyMs,
          note: 'Disinkronkan dari Binance Spot USDTIDR bookTicker',
        };
      } catch (err: any) {
        this.markProviderFailure('BinanceSpotRest', err?.message || 'Binance USDTIDR error');
        return null;
      }
    };

    if (activeMode === 'BINANCE_WS') {
      const binRes = await tryBinanceWsOrRest();
      if (binRes) {
        const syncRes = this.syncWithLiveRate(binRes.rate, 'BINANCE_WS', actorEmail, validityHours, binRes.note);
        return { success: true, rateRecord: syncRes.rateRecord, source: 'BINANCE_WS', cached: false };
      }
    }

    if (activeMode === 'COINMARKETCAP' && (!this.isCmcQuotaExhausted(now) || force)) {
      const cmcRes = await this.tryCoinMarketCap(actorEmail, validityHours);
      if (cmcRes) return cmcRes;
    }

    const coingeckoProvider = {
      key: 'CoinGecko' as FxProviderKey,
      sourceName: 'COINGECKO',
      recordSource: 'COINGECKO' as FxRateSource,
      note: 'Disinkronkan dari CoinGecko Public Live Ticker API (tether/idr)',
      fetchRate: () => this.fetchCoinGeckoRate(),
    };

    const binanceProvider = {
      key: 'BinanceSpotRest' as FxProviderKey,
      sourceName: 'BINANCE_WS',
      recordSource: 'BINANCE_WS' as FxRateSource,
      note: 'Disinkronkan dari Binance WebSocket / Spot (USDTIDR)',
      fetchRate: async () => {
        const res = await tryBinanceWsOrRest();
        if (!res) throw new Error(this.getProviderState('BinanceSpotRest').lastError || 'Binance USDTIDR unavailable');
        return { rate: res.rate, latencyMs: res.latencyMs };
      },
    };

    const forexProviders = [
      {
        key: 'OpenExchangeRates' as FxProviderKey,
        sourceName: 'OPEN_EXCHANGE_RATES',
        recordSource: 'LIVE_API' as FxRateSource,
        note: 'Disinkronkan dari Open Exchange Rates live USD/IDR forex API',
        fetchRate: async () => {
          const startNs = performance.now();
          const res = await fetch('https://open.er-api.com/v6/latest/USD', {
            headers: FX_FETCH_HEADERS,
            signal: AbortSignal.timeout(FX_REQUEST_TIMEOUT_MS),
          });
          const latencyMs = Number((performance.now() - startNs).toFixed(2));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          return { rate: Number(data?.rates?.IDR), latencyMs };
        },
      },
      {
        key: 'CurrencyApiCDN' as FxProviderKey,
        sourceName: 'CURRENCY_API_CDN',
        recordSource: 'LIVE_API' as FxRateSource,
        note: 'Disinkronkan dari Currency API CDN live USD/IDR feed',
        fetchRate: async () => {
          const startNs = performance.now();
          const res = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', {
            headers: FX_FETCH_HEADERS,
            signal: AbortSignal.timeout(FX_REQUEST_TIMEOUT_MS),
          });
          const latencyMs = Number((performance.now() - startNs).toFixed(2));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          return { rate: Number(data?.usd?.idr), latencyMs };
        },
      },
      {
        key: 'FrankfurterECB' as FxProviderKey,
        sourceName: 'FRANKFURTER_ECB',
        recordSource: 'LIVE_API' as FxRateSource,
        note: 'Disinkronkan dari Frankfurter ECB live USD/IDR forex API',
        fetchRate: async () => {
          const startNs = performance.now();
          const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=IDR', {
            headers: FX_FETCH_HEADERS,
            signal: AbortSignal.timeout(FX_REQUEST_TIMEOUT_MS),
          });
          const latencyMs = Number((performance.now() - startNs).toFixed(2));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          return { rate: Number(data?.rates?.IDR), latencyMs };
        },
      },
    ];

    // Primary first (CoinGecko unless BINANCE_WS mode or cooled down), then parallel hedged race on all healthy fallbacks
    const orderedProviders = activeMode === 'BINANCE_WS'
      ? [coingeckoProvider, ...forexProviders]
      : [coingeckoProvider, binanceProvider, ...forexProviders];

    const available = orderedProviders.filter((p) => force || !this.isProviderInCooldown(p.key, now));
    const candidates = available.length > 0 ? available : (force ? orderedProviders : []);

    if (candidates.length > 0) {
      const [primary, ...fallbacks] = candidates;
      try {
        const hit = await this.runProviderProbe(primary);
        const syncRes = this.syncWithLiveRate(
          hit.rate,
          hit.provider.recordSource,
          actorEmail,
          validityHours,
          hit.provider.note
        );
        return { success: true, rateRecord: syncRes.rateRecord, source: hit.provider.sourceName, cached: false };
      } catch {
        // Primary failed; concurrently race remaining healthy fallbacks instead of blocking sequentially (~3.5s max vs ~52s)
      }

      if (fallbacks.length > 0) {
        try {
          const winner = await Promise.any(fallbacks.map((p) => this.runProviderProbe(p)));
          const syncRes = this.syncWithLiveRate(
            winner.rate,
            winner.provider.recordSource,
            actorEmail,
            validityHours,
            winner.provider.note
          );
          return {
            success: true,
            rateRecord: syncRes.rateRecord,
            source: winner.provider.sourceName,
            cached: false,
          };
        } catch {
          // All fallback providers failed this cycle
        }
      }
    }

    // Last-resort CoinMarketCap Pro API if configured, not cooled down, and not quota-exhausted
    if (
      activeMode !== 'COINMARKETCAP' &&
      !this.isCmcQuotaExhausted(now) &&
      (force || !this.isProviderInCooldown('CoinMarketCap', now))
    ) {
      const cmcRes = await this.tryCoinMarketCap(actorEmail, validityHours);
      if (cmcRes) return cmcRes;
    }

    // Never thrash failing external providers every 2 minutes: respect >= 5 min cooldown or configured interval
    if (this.config.syncIntervalMinutes > 0) {
      const minRetryDelayMs = Math.max(5 * 60 * 1000, this.config.syncIntervalMinutes * 60 * 1000);
      this.config.nextCmcFetchTimestamp = Date.now() + minRetryDelayMs;
    }

    this.config.lastError = 'Semua sumber FX eksternal gagal merespons atau sedang dalam backoff.';
    console.warn('[FxConversionService] All external FX providers unavailable on this cycle; retaining current rate Rp', this.currentRate.rate);
    return { success: false, error: 'Gagal mengambil kurs real live USDT/IDR dari API eksternal.' };
  }

  private async tryCoinMarketCap(
    actorEmail: string,
    validityHours: number
  ): Promise<{ success: boolean; rateRecord?: FxRateRecord; source?: string; cached?: boolean } | null> {
    const cmcApiKey = (process.env.CMC_API_KEY || '').trim();
    if (!cmcApiKey) {
      this.markProviderFailure('CoinMarketCap', 'CMC_API_KEY not configured', {
        fixedCooldownMs: 30 * 60 * 1000,
      });
      return null;
    }
    this.config.cmcApiCallsCount++;
    const startNs = performance.now();
    try {
      const res = await fetch('https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest?symbol=USDT&convert=IDR', {
        headers: {
          'X-CMC_PRO_API_KEY': cmcApiKey,
          ...FX_FETCH_HEADERS,
        },
        signal: AbortSignal.timeout(FX_REQUEST_TIMEOUT_MS),
      });
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      if (res.ok) {
        const data = await res.json();
        const price = Number(data?.data?.USDT?.quote?.IDR?.price);
        if (this.isValidIdrRate(price)) {
          this.hasLoggedCmcQuota = false;
          this.markProviderHealthy('CoinMarketCap', price, latencyMs);
          const syncRes = this.syncWithCoinMarketCap(price, actorEmail, validityHours);
          return { success: true, rateRecord: syncRes.rateRecord, source: 'COINMARKETCAP', cached: false };
        }
        this.markProviderFailure('CoinMarketCap', 'Invalid CMC IDR rate payload', { latencyMs });
      } else if (res.status === 429 || res.status === 402 || res.status === 403) {
        this.markProviderFailure('CoinMarketCap', `HTTP ${res.status} Quota/Auth`, {
          latencyMs,
          isQuota: true,
        });
        this.markCmcQuotaExhausted(12 * 60 * 60 * 1000);
      } else {
        this.markProviderFailure('CoinMarketCap', `HTTP ${res.status}`, { latencyMs });
      }
    } catch (err: any) {
      const latencyMs = Number((performance.now() - startNs).toFixed(2));
      this.markProviderFailure('CoinMarketCap', err?.message || 'CMC fetch error', { latencyMs });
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
