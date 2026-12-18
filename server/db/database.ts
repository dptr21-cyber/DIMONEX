/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * database.ts
 * In-memory ACID Transactional Database Store for DIMONEX.
 * Supports thread-safe operations, optimistic locking, indexing, and seed bootstrap.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { 
  User, UserKyc, LedgerAccount, JournalTransaction, LedgerEntry, 
  TradingPair, Order, Trade, FiatTransaction, CryptoTransaction, ApiKey, AuditLog,
  BotInstance, RiskControlsConfig,
  Asset, ListingRequest, ListingApproval, Market, ListingAuditEvent,
  TransactionalOutboxEvent, IdempotencyRecord, PortfolioRebalanceConfig,
  ExternalWsWhitelistEntry, PriceThresholdTrigger, PriceThresholdEvent,
  FuturesOrder, FuturesPosition,
  MediaAsset, Announcement, AnnouncementVersion, CmsAuditLog,
  NotificationCampaign, NotificationOutboxJob, NotificationDeliveryRecord,
  UserNotification, UserNotificationPreferences,
  RewardTaskConfig, RewardVoucher, VoucherRedemptionRecord,
  RewardClaimRecord, ReferralRelation, ReferralPayoutRecord,
  VolumeExecutionV2Bot, ChartDrawingRecord,
  EarnVault, EarnPosition, EarnPayoutRecord,
  CopyMasterTrader, CopyRelationship, CopyMirroredOrder, DailyPnlSnapshot,
  BalanceReservation, ReservationSourceType
} from './types.js';
import type { ModularBotRecord, BacktestReport } from '../services/modularBot/types.js';
import { PrecisionMath } from '../ledger/PrecisionMath.js';
import { postgresStore } from './postgresStore.js';

class TrackedMap<K, V> extends Map<K, V> {
  private onWrite?: (key: K, value: V, prev?: V) => void;
  private onRemove?: (key: K, prev: V) => void;
  private onClearHook?: () => void;

  constructor(
    hooks?: {
      onWrite?: (key: K, value: V, prev?: V) => void;
      onRemove?: (key: K, prev: V) => void;
      onClear?: () => void;
    }
  ) {
    super();
    this.onWrite = hooks?.onWrite;
    this.onRemove = hooks?.onRemove;
    this.onClearHook = hooks?.onClear;
  }

  set(key: K, value: V): this {
    const prev = this.get(key);
    super.set(key, value);
    this.onWrite?.(key, value, prev);
    return this;
  }

  delete(key: K): boolean {
    const prev = this.get(key);
    const deleted = super.delete(key);
    if (deleted && prev !== undefined) {
      this.onRemove?.(key, prev);
    }
    return deleted;
  }

  clear(): void {
    super.clear();
    this.onClearHook?.();
  }
}

export const SYSTEM_TREASURY_ID = 'sys-treasury-0000-0000-000000000000';
export const SYSTEM_FEE_ID = 'sys-fees-0000-0000-000000000000';
export const SYSTEM_HOT_WALLET_ID = 'sys-hotwallet-0000-0000-000000000000';
export const SYSTEM_EARN_CUSTODY_ID = 'sys-earn-custody-0000-0000-000000000000';
export const SYSTEM_COPY_CUSTODY_ID = 'sys-copy-custody-0000-0000-000000000000';

export const DEFAULT_RISK_CONTROLS: RiskControlsConfig = {
  maxActiveBots: 50,
  maxOpenOrdersPerBot: 100,
  maxOrderSize: '5000000000', // 50 BTC
  maxNotionalExposureIdr: '5000000000000', // 50B IDR
  maxDailyTradingNotionalIdr: '20000000000000', // 200B IDR
  maxPriceDeviationPct: 15, // 15% from last price
  maxOrderSubmissionRatePerMin: 120,
  maxTotalReservedBalancePct: 90,
  maxRetryCount: 5,
  maxRuntimeMinutes: 1440,
  maxConsecutiveErrors: 10,
  maxAllowedSlippagePct: 2.5,
  selfTradePreventionPolicy: 'ALLOW_WASH',
  riskControlsPolicyVersion: 2,
  isKillSwitchActive: false
};

export function getExchangeDataDirectory(): string {
  const customDir = (process.env.DIMONEX_DATA_DIR || '').trim();
  if (customDir) {
    const resolved = path.resolve(customDir);
    if (!fs.existsSync(resolved)) {
      try { fs.mkdirSync(resolved, { recursive: true }); } catch {}
    }
    return resolved;
  }
  if (process.env.VERCEL === '1') {
    const tmpDir = path.join('/tmp', 'dimonex_data');
    if (!fs.existsSync(tmpDir)) {
      try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {}
    }
    return tmpDir;
  }
  const localDir = path.resolve(process.cwd(), 'server', 'data');
  try {
    if (!fs.existsSync(localDir)) {
      fs.mkdirSync(localDir, { recursive: true });
    }
    const testFile = path.join(localDir, '.write_test_db');
    fs.writeFileSync(testFile, 'ok');
    try { fs.unlinkSync(testFile); } catch {}
    return localDir;
  } catch {
    const tmpDir = path.join('/tmp', 'dimonex_data');
    if (!fs.existsSync(tmpDir)) {
      try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {}
    }
    return tmpDir;
  }
}

const DATA_DIR = getExchangeDataDirectory();
const STATE_FILE = path.join(DATA_DIR, 'exchange_state.json');

export interface PersistedExchangeState {
  version: number;
  savedAt: number;
  users: [string, User][];
  kyc: [string, UserKyc][];
  ledgerAccounts: [string, LedgerAccount][];
  accountIndex: [string, string][];
  journalTransactions: [string, JournalTransaction][];
  journalIdempotencyIndex: [string, string][];
  ledgerEntries: LedgerEntry[];
  tradingPairs: [string, TradingPair][];
  orders: [string, Order][];
  trades: Trade[];
  fiatTransactions: [string, FiatTransaction][];
  cryptoTransactions: [string, CryptoTransaction][];
  apiKeys: [string, ApiKey][];
  auditLogs: AuditLog[];
  sessions: [string, { userId: string; token: string; device: string; ip: string; expiresAt: number }][];
  botInstances?: [string, BotInstance][];
  riskControls?: RiskControlsConfig;
  assets?: [string, Asset][];
  listingRequests?: [string, ListingRequest][];
  listingApprovals?: [string, ListingApproval][];
  markets?: [string, Market][];
  listingAuditEvents?: ListingAuditEvent[];
  outboxEvents?: [string, TransactionalOutboxEvent][];
  idempotencyRecords?: [string, IdempotencyRecord][];
  portfolioRebalanceConfigs?: [string, PortfolioRebalanceConfig][];
  externalWsWhitelist?: [string, ExternalWsWhitelistEntry][];
  priceThresholdTriggers?: [string, PriceThresholdTrigger][];
  priceThresholdEvents?: PriceThresholdEvent[];
  futuresOrders?: [string, FuturesOrder][];
  futuresPositions?: [string, FuturesPosition][];
  mediaAssets?: [string, MediaAsset][];
  announcements?: [string, Announcement][];
  announcementVersions?: AnnouncementVersion[];
  cmsAuditLogs?: CmsAuditLog[];
  notificationCampaigns?: [string, NotificationCampaign][];
  notificationOutboxJobs?: [string, NotificationOutboxJob][];
  notificationDeliveries?: [string, NotificationDeliveryRecord][];
  userNotifications?: [string, UserNotification][];
  userNotificationPreferences?: [string, UserNotificationPreferences][];
  rewardTasks?: [string, RewardTaskConfig][];
  rewardVouchers?: [string, RewardVoucher][];
  voucherRedemptions?: [string, VoucherRedemptionRecord][];
  rewardClaims?: [string, RewardClaimRecord][];
  referralRelations?: [string, ReferralRelation][];
  referralPayouts?: [string, ReferralPayoutRecord][];
  volumeExecutionV2Bots?: [string, VolumeExecutionV2Bot][];
  chartDrawings?: [string, ChartDrawingRecord[]][];
  earnVaults?: [string, EarnVault][];
  earnPositions?: [string, EarnPosition][];
  earnPayouts?: EarnPayoutRecord[];
  copyMasters?: [string, CopyMasterTrader][];
  copyRelationships?: [string, CopyRelationship][];
  copyMirroredOrders?: CopyMirroredOrder[];
  dailyPnlSnapshots?: [string, DailyPnlSnapshot][];
  deletedAssetSymbols?: string[];
  modularBots?: [string, ModularBotRecord][];
  modularBacktests?: BacktestReport[];
  fxSettings?: {
    preferredSource?: 'AUTO' | 'COINGECKO' | 'BINANCE_WS' | 'COINMARKETCAP';
    syncIntervalMinutes?: number;
    isManualLocked?: boolean;
    currentRate?: {
      rate: number;
      source: string;
      updatedBy: string;
      updatedAt: number;
      validUntil: number;
      notes?: string;
    };
  };
  balanceReservations?: [string, BalanceReservation][];
}

