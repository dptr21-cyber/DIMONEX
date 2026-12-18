/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * ExternalFeedTypes.ts
 * Type definitions and interfaces for external market data feeds, multi-exchange aggregator,
 * and USDT/IDR conversion engine.
 */

export type ProviderId = 'binance' | 'bybit' | 'coinmarketcap';

export type ProviderConnectionStatus = 
  | 'DISCONNECTED' 
  | 'CONNECTING' 
  | 'CONNECTED' 
  | 'DEGRADED' 
  | 'STALE' 
  | 'ERROR';

export interface ExternalPriceTick {
  provider: ProviderId;
  symbol: string;               // e.g. 'BTCUSDT', 'ETHUSDT'
  lastPrice: number;            // Latest trade price
  bestBid: number;              // Best bid
  bestAsk: number;              // Best ask
  exchangeTimestamp: number;    // Timestamp from exchange
  receivedAt: number;           // Local timestamp when tick received
  latencyMs: number;            // Local receivedAt - exchangeTimestamp
  isFresh: boolean;
  isValid: boolean;
  rejectionReason?: string;
}

export interface ProviderMetrics {
  reconnectCount: number;
  lastHeartbeat: number;
  messagesReceived: number;
  lastMessageTimestamp: number;
  avgLatencyMs: number;
  lastError?: string;
}

export interface ExternalMarketDataProvider {
  id: ProviderId;
  name: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(symbols: string[]): void;
  reconnect(): Promise<void>;
  getConnectionStatus(): ProviderConnectionStatus;
  getLatestPrice(symbol: string): number | null;
  getLatestBidAsk(symbol: string): { bid: number; ask: number } | null;
  getLastUpdateTimestamp(symbol: string): number | null;
  getMetrics(): ProviderMetrics;
  getTick(symbol: string): ExternalPriceTick | null;
}

export interface AggregatorConfig {
  primaryProvider: ProviderId;
  secondaryProvider: ProviderId;
  maxDataAgeMs: number;             // e.g. 5000ms
  maxAllowedDeviationBps: number;    // e.g. 200 bps = 2.00%
  maxSpreadBps: number;             // e.g. 300 bps = 3.00%
  minValidProviders: number;        // default 1
  failoverBehavior: 'AUTOMATIC' | 'MANUAL';
  outlierRejectionPolicy: 'STRICT' | 'LOG_ONLY';
}

export interface AggregatedReferencePrice {
  symbol: string;                   // e.g. 'BTCUSDT'
  pairId: string;                   // e.g. 'BTC-IDR'
  effectiveUsdtPrice: number;       // In USDT
  effectiveIdrPrice: number;        // In IDR (after FX rate conversion)
  primaryProvider: ProviderId;
  activeProvider: ProviderId;
  deviationBps: number;
  isStale: boolean;
  isAbnormal: boolean;
  status: 'ACTIVE' | 'DEGRADED' | 'REFERENCE_PRICE_UNAVAILABLE';
  rejectionReason?: string;
  binancePrice: number | null;
  bybitPrice: number | null;
  cmcPrice: number | null;
  fxRateUsed: number;
  fxTimestamp: number;
  updatedAt: number;
}

export type FxSourceMode = 'AUTO' | 'COINGECKO' | 'BINANCE_WS' | 'COINMARKETCAP';

export type FxRateSource =
  | 'MANUAL_ADMIN'
  | 'EXTERNAL_FEED'
  | 'COINMARKETCAP'
  | 'COINGECKO'
  | 'BINANCE_WS'
  | 'INDODAX'
  | 'LIVE_API'
  | 'SYSTEM_DEFAULT';

export type FxFreshnessStatus = 'LIVE' | 'AGING' | 'STALE';

export interface FxRateRecord {
  rate: number;                     // IDR per 1 USDT (e.g. 16350.00)
  source: FxRateSource;
  updatedBy: string;                // Admin email or system
  updatedAt: number;
  validUntil: number;               // Epoch ms until this rate is considered valid
  isStale: boolean;
  notes?: string;
  ageMs?: number;
  freshnessStatus?: FxFreshnessStatus;
  lastSuccessfulUpdateAt?: number;
}

export interface FxRateAuditEntry {
  id: string;
  timestamp: number;
  actor: string;
  previousRate: number;
  newRate: number;
  percentChange: number;
  source: FxRateSource;
  notes?: string;
  hash?: string;
}

export interface FxConversionConfig {
  preferredSource: FxSourceMode;    // Admin-selectable FX feed mode: AUTO | COINGECKO | BINANCE_WS | COINMARKETCAP
  syncIntervalMinutes: number;      // e.g. 5, 15, 30, 60, 360, 1440, 0 = manual only
  isManualLocked: boolean;          // When true, automatic background sync will not override manual admin rate
  lastCmcFetchTimestamp: number;
  nextCmcFetchTimestamp: number;
  cmcApiCallsCount: number;
  quotaSavedCount: number;
  lastError?: string;
  lastSyncAttemptAt?: number;
}