function safeBigInt(val: string | number | bigint | undefined | null): bigint {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? BigInt(Math.trunc(val)) : 0n;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return 0n;
    try {
      return BigInt(trimmed);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

class DatabaseStore {
  users: Map<string, User> = new Map();
  kyc: Map<string, UserKyc> = new Map(); // key: userId
  ledgerAccounts: Map<string, LedgerAccount>;
  accountIndex: Map<string, string> = new Map(); // key: `${userId}:${currency}` -> accountId
  journalTransactions: Map<string, JournalTransaction> = new Map();
  journalIdempotencyIndex: Map<string, string> = new Map(); // key: idempotencyKey -> journalId
  ledgerEntries: LedgerEntry[] = [];
  tradingPairs: Map<string, TradingPair> = new Map();
  orders: Map<string, Order>;
  ordersByUser: Map<string, Set<string>> = new Map();
  openOrderIds: Set<string> = new Set();
  openOrderIdsByPair: Map<string, Set<string>> = new Map();
  openOrderIdsByUser: Map<string, Set<string>> = new Map();
  botClientOrderIds: Set<string> = new Set();
  recentOrders180s: Array<{ pairId: string; createdAt: number }> = [];
  ordersVersion = 0;
  botsVersion = 0;
  private topBotClientOrdersSorted: Order[] = [];
  private topBotClientOrdersPending: Order[] = [];
  private topBotClientOrdersDirty = false;
  private topBotClientOrdersTrackedIds: Set<string> = new Set();
  private lastRecentPruneAt = 0;
  trades: Trade[] = [];
  fiatTransactions: Map<string, FiatTransaction> = new Map();
  cryptoTransactions: Map<string, CryptoTransaction> = new Map();
  apiKeys: Map<string, ApiKey> = new Map();
  auditLogs: AuditLog[] = [];
  sessions: Map<string, { userId: string; token: string; device: string; ip: string; expiresAt: number }> = new Map();
  botInstances: Map<string, BotInstance> = new Map();
  riskControls: RiskControlsConfig = { ...DEFAULT_RISK_CONTROLS };
  assets: Map<string, Asset> = new Map();
  listingRequests: Map<string, ListingRequest> = new Map();
  listingApprovals: Map<string, ListingApproval> = new Map();
  markets: Map<string, Market> = new Map();
  listingAuditEvents: ListingAuditEvent[] = [];
  outboxEvents: Map<string, TransactionalOutboxEvent> = new Map();
  idempotencyRecords: Map<string, IdempotencyRecord> = new Map();
  portfolioRebalanceConfigs: Map<string, PortfolioRebalanceConfig> = new Map();
  externalWsWhitelist: Map<string, ExternalWsWhitelistEntry> = new Map();
  priceThresholdTriggers: Map<string, PriceThresholdTrigger> = new Map();
  priceThresholdEvents: PriceThresholdEvent[] = [];
  futuresOrders: Map<string, FuturesOrder> = new Map();
  futuresPositions: Map<string, FuturesPosition>;
  balanceReservations: Map<string, BalanceReservation>;
  reservationRefIndex: Map<string, string> = new Map(); // `${sourceType}:${referenceId}` -> res.id
  activeReservationsByAccount: Map<string, Set<string>> = new Map();
  activeReservationsByUser: Map<string, Set<string>> = new Map();
  mediaAssets: Map<string, MediaAsset> = new Map();
  announcements: Map<string, Announcement> = new Map();
  announcementVersions: AnnouncementVersion[] = [];
  cmsAuditLogs: CmsAuditLog[] = [];
  notificationCampaigns: Map<string, NotificationCampaign> = new Map();
  notificationOutboxJobs: Map<string, NotificationOutboxJob> = new Map();
  notificationDeliveries: Map<string, NotificationDeliveryRecord> = new Map();
  userNotifications: Map<string, UserNotification> = new Map();
  userNotificationPreferences: Map<string, UserNotificationPreferences> = new Map();
  rewardTasks: Map<string, RewardTaskConfig> = new Map(); // key: taskId
  rewardVouchers: Map<string, RewardVoucher> = new Map(); // key: voucherId
  voucherRedemptions: Map<string, VoucherRedemptionRecord> = new Map(); // key: `${userId}:${voucherId}`
  rewardClaims: Map<string, RewardClaimRecord> = new Map(); // key: `${userId}:${taskId}`
  referralRelations: Map<string, ReferralRelation> = new Map(); // key: refereeUserId
  referralPayouts: Map<string, ReferralPayoutRecord> = new Map(); // key: payoutId
  volumeExecutionV2Bots: Map<string, VolumeExecutionV2Bot> = new Map(); // key: botId
  chartDrawings: Map<string, ChartDrawingRecord[]> = new Map(); // key: `${userId}:${pairId}`
  earnVaults: Map<string, EarnVault> = new Map(); // key: vaultId
  earnPositions: Map<string, EarnPosition> = new Map(); // key: positionId
  earnPayouts: EarnPayoutRecord[] = [];
  copyMasters: Map<string, CopyMasterTrader> = new Map(); // key: masterId
  copyRelationships: Map<string, CopyRelationship> = new Map(); // key: relationshipId
  copyMirroredOrders: CopyMirroredOrder[] = [];
  dailyPnlSnapshots: Map<string, DailyPnlSnapshot> = new Map(); // key: `${userId}:${date}`
  deletedAssetSymbols: Set<string> = new Set();
  modularBots: Map<string, ModularBotRecord> = new Map();
  modularBacktests: BacktestReport[] = [];
  fxSettings?: PersistedExchangeState['fxSettings'];
  
  private saveTimer: NodeJS.Timeout | null = null;
  private saveTimerIsLowPriority = false;
  private isSaving = false;
  private isDirty = false;
  private isHydrating = false;
  public lastSavedAt = 0;
  private lastFlushedAt = 0;

  // O(1) Rolling 24h Trade Window Cache per Pair
  private trades24hWindow: Map<string, Trade[]> = new Map();
  private priorCloseByPair: Map<string, bigint> = new Map();
  private stats24hAggByPair: Map<string, {
    high24h: bigint;
    low24h: bigint;
    volBase: bigint;
    volQuote: bigint;
  }> = new Map();

  constructor() {
    this.ledgerAccounts = new TrackedMap<string, LedgerAccount>({
      onWrite: (_id, acc) => {
        if (!this.isHydrating) {
          postgresStore.enqueueAccount(acc);
        }
      },
    });

    this.orders = new TrackedMap<string, Order>({
      onWrite: (id, order, prev) => {
        this.ordersVersion++;

        let userSet = this.ordersByUser.get(order.userId);
        if (!userSet) {
          userSet = new Set();
          this.ordersByUser.set(order.userId, userSet);
        }
        userSet.add(id);

        const isOpen = order.status === 'NEW' || order.status === 'PARTIALLY_FILLED';
        if (isOpen) {
          this.openOrderIds.add(id);
          let pairOpen = this.openOrderIdsByPair.get(order.pairId);
          if (!pairOpen) {
            pairOpen = new Set();
            this.openOrderIdsByPair.set(order.pairId, pairOpen);
          }
          pairOpen.add(id);

          let userOpen = this.openOrderIdsByUser.get(order.userId);
          if (!userOpen) {
            userOpen = new Set();
            this.openOrderIdsByUser.set(order.userId, userOpen);
          }
          userOpen.add(id);
        } else {
          this.openOrderIds.delete(id);
          this.openOrderIdsByPair.get(order.pairId)?.delete(id);
          const uOpen = this.openOrderIdsByUser.get(order.userId);
          if (uOpen) {
            uOpen.delete(id);
            if (uOpen.size === 0) this.openOrderIdsByUser.delete(order.userId);
          }
        }

        if (order.clientOrderId && order.clientOrderId.startsWith('bot-')) {
          this.botClientOrderIds.add(id);
          if (!this.topBotClientOrdersDirty) {
            this.topBotClientOrdersPending.push(order);
            this.topBotClientOrdersTrackedIds.add(id);
            if (this.topBotClientOrdersPending.length > 1000) {
              this.compactTopBotClientOrdersCache(500);
            }
          }
        } else if (prev?.clientOrderId?.startsWith('bot-')) {
          this.botClientOrderIds.delete(id);
          if (this.topBotClientOrdersTrackedIds.has(id)) {
            this.topBotClientOrdersDirty = true;
          }
        }

        if (!prev) {
          const now = Date.now();
          if (order.createdAt >= now - 200_000) {
            this.recentOrders180s.push({ pairId: order.pairId, createdAt: order.createdAt });
            if (this.recentOrders180s.length > 10_000 && now - this.lastRecentPruneAt > 5_000) {
              this.lastRecentPruneAt = now;
              const cutoff = now - 190_000;
              this.recentOrders180s = this.recentOrders180s.filter(r => r.createdAt >= cutoff);
            }
          }
        }

        if (!this.isHydrating) {
          postgresStore.enqueueOrder(order);
        }
      },
      onRemove: (id, prev) => {
        this.ordersVersion++;
        this.ordersByUser.get(prev.userId)?.delete(id);
        this.openOrderIds.delete(id);
        this.openOrderIdsByPair.get(prev.pairId)?.delete(id);
        const uOpen = this.openOrderIdsByUser.get(prev.userId);
        if (uOpen) {
          uOpen.delete(id);
          if (uOpen.size === 0) this.openOrderIdsByUser.delete(prev.userId);
        }
        if (this.botClientOrderIds.delete(id) && this.topBotClientOrdersTrackedIds.has(id)) {
          this.topBotClientOrdersDirty = true;
        }
      },
      onClear: () => {
        this.ordersVersion++;
        this.ordersByUser.clear();
        this.openOrderIds.clear();
        this.openOrderIdsByPair.clear();
        this.openOrderIdsByUser.clear();
        this.botClientOrderIds.clear();
        this.recentOrders180s = [];
        this.topBotClientOrdersSorted = [];
        this.topBotClientOrdersPending = [];
        this.topBotClientOrdersTrackedIds.clear();
        this.topBotClientOrdersDirty = false;
      },
    });

    this.futuresPositions = new TrackedMap<string, FuturesPosition>({
      onWrite: (_id, pos) => {
        if (!this.isHydrating) {
          postgresStore.enqueueFuturesPosition(pos);
        }
      },
    });

    this.balanceReservations = new TrackedMap<string, BalanceReservation>({
      onWrite: (id, res, prev) => {
        if (prev && (prev.sourceType !== res.sourceType || prev.referenceId !== res.referenceId)) {
          this.reservationRefIndex.delete(`${prev.sourceType}:${prev.referenceId}`);
        }
        this.reservationRefIndex.set(`${res.sourceType}:${res.referenceId}`, id);

        const isActive =
          (res.status === 'ACTIVE' || res.status === 'PARTIALLY_RELEASED') &&
          safeBigInt(res.remainingAmount) > 0n;

        if (isActive) {
          let accSet = this.activeReservationsByAccount.get(res.accountId);
          if (!accSet) {
            accSet = new Set();
            this.activeReservationsByAccount.set(res.accountId, accSet);
          }
          accSet.add(id);

          let userSet = this.activeReservationsByUser.get(res.userId);
          if (!userSet) {
            userSet = new Set();
            this.activeReservationsByUser.set(res.userId, userSet);
          }
          userSet.add(id);
        } else {
          const accSet = this.activeReservationsByAccount.get(res.accountId);
          if (accSet) {
            accSet.delete(id);
            if (accSet.size === 0) this.activeReservationsByAccount.delete(res.accountId);
          }
          const userSet = this.activeReservationsByUser.get(res.userId);
          if (userSet) {
            userSet.delete(id);
            if (userSet.size === 0) this.activeReservationsByUser.delete(res.userId);
          }
        }

        if (!this.isHydrating) {
          postgresStore.enqueueBalanceReservation(res);
        }
      },
      onRemove: (id, prev) => {
        this.reservationRefIndex.delete(`${prev.sourceType}:${prev.referenceId}`);
        const accSet = this.activeReservationsByAccount.get(prev.accountId);
        if (accSet) {
          accSet.delete(id);
          if (accSet.size === 0) this.activeReservationsByAccount.delete(prev.accountId);
        }
        const userSet = this.activeReservationsByUser.get(prev.userId);
        if (userSet) {
          userSet.delete(id);
          if (userSet.size === 0) this.activeReservationsByUser.delete(prev.userId);
        }
      },
      onClear: () => {
        this.reservationRefIndex.clear();
        this.activeReservationsByAccount.clear();
        this.activeReservationsByUser.clear();
      },
    });

    const loaded = this.loadFromDisk();
    if (!loaded) {
      console.log('[DIMONEX Database] Menginisialisasi data awal (seed bootstrap)...');
      this.seedInitialData();
      this.reconcileActiveReservationsOnStartup();
      this.ensureInitialListingData();
      this.ensureExternalWsWhitelist();
      this.recalculatePair24hStats();
      this.saveToDisk();
    } else {
      this.ensureTradingPairs();
      this.ensureRequiredAccounts();
      this.reconcileActiveReservationsOnStartup();
      this.ensureInitialListingData();
      this.ensureExternalWsWhitelist();
      this.cleanExpiredSessions();
      this.recalculatePair24hStats();
      this.scheduleSave();
    }

    // Register exit handlers to ensure state is flushed to disk without blocking process shutdown
    const onExit = (signal: NodeJS.Signals) => {
      this.flushSync();
      if (process.listenerCount(signal) <= 1) {
        process.exit(0);
      }
    };
    process.on('SIGINT', () => onExit('SIGINT'));
    process.on('SIGTERM', () => onExit('SIGTERM'));
  }

  // Hash password using PBKDF2
  hashPassword(password: string, salt: string): string {
    return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
  }

  generateSalt(): string {
    return crypto.randomBytes(16).toString('hex');
  }

  seedInitialData() {
    // 1. Setup Trading Pairs (BTC/IDR, ETH/IDR, USDT/IDR)
    const pairs: TradingPair[] = [
      {
        id: 'BTC-IDR',
        baseCurrency: 'BTC',
        quoteCurrency: 'IDR',
        baseDecimals: 8,
        quoteDecimals: 2,
        minOrderSize: '1000', // 0.00001 BTC
        maxOrderSize: '1000000000', // 10 BTC
        makerFeeBps: 10, // 0.10%
        takerFeeBps: 20, // 0.20%
        isActive: true,
        isHalted: false,
        lastPrice: '145000000000', // Rp 1,450,000,000.00
        high24h: '148000000000',
        low24h: '143500000000',
        volume24h: '2450000000', // 24.5 BTC
        priceChange24h: '+2.85'
      },
      {
        id: 'ETH-IDR',
        baseCurrency: 'ETH',
        quoteCurrency: 'IDR',
        baseDecimals: 8,
        quoteDecimals: 2,
        minOrderSize: '100000', // 0.001 ETH
        maxOrderSize: '5000000000', // 50 ETH
        makerFeeBps: 10,
        takerFeeBps: 20,
        isActive: true,
        isHalted: false,
        lastPrice: '4850000000', // Rp 48,500,000.00
        high24h: '4920000000',
        low24h: '4790000000',
        volume24h: '18500000000', // 185 ETH
        priceChange24h: '+1.42'
      },
      {
        id: 'USDT-IDR',
        baseCurrency: 'USDT',
        quoteCurrency: 'IDR',
        baseDecimals: 6,
        quoteDecimals: 2,
        minOrderSize: '1000000', // 1 USDT
        maxOrderSize: '100000000000', // 100,000 USDT
        makerFeeBps: 10,
        takerFeeBps: 20,
        isActive: true,
        isHalted: false,
        lastPrice: '1645000', // Rp 16,450.00
        high24h: '1650000',
        low24h: '1640000',
        volume24h: '450000000000', // 450,000 USDT
        priceChange24h: '-0.12'
      },
      {
        id: 'SOL-IDR',
        baseCurrency: 'SOL',
        quoteCurrency: 'IDR',
        baseDecimals: 8,
        quoteDecimals: 2,
        minOrderSize: '1000000', // 0.01 SOL
        maxOrderSize: '10000000000', // 100 SOL
        makerFeeBps: 10,
        takerFeeBps: 20,
        isActive: true,
        isHalted: false,
        lastPrice: '285000000', // Rp 2,850,000.00
        high24h: '292000000',
        low24h: '278000000',
        volume24h: '1245000000000', // 12,450 SOL
        priceChange24h: '+4.12'
      }
    ];

    pairs.forEach(p => this.tradingPairs.set(p.id, p));

    // 2. Setup System Accounts (Treasury, Fee Collector, Hot Wallets, Earn & Copy Custody)
    const systemCurrencies = ['IDR', 'BTC', 'ETH', 'USDT', 'SOL'];
    const systemUsers = [
      { id: SYSTEM_TREASURY_ID, name: 'System Treasury' },
      { id: SYSTEM_FEE_ID, name: 'System Fee Collector' },
      { id: SYSTEM_HOT_WALLET_ID, name: 'System Hot Wallet' },
      { id: SYSTEM_EARN_CUSTODY_ID, name: 'System Earn Custody' },
      { id: SYSTEM_COPY_CUSTODY_ID, name: 'System Copy Custody' }
    ];

    for (const sysUser of systemUsers) {
      for (const curr of systemCurrencies) {
        const accId = crypto.randomUUID();
        const initialBalance = sysUser.id === SYSTEM_TREASURY_ID ? '1000000000000000' : '0';
        const account: LedgerAccount = {
          id: accId,
          userId: sysUser.id,
          currency: curr,
          balanceAvailable: initialBalance,
          balanceLocked: '0',
          version: 1,
          updatedAt: Date.now()
        };
        this.ledgerAccounts.set(accId, account);
        this.accountIndex.set(`${sysUser.id}:${curr}`, accId);
      }
    }

    // 3. Seed Default Admin User
    const adminSalt = this.generateSalt();
    const adminUser: User = {
      id: 'usr-admin-0000-0000-000000000001',
      email: 'admin@dimonex.id',
      passwordSalt: adminSalt,
      passwordHash: this.hashPassword('AdminDimonex2026!', adminSalt),
      role: 'ADMIN',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.users.set(adminUser.id, adminUser);
    this.kyc.set(adminUser.id, {
      id: crypto.randomUUID(),
      userId: adminUser.id,
      fullName: 'Super Admin DIMONEX',
      nik: '3171012345670001',
      birthDate: '1988-08-17',
      status: 'approved',
      tierLevel: 2,
      createdAt: Date.now(),
      reviewedAt: Date.now()
    });

    // Give Admin starting balance
    this.createOrGetAccount(adminUser.id, 'IDR', '5000000000000'); // Rp 50,000,000,000.00
    this.createOrGetAccount(adminUser.id, 'BTC', '10000000000');   // 100.0 BTC
    this.createOrGetAccount(adminUser.id, 'ETH', '10000000000');   // 100.0 ETH
    this.createOrGetAccount(adminUser.id, 'USDT', '500000000000'); // 500,000 USDT

    // 4. Seed MM (Market Maker Operator) Account
    const mmSalt = this.generateSalt();
    const mmUser: User = {
      id: 'usr-mm-0000-0000-000000000001',
      email: 'mm@dimonex.id',
      passwordSalt: mmSalt,
      passwordHash: this.hashPassword('MarketMaker2026!', mmSalt),
      role: 'MM',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.users.set(mmUser.id, mmUser);
    this.kyc.set(mmUser.id, {
      id: crypto.randomUUID(),
      userId: mmUser.id,
      fullName: 'Market Maker Operator DIMONEX',
      nik: '3172011102900002',
      birthDate: '1990-02-11',
      status: 'approved',
      tierLevel: 2,
      createdAt: Date.now(),
      reviewedAt: Date.now()
    });
    this.createOrGetAccount(mmUser.id, 'IDR', '5000000000000'); // 50B IDR
    this.createOrGetAccount(mmUser.id, 'BTC', '5000000000');   // 50.0 BTC
    this.createOrGetAccount(mmUser.id, 'ETH', '10000000000');  // 100.0 ETH
    this.createOrGetAccount(mmUser.id, 'USDT', '500000000000'); // 500,000 USDT

    // 5. Seed user1 (Regular Trading User 1)
    const u1Salt = this.generateSalt();
    const user1: User = {
      id: 'usr-user1-0000-0000-000000000001',
      email: 'user1@dimonex.id',
      passwordSalt: u1Salt,
      passwordHash: this.hashPassword('User1Dimonex2026!', u1Salt),
      role: 'USER',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.users.set(user1.id, user1);
    this.kyc.set(user1.id, {
      id: crypto.randomUUID(),
      userId: user1.id,
      fullName: 'User Satu Trading',
      nik: '3273012908850001',
      birthDate: '1991-03-15',
      status: 'approved',
      tierLevel: 2,
      createdAt: Date.now()
    });
    this.createOrGetAccount(user1.id, 'IDR', '1000000000000'); // 10B IDR
    this.createOrGetAccount(user1.id, 'BTC', '1000000000');   // 10.0 BTC
    this.createOrGetAccount(user1.id, 'ETH', '1000000000');   // 10.0 ETH
    this.createOrGetAccount(user1.id, 'USDT', '25000000000'); // 25,000 USDT

    // 6. Seed user2 (Regular Trading User 2)
    const u2Salt = this.generateSalt();
    const user2: User = {
      id: 'usr-user2-0000-0000-000000000002',
      email: 'user2@dimonex.id',
      passwordSalt: u2Salt,
      passwordHash: this.hashPassword('User2Dimonex2026!', u2Salt),
      role: 'USER',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.users.set(user2.id, user2);
    this.kyc.set(user2.id, {
      id: crypto.randomUUID(),
      userId: user2.id,
      fullName: 'User Dua Trading',
      nik: '3175026112920002',
      birthDate: '1993-07-20',
      status: 'approved',
      tierLevel: 2,
      createdAt: Date.now()
    });
    this.createOrGetAccount(user2.id, 'IDR', '500000000000'); // 5B IDR
    this.createOrGetAccount(user2.id, 'BTC', '2000000000');  // 20.0 BTC
    this.createOrGetAccount(user2.id, 'ETH', '500000000');   // 5.0 ETH
    this.createOrGetAccount(user2.id, 'USDT', '10000000000'); // 10,000 USDT

    // 7. Seed Trader Budi & Trader Siti (Aliases for existing test setups)
    const trader1Salt = this.generateSalt();
    const trader1: User = {
      id: 'usr-budi-0000-0000-000000000002',
      email: 'budi@dimonex.id',
      passwordSalt: trader1Salt,
      passwordHash: this.hashPassword('TraderDimonex123!', trader1Salt),
      role: 'USER',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.users.set(trader1.id, trader1);
    this.kyc.set(trader1.id, {
      id: crypto.randomUUID(),
      userId: trader1.id,
      fullName: 'Budi Santoso',
      nik: '3273012908850003',
      birthDate: '1985-08-29',
      status: 'approved',
      tierLevel: 2,
      createdAt: Date.now()
    });

    const trader2Salt = this.generateSalt();
    const trader2: User = {
      id: 'usr-siti-0000-0000-000000000003',
      email: 'siti@dimonex.id',
      passwordSalt: trader2Salt,
      passwordHash: this.hashPassword('TraderDimonex123!', trader2Salt),
      role: 'USER',
      status: 'active',
      isTotpEnabled: false,
      failedLoginAttempts: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.users.set(trader2.id, trader2);
    this.kyc.set(trader2.id, {
      id: crypto.randomUUID(),
      userId: trader2.id,
      fullName: 'Siti Rahmawati',
      nik: '3175026112920005',
      birthDate: '1992-12-21',
      status: 'approved',
      tierLevel: 2,
      createdAt: Date.now()
    });

    // Starting balances for budi and siti
    this.createOrGetAccount(trader1.id, 'IDR', '1000000000000');
    this.createOrGetAccount(trader1.id, 'BTC', '1000000000');
    this.createOrGetAccount(trader1.id, 'ETH', '1000000000');
    this.createOrGetAccount(trader1.id, 'USDT', '25000000000');

    this.createOrGetAccount(trader2.id, 'IDR', '500000000000');
    this.createOrGetAccount(trader2.id, 'BTC', '2000000000');
    this.createOrGetAccount(trader2.id, 'ETH', '500000000');
    this.createOrGetAccount(trader2.id, 'USDT', '10000000000');

    // Give Trader 1 starting balance: Rp 10,000,000,000 IDR and 10 BTC
    this.createOrGetAccount(trader1.id, 'IDR', '1000000000000'); // Rp 10,000,000,000.00
    this.createOrGetAccount(trader1.id, 'BTC', '1000000000');   // 10.0 BTC
    this.createOrGetAccount(trader1.id, 'ETH', '1000000000');  // 10 ETH
    this.createOrGetAccount(trader1.id, 'USDT', '25000000000'); // 25,000 USDT

    // Give Trader 2 starting balance: Rp 5,000,000,000 IDR and 20.0 BTC
    this.createOrGetAccount(trader2.id, 'IDR', '500000000000'); // Rp 5,000,000,000.00
    this.createOrGetAccount(trader2.id, 'BTC', '2000000000');   // 20.0 BTC
    this.createOrGetAccount(trader2.id, 'ETH', '500000000');   // 5 ETH
    this.createOrGetAccount(trader2.id, 'USDT', '10000000000'); // 10,000 USDT

    // Seed Initial Realistic Order Book depth for BTC-IDR, ETH-IDR, USDT-IDR
    this.seedInitialMarketOrders();
  }

  seedInitialMarketOrders() {
    const btcMid = 145000000000n; // Rp 1,450,000,000.00
    const trader1Id = 'usr-budi-0000-0000-000000000002';
    const trader2Id = 'usr-siti-0000-0000-000000000003';

    // Bids (Buy orders below mid price)
    const bids = [
      { price: btcMid - 25000000n, qty: 35000000n },  // -250k IDR, 0.35 BTC
      { price: btcMid - 50000000n, qty: 50000000n },  // -500k IDR, 0.50 BTC
      { price: btcMid - 100000000n, qty: 85000000n }, // -1M IDR, 0.85 BTC
      { price: btcMid - 180000000n, qty: 120000000n },// -1.8M IDR, 1.2 BTC
      { price: btcMid - 300000000n, qty: 250000000n },// -3M IDR, 2.5 BTC
    ];

    // Asks (Sell orders above mid price)
    const asks = [
      { price: btcMid + 25000000n, qty: 28000000n },  // +250k IDR, 0.28 BTC
      { price: btcMid + 60000000n, qty: 45000000n },  // +600k IDR, 0.45 BTC
      { price: btcMid + 120000000n, qty: 75000000n }, // +1.2M IDR, 0.75 BTC
      { price: btcMid + 220000000n, qty: 150000000n },// +2.2M IDR, 1.50 BTC
      { price: btcMid + 350000000n, qty: 300000000n },// +3.5M IDR, 3.00 BTC
    ];

    let totalBidsLockedIdr = 0n;
    const trader1IdrAcc = this.createOrGetAccount(trader1Id, 'IDR');
    const trader2BtcAcc = this.createOrGetAccount(trader2Id, 'BTC');
    const trader2UsdtAcc = this.createOrGetAccount(trader2Id, 'USDT');

    bids.forEach((bid, idx) => {
      const orderId = `seed-btc-bid-${idx + 1}`;
      const quoteAmt = PrecisionMath.calculateQuoteAmount(bid.qty, 8, bid.price);
      const feeAmt = PrecisionMath.calculateFee(quoteAmt, 20);
      const lockedIdr = quoteAmt + feeAmt;
      totalBidsLockedIdr += lockedIdr;
      const nowSeed = Date.now() - (10 - idx) * 60000;
      this.orders.set(orderId, {
        id: orderId,
        userId: trader1Id,
        pairId: 'BTC-IDR',
        side: 'BUY',
        orderType: 'LIMIT',
        timeInForce: 'GTC',
        price: bid.price.toString(),
        quantity: bid.qty.toString(),
        filledQuantity: '0',
        status: 'NEW',
        lockedAmount: lockedIdr.toString(),
        lockedCurrency: 'IDR',
        createdAt: nowSeed,
        updatedAt: nowSeed
      });
      const resId = crypto.randomUUID();
      this.balanceReservations.set(resId, {
        id: resId,
        userId: trader1Id,
        accountId: trader1IdrAcc.id,
        currency: 'IDR',
        sourceType: 'SPOT_ORDER',
        referenceId: orderId,
        pairId: 'BTC-IDR',
        initialAmount: lockedIdr.toString(),
        remainingAmount: lockedIdr.toString(),
        consumedAmount: '0',
        releasedAmount: '0',
        status: 'ACTIVE',
        createdAt: nowSeed,
        updatedAt: nowSeed,
      });
    });

    let totalAsksLockedBtc = 0n;
    asks.forEach((ask, idx) => {
      const orderId = `seed-btc-ask-${idx + 1}`;
      totalAsksLockedBtc += ask.qty;
      const nowSeed = Date.now() - (10 - idx) * 60000;
      this.orders.set(orderId, {
        id: orderId,
        userId: trader2Id,
        pairId: 'BTC-IDR',
        side: 'SELL',
        orderType: 'LIMIT',
        timeInForce: 'GTC',
        price: ask.price.toString(),
        quantity: ask.qty.toString(),
        filledQuantity: '0',
        status: 'NEW',
        lockedAmount: ask.qty.toString(),
        lockedCurrency: 'BTC',
        createdAt: nowSeed,
        updatedAt: nowSeed
      });
      const resId = crypto.randomUUID();
      this.balanceReservations.set(resId, {
        id: resId,
        userId: trader2Id,
        accountId: trader2BtcAcc.id,
        currency: 'BTC',
        sourceType: 'SPOT_ORDER',
        referenceId: orderId,
        pairId: 'BTC-IDR',
        initialAmount: ask.qty.toString(),
        remainingAmount: ask.qty.toString(),
        consumedAmount: '0',
        releasedAmount: '0',
        status: 'ACTIVE',
        createdAt: nowSeed,
        updatedAt: nowSeed,
      });
    });

    // Update trader1 locked IDR and trader2 locked BTC atomically via TrackedMap
    const t1Avail = safeBigInt(trader1IdrAcc.balanceAvailable);
    trader1IdrAcc.balanceAvailable = (t1Avail - totalBidsLockedIdr).toString();
    trader1IdrAcc.balanceLocked = (safeBigInt(trader1IdrAcc.balanceLocked) + totalBidsLockedIdr).toString();
    trader1IdrAcc.version += 1;
    trader1IdrAcc.updatedAt = Date.now();
    this.ledgerAccounts.set(trader1IdrAcc.id, trader1IdrAcc);

    const t2Avail = safeBigInt(trader2BtcAcc.balanceAvailable);
    trader2BtcAcc.balanceAvailable = (t2Avail - totalAsksLockedBtc).toString();
    trader2BtcAcc.balanceLocked = (safeBigInt(trader2BtcAcc.balanceLocked) + totalAsksLockedBtc).toString();
    trader2BtcAcc.version += 1;
    trader2BtcAcc.updatedAt = Date.now();
    this.ledgerAccounts.set(trader2BtcAcc.id, trader2BtcAcc);

    // Seed Initial Realistic Order Book depth for USDT-IDR (Exact IDR 60 Ladder Spacing)
    const usdtMidQuoteUnits = 1645000n; // Rp 16,450.00
    const usdtSpacingUnits = 6000n;     // Rp 60.00 spacing per level
    const usdtDecimals = 6;             // USDT baseDecimals

    const usdtBids = [
      { price: usdtMidQuoteUnits - 1n * usdtSpacingUnits, qty: 50000000n },  // 16,390 IDR, 50 USDT
      { price: usdtMidQuoteUnits - 2n * usdtSpacingUnits, qty: 100000000n }, // 16,330 IDR, 100 USDT
      { price: usdtMidQuoteUnits - 3n * usdtSpacingUnits, qty: 150000000n }, // 16,270 IDR, 150 USDT
      { price: usdtMidQuoteUnits - 4n * usdtSpacingUnits, qty: 200000000n }, // 16,210 IDR, 200 USDT
      { price: usdtMidQuoteUnits - 5n * usdtSpacingUnits, qty: 250000000n }, // 16,150 IDR, 250 USDT
    ];

    const usdtAsks = [
      { price: usdtMidQuoteUnits + 1n * usdtSpacingUnits, qty: 50000000n },  // 16,510 IDR, 50 USDT
      { price: usdtMidQuoteUnits + 2n * usdtSpacingUnits, qty: 100000000n }, // 16,570 IDR, 100 USDT
      { price: usdtMidQuoteUnits + 3n * usdtSpacingUnits, qty: 150000000n }, // 16,630 IDR, 150 USDT
      { price: usdtMidQuoteUnits + 4n * usdtSpacingUnits, qty: 200000000n }, // 16,690 IDR, 200 USDT
      { price: usdtMidQuoteUnits + 5n * usdtSpacingUnits, qty: 250000000n }, // 16,750 IDR, 250 USDT
    ];

    let totalUsdtBidsLockedIdr = 0n;
    usdtBids.forEach((bid, idx) => {
      const orderId = `seed-usdt-bid-${idx + 1}`;
      const quoteAmt = PrecisionMath.calculateQuoteAmount(bid.qty, usdtDecimals, bid.price);
      const feeAmt = PrecisionMath.calculateFee(quoteAmt, 20);
      const lockedIdr = quoteAmt + feeAmt;
      totalUsdtBidsLockedIdr += lockedIdr;
      const nowSeed = Date.now() - (10 - idx) * 60000;
      this.orders.set(orderId, {
        id: orderId,
        userId: trader1Id,
        pairId: 'USDT-IDR',
        side: 'BUY',
        orderType: 'LIMIT',
        timeInForce: 'GTC',
        price: bid.price.toString(),
        quantity: bid.qty.toString(),
        filledQuantity: '0',
        status: 'NEW',
        lockedAmount: lockedIdr.toString(),
        lockedCurrency: 'IDR',
        createdAt: nowSeed,
        updatedAt: nowSeed
      });
      const resId = crypto.randomUUID();
      this.balanceReservations.set(resId, {
        id: resId,
        userId: trader1Id,
        accountId: trader1IdrAcc.id,
        currency: 'IDR',
        sourceType: 'SPOT_ORDER',
        referenceId: orderId,
        pairId: 'USDT-IDR',
        initialAmount: lockedIdr.toString(),
        remainingAmount: lockedIdr.toString(),
        consumedAmount: '0',
        releasedAmount: '0',
        status: 'ACTIVE',
        createdAt: nowSeed,
        updatedAt: nowSeed,
      });
    });

    let totalUsdtAsksLockedUsdt = 0n;
    usdtAsks.forEach((ask, idx) => {
      const orderId = `seed-usdt-ask-${idx + 1}`;
      totalUsdtAsksLockedUsdt += ask.qty;
      const nowSeed = Date.now() - (10 - idx) * 60000;
      this.orders.set(orderId, {
        id: orderId,
        userId: trader2Id,
        pairId: 'USDT-IDR',
        side: 'SELL',
        orderType: 'LIMIT',
        timeInForce: 'GTC',
        price: ask.price.toString(),
        quantity: ask.qty.toString(),
        filledQuantity: '0',
        status: 'NEW',
        lockedAmount: ask.qty.toString(),
        lockedCurrency: 'USDT',
        createdAt: nowSeed,
        updatedAt: nowSeed
      });
      const resId = crypto.randomUUID();
      this.balanceReservations.set(resId, {
        id: resId,
        userId: trader2Id,
        accountId: trader2UsdtAcc.id,
        currency: 'USDT',
        sourceType: 'SPOT_ORDER',
        referenceId: orderId,
        pairId: 'USDT-IDR',
        initialAmount: ask.qty.toString(),
        remainingAmount: ask.qty.toString(),
        consumedAmount: '0',
        releasedAmount: '0',
        status: 'ACTIVE',
        createdAt: nowSeed,
        updatedAt: nowSeed,
      });
    });

    const t1IdrAvail = safeBigInt(trader1IdrAcc.balanceAvailable);
    trader1IdrAcc.balanceAvailable = (t1IdrAvail - totalUsdtBidsLockedIdr).toString();
    trader1IdrAcc.balanceLocked = (safeBigInt(trader1IdrAcc.balanceLocked) + totalUsdtBidsLockedIdr).toString();
    trader1IdrAcc.version += 1;
    trader1IdrAcc.updatedAt = Date.now();
    this.ledgerAccounts.set(trader1IdrAcc.id, trader1IdrAcc);

    const t2UsdtAvail = safeBigInt(trader2UsdtAcc.balanceAvailable);
    trader2UsdtAcc.balanceAvailable = (t2UsdtAvail - totalUsdtAsksLockedUsdt).toString();
    trader2UsdtAcc.balanceLocked = (safeBigInt(trader2UsdtAcc.balanceLocked) + totalUsdtAsksLockedUsdt).toString();
    trader2UsdtAcc.version += 1;
    trader2UsdtAcc.updatedAt = Date.now();
    this.ledgerAccounts.set(trader2UsdtAcc.id, trader2UsdtAcc);

    // Seed some initial trade history
    const trade1: Trade = {
      id: crypto.randomUUID(),
      pairId: 'BTC-IDR',
      makerOrderId: 'seed-maker-1',
      takerOrderId: 'seed-taker-1',
      makerUserId: trader1Id,
      takerUserId: trader2Id,
      price: '144950000000',
      quantity: '25000000', // 0.25 BTC
      quoteVolume: '36237500000', // Rp 362,375,000.00
      makerFee: '36237500', // 0.10% = Rp 362,375
      takerFee: '72475000', // 0.20% = Rp 724,750
      takerSide: 'BUY',
      createdAt: Date.now() - 120000
    };
    this.trades.push(trade1);
  }

  createOrGetAccount(userId: string, currency: string, initialBalance = '0'): LedgerAccount {
    const key = `${userId}:${currency}`;
    const existingId = this.accountIndex.get(key);
    if (existingId && this.ledgerAccounts.has(existingId)) {
      return this.ledgerAccounts.get(existingId)!;
    }

    const newId = crypto.randomUUID();
    const account: LedgerAccount = {
      id: newId,
      userId,
      currency,
      balanceAvailable: initialBalance,
      balanceLocked: '0',
      version: 1,
      updatedAt: Date.now()
    };
    this.ledgerAccounts.set(newId, account);
    this.accountIndex.set(key, newId);
    this.scheduleSave();
    return account;
  }

  getAccount(userId: string, currency: string): LedgerAccount | undefined {
    const accountId = this.accountIndex.get(`${userId}:${currency}`);
    if (!accountId) return undefined;
    return this.ledgerAccounts.get(accountId);
  }

  getAllCurrencies(): string[] {
    const set = new Set<string>(['IDR', 'BTC', 'ETH', 'USDT', 'SOL']);
    if (this.assets.size === 0) {
      if (!this.deletedAssetSymbols.has('TON')) set.add('TON');
      if (!this.deletedAssetSymbols.has('DOGE')) set.add('DOGE');
    }
    for (const pair of this.tradingPairs.values()) {
      if (pair.baseCurrency) set.add(pair.baseCurrency.toUpperCase());
      if (pair.quoteCurrency) set.add(pair.quoteCurrency.toUpperCase());
    }
    for (const asset of this.assets.values()) {
      if (asset.symbol) set.add(asset.symbol.toUpperCase());
    }
    if (this.deletedAssetSymbols.size > 0) {
      for (const sym of this.deletedAssetSymbols) {
        if (sym === 'IDR') continue;
        let hasPair = false;
        for (const p of this.tradingPairs.values()) {
          if (p.baseCurrency.toUpperCase() === sym || p.quoteCurrency.toUpperCase() === sym) {
            hasPair = true;
            break;
          }
        }
        if (!hasPair) {
          set.delete(sym);
        }
      }
    }
    return Array.from(set);
  }

  getUserAccounts(userId: string): LedgerAccount[] {
    const result: LedgerAccount[] = [];
    const currencies = this.getAllCurrencies();
    const currencySet = new Set<string>(currencies);
    const prefix = `${userId}:`;
    for (const key of this.accountIndex.keys()) {
      if (key.startsWith(prefix)) {
        const curr = key.slice(prefix.length);
        if (curr && !currencySet.has(curr)) {
          currencySet.add(curr);
          currencies.push(curr);
        }
      }
    }
    for (const curr of currencies) {
      result.push(this.createOrGetAccount(userId, curr));
    }
    return result;
  }

  private compactTopBotClientOrdersCache(keepCount = 500): void {
    const dedup = new Map<string, Order>();
    for (let i = 0; i < this.topBotClientOrdersSorted.length; i++) {
      const o = this.topBotClientOrdersSorted[i];
      dedup.set(o.id, o);
    }
    for (let i = 0; i < this.topBotClientOrdersPending.length; i++) {
      const o = this.topBotClientOrdersPending[i];
      dedup.set(o.id, o);
    }
    const merged = Array.from(dedup.values());
    merged.sort((a, b) => b.createdAt - a.createdAt);
    if (merged.length > keepCount) {
      merged.length = keepCount;
    }
    this.topBotClientOrdersSorted = merged;
    this.topBotClientOrdersPending = [];
    this.topBotClientOrdersTrackedIds.clear();
    for (let i = 0; i < merged.length; i++) {
      this.topBotClientOrdersTrackedIds.add(merged[i].id);
    }
  }

  public getTopBotClientOrders(limit = 200): Order[] {
    if (this.botClientOrderIds.size === 0) return [];
    const cacheCapacity = Math.max(500, limit);
    if (this.topBotClientOrdersDirty || limit > 500) {
      const all: Order[] = [];
      for (const id of this.botClientOrderIds) {
        const o = this.orders.get(id);
        if (o) all.push(o);
      }
      all.sort((a, b) => b.createdAt - a.createdAt);
      if (limit <= 500) {
        this.topBotClientOrdersSorted = all.slice(0, cacheCapacity);
        this.topBotClientOrdersPending = [];
        this.topBotClientOrdersTrackedIds.clear();
        for (const o of this.topBotClientOrdersSorted) {
          this.topBotClientOrdersTrackedIds.add(o.id);
        }
        this.topBotClientOrdersDirty = false;
      }
      return all.slice(0, limit);
    }

    if (this.topBotClientOrdersPending.length > 0) {
      this.compactTopBotClientOrdersCache(cacheCapacity);
    }
    return this.topBotClientOrdersSorted.slice(0, limit);
  }

  public getOpenOrderCount(pairFilter = 'ALL'): number {
    if (!pairFilter || pairFilter === 'ALL') {
      return this.openOrderIds.size;
    }
    return this.openOrderIdsByPair.get(pairFilter)?.size || 0;
  }

  public getOpenOrderIdsByPair(pairId: string): ReadonlySet<string> | undefined {
    return this.openOrderIdsByPair.get(pairId);
  }

  public getOpenOrderIdsByUser(userId: string): ReadonlySet<string> | undefined {
    return this.openOrderIdsByUser.get(userId);
  }

  public reconcileOpenOrderIndexes(): {
    totalOrders: number;
    openOrders: number;
    pairsWithOpenOrders: number;
  } {
    this.ordersByUser.clear();
    this.openOrderIds.clear();
    this.openOrderIdsByPair.clear();
    this.openOrderIdsByUser.clear();
    this.botClientOrderIds.clear();
    this.topBotClientOrdersSorted = [];
    this.topBotClientOrdersPending = [];
    this.topBotClientOrdersTrackedIds.clear();
    this.topBotClientOrdersDirty = true;

    for (const [id, order] of this.orders.entries()) {
      let userSet = this.ordersByUser.get(order.userId);
      if (!userSet) {
        userSet = new Set();
        this.ordersByUser.set(order.userId, userSet);
      }
      userSet.add(id);

      if (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') {
        this.openOrderIds.add(id);
        let pairOpen = this.openOrderIdsByPair.get(order.pairId);
        if (!pairOpen) {
          pairOpen = new Set();
          this.openOrderIdsByPair.set(order.pairId, pairOpen);
        }
        pairOpen.add(id);

        let userOpen = this.openOrderIdsByUser.get(order.userId);
        if (!userOpen) {
          userOpen = new Set();
          this.openOrderIdsByUser.set(order.userId, userOpen);
        }
        userOpen.add(id);
      }

      if (order.clientOrderId && order.clientOrderId.startsWith('bot-')) {
        this.botClientOrderIds.add(id);
      }
    }

    return {
      totalOrders: this.orders.size,
      openOrders: this.openOrderIds.size,
      pairsWithOpenOrders: this.openOrderIdsByPair.size,
    };
  }

  public getUserOrders(userId: string): Order[] {
    const ids = this.ordersByUser.get(userId);
    if (!ids || ids.size === 0) return [];
    const list: Order[] = [];
    for (const id of ids) {
      const o = this.orders.get(id);
      if (o) list.push(o);
    }
    return list;
  }

  public getUserOpenOrders(userId: string, includeMMBotOrders = false): Order[] {
    const list: Order[] = [];
    if (!includeMMBotOrders) {
      const ids = this.openOrderIdsByUser.get(userId);
      if (!ids || ids.size === 0) return [];
      for (const id of ids) {
        const o = this.orders.get(id);
        if (o && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED')) {
          list.push(o);
        }
      }
      return list;
    }

    for (const id of this.openOrderIds) {
      const o = this.orders.get(id);
      if (!o || (o.status !== 'NEW' && o.status !== 'PARTIALLY_FILLED')) continue;
      const isOwner = o.userId === userId;
      const isMMBotOrder = Boolean(
        o.clientOrderId &&
        (o.clientOrderId.startsWith('bot-') || o.clientOrderId.includes('-ord-') || o.clientOrderId.includes('-vol-'))
      );
      if (isOwner || isMMBotOrder) {
        list.push(o);
      }
    }
    return list;
  }

  public isBotManagedOrder(order: Pick<Order, 'clientOrderId'> & { id?: string }): boolean {
    const cid = String(order.clientOrderId || '');
    if (
      cid.startsWith('bot-') ||
      cid.startsWith('mbot:') ||
      cid.startsWith('vx2-') ||
      cid.startsWith('shft-') ||
      cid.startsWith('pf-') ||
      cid.startsWith('dl-') ||
      cid.includes('-ord-') ||
      cid.includes('-vol-')
    ) {
      return true;
    }
    if (!order.id) return false;
    for (const bot of this.botInstances.values()) {
      if (bot.deployedOrderIds?.includes(order.id)) return true;
      if (bot.depthLiquidityConfig?.activeOrderIds?.includes(order.id)) return true;
      if (bot.movementDepthConfig?.activeOrderIds?.includes(order.id)) return true;
      if (bot.quantHftConfig?.activeOrderIds?.includes(order.id)) return true;
      if (bot.smartHftConfig?.activeOrderIds?.includes(order.id)) return true;
      if (bot.advancedMMConfig?.activeOrderIds?.includes(order.id)) return true;
    }
    for (const mb of this.modularBots.values()) {
      if (mb.openOrders?.some((o) => o.orderId === order.id)) return true;
    }
    for (const v2 of this.volumeExecutionV2Bots.values()) {
      if (v2.deployedOrderIds?.includes(order.id)) return true;
    }
    return false;
  }

  public getReservationByReference(sourceType: ReservationSourceType, referenceId: string): BalanceReservation | undefined {
    const id = this.reservationRefIndex.get(`${sourceType}:${referenceId}`);
    return id ? this.balanceReservations.get(id) : undefined;
  }

  public getReservationByOrderId(orderId: string): BalanceReservation | undefined {
    return (
      this.getReservationByReference('BOT_ORDER', orderId) ||
      this.getReservationByReference('SPOT_ORDER', orderId)
    );
  }

  public getActiveReservationsForUser(userId: string): BalanceReservation[] {
    const ids = this.activeReservationsByUser.get(userId);
    if (!ids || ids.size === 0) return [];
    const out: BalanceReservation[] = [];
    for (const id of ids) {
      const r = this.balanceReservations.get(id);
      if (r && (r.status === 'ACTIVE' || r.status === 'PARTIALLY_RELEASED') && safeBigInt(r.remainingAmount) > 0n) {
        out.push(r);
      }
    }
    return out;
  }

  /**
   * Startup backward-compatibility reservation synchronization:
   * Ensures every active Spot/Bot order, Futures order/position, and pending Withdrawal
   * has a matching BalanceReservation record without ever synthesizing reservations for unbacked balanceLocked.
   */
  public reconcileActiveReservationsOnStartup(): { createdCount: number } {
    let createdCount = 0;
    const now = Date.now();

    const ensureReservation = (params: {
      sourceType: ReservationSourceType;
      referenceId: string;
      userId: string;
      currency: string;
      remainingUnits: bigint;
      pairId?: string;
      createdAt?: number;
    }) => {
      if (params.remainingUnits <= 0n || !params.currency) return;
      const existing = this.getReservationByReference(params.sourceType, params.referenceId);
      if (existing) return;

      const acc = this.createOrGetAccount(params.userId, params.currency);
      const id = crypto.randomUUID();
      const res: BalanceReservation = {
        id,
        userId: params.userId,
        accountId: acc.id,
        currency: params.currency,
        sourceType: params.sourceType,
        referenceId: params.referenceId,
        pairId: params.pairId,
        initialAmount: params.remainingUnits.toString(),
        remainingAmount: params.remainingUnits.toString(),
        consumedAmount: '0',
        releasedAmount: '0',
        status: 'ACTIVE',
        createdAt: params.createdAt || now,
        updatedAt: now,
      };
      this.balanceReservations.set(res.id, res);
      createdCount++;
    };

    for (const orderId of this.openOrderIds) {
      const order = this.orders.get(orderId);
      if (!order || (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED')) continue;
      const sourceType: ReservationSourceType = this.isBotManagedOrder(order) ? 'BOT_ORDER' : 'SPOT_ORDER';
      const altSource: ReservationSourceType = sourceType === 'BOT_ORDER' ? 'SPOT_ORDER' : 'BOT_ORDER';
      if (this.getReservationByReference(altSource, order.id)) continue;
      const pair = this.tradingPairs.get(order.pairId);
      const curr = order.lockedCurrency || (order.side === 'BUY' ? pair?.quoteCurrency : pair?.baseCurrency) || '';
      ensureReservation({
        sourceType,
        referenceId: order.id,
        userId: order.userId,
        currency: curr,
        remainingUnits: safeBigInt(order.lockedAmount),
        pairId: order.pairId,
        createdAt: order.createdAt,
      });
    }

    for (const fo of this.futuresOrders.values()) {
      if (fo.status !== 'OPEN') continue;
      const needed = safeBigInt(fo.marginRequiredUnits) + safeBigInt(fo.feeReservedUnits);
      ensureReservation({
        sourceType: 'FUTURES_ORDER',
        referenceId: fo.id,
        userId: fo.userId,
        currency: fo.quoteCurrency || 'USDT',
        remainingUnits: needed,
        pairId: fo.pairId,
        createdAt: fo.createdAt,
      });
    }

    for (const fp of this.futuresPositions.values()) {
      if (fp.status !== 'OPEN') continue;
      ensureReservation({
        sourceType: 'FUTURES_POSITION',
        referenceId: fp.id,
        userId: fp.userId,
        currency: fp.quoteCurrency || 'USDT',
        remainingUnits: safeBigInt(fp.marginLockedUnits),
        pairId: fp.pairId,
        createdAt: fp.openedAt,
      });
    }

    for (const ftx of this.fiatTransactions.values()) {
      if (ftx.type === 'WITHDRAW' && ftx.status === 'PENDING') {
        ensureReservation({
          sourceType: 'WITHDRAWAL',
          referenceId: ftx.id,
          userId: ftx.userId,
          currency: 'IDR',
          remainingUnits: safeBigInt(ftx.amount),
          createdAt: ftx.createdAt,
        });
      }
    }

    for (const ctx of this.cryptoTransactions.values()) {
      if (ctx.type === 'WITHDRAW' && ctx.status === 'PENDING') {
        ensureReservation({
          sourceType: 'WITHDRAWAL',
          referenceId: ctx.id,
          userId: ctx.userId,
          currency: ctx.currency,
          remainingUnits: safeBigInt(ctx.amount),
          createdAt: ctx.createdAt,
        });
      }
    }

    return { createdCount };
  }

  public scheduleSave(opts?: { lowPriorityLog?: boolean }) {
    this.isDirty = true;
    const isLowPriority = Boolean(opts?.lowPriorityLog);
    if (process.env.VERCEL === '1') {
      this.saveToDisk();
      return;
    }
    if (this.saveTimer) {
      // Never let a pending 60s log timer delay a critical financial/order save
      if (this.saveTimerIsLowPriority && !isLowPriority) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      } else {
        return;
      }
    }
    const delayMs = isLowPriority ? 60_000 : (postgresStore.isReady() ? 15_000 : 25_000);
    this.saveTimerIsLowPriority = isLowPriority;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveTimerIsLowPriority = false;
      void this.saveToDiskAsync();
    }, delayMs);
    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  public flushSync() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.saveTimerIsLowPriority = false;
    }
    const now = Date.now();
    if (now - this.lastFlushedAt < 1500) {
      return;
    }
    this.lastFlushedAt = now;
    this.writeDiskSnapshotSync();
  }

  /**
   * Incremental O(1) amortized rolling 24h market stats update invoked on each executed trade.
   * Keeps lastPrice, high24h, low24h, volume24h, quoteVolume24h, and priceChange24h exact
   * without scanning db.trades in the matching critical path.
   */
  public recordTradeFor24hStats(trade: Trade): TradingPair | undefined {
    const pair = this.tradingPairs.get(trade.pairId);
    if (!pair) return undefined;

    if (!this.trades24hWindow.has(trade.pairId)) {
      // Seed window once from historical trades (already includes `trade` if pushed before call)
      return this.recalculatePair24hStats(trade.pairId) as TradingPair | undefined;
    }

    const window24hStart = trade.createdAt - 24 * 60 * 60 * 1000;
    const windowArr = this.trades24hWindow.get(trade.pairId)!;
    let agg = this.stats24hAggByPair.get(trade.pairId);
    if (!agg) {
      agg = { high24h: 0n, low24h: 0n, volBase: 0n, volQuote: 0n };
      this.stats24hAggByPair.set(trade.pairId, agg);
    }

    const lastIdx = windowArr.length - 1;
    if (lastIdx < 0 || windowArr[lastIdx].id !== trade.id) {
      windowArr.push(trade);
    }

    const tradePrice = safeBigInt(trade.price);
    const tradeQty = safeBigInt(trade.quantity);
    const tradeQuote = safeBigInt(trade.quoteVolume || '0');

    // Evict trades older than 24h from front of deque
    let needExtremumRecompute = false;
    while (windowArr.length > 0 && windowArr[0].createdAt < window24hStart) {
      const expired = windowArr.shift()!;
      const expPrice = safeBigInt(expired.price);
      if (expPrice > 0n) {
        this.priorCloseByPair.set(trade.pairId, expPrice);
      }
      agg.volBase -= safeBigInt(expired.quantity);
      if (agg.volBase < 0n) agg.volBase = 0n;
      agg.volQuote -= safeBigInt(expired.quoteVolume || '0');
      if (agg.volQuote < 0n) agg.volQuote = 0n;
      if (expPrice === agg.high24h || expPrice === agg.low24h) {
        needExtremumRecompute = true;
      }
    }

    if (needExtremumRecompute) {
      let hi = 0n;
      let lo = 0n;
      for (let i = 0; i < windowArr.length; i++) {
        const p = safeBigInt(windowArr[i].price);
        if (p <= 0n) continue;
        if (hi === 0n || p > hi) hi = p;
        if (lo === 0n || p < lo) lo = p;
      }
      agg.high24h = hi;
      agg.low24h = lo;
    } else if (tradePrice > 0n) {
      if (agg.high24h === 0n || tradePrice > agg.high24h) agg.high24h = tradePrice;
      if (agg.low24h === 0n || tradePrice < agg.low24h) agg.low24h = tradePrice;
    }

    agg.volBase += tradeQty;
    agg.volQuote += tradeQuote;

    if (tradePrice > 0n) {
      pair.lastPrice = trade.price;
    }
    pair.high24h = (agg.high24h > 0n ? agg.high24h : tradePrice).toString();
    pair.low24h = (agg.low24h > 0n ? agg.low24h : tradePrice).toString();
    pair.volume24h = agg.volBase.toString();
    pair.quoteVolume24h = agg.volQuote.toString();

    const priorPrice = this.priorCloseByPair.get(trade.pairId) || 0n;
    const openPrice = priorPrice > 0n ? priorPrice : (windowArr.length > 0 ? safeBigInt(windowArr[0].price) : tradePrice);
    if (openPrice > 0n && tradePrice > 0n) {
      const diff = tradePrice - openPrice;
      const basisPoints = (diff * 10000n) / openPrice;
      const pctNum = Number(basisPoints) / 100;
      pair.priceChange24h = `${pctNum >= 0 ? '+' : ''}${pctNum.toFixed(2)}`;
      pair.priceChangePercent24h = pctNum.toFixed(2);
    } else {
      pair.priceChange24h = '+0.00';
      pair.priceChangePercent24h = '0.00';
    }

    this.tradingPairs.set(pair.id, pair);
    return pair;
  }

  /**
   * Authoritative calculation of rolling 24h market statistics derived strictly from executed trades in db.trades.
   * Calculates true lastPrice, high24h, low24h, volume24h, quoteVolume24h, and priceChange24h, and populates O(1) caches.
   */
  public recalculatePair24hStats(pairId?: string): TradingPair | TradingPair[] {
    const pairsToUpdate = pairId
      ? [this.tradingPairs.get(pairId)].filter(Boolean) as TradingPair[]
      : Array.from(this.tradingPairs.values());

    const now = Date.now();
    const window24hStart = now - 24 * 60 * 60 * 1000;
    const updatedPairs: TradingPair[] = [];

    // Single-pass index of trades by pairId when updating multiple pairs
    const tradesByPair = new Map<string, Trade[]>();
    if (!pairId) {
      for (let i = 0; i < this.trades.length; i++) {
        const t = this.trades[i];
        if (!t) continue;
        let arr = tradesByPair.get(t.pairId);
        if (!arr) {
          arr = [];
          tradesByPair.set(t.pairId, arr);
        }
        arr.push(t);
      }
    }

    for (const pair of pairsToUpdate) {
      const pairTrades = pairId
        ? this.trades.filter(t => t && t.pairId === pair.id)
        : (tradesByPair.get(pair.id) || []);

      if (pairTrades.length === 0) {
        this.trades24hWindow.set(pair.id, []);
        this.stats24hAggByPair.set(pair.id, { high24h: 0n, low24h: 0n, volBase: 0n, volQuote: 0n });
        // Zero trades executed historically: freeze at lastPrice or seed defaults
        const lastP = pair.lastPrice && pair.lastPrice !== '0' ? pair.lastPrice : '0';
        pair.lastPrice = lastP;
        pair.high24h = pair.high24h && pair.high24h !== '0' ? pair.high24h : lastP;
        pair.low24h = pair.low24h && pair.low24h !== '0' ? pair.low24h : lastP;
        pair.volume24h = pair.volume24h || '0';
        pair.quoteVolume24h = pair.quoteVolume24h || '0';
        pair.priceChange24h = pair.priceChange24h || '+0.00';
        pair.priceChangePercent24h = (pair.priceChange24h || '0.00').replace('+', '');
        this.tradingPairs.set(pair.id, pair);
        updatedPairs.push(pair);
        continue;
      }

      // Trades executed within the rolling 24-hour window
      const trades24h = pairTrades.filter(t => t && t.createdAt >= window24hStart);
      this.trades24hWindow.set(pair.id, trades24h);

      const latestTrade = pairTrades[pairTrades.length - 1];
      if (latestTrade && latestTrade.price) {
        pair.lastPrice = latestTrade.price;
      }
      const lastPriceBig = safeBigInt(latestTrade?.price);

      if (trades24h.length === 0) {
        if (latestTrade?.price) {
          this.priorCloseByPair.set(pair.id, safeBigInt(latestTrade.price));
          pair.high24h = latestTrade.price;
          pair.low24h = latestTrade.price;
        }
        this.stats24hAggByPair.set(pair.id, { high24h: 0n, low24h: 0n, volBase: 0n, volQuote: 0n });
        pair.volume24h = '0';
        pair.quoteVolume24h = '0';
        pair.priceChange24h = '+0.00';
        pair.priceChangePercent24h = '0.00';
      } else {
        let highBig = safeBigInt(trades24h[0]?.price);
        let lowBig = safeBigInt(trades24h[0]?.price);
        let volBaseBig = 0n;
        let volQuoteBig = 0n;

        for (const t of trades24h) {
          if (!t) continue;
          const p = safeBigInt(t.price);
          if (p > highBig) highBig = p;
          if (p < lowBig) lowBig = p;
          volBaseBig += safeBigInt(t.quantity);
          volQuoteBig += safeBigInt(t.quoteVolume || '0');
        }

        this.stats24hAggByPair.set(pair.id, {
          high24h: highBig,
          low24h: lowBig,
          volBase: volBaseBig,
          volQuote: volQuoteBig,
        });

        pair.high24h = highBig.toString();
        pair.low24h = lowBig.toString();
        pair.volume24h = volBaseBig.toString();
        pair.quoteVolume24h = volQuoteBig.toString();

        // Determine 24h Open Price
        let priorPriceBig = 0n;
        for (let i = pairTrades.length - 1; i >= 0; i--) {
          if (pairTrades[i] && pairTrades[i].createdAt < window24hStart) {
            priorPriceBig = safeBigInt(pairTrades[i].price);
            break;
          }
        }
        if (priorPriceBig > 0n) {
          this.priorCloseByPair.set(pair.id, priorPriceBig);
        }
        const openPriceBig = priorPriceBig > 0n ? priorPriceBig : safeBigInt(trades24h[0]?.price);

        if (openPriceBig > 0n) {
          const diff = lastPriceBig - openPriceBig;
          const basisPoints = (diff * 10000n) / openPriceBig;
          const pctNum = Number(basisPoints) / 100;
          pair.priceChange24h = `${pctNum >= 0 ? '+' : ''}${pctNum.toFixed(2)}`;
          pair.priceChangePercent24h = pctNum.toFixed(2);
        } else {
          pair.priceChange24h = '+0.00';
          pair.priceChangePercent24h = '0.00';
        }
      }

      this.tradingPairs.set(pair.id, pair);
      updatedPairs.push(pair);
    }

    return pairId ? (updatedPairs[0] || pairsToUpdate[0]) : updatedPairs;
  }

  public cleanExpiredSessions() {
    const now = Date.now();
    let cleaned = 0;
    for (const [token, session] of this.sessions.entries()) {
      if (session.expiresAt < now) {
        this.sessions.delete(token);
        cleaned++;
      }
    }
    if (cleaned > 0) {
      this.scheduleSave();
    }
  }

  public ensureTradingPairs() {
    const defaultPairs = [
      { id: 'BTC-IDR', base: 'BTC', quote: 'IDR', baseDec: 8, quoteDec: 2, min: '1000', max: '1000000000', price: '145000000000' }, // 0.00001 BTC min, 10 BTC max
      { id: 'ETH-IDR', base: 'ETH', quote: 'IDR', baseDec: 8, quoteDec: 2, min: '100000', max: '5000000000', price: '4850000000' }, // 0.001 ETH min, 50 ETH max
      { id: 'USDT-IDR', base: 'USDT', quote: 'IDR', baseDec: 6, quoteDec: 2, min: '1000000', max: '100000000000', price: '1645000' }, // 1 USDT min, 100,000 USDT max
      { id: 'BTC-USDT', base: 'BTC', quote: 'USDT', baseDec: 8, quoteDec: 6, min: '1000', max: '1000000000', price: '68500000000' }, // 0.00001 BTC min, 10 BTC max, 68,500 USDT
      { id: 'DOGE-IDR', base: 'DOGE', quote: 'IDR', baseDec: 8, quoteDec: 2, min: '100000000', max: '1000000000000000', price: '250000' } // 1 DOGE min, 10,000,000 DOGE max
    ];

    for (const dp of defaultPairs) {
      if (this.deletedAssetSymbols.has(dp.base) || this.deletedAssetSymbols.has(dp.quote)) {
        continue;
      }
      const existing = this.tradingPairs.get(dp.id);
      if (!existing) {
        this.tradingPairs.set(dp.id, {
          id: dp.id,
          baseCurrency: dp.base,
          quoteCurrency: dp.quote,
          baseDecimals: dp.baseDec,
          quoteDecimals: dp.quoteDec,
          minOrderSize: dp.min,
          maxOrderSize: dp.max,
          makerFeeBps: 10,
          takerFeeBps: 20,
          isActive: true,
          isHalted: false,
          lastPrice: dp.price,
          high24h: dp.price,
          low24h: dp.price,
          volume24h: '0',
          priceChange24h: '0.00'
        });
      } else {
        // Heal outdated or overly restrictive maxOrderSize caps (such as 50 DOGE)
        if (dp.id === 'DOGE-IDR') {
          if (BigInt(existing.maxOrderSize) < 100000000000000n) {
            existing.maxOrderSize = '1000000000000000'; // 10,000,000 DOGE
          }
          if (BigInt(existing.minOrderSize) > 10000000000n) {
            existing.minOrderSize = '100000000'; // 1 DOGE
          }
        }
      }
    }

    // Inspect all pairs to avoid integer overflow / restrictive limits on tokens with high decimals
    // and heal legacy 8-decimal BTC-USDT/ETH-USDT seeds without clamping custom high-precision pairs (up to 18 decimals)
    for (const [pairId, pair] of this.tradingPairs.entries()) {
      if (pair.quoteCurrency === 'USDT' && pair.quoteDecimals === 8 && (pair.id === 'BTC-USDT' || pair.id === 'ETH-USDT')) {
        pair.quoteDecimals = 6;
      }
      const dec = pair.baseDecimals || 8;
      const oneToken = 10n ** safeBigInt(dec);
      // If maxOrderSize is less than 50 tokens on non-BTC/ETH, increase to at least 1,000,000 tokens
      if (pair.baseCurrency !== 'BTC' && pair.baseCurrency !== 'ETH') {
        const currentCapTokens = safeBigInt(pair.maxOrderSize) / (oneToken > 0n ? oneToken : 1n);
        if (currentCapTokens < 1000n) {
          pair.maxOrderSize = (10000000n * oneToken).toString(); // 10,000,000 tokens
        }
      }
    }
  }

  public ensureRequiredAccounts() {
    // Always ensure system custody & treasury accounts exist for all active currencies
    for (const curr of this.getAllCurrencies()) {
      this.createOrGetAccount(SYSTEM_TREASURY_ID, curr);
      this.createOrGetAccount(SYSTEM_FEE_ID, curr);
      this.createOrGetAccount(SYSTEM_HOT_WALLET_ID, curr);
      this.createOrGetAccount(SYSTEM_EARN_CUSTODY_ID, curr);
      this.createOrGetAccount(SYSTEM_COPY_CUSTODY_ID, curr);
    }

    // In production with existing users, never overwrite passwords or mint test balances automatically
    const isProdWithUsers = process.env.NODE_ENV === 'production' && this.users.size > 0;
    const allowSeed =
      process.env.DISABLE_DEV_SEED !== 'true' &&
      (process.env.ENABLE_DEV_SEED === 'true' || !isProdWithUsers);

    if (!allowSeed) {
      return;
    }

    const requiredTestAccounts = [
      {
        id: 'usr-admin-0000-0000-000000000001',
        email: 'admin@dimonex.id',
        password: 'AdminDimonex2026!',
        role: 'ADMIN' as const,
        fullName: 'Super Admin DIMONEX',
        nik: '3171012345670001',
        birthDate: '1988-08-17',
        balances: { IDR: '5000000000000', BTC: '10000000000', ETH: '10000000000', USDT: '500000000000', DOGE: '1000000000000' }
      },
      {
        id: 'usr-admin-0000-0000-000000000002',
        email: 'compliance@dimonex.id',
        password: 'ComplianceDimonex2026!',
        role: 'ADMIN' as const,
        fullName: 'Compliance & Risk Officer DIMONEX',
        nik: '3171012345670002',
        birthDate: '1989-11-20',
        balances: { IDR: '500000000000', BTC: '1000000000', ETH: '1000000000', USDT: '50000000000' }
      },
      {
        id: 'usr-mm-0000-0000-000000000001',
        email: 'mm@dimonex.id',
        password: 'MarketMaker2026!',
        role: 'MM' as const,
        fullName: 'Market Maker Operator DIMONEX',
        nik: '3172011102900002',
        birthDate: '1990-02-11',
        balances: { IDR: '5000000000000', BTC: '5000000000', ETH: '10000000000', USDT: '500000000000', DOGE: '1000000000000' }
      },
      {
        id: 'usr-budi-0000-0000-000000000002',
        email: 'budi@dimonex.id',
        password: 'TraderDimonex123!',
        role: 'USER' as const,
        fullName: 'Budi Santoso',
        nik: '3273012908850003',
        birthDate: '1985-08-29',
        balances: { IDR: '1000000000000', BTC: '1000000000', ETH: '1000000000', USDT: '25000000000', DOGE: '100000000000' }
      },
      {
        id: 'usr-siti-0000-0000-000000000003',
        email: 'siti@dimonex.id',
        password: 'TraderDimonex123!',
        role: 'USER' as const,
        fullName: 'Siti Rahmawati',
        nik: '3175026112920005',
        birthDate: '1992-12-21',
        balances: { IDR: '500000000000', BTC: '2000000000', ETH: '500000000', USDT: '10000000000' }
      },
      {
        id: 'usr-user1-0000-0000-000000000001',
        email: 'user1@dimonex.id',
        password: 'User1Dimonex2026!',
        role: 'USER' as const,
        fullName: 'User Satu Trading',
        nik: '3273012908850001',
        birthDate: '1991-03-15',
        balances: { IDR: '1000000000000', BTC: '1000000000', ETH: '1000000000', USDT: '25000000000' }
      },
      {
        id: 'usr-user2-0000-0000-000000000002',
        email: 'user2@dimonex.id',
        password: 'User2Dimonex2026!',
        role: 'USER' as const,
        fullName: 'User Dua Trading',
        nik: '3175026112920002',
        birthDate: '1993-07-20',
        balances: { IDR: '500000000000', BTC: '2000000000', ETH: '500000000', USDT: '10000000000' }
      },
      {
        id: 'f77fb7e4-219f-4c26-8898-0653acd37d66',
        email: 'test@dimonex.id',
        password: 'TestDimonex2026!',
        role: 'USER' as const,
        fullName: 'Akun Pengujian Baru',
        nik: '3171019999990001',
        birthDate: '1995-05-05',
        balances: { IDR: '10000000000', BTC: '100000000', ETH: '200000000', USDT: '5000000000' }
      }
    ];

    const forceDevReset = process.env.ENABLE_DEV_SEED === 'true';

    for (const acc of requiredTestAccounts) {
      let user = Array.from(this.users.values()).find(u => u.email.toLowerCase() === acc.email.toLowerCase());
      const isNewUser = !user;

      if (!user) {
        const salt = this.generateSalt();
        user = {
          id: acc.id,
          email: acc.email,
          passwordSalt: salt,
          passwordHash: this.hashPassword(acc.password, salt),
          role: acc.role,
          status: 'active',
          isTotpEnabled: false,
          failedLoginAttempts: 0,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        this.users.set(user.id, user);
      } else if (forceDevReset && process.env.NODE_ENV !== 'production') {
        const salt = user.passwordSalt || this.generateSalt();
        user.role = acc.role;
        user.status = 'active';
        user.passwordSalt = salt;
        user.passwordHash = this.hashPassword(acc.password, salt);
        user.failedLoginAttempts = 0;
        user.lockedUntil = undefined;
        user.updatedAt = Date.now();
      }

      if (!this.kyc.has(user.id)) {
        this.kyc.set(user.id, {
          id: crypto.randomUUID(),
          userId: user.id,
          fullName: acc.fullName,
          nik: acc.nik,
          birthDate: acc.birthDate,
          status: 'approved',
          tierLevel: 2,
          createdAt: Date.now(),
          reviewedAt: Date.now()
        });
      }

      if (isNewUser || (forceDevReset && process.env.NODE_ENV !== 'production')) {
        for (const [curr, minBal] of Object.entries(acc.balances)) {
          if (this.deletedAssetSymbols.has(curr)) continue;
          const ledgerAcc = this.createOrGetAccount(user.id, curr);
          if (safeBigInt(ledgerAcc.balanceAvailable) < safeBigInt(minBal)) {
            ledgerAcc.balanceAvailable = minBal;
            this.ledgerAccounts.set(ledgerAcc.id, ledgerAcc);
          }
        }
      }
    }
  }

  public ensureHistoricalTrades() {
    const hasHist = this.trades.some(t => t.id.startsWith('hist-seed-'));
    if (hasHist && this.trades.length >= 25) return;

    const testUsers = [
      'usr-budi-0000-0000-000000000002',
      'usr-siti-0000-0000-000000000003',
      'usr-user1-0000-0000-000000000001',
      'usr-user2-0000-0000-000000000002',
      'usr-admin-0000-0000-000000000001',
      'usr-mm-0000-0000-000000000001',
      'f77fb7e4-219f-4c26-8898-0653acd37d66'
    ];

    const pairs = [
      { id: 'BTC-IDR', baseDec: 8, quoteDec: 2, basePrice: 145000000000n, qtyBase: 15000000n }, // 0.15 BTC
      { id: 'ETH-IDR', baseDec: 8, quoteDec: 2, basePrice: 4850000000n, qtyBase: 120000000n },   // 1.20 ETH
      { id: 'USDT-IDR', baseDec: 6, quoteDec: 2, basePrice: 1645000n, qtyBase: 350000000n },     // 350 USDT
      { id: 'SOL-IDR', baseDec: 8, quoteDec: 2, basePrice: 285000000n, qtyBase: 500000000n }      // 5.0 SOL
    ];

    const now = Date.now();
    const newTrades: Trade[] = [];

    // Seed historical trades for the last 28 days
    for (let dayOffset = 28; dayOffset >= 0; dayOffset--) {
      const dayBase = now - dayOffset * 86400000;
      // Skip a couple of days to look like authentic organic market trading
      if (dayOffset === 21 || dayOffset === 14 || dayOffset === 7) continue;

      const numTrades = 2 + (dayOffset % 3); // 2 to 4 trades per day
      // 75% winning days, 25% retracements
      const isProfitableDay = (dayOffset % 4) !== 2;

      for (let tIdx = 0; tIdx < numTrades; tIdx++) {
        const p = pairs[(dayOffset + tIdx) % pairs.length];
        const tradeTime = dayBase + (tIdx * 7200000) + 14400000; // spread during active hours
        
        // Price variation
        const variationBps = isProfitableDay 
          ? BigInt(15 + ((dayOffset * 7 + tIdx * 13) % 45)) // +0.15% to +0.60%
          : -BigInt(15 + ((dayOffset * 5 + tIdx * 11) % 35)); // -0.15% to -0.50%
        
        const execPrice = p.basePrice + (p.basePrice * variationBps) / 10000n;
        const qty = p.qtyBase + (BigInt((dayOffset * 3 + tIdx * 7) % 50) * p.qtyBase) / 100n;
        const quoteVol = PrecisionMath.calculateQuoteAmount(qty, p.baseDec, execPrice);
        const makerFee = PrecisionMath.calculateFee(quoteVol, 10);
        const takerFee = PrecisionMath.calculateFee(quoteVol, 20);

        const primaryUser = testUsers[(dayOffset + tIdx) % testUsers.length];
        const counterUser = testUsers[(dayOffset + tIdx + 1) % testUsers.length];

        const isBuy = tIdx % 2 === 0;

        newTrades.push({
          id: `hist-seed-${dayOffset}-${tIdx}-${crypto.randomUUID().slice(0, 8)}`,
          pairId: p.id,
          makerOrderId: `hist-ord-m-${dayOffset}-${tIdx}`,
          takerOrderId: `hist-ord-t-${dayOffset}-${tIdx}`,
          makerUserId: isBuy ? counterUser : primaryUser,
          takerUserId: isBuy ? primaryUser : counterUser,
          price: execPrice.toString(),
          quantity: qty.toString(),
          quoteVolume: quoteVol.toString(),
          makerFee: makerFee.toString(),
          takerFee: takerFee.toString(),
          takerSide: isBuy ? 'BUY' : 'SELL',
          createdAt: tradeTime
        });
      }
    }

    this.trades.push(...newTrades);
    this.scheduleSave();
  }

  private fastJsonStringify(obj: unknown): string {
    try {
      return JSON.stringify(obj);
    } catch {
      return JSON.stringify(obj, (_key, value) =>
        typeof value === 'bigint' ? value.toString() : value
      );
    }
  }

  private prepareSnapshotPayload(): { jsonStr: string; targetFiles: string[] } {
    const dir = getExchangeDataDirectory();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Memory & snapshot pruning (in-place so TrackedMap hooks & secondary indexes remain intact):
    // Keep ALL active orders (NEW, PARTIALLY_FILLED); for closed orders, retain the 1,000 most recent.
    if (this.orders.size > 1500) {
      const closedOrders: [string, Order][] = [];
      for (const [id, order] of this.orders.entries()) {
        if (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED') {
          closedOrders.push([id, order]);
        }
      }
      if (closedOrders.length > 1000) {
        closedOrders.sort((a, b) => a[1].createdAt - b[1].createdAt);
        const pruneCount = closedOrders.length - 1000;
        for (let i = 0; i < pruneCount; i++) {
          this.orders.delete(closedOrders[i][0]);
        }
      }
    }

    // Keep recent trades (last 2,000)
    if (this.trades.length > 2500) {
      this.trades = this.trades.slice(-2000);
    }

    // Keep recent audit logs (last 1,000)
    if (this.auditLogs.length > 1500) {
      this.auditLogs = this.auditLogs.slice(-1000);
    }

    // Keep recent journal transactions (last 2,000) in-place & retain idempotency index safely up to 10,000 keys
    if (this.journalTransactions.size > 2500) {
      const jEntries = Array.from(this.journalTransactions.entries());
      jEntries.sort((a, b) => a[1].createdAt - b[1].createdAt);
      const pruneJ = jEntries.length - 2000;
      for (let i = 0; i < pruneJ; i++) {
        this.journalTransactions.delete(jEntries[i][0]);
      }
    }
    if (this.journalIdempotencyIndex.size > 10_000) {
      let toDelete = this.journalIdempotencyIndex.size - 8000;
      for (const k of this.journalIdempotencyIndex.keys()) {
        if (toDelete-- <= 0) break;
        this.journalIdempotencyIndex.delete(k);
      }
    }

    // Keep recent ledger entries (last ~2,000) without splitting any journalId across the prune boundary
    if (this.ledgerEntries.length > 2500) {
      const cutIdx = this.ledgerEntries.length - 2000;
      const droppedJournalIds = new Set<string>();
      for (let i = 0; i < cutIdx; i++) {
        if (this.ledgerEntries[i]?.journalId) {
          droppedJournalIds.add(this.ledgerEntries[i].journalId);
        }
      }
      this.ledgerEntries = this.ledgerEntries
        .slice(cutIdx)
        .filter((e) => !droppedJournalIds.has(e.journalId));
    }

    // Remove expired sessions continuously
    const nowMs = Date.now();
    for (const [tokenKey, sess] of this.sessions.entries()) {
      if (sess.expiresAt <= nowMs) {
        this.sessions.delete(tokenKey);
      }
    }

    // Bound per-bot deployedOrderIds and logs in memory & snapshots
    for (const bot of this.botInstances.values()) {
      if (bot.deployedOrderIds && bot.deployedOrderIds.length > 100) {
        bot.deployedOrderIds = bot.deployedOrderIds.slice(-80);
      }
      if (bot.logs && bot.logs.length > 100) {
        bot.logs = bot.logs.slice(0, 80);
      }
    }

    // Bound outbox and idempotency records in-place
    if (this.outboxEvents.size > 1500) {
      let del = this.outboxEvents.size - 1000;
      for (const k of this.outboxEvents.keys()) {
        if (del-- <= 0) break;
        this.outboxEvents.delete(k);
      }
    }
    if (this.idempotencyRecords.size > 1500) {
      let del = this.idempotencyRecords.size - 1000;
      for (const k of this.idempotencyRecords.keys()) {
        if (del-- <= 0) break;
        this.idempotencyRecords.delete(k);
      }
    }

    // Retain ALL ACTIVE/PARTIALLY_RELEASED balance reservations; prune closed reservations > 2,000 most recent
    if (this.balanceReservations.size > 2500) {
      const closedRes: [string, BalanceReservation][] = [];
      for (const [id, r] of this.balanceReservations.entries()) {
        if (r.status !== 'ACTIVE' && r.status !== 'PARTIALLY_RELEASED') {
          closedRes.push([id, r]);
        }
      }
      if (closedRes.length > 2000) {
        closedRes.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
        const pruneResCount = closedRes.length - 2000;
        for (let i = 0; i < pruneResCount; i++) {
          this.balanceReservations.delete(closedRes[i][0]);
        }
      }
    }

    const state: PersistedExchangeState = {
      version: 1,
      savedAt: Date.now(),
      users: Array.from(this.users.entries()),
      kyc: Array.from(this.kyc.entries()),
      ledgerAccounts: Array.from(this.ledgerAccounts.entries()),
      accountIndex: Array.from(this.accountIndex.entries()),
      journalTransactions: Array.from(this.journalTransactions.entries()),
      journalIdempotencyIndex: Array.from(this.journalIdempotencyIndex.entries()),
      ledgerEntries: this.ledgerEntries,
      tradingPairs: Array.from(this.tradingPairs.entries()),
      orders: Array.from(this.orders.entries()),
      trades: this.trades,
      fiatTransactions: Array.from(this.fiatTransactions.entries()),
      cryptoTransactions: Array.from(this.cryptoTransactions.entries()),
      apiKeys: Array.from(this.apiKeys.entries()),
      auditLogs: this.auditLogs,
      sessions: Array.from(this.sessions.entries()),
      botInstances: Array.from(this.botInstances.entries()),
      riskControls: this.riskControls,
      assets: Array.from(this.assets.entries()),
      listingRequests: Array.from(this.listingRequests.entries()),
      listingApprovals: Array.from(this.listingApprovals.entries()),
      markets: Array.from(this.markets.entries()),
      listingAuditEvents: this.listingAuditEvents,
      outboxEvents: Array.from(this.outboxEvents.entries()),
      idempotencyRecords: Array.from(this.idempotencyRecords.entries()),
      portfolioRebalanceConfigs: Array.from(this.portfolioRebalanceConfigs.entries()),
      externalWsWhitelist: Array.from(this.externalWsWhitelist.entries()),
      priceThresholdTriggers: Array.from(this.priceThresholdTriggers.entries()),
      priceThresholdEvents: this.priceThresholdEvents.slice(-500),
      futuresOrders: Array.from(this.futuresOrders.entries()),
      futuresPositions: Array.from(this.futuresPositions.entries()),
      balanceReservations: Array.from(this.balanceReservations.entries()),
      mediaAssets: Array.from(this.mediaAssets.entries()),
      announcements: Array.from(this.announcements.entries()),
      announcementVersions: this.announcementVersions,
      cmsAuditLogs: this.cmsAuditLogs,
      notificationCampaigns: Array.from(this.notificationCampaigns.entries()),
      notificationOutboxJobs: Array.from(this.notificationOutboxJobs.entries()),
      notificationDeliveries: Array.from(this.notificationDeliveries.entries()),
      userNotifications: Array.from(this.userNotifications.entries()),
      userNotificationPreferences: Array.from(this.userNotificationPreferences.entries()),
      rewardTasks: Array.from(this.rewardTasks.entries()),
      rewardVouchers: Array.from(this.rewardVouchers.entries()),
      voucherRedemptions: Array.from(this.voucherRedemptions.entries()),
      rewardClaims: Array.from(this.rewardClaims.entries()),
      referralRelations: Array.from(this.referralRelations.entries()),
      referralPayouts: Array.from(this.referralPayouts.entries()),
      volumeExecutionV2Bots: Array.from(this.volumeExecutionV2Bots.entries()),
      chartDrawings: Array.from(this.chartDrawings.entries()),
      earnVaults: Array.from(this.earnVaults.entries()),
      earnPositions: Array.from(this.earnPositions.entries()),
      earnPayouts: this.earnPayouts.slice(-2000),
      copyMasters: Array.from(this.copyMasters.entries()),
      copyRelationships: Array.from(this.copyRelationships.entries()),
      copyMirroredOrders: this.copyMirroredOrders.slice(-5000),
      dailyPnlSnapshots: Array.from(this.dailyPnlSnapshots.entries()),
      deletedAssetSymbols: Array.from(this.deletedAssetSymbols),
      modularBots: Array.from(this.modularBots.entries()),
      modularBacktests: this.modularBacktests.slice(-100),
      fxSettings: this.fxSettings,
    };

    const jsonStr = this.fastJsonStringify(state);

    const primaryFile = path.join(dir, 'exchange_state.json');
    const targetFiles = [primaryFile];

    if (!(process.env.DIMONEX_DATA_DIR || '').trim()) {
      const bundledDir = path.resolve(process.cwd(), 'server', 'data');
      if (path.resolve(dir) !== path.resolve(bundledDir) && fs.existsSync(bundledDir)) {
        const mirrorFile = path.join(bundledDir, 'exchange_state.json');
        if (mirrorFile !== primaryFile) {
          targetFiles.push(mirrorFile);
        }
      }
    }

    return { jsonStr, targetFiles };
  }

  public async saveToDiskAsync(): Promise<boolean> {
    if (this.isSaving) return false;
    this.isSaving = true;
    this.isDirty = false;
    try {
      const { jsonStr, targetFiles } = this.prepareSnapshotPayload();
      const savedAt = Date.now();
      this.lastSavedAt = savedAt;

      if (postgresStore.isReady()) {
        await Promise.all([
          postgresStore.flushBatchQueue(),
          postgresStore.saveSnapshot('exchange_state', jsonStr, savedAt),
        ]);
        if (process.env.ENABLE_DISK_MIRROR !== 'true') {
          return true;
        }
      }

      for (const filePath of targetFiles) {
        try {
          const tempFile = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
          await fs.promises.writeFile(tempFile, jsonStr, 'utf-8');
          try {
            await fs.promises.rename(tempFile, filePath);
          } catch {
            await fs.promises.copyFile(tempFile, filePath);
            try { await fs.promises.unlink(tempFile); } catch {}
          }
        } catch {
          // Continue to next path if write fails
        }
      }
      return true;
    } catch (err) {
      console.error('[DIMONEX Database] Gagal menyimpan snapshot asinkron:', err);
      return false;
    } finally {
      this.isSaving = false;
      if (this.isDirty && !this.saveTimer) {
        this.scheduleSave();
      }
    }
  }

  private writeDiskSnapshotSync(): boolean {
    if (this.isSaving) return false;
    this.isSaving = true;
    this.isDirty = false;
    try {
      const { jsonStr, targetFiles } = this.prepareSnapshotPayload();
      this.lastSavedAt = Date.now();

      for (const filePath of targetFiles) {
        try {
          const tempFile = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
          fs.writeFileSync(tempFile, jsonStr, 'utf-8');
          try {
            fs.renameSync(tempFile, filePath);
          } catch {
            fs.copyFileSync(tempFile, filePath);
            try { fs.unlinkSync(tempFile); } catch {}
          }
        } catch {
          // Continue to next path if write fails
        }
      }
      return true;
    } catch (err) {
      console.error('[DIMONEX Database] Gagal menyimpan snapshot ke disk:', err);
      return false;
    } finally {
      this.isSaving = false;
    }
  }

  public saveToDisk(): boolean {
    // When PostgreSQL is active in production, avoid blocking the Node.js event loop
    // on synchronous JSON stringify/disk writes for routine operations; coalesce async saves.
    if (postgresStore.isReady()) {
      this.scheduleSave();
      if (!this.isSaving && Date.now() - this.lastSavedAt >= 3_000) {
        void this.saveToDiskAsync();
      }
      return true;
    }
    return this.writeDiskSnapshotSync();
  }

  public hydrateFromPersistedState(data: PersistedExchangeState, sourceLabel = 'disk'): boolean {
    if (!data || !Array.isArray(data.users) || !Array.isArray(data.ledgerAccounts)) {
      return false;
    }
    this.isHydrating = true;
    try {
      this.users = new Map(data.users);
      this.kyc = new Map(data.kyc || []);
      this.ledgerAccounts.clear();
      for (const [id, acc] of data.ledgerAccounts) {
        this.ledgerAccounts.set(id, acc);
      }
      this.accountIndex = new Map(data.accountIndex || []);
      const rawJournals = data.journalTransactions || [];
      if (rawJournals.length > 1000) {
        rawJournals.sort((a, b) => b[1].createdAt - a[1].createdAt);
        rawJournals.length = 1000;
      }
      this.journalTransactions = new Map(rawJournals);
      const keepJournalIds = new Set(rawJournals.map(e => e[0]));
      const rawIdemp = (data.journalIdempotencyIndex || []).filter(e => keepJournalIds.has(e[1]));
      this.journalIdempotencyIndex = new Map(rawIdemp);
      this.ledgerEntries = data.ledgerEntries || [];
      this.tradingPairs = new Map(data.tradingPairs || []);
      this.auditLogs = (data.auditLogs || []).slice(-1000);

      this.balanceReservations.clear();
      if (data.balanceReservations) {
        for (const [rId, resObj] of data.balanceReservations) {
          this.balanceReservations.set(rId, resObj);
        }
      }

      const rawOrders = data.orders || [];
      const openOrders: [string, Order][] = [];
      const closedOrders: [string, Order][] = [];
      const expiredIocOrders: Order[] = [];
      for (const [id, order] of rawOrders) {
        if (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') {
          if (order.timeInForce === 'IOC' || order.orderType === 'MARKET') {
            expiredIocOrders.push(order);
            closedOrders.push([id, order]);
          } else {
            openOrders.push([id, order]);
          }
        } else {
          closedOrders.push([id, order]);
        }
      }
      if (closedOrders.length > 1000) {
        closedOrders.sort((a, b) => b[1].createdAt - a[1].createdAt);
        closedOrders.length = 1000;
      }
      this.orders.clear();
      for (const [id, order] of openOrders) {
        this.orders.set(id, order);
      }
      for (const [id, order] of closedOrders) {
        this.orders.set(id, order);
      }

      // Atomically unlock any non-resting IOC/MARKET order locks stranded across crash/restart
      for (const ord of expiredIocOrders) {
        const remLock = safeBigInt(ord.lockedAmount);
        const pair = this.tradingPairs.get(ord.pairId);
        const unlockCurrency = ord.lockedCurrency || (ord.side === 'BUY' ? pair?.quoteCurrency : pair?.baseCurrency) || '';
        const existingRes = this.getReservationByOrderId(ord.id);
        const effectiveUnlock = existingRes && safeBigInt(existingRes.remainingAmount) > remLock
          ? safeBigInt(existingRes.remainingAmount)
          : remLock;

        if (effectiveUnlock > 0n && unlockCurrency) {
          const acc = this.createOrGetAccount(ord.userId, unlockCurrency);
          const lockedNow = safeBigInt(acc.balanceLocked);
          const availNow = safeBigInt(acc.balanceAvailable);
          const toUnlock = effectiveUnlock > lockedNow ? lockedNow : effectiveUnlock;
          if (toUnlock > 0n) {
            acc.balanceAvailable = (availNow + toUnlock).toString();
            acc.balanceLocked = (lockedNow - toUnlock).toString();
            acc.version += 1;
            acc.updatedAt = Date.now();
            this.ledgerAccounts.set(acc.id, acc);
          }
          if (existingRes) {
            const remRes = safeBigInt(existingRes.remainingAmount);
            existingRes.remainingAmount = '0';
            existingRes.releasedAmount = (safeBigInt(existingRes.releasedAmount) + remRes).toString();
            existingRes.status = safeBigInt(existingRes.consumedAmount) > 0n ? 'CONSUMED' : 'RELEASED';
            existingRes.updatedAt = Date.now();
            this.balanceReservations.set(existingRes.id, existingRes);
          }
          this.auditLogs.push({
            id: crypto.randomUUID(),
            actorId: 'SYSTEM_RECOVERY',
            action: 'HYDRATION_IOC_UNLOCK',
            resource: `order:${ord.id}`,
            details: `Unlocked ${toUnlock} ${unlockCurrency} from interrupted ${ord.orderType}/${ord.timeInForce} order ${ord.id} (requested ${effectiveUnlock}).`,
            createdAt: Date.now(),
          });
        }
        ord.status = 'CANCELLED';
        ord.lockedAmount = '0';
        ord.updatedAt = Date.now();
        this.orders.set(ord.id, ord);
      }

      this.trades = (data.trades || []).slice(-2000);
      this.fiatTransactions = new Map(data.fiatTransactions || []);
      this.cryptoTransactions = new Map(data.cryptoTransactions || []);
      this.apiKeys = new Map(data.apiKeys || []);
      this.sessions = new Map(data.sessions || []);
      this.botInstances = new Map(data.botInstances || []);
      if (data.riskControls) {
        this.riskControls = { ...DEFAULT_RISK_CONTROLS, ...data.riskControls };
        if (!data.riskControls.riskControlsPolicyVersion || data.riskControls.riskControlsPolicyVersion < 2) {
          if (this.riskControls.selfTradePreventionPolicy === 'CANCEL_MAKER') {
            this.riskControls.selfTradePreventionPolicy = 'ALLOW_WASH';
          }
          this.riskControls.riskControlsPolicyVersion = 2;
        }
      }
      if (data.assets) this.assets = new Map(data.assets);
      if (data.listingRequests) this.listingRequests = new Map(data.listingRequests);
      if (data.listingApprovals) this.listingApprovals = new Map(data.listingApprovals);
      if (data.markets) this.markets = new Map(data.markets);
      if (data.listingAuditEvents) this.listingAuditEvents = data.listingAuditEvents;
      if (data.outboxEvents) this.outboxEvents = new Map(data.outboxEvents);
      if (data.idempotencyRecords) this.idempotencyRecords = new Map(data.idempotencyRecords);
      if (data.portfolioRebalanceConfigs) this.portfolioRebalanceConfigs = new Map(data.portfolioRebalanceConfigs);
      if (data.externalWsWhitelist) this.externalWsWhitelist = new Map(data.externalWsWhitelist);
      if (data.priceThresholdTriggers) this.priceThresholdTriggers = new Map(data.priceThresholdTriggers);
      if (data.priceThresholdEvents) this.priceThresholdEvents = data.priceThresholdEvents.slice(-500);
      if (data.futuresOrders) this.futuresOrders = new Map(data.futuresOrders);
      if (data.futuresPositions) {
        this.futuresPositions.clear();
        for (const [fpId, fp] of data.futuresPositions) {
          this.futuresPositions.set(fpId, fp);
        }
      }
      if (data.mediaAssets) this.mediaAssets = new Map(data.mediaAssets);
      if (data.announcements) this.announcements = new Map(data.announcements);
      if (data.announcementVersions) this.announcementVersions = data.announcementVersions;
      if (data.cmsAuditLogs) this.cmsAuditLogs = data.cmsAuditLogs;
      if (data.notificationCampaigns) this.notificationCampaigns = new Map(data.notificationCampaigns);
      if (data.notificationOutboxJobs) this.notificationOutboxJobs = new Map(data.notificationOutboxJobs);
      if (data.notificationDeliveries) this.notificationDeliveries = new Map(data.notificationDeliveries);
      if (data.userNotifications) this.userNotifications = new Map(data.userNotifications);
      if (data.userNotificationPreferences) this.userNotificationPreferences = new Map(data.userNotificationPreferences);
      if (data.rewardTasks) this.rewardTasks = new Map(data.rewardTasks);
      if (data.rewardVouchers) this.rewardVouchers = new Map(data.rewardVouchers);
      if (data.voucherRedemptions) this.voucherRedemptions = new Map(data.voucherRedemptions);
      if (data.rewardClaims) this.rewardClaims = new Map(data.rewardClaims);
      if (data.referralRelations) this.referralRelations = new Map(data.referralRelations);
      if (data.referralPayouts) this.referralPayouts = new Map(data.referralPayouts);
      if (data.volumeExecutionV2Bots) this.volumeExecutionV2Bots = new Map(data.volumeExecutionV2Bots);
      if (data.chartDrawings) this.chartDrawings = new Map(data.chartDrawings);
      if (data.earnVaults) this.earnVaults = new Map(data.earnVaults);
      if (data.earnPositions) this.earnPositions = new Map(data.earnPositions);
      if (data.earnPayouts) this.earnPayouts = data.earnPayouts;
      if (data.copyMasters) this.copyMasters = new Map(data.copyMasters);
      if (data.copyRelationships) this.copyRelationships = new Map(data.copyRelationships);
      if (data.copyMirroredOrders) this.copyMirroredOrders = data.copyMirroredOrders;
      if (data.dailyPnlSnapshots) this.dailyPnlSnapshots = new Map(data.dailyPnlSnapshots);
      if (data.deletedAssetSymbols) this.deletedAssetSymbols = new Set(data.deletedAssetSymbols);
      if (data.modularBots) this.modularBots = new Map(data.modularBots);
      if (data.modularBacktests) this.modularBacktests = data.modularBacktests;
      if (data.fxSettings) this.fxSettings = data.fxSettings;

      this.reconcileActiveReservationsOnStartup();
      this.lastSavedAt = Number(data.savedAt || Date.now());
      console.log(`[DIMONEX Database] Berhasil memuat snapshot ${sourceLabel}: ${this.users.size} pengguna, ${this.orders.size} order, ${this.trades.length} transaksi, ${this.sessions.size} sesi login aktif.`);
      return true;
    } finally {
      this.isHydrating = false;
    }
  }

  public async bootstrapPostgresPersistence(): Promise<void> {
    if (!postgresStore.isEnabled()) return;
    const ok = await postgresStore.ensureSchema();
    if (!ok) return;

    const pgSnap = await postgresStore.loadSnapshot<PersistedExchangeState>('exchange_state');
    if (pgSnap && pgSnap.payload && pgSnap.updatedAt >= this.lastSavedAt) {
      this.hydrateFromPersistedState(pgSnap.payload, 'PostgreSQL');
      const delta = await postgresStore.fetchChangesSince(pgSnap.updatedAt);
      if (
        delta.accounts.length > 0 ||
        delta.orders.length > 0 ||
        delta.trades.length > 0 ||
        delta.futuresPositions.length > 0 ||
        delta.balanceReservations.length > 0
      ) {
        this.isHydrating = true;
        try {
          for (const acc of delta.accounts) {
            this.ledgerAccounts.set(acc.id, acc);
            this.accountIndex.set(`${acc.userId}:${acc.currency}`, acc.id);
          }
          for (const ord of delta.orders) {
            this.orders.set(ord.id, ord);
          }
          for (const res of delta.balanceReservations) {
            this.balanceReservations.set(res.id, res);
          }
          for (const fp of delta.futuresPositions) {
            const existing = this.futuresPositions.get(fp.id);
            const [baseCurrency, quoteCurrency] = fp.pairId.split('-');
            const pair = this.tradingPairs.get(fp.pairId);
            const baseDecimals = existing?.baseDecimals ?? pair?.baseDecimals ?? 8;
            const quoteDecimals =
              existing?.quoteDecimals ?? pair?.quoteDecimals ?? (quoteCurrency === 'USDT' ? 6 : 2);
            const markPriceUnits = existing?.markPriceUnits ?? pair?.lastPrice ?? fp.entryPriceUnits;
            this.futuresPositions.set(fp.id, {
              id: fp.id,
              userId: fp.userId,
              pairId: fp.pairId,
              baseCurrency: existing?.baseCurrency ?? baseCurrency ?? 'BTC',
              quoteCurrency: existing?.quoteCurrency ?? quoteCurrency ?? 'IDR',
              baseDecimals,
              quoteDecimals,
              side: fp.side,
              marginMode: fp.marginMode,
              leverage: fp.leverage,
              sizeUnits: fp.sizeUnits,
              entryPriceUnits: fp.entryPriceUnits,
              markPriceUnits,
              liqPriceUnits: fp.liqPriceUnits,
              marginLockedUnits: fp.marginLockedUnits,
              openFeeUnits: existing?.openFeeUnits ?? '0',
              closeFeeUnits: existing?.closeFeeUnits,
              unrealizedPnlUnits: existing?.unrealizedPnlUnits ?? '0',
              realizedPnlUnits: fp.realizedPnlUnits,
              roePct: existing?.roePct ?? 0,
              status: fp.status,
              openedAt: fp.openedAt,
              closedAt: fp.status !== 'OPEN' ? fp.updatedAt : existing?.closedAt,
              updatedAt: fp.updatedAt,
            });
          }
          if (delta.trades.length > 0) {
            const seen = new Set(this.trades.map(t => t.id));
            for (const tr of delta.trades) {
              if (!seen.has(tr.id)) {
                this.trades.push(tr);
                seen.add(tr.id);
              }
            }
            if (this.trades.length > 2000) {
              this.trades = this.trades.slice(-2000);
            }
          }
        } finally {
          this.isHydrating = false;
        }
        console.log(
          `[DIMONEX PostgreSQL] Memulihkan delta crash-recovery: ${delta.orders.length} order, ${delta.trades.length} trade, ${delta.accounts.length} akun, ${delta.futuresPositions.length} posisi futures, ${delta.balanceReservations.length} reservasi.`
        );
      }
      this.ensureTradingPairs();
      this.ensureRequiredAccounts();
      this.reconcileActiveReservationsOnStartup();
      this.ensureInitialListingData();
      this.ensureExternalWsWhitelist();
      this.cleanExpiredSessions();
      this.recalculatePair24hStats();
    } else {
      const { jsonStr } = this.prepareSnapshotPayload();
      const ts = this.lastSavedAt || Date.now();
      await postgresStore.saveSnapshot('exchange_state', jsonStr, ts);
      await postgresStore.seedInitialRows({
        accounts: Array.from(this.ledgerAccounts.values()),
        orders: Array.from(this.orders.values()),
        trades: this.trades,
        futuresPositions: Array.from(this.futuresPositions.values()),
        balanceReservations: Array.from(this.balanceReservations.values()),
      });
      console.log(`[DIMONEX PostgreSQL] Migrasi state awal selesai (${this.users.size} pengguna, ${this.orders.size} order, ${this.trades.length} transaksi, ${this.balanceReservations.size} reservasi).`);
    }
  }

  public loadFromDisk(): boolean {
    try {
      const dir = getExchangeDataDirectory();
      const bundledDir = path.resolve(process.cwd(), 'server', 'data');
      const candidatePaths = [
        path.join(dir, 'exchange_state.json'),
        path.join(bundledDir, 'exchange_state.json')
      ];

      for (const p of candidatePaths) {
        if (fs.existsSync(p)) {
          try {
            const raw = fs.readFileSync(p, 'utf-8');
            if (!raw || raw.trim().length === 0) continue;
            const data: PersistedExchangeState = JSON.parse(raw);
            if (this.hydrateFromPersistedState(data, `disk (${p})`)) {
              this.lastLoadedMtime = fs.statSync(p).mtimeMs;
              return true;
            }
          } catch (readErr) {
            console.warn(`[DIMONEX Database] Gagal membaca ${p}:`, readErr);
          }
        }
      }
      return false;
    } catch (err) {
      console.warn('[DIMONEX Database] Snapshot file ditemukan namun tidak valid, memakai seed:', err);
      return false;
    }
  }

  private lastLoadedMtime = 0;

  /**
   * Reload from disk if file was written to by another process or earlier request
   */
  public reloadIfChanged(): boolean {
    try {
      const dir = getExchangeDataDirectory();
      const bundledDir = path.resolve(process.cwd(), 'server', 'data');
      const candidatePaths = [
        path.join(dir, 'exchange_state.json'),
        path.join(bundledDir, 'exchange_state.json')
      ];

      for (const p of candidatePaths) {
        if (fs.existsSync(p)) {
          const stats = fs.statSync(p);
          if (stats.mtimeMs > this.lastLoadedMtime) {
            return this.loadFromDisk();
          }
          break;
        }
      }
    } catch {}
    return false;
  }

  /**
   * Ensures default assets, secondary checker admin, and market records exist
   */
  public ensureInitialListingData() {
    // 1. Seed Second Admin for Maker-Checker Enforcement
    const checkerAdminId = 'usr-admin-0000-0000-000000000002';
    if (!this.users.has(checkerAdminId)) {
      const checkerSalt = this.generateSalt();
      const checkerUser: User = {
        id: checkerAdminId,
        email: 'compliance@dimonex.id',
        passwordSalt: checkerSalt,
        passwordHash: this.hashPassword('ComplianceAdmin2026!', checkerSalt),
        role: 'ADMIN',
        status: 'active',
        isTotpEnabled: false,
        failedLoginAttempts: 0,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      this.users.set(checkerAdminId, checkerUser);
      this.kyc.set(checkerAdminId, {
        id: crypto.randomUUID(),
        userId: checkerAdminId,
        fullName: 'Compliance & Risk Officer DIMONEX',
        nik: '3171012345670002',
        birthDate: '1989-11-20',
        status: 'approved',
        tierLevel: 2,
        createdAt: Date.now(),
        reviewedAt: Date.now()
      });
    }

    // 2. Seed Default Assets
    const defaultAssets: Asset[] = [
      {
        id: 'ast-idr-0000-0000-000000000001',
        symbol: 'IDR',
        name: 'Indonesian Rupiah',
        assetType: 'NATIVE',
        decimals: 2,
        network: 'FIAT',
        status: 'ACTIVE',
        depositEnabled: true,
        withdrawalEnabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      {
        id: 'ast-btc-0000-0000-000000000001',
        symbol: 'BTC',
        name: 'Bitcoin',
        assetType: 'NATIVE',
        decimals: 8,
        network: 'BITCOIN',
        status: 'ACTIVE',
        depositEnabled: true,
        withdrawalEnabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      {
        id: 'ast-eth-0000-0000-000000000001',
        symbol: 'ETH',
        name: 'Ethereum',
        assetType: 'NATIVE',
        decimals: 8,
        network: 'ETHEREUM',
        status: 'ACTIVE',
        depositEnabled: true,
        withdrawalEnabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      {
        id: 'ast-sol-0000-0000-000000000001',
        symbol: 'SOL',
        name: 'Solana',
        assetType: 'NATIVE',
        decimals: 8,
        network: 'SOLANA',
        status: 'ACTIVE',
        depositEnabled: true,
        withdrawalEnabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      {
        id: 'ast-usdt-0000-0000-000000000001',
        symbol: 'USDT',
        name: 'Tether USD',
        assetType: 'TOKEN',
        decimals: 6,
        network: 'TRON',
        contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        status: 'ACTIVE',
        depositEnabled: true,
        withdrawalEnabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      {
        id: 'ast-ton-0000-0000-000000000001',
        symbol: 'TON',
        name: 'The Open Network',
        assetType: 'TOKEN',
        decimals: 8,
        network: 'TON',
        status: 'ACTIVE',
        depositEnabled: true,
        withdrawalEnabled: true,
        depositOpenedAt: Date.now() - 3600000 * 4,
        withdrawalOpenedAt: Date.now() + 86400000,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      {
        id: 'ast-doge-0000-0000-000000000001',
        symbol: 'DOGE',
        name: 'Dogecoin',
        assetType: 'NATIVE',
        decimals: 8,
        network: 'DOGECOIN',
        status: 'PENDING',
        depositEnabled: false,
        withdrawalEnabled: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
    ];

    for (const a of defaultAssets) {
      if (this.deletedAssetSymbols.has(a.symbol.toUpperCase())) continue;
      const existing = this.assets.get(a.id);
      if (!existing) {
        this.assets.set(a.id, a);
      } else if (a.symbol === 'USDT' && existing.decimals !== 6) {
        // Heal legacy 8-decimal USDT seed so initial USDT listings match PrecisionMath USDT = 6 decimals
        existing.decimals = 6;
        existing.updatedAt = Date.now();
        this.assets.set(a.id, existing);
      }
    }

    // 3. Ensure Markets Map matches Trading Pairs
    const idrAsset = defaultAssets[0];
    for (const pair of this.tradingPairs.values()) {
      if (pair.quoteCurrency === 'USDT' && pair.quoteDecimals === 8 && (pair.id === 'BTC-USDT' || pair.id === 'ETH-USDT')) {
        pair.quoteDecimals = 6;
      }
      if (!this.markets.has(pair.id)) {
        const baseAsset = defaultAssets.find(a => a.symbol === pair.baseCurrency);
        const quoteAsset = defaultAssets.find(a => a.symbol === pair.quoteCurrency) || idrAsset;
        if (baseAsset) {
          const mkt: Market = {
            id: pair.id,
            baseAssetId: baseAsset.id,
            quoteAssetId: quoteAsset.id,
            listingRequestId: `seed-listing-${pair.id.toLowerCase()}`,
            symbol: pair.id,
            status: pair.isHalted ? 'HALTED' : (pair.isActive ? 'ACTIVE' : 'PREPARING'),
            tickSize: pair.quoteCurrency === 'USDT' ? '10000' : '100', // 10000 = 0.01 USDT, 100 sen = 1 IDR
            lotSize: pair.minOrderSize,
            minQuantity: pair.minOrderSize,
            minNotional: pair.quoteCurrency === 'USDT' ? '5000000' : '1000000', // 5 USDT or Rp 10,000.00
            makerFeeBps: pair.makerFeeBps,
            takerFeeBps: pair.takerFeeBps,
            activatedAt: Date.now() - 86400000,
            version: 1,
            createdAt: Date.now() - 86400000,
            updatedAt: Date.now()
          };
          this.markets.set(pair.id, mkt);
        }
      }
    }

    // 4. Seed Representative Initial Listing Requests for Crypto Exchange Workflow
    const solAsset = defaultAssets.find(a => a.symbol === 'SOL')!;
    const tonAsset = defaultAssets.find(a => a.symbol === 'TON')!;
    const dogeAsset = defaultAssets.find(a => a.symbol === 'DOGE')!;
    const makerAdminId = 'usr-admin-0000-0000-000000000001';
    const checkerAdminIdVal = 'usr-admin-0000-0000-000000000002';

    // SOL/IDR: ACTIVE Initial Listing (Live on Spot Exchange)
    const solListingId = 'req-listing-sol-0000-0000-00000001';
    if (!this.listingRequests.has(solListingId)) {
      this.listingRequests.set(solListingId, {
        id: solListingId,
        assetId: solAsset.id,
        quoteAssetId: idrAsset.id,
        status: 'ACTIVE',
        tickSize: '100',
        lotSize: '1000000',
        minQuantity: '1000000',
        minNotional: '1000000',
        makerFeeBps: 10,
        takerFeeBps: 20,
        depositEnabled: true,
        withdrawalEnabled: true,
        depositOpenedAt: Date.now() - 86400000 * 2,
        withdrawalOpenedAt: Date.now() - 86400000,
        marketMakerAccountId: 'usr-mm-0000-0000-000000000001',
        projectOwnerAccountId: 'usr-user1-0000-0000-000000000001',
        initialLiquidityBase: '500000000000', // 5,000 SOL
        initialLiquidityQuoteIdr: '1425000000000', // Rp 14.25 Miliar
        createdBy: makerAdminId,
        version: 1,
        createdAt: Date.now() - 86400000 * 3,
        updatedAt: Date.now() - 86400000
      });
      this.listingApprovals.set(solListingId, {
        id: crypto.randomUUID(),
        listingRequestId: solListingId,
        reviewerId: checkerAdminIdVal,
        decision: 'APPROVED',
        reason: 'Pemeriksaan audit smart contract, likuiditas awal SOL/IDR, dan izin Bappebti disetujui.',
        configVersion: 1,
        reviewedAt: Date.now() - 86400000 * 2
      });
    }

    // TON/IDR: SCHEDULED Initial Listing (Upcoming Launchpad with Deposit Open)
    const tonListingId = 'req-listing-ton-0000-0000-00000001';
    if (!this.listingRequests.has(tonListingId)) {
      this.listingRequests.set(tonListingId, {
        id: tonListingId,
        assetId: tonAsset.id,
        quoteAssetId: idrAsset.id,
        status: 'SCHEDULED',
        scheduledAt: Date.now() + 86400000 * 2, // Launches in 48 hours
        tickSize: '100',
        lotSize: '1000000',
        minQuantity: '1000000',
        minNotional: '1000000',
        makerFeeBps: 10,
        takerFeeBps: 20,
        depositEnabled: true,
        withdrawalEnabled: true,
        depositOpenedAt: Date.now() - 3600000 * 6, // Deposit opened 6h ago
        withdrawalOpenedAt: Date.now() + 86400000 * 2,
        marketMakerAccountId: 'usr-mm-0000-0000-000000000001',
        projectOwnerAccountId: 'usr-user1-0000-0000-000000000001',
        initialLiquidityBase: '250000000000',
        initialLiquidityQuoteIdr: '850000000000',
        createdBy: makerAdminId,
        version: 1,
        createdAt: Date.now() - 86400000,
        updatedAt: Date.now() - 3600000 * 2
      });
      this.listingApprovals.set(tonListingId, {
        id: crypto.randomUUID(),
        listingRequestId: tonListingId,
        reviewerId: checkerAdminIdVal,
        decision: 'APPROVED',
        reason: 'Verifikasi legalitas TON blockchain dan komitmen MM disetujui. Siap listing.',
        configVersion: 1,
        reviewedAt: Date.now() - 3600000 * 3
      });
    }

    // DOGE/IDR: PENDING_REVIEW Initial Listing
    const dogeListingId = 'req-listing-doge-0000-0000-0000001';
    if (!this.listingRequests.has(dogeListingId)) {
      this.listingRequests.set(dogeListingId, {
        id: dogeListingId,
        assetId: dogeAsset.id,
        quoteAssetId: idrAsset.id,
        status: 'PENDING_REVIEW',
        tickSize: '10',
        lotSize: '100000000',
        minQuantity: '100000000',
        minNotional: '1000000',
        makerFeeBps: 10,
        takerFeeBps: 20,
        depositEnabled: false,
        withdrawalEnabled: false,
        marketMakerAccountId: 'usr-mm-0000-0000-000000000001',
        createdBy: `portal:contact@dogecoin.org`,
        version: 1,
        createdAt: Date.now() - 3600000 * 5,
        updatedAt: Date.now() - 3600000 * 5
      });
    }
  }

  public ensureExternalWsWhitelist() {
    if (this.externalWsWhitelist.size > 0) return;

    const defaults: ExternalWsWhitelistEntry[] = [
      { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', label: 'Bitcoin / USDT (Benchmark Utama)', providers: ['binance', 'bybit'], enabled: true, addedBy: 'SYSTEM', addedAt: Date.now() },
      { symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT', label: 'Ethereum / USDT', providers: ['binance', 'bybit'], enabled: true, addedBy: 'SYSTEM', addedAt: Date.now() },
      { symbol: 'SOLUSDT', baseAsset: 'SOL', quoteAsset: 'USDT', label: 'Solana / USDT', providers: ['binance', 'bybit'], enabled: true, addedBy: 'SYSTEM', addedAt: Date.now() },
      { symbol: 'BNBUSDT', baseAsset: 'BNB', quoteAsset: 'USDT', label: 'BNB / USDT', providers: ['binance', 'bybit'], enabled: true, addedBy: 'SYSTEM', addedAt: Date.now() },
      { symbol: 'XRPUSDT', baseAsset: 'XRP', quoteAsset: 'USDT', label: 'Ripple / USDT', providers: ['binance', 'bybit'], enabled: true, addedBy: 'SYSTEM', addedAt: Date.now() },
      { symbol: 'DOGEUSDT', baseAsset: 'DOGE', quoteAsset: 'USDT', label: 'Dogecoin / USDT', providers: ['binance', 'bybit'], enabled: true, addedBy: 'SYSTEM', addedAt: Date.now() }
    ];

    for (const item of defaults) {
      this.externalWsWhitelist.set(item.symbol, item);
    }
  }

  public getEnabledExternalWsSymbols(provider?: 'binance' | 'bybit'): string[] {
    const out: string[] = [];
    for (const entry of this.externalWsWhitelist.values()) {
      if (!entry.enabled) continue;
      if (provider && !entry.providers.includes(provider)) continue;
      out.push(entry.symbol.toUpperCase());
    }
    return out;
  }

  /**
   * Ensures every baseCurrency and quoteCurrency present in db.tradingPairs has an Asset entry
   * in db.assets so admins can manage logos, metadata, and decimals for all listed markets.
   */
  public ensureAssetsForTradingPairs(): Asset[] {
    const bySymbol = new Map<string, Asset>();
    for (const asset of this.assets.values()) {
      bySymbol.set(asset.symbol.toUpperCase(), asset);
    }

    let created = false;
    for (const pair of this.tradingPairs.values()) {
      const baseSym = pair.baseCurrency.toUpperCase();
      if (!bySymbol.has(baseSym)) {
        const newBase: Asset = {
          id: `ast-${baseSym.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`,
          symbol: baseSym,
          name: baseSym,
          assetType: baseSym === 'IDR' ? 'NATIVE' : 'TOKEN',
          category: baseSym === 'IDR' ? 'Fiat' : 'Token',
          decimals: typeof pair.baseDecimals === 'number' ? pair.baseDecimals : 8,
          network: baseSym === 'IDR' ? 'FIAT' : baseSym,
          status: pair.isActive ? 'ACTIVE' : 'PENDING',
          depositEnabled: true,
          withdrawalEnabled: true,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        this.assets.set(newBase.id, newBase);
        bySymbol.set(baseSym, newBase);
        created = true;
      }

      const quoteSym = pair.quoteCurrency.toUpperCase();
      if (!bySymbol.has(quoteSym)) {
        const newQuote: Asset = {
          id: `ast-${quoteSym.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`,
          symbol: quoteSym,
          name: quoteSym === 'IDR' ? 'Indonesian Rupiah' : quoteSym === 'USDT' ? 'Tether USD' : quoteSym,
          assetType: quoteSym === 'IDR' ? 'NATIVE' : 'TOKEN',
          category: quoteSym === 'IDR' ? 'Fiat' : quoteSym === 'USDT' ? 'Stablecoin' : 'Token',
          decimals: typeof pair.quoteDecimals === 'number' ? pair.quoteDecimals : (quoteSym === 'USDT' ? 6 : 2),
          network: quoteSym === 'IDR' ? 'FIAT' : quoteSym === 'USDT' ? 'TRON' : quoteSym,
          status: 'ACTIVE',
          depositEnabled: true,
          withdrawalEnabled: true,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        this.assets.set(newQuote.id, newQuote);
        bySymbol.set(quoteSym, newQuote);
        created = true;
      }
    }

    if (created) {
      this.scheduleSave();
    }

    return Array.from(this.assets.values());
  }
}

export const db = new DatabaseStore();
