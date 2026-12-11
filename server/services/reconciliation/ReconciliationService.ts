/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/services/reconciliation/ReconciliationService.ts
 * Authoritative 3-Mode Financial Reconciliation Engine for DIMONEX.
 *
 * Modes:
 *   - READ_ONLY_AUDIT   : Zero mutations. Compares Ledger, Reservations, live OrderBook, DB Orders,
 *                         Bots, Futures, and Pending Withdrawals with exact BigInt math.
 *   - DRY_RUN           : Zero mutations. Simulates repairs for PROVABLY_SAFE discrepancies and
 *                         reports exact pre/post projected states plus MANUAL_APPROVAL_REQUIRED items.
 *   - AUTHORIZED_REPAIR : Fail-closed Admin-only execution requiring explicit confirmation + reason.
 *                         Captures pre-repair snapshot, applies ONLY PROVABLY_SAFE repairs,
 *                         never auto-unlocks unbacked/ambiguous ORPHANED_LEDGER_RESERVATION funds.
 */

import crypto from 'crypto';
import { db } from '../../db/database.js';
import {
  BalanceReservation,
  DiscrepancyCategory,
  ReconciliationMode,
  ReservationSourceType,
} from '../../db/types.js';
import { matchingEngine } from '../../engine/MatchingEngine.js';
import { LedgerService } from '../../ledger/LedgerService.js';
import { PrecisionMath } from '../../ledger/PrecisionMath.js';

export type ReconciliationStatus =
  | 'SYNCHRONIZED'
  | 'EXPLAINED_RESERVED'
  | 'DRIFT_DETECTED'
  | 'CRITICAL_UNDERLOCK';

export type DiscrepancySafety = 'PROVABLY_SAFE' | 'MANUAL_APPROVAL_REQUIRED';

export interface DiscrepancyItem {
  id: string;
  userId: string;
  userEmail?: string;
  currency: string;
  category: DiscrepancyCategory;
  safety: DiscrepancySafety;
  amountUnits: string;
  humanAmount: string;
  referenceId?: string;
  sourceType?: ReservationSourceType;
  reason: string;
  proposedAction: string;
  applied?: boolean;
}

export interface CurrencyReconciliationBreakdown {
  currency: string;
  decimals: number;
  status: ReconciliationStatus;
  isSynced: boolean;
  // Formatted human strings
  ledgerAvailable: string;
  ledgerLocked: string;
  ledgerTotal: string;
  orderBookLocked: string;
  spotUserLocked: string;
  botLocked: string;
  futuresLocked: string;
  withdrawalLocked: string;
  expectedReservedTotal: string;
  activeReservationRecordTotal: string;
  dbOrdersLocked: string;
  engineLocked: string; // Backward-compatible alias for expectedReservedTotal
  drift: string;        // Backward-compatible alias for driftVsExpected
  driftVsOrderBook: string;
  driftVsExpected: string;
  engineVsDbDrift: string;
  // Raw BigInt strings
  rawLedgerAvailable: string;
  rawLedgerLocked: string;
  rawLedgerTotal: string;
  rawOrderBookLocked: string;
  rawSpotUserLocked: string;
  rawBotLocked: string;
  rawFuturesLocked: string;
  rawWithdrawalLocked: string;
  rawExpectedReservedTotal: string;
  rawActiveReservationRecordTotal: string;
  rawDbOrdersLocked: string;
  rawEngineLocked: string;
  rawDrift: string;
  rawDriftVsOrderBook: string;
  rawDriftVsExpected: string;
  rawEngineVsDbDrift: string;
}

export interface AccountAuditReport {
  userId: string;
  email: string;
  role: string;
  status: ReconciliationStatus;
  totalDriftCount: number;
  currencies: CurrencyReconciliationBreakdown[];
  discrepancies: DiscrepancyItem[];
}

export interface ReconciliationReport {
  timestamp: number;
  mode: ReconciliationMode;
  scope: 'USER' | 'GLOBAL';
  targetUserId?: string;
  status: ReconciliationStatus;
  totalDriftCount: number;
  totals: {
    accountsAudited: number;
    openEngineOrders: number;
    openDbOrders: number;
    activeReservations: number;
    openFuturesOrders: number;
    openFuturesPositions: number;
    pendingWithdrawals: number;
    discrepanciesTotal: number;
    provablySafeCount: number;
    manualApprovalCount: number;
  };
  currencies: CurrencyReconciliationBreakdown[];
  accounts: AccountAuditReport[];
  discrepancies: DiscrepancyItem[];
  repairSummary?: {
    executed: boolean;
    dryRun: boolean;
    actorId?: string;
    reason?: string;
    preRepairAuditLogId?: string;
    postRepairAuditLogId?: string;
    appliedCount: number;
    skippedManualCount: number;
    appliedItems: DiscrepancyItem[];
    skippedManualItems: DiscrepancyItem[];
    projectedCurrencies?: CurrencyReconciliationBreakdown[];
    postRepairStatus?: ReconciliationStatus;
  };
}

export interface RunReconciliationOptions {
  mode: ReconciliationMode;
  requesterId: string;
  requesterRole: string;
  targetUserId?: string;
  confirmRepair?: boolean;
  reason?: string;
}

const DEFAULT_DISPLAY_CURRENCIES = ['IDR', 'BTC', 'ETH', 'USDT', 'SOL'];

export class ReconciliationService {
  public static getCurrencyDecimals(currency: string): number {
    const clean = currency.toUpperCase();
    if (clean === 'IDR') return 2;
    if (clean === 'USDT' || clean === 'USDC') return 6;
    for (const asset of db.assets.values()) {
      if (asset.symbol.toUpperCase() === clean) return asset.decimals;
    }
    for (const pair of db.tradingPairs.values()) {
      if (pair.baseCurrency.toUpperCase() === clean) return pair.baseDecimals;
      if (pair.quoteCurrency.toUpperCase() === clean) return pair.quoteDecimals;
    }
    return 8;
  }

  private static resolveExpectedOrderCurrency(pairId: string, side: 'BUY' | 'SELL', fallback?: string): string {
    if (fallback) return fallback;
    const pair = db.tradingPairs.get(pairId);
    if (pair) return side === 'BUY' ? pair.quoteCurrency : pair.baseCurrency;
    const parts = pairId.split('-');
    if (parts.length === 2) return side === 'BUY' ? parts[1] : parts[0];
    return 'USDT';
  }

  private static collectScopedUsers(targetUserId?: string): string[] {
    if (targetUserId) {
      return [targetUserId];
    }
    const ids = new Set<string>();
    for (const u of db.users.values()) {
      if (!u.id.startsWith('sys-')) ids.add(u.id);
    }
    for (const acc of db.ledgerAccounts.values()) {
      if (!acc.userId.startsWith('sys-')) ids.add(acc.userId);
    }
    for (const oId of db.openOrderIds) {
      const o = db.orders.get(oId);
      if (o && !o.userId.startsWith('sys-')) ids.add(o.userId);
    }
    for (const res of db.balanceReservations.values()) {
      if ((res.status === 'ACTIVE' || res.status === 'PARTIALLY_RELEASED') && !res.userId.startsWith('sys-')) {
        ids.add(res.userId);
      }
    }
    for (const p of db.futuresPositions.values()) {
      if (p.status === 'OPEN' && !p.userId.startsWith('sys-')) ids.add(p.userId);
    }
    for (const fo of db.futuresOrders.values()) {
      if (fo.status === 'OPEN' && !fo.userId.startsWith('sys-')) ids.add(fo.userId);
    }
    for (const ftx of db.fiatTransactions.values()) {
      if (ftx.type === 'WITHDRAW' && ftx.status === 'PENDING' && !ftx.userId.startsWith('sys-')) ids.add(ftx.userId);
    }
    for (const ctx of db.cryptoTransactions.values()) {
      if (ctx.type === 'WITHDRAW' && ctx.status === 'PENDING' && !ctx.userId.startsWith('sys-')) ids.add(ctx.userId);
    }
    return Array.from(ids);
  }

  private static auditSingleAccount(userId: string): AccountAuditReport {
    const user = db.users.get(userId);
    const discrepancies: DiscrepancyItem[] = [];
    const accounts = db.getUserAccounts(userId);
    const liveBook = matchingEngine.getLiveBookLockedSummary(userId);

    const currencies = new Set<string>(DEFAULT_DISPLAY_CURRENCIES);
    for (const acc of accounts) currencies.add(acc.currency);
    for (const curr of Object.keys(liveBook.totalByCurrency)) currencies.add(curr);

    // 1. Scan active DB orders for this user
    const dbOrdersSpotUserByCurr: Record<string, bigint> = {};
    const dbOrdersBotByCurr: Record<string, bigint> = {};
    const activeDbOrdersMap = new Map<string, { locked: bigint; currency: string; isBot: boolean; pairId: string }>();

    const userOrderIds = db.ordersByUser.get(userId);
    if (userOrderIds) {
      for (const orderId of userOrderIds) {
        const order = db.orders.get(orderId);
        if (!order) continue;
        const lockedAmt = BigInt(order.lockedAmount || '0');
        const curr = this.resolveExpectedOrderCurrency(order.pairId, order.side, order.lockedCurrency);
        currencies.add(curr);

        if (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') {
          const isBot = db.isBotManagedOrder(order);
          if (isBot) {
            dbOrdersBotByCurr[curr] = (dbOrdersBotByCurr[curr] || 0n) + lockedAmt;
          } else {
            dbOrdersSpotUserByCurr[curr] = (dbOrdersSpotUserByCurr[curr] || 0n) + lockedAmt;
          }
          activeDbOrdersMap.set(order.id, { locked: lockedAmt, currency: curr, isBot, pairId: order.pairId });

          // Check MISSING_ENGINE_ORDER (LIMIT/GTC open in DB but absent from live OrderBook)
          if (order.orderType !== 'MARKET' && order.timeInForce !== 'IOC' && !liveBook.orderIds.has(order.id)) {
            const dec = this.getCurrencyDecimals(curr);
            discrepancies.push({
              id: `missing-book-${order.id}`,
              userId,
              userEmail: user?.email,
              currency: curr,
              category: 'MISSING_ENGINE_ORDER',
              safety: 'PROVABLY_SAFE',
              amountUnits: lockedAmt.toString(),
              humanAmount: PrecisionMath.formatFromUnits(lockedAmt, dec),
              referenceId: order.id,
              sourceType: isBot ? 'BOT_ORDER' : 'SPOT_ORDER',
              reason: `Open ${order.side} order ${order.id} (${order.pairId}) is open in DB but missing from in-memory OrderBook.`,
              proposedAction: `Re-insert open order ${order.id} into ${order.pairId} OrderBook and sync openOrderIds index.`,
            });
          }

          // Check PARTIAL_FILL_MISMATCH
          const qty = BigInt(order.quantity || '0');
          const filled = BigInt(order.filledQuantity || '0');
          if (filled < 0n || filled >= qty) {
            const dec = this.getCurrencyDecimals(curr);
            discrepancies.push({
              id: `partial-invalid-${order.id}`,
              userId,
              userEmail: user?.email,
              currency: curr,
              category: 'PARTIAL_FILL_MISMATCH',
              safety: 'MANUAL_APPROVAL_REQUIRED',
              amountUnits: lockedAmt.toString(),
              humanAmount: PrecisionMath.formatFromUnits(lockedAmt, dec),
              referenceId: order.id,
              sourceType: isBot ? 'BOT_ORDER' : 'SPOT_ORDER',
              reason: `Open order ${order.id} has invalid fill state filled=${filled}, quantity=${qty}, lockedAmount=${lockedAmt}.`,
              proposedAction: 'Inspect trade settlement logs and confirm terminal state manually before unlocking.',
            });
          } else if (order.side === 'SELL') {
            const expectedRem = qty - filled;
            if (lockedAmt !== expectedRem) {
              const diff = lockedAmt > expectedRem ? lockedAmt - expectedRem : expectedRem - lockedAmt;
              const dec = this.getCurrencyDecimals(curr);
              discrepancies.push({
                id: `partial-sell-mismatch-${order.id}`,
                userId,
                userEmail: user?.email,
                currency: curr,
                category: 'PARTIAL_FILL_MISMATCH',
                safety: 'MANUAL_APPROVAL_REQUIRED',
                amountUnits: diff.toString(),
                humanAmount: PrecisionMath.formatFromUnits(diff, dec),
                referenceId: order.id,
                sourceType: isBot ? 'BOT_ORDER' : 'SPOT_ORDER',
                reason: `Open SELL order ${order.id} lockedAmount=${lockedAmt} differs from remainingQty=${expectedRem}.`,
                proposedAction: 'Verify fill settlement records before adjusting SELL locked quantity.',
              });
            }
          }
        } else {
          // Terminal status (FILLED / CANCELLED / REJECTED): must NOT retain lockedAmount or openOrderIds membership
          const activeOrderRes = db.getReservationByOrderId(order.id);
          const residualResAmt =
            activeOrderRes && (activeOrderRes.status === 'ACTIVE' || activeOrderRes.status === 'PARTIALLY_RELEASED')
              ? BigInt(activeOrderRes.remainingAmount || '0')
              : 0n;
          const staleAmt = lockedAmt > residualResAmt ? lockedAmt : residualResAmt;

          if (staleAmt > 0n || db.openOrderIds.has(order.id)) {
            const acc = db.getAccount(userId, curr);
            const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
            const dec = this.getCurrencyDecimals(curr);
            const isFilledResidual = order.status === 'FILLED';
            const canSafelyRelease = !isFilledResidual && staleAmt > 0n && accLocked >= staleAmt;

            discrepancies.push({
              id: `unreleased-term-${order.id}`,
              userId,
              userEmail: user?.email,
              currency: curr,
              category: 'UNRELEASED_CANCELLED_ORDER',
              safety: staleAmt === 0n ? 'PROVABLY_SAFE' : canSafelyRelease ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
              amountUnits: staleAmt.toString(),
              humanAmount: PrecisionMath.formatFromUnits(staleAmt, dec),
              referenceId: order.id,
              sourceType: isBotOrderSafe(order),
              reason: `Terminal order ${order.id} (status=${order.status}) retains lockedAmount=${lockedAmt}, reservationRem=${residualResAmt}, inOpenIndex=${db.openOrderIds.has(order.id)}.`,
              proposedAction:
                staleAmt === 0n
                  ? `Remove stale order ${order.id} from openOrderIds index.`
                  : canSafelyRelease
                  ? `Zero ${order.status} order lockedAmount and release ${PrecisionMath.formatFromUnits(staleAmt, dec)} ${curr} back to available balance.`
                  : `Manual review required before unlocking residual lock on ${order.status} order ${order.id} (accountLocked=${accLocked}).`,
            });
          }
        }
      }
    }

    // 2. Check live OrderBook for ORPHANED_ENGINE_ORDER
    for (const liveOrd of liveBook.orders) {
      currencies.add(liveOrd.currency);
      const dbOrd = db.orders.get(liveOrd.orderId);
      if (!dbOrd || (dbOrd.status !== 'NEW' && dbOrd.status !== 'PARTIALLY_FILLED')) {
        const dec = this.getCurrencyDecimals(liveOrd.currency);
        discrepancies.push({
          id: `orphan-book-${liveOrd.orderId}`,
          userId,
          userEmail: user?.email,
          currency: liveOrd.currency,
          category: 'ORPHANED_ENGINE_ORDER',
          safety: 'PROVABLY_SAFE',
          amountUnits: liveOrd.lockedAmount.toString(),
          humanAmount: PrecisionMath.formatFromUnits(liveOrd.lockedAmount, dec),
          referenceId: liveOrd.orderId,
          sourceType: liveOrd.isBotOrder ? 'BOT_ORDER' : 'SPOT_ORDER',
          reason: `In-memory OrderBook ${liveOrd.pairId} still holds closed/missing order ${liveOrd.orderId} (DB status=${dbOrd?.status || 'MISSING'}).`,
          proposedAction: `Evict orphan node ${liveOrd.orderId} from ${liveOrd.pairId} in-memory OrderBook.`,
        });
      }
    }

    // 3. Check Futures positions & orders + Pending Withdrawals
    const futuresByCurr: Record<string, bigint> = {};
    const withdrawalByCurr: Record<string, bigint> = {};
    const activeObligations: Array<{
      sourceType: ReservationSourceType;
      referenceId: string;
      currency: string;
      amount: bigint;
      pairId?: string;
    }> = [];

    for (const pos of db.futuresPositions.values()) {
      if (pos.userId === userId && pos.status === 'OPEN') {
        const curr = pos.quoteCurrency || 'USDT';
        const amt = BigInt(pos.marginLockedUnits || '0');
        currencies.add(curr);
        if (amt > 0n) {
          futuresByCurr[curr] = (futuresByCurr[curr] || 0n) + amt;
          activeObligations.push({
            sourceType: 'FUTURES_POSITION',
            referenceId: pos.id,
            currency: curr,
            amount: amt,
            pairId: pos.pairId,
          });
        }
      }
    }

    for (const fo of db.futuresOrders.values()) {
      if (fo.userId === userId && fo.status === 'OPEN') {
        const curr = fo.quoteCurrency || 'USDT';
        const amt = BigInt(fo.marginRequiredUnits || '0') + BigInt(fo.feeReservedUnits || '0');
        currencies.add(curr);
        if (amt > 0n) {
          futuresByCurr[curr] = (futuresByCurr[curr] || 0n) + amt;
          activeObligations.push({
            sourceType: 'FUTURES_ORDER',
            referenceId: fo.id,
            currency: curr,
            amount: amt,
            pairId: fo.pairId,
          });
        }
      }
    }

    for (const ftx of db.fiatTransactions.values()) {
      if (ftx.userId === userId && ftx.type === 'WITHDRAW' && ftx.status === 'PENDING') {
        const amt = BigInt(ftx.amount || '0');
        currencies.add('IDR');
        if (amt > 0n) {
          withdrawalByCurr['IDR'] = (withdrawalByCurr['IDR'] || 0n) + amt;
          activeObligations.push({
            sourceType: 'WITHDRAWAL',
            referenceId: ftx.id,
            currency: 'IDR',
            amount: amt,
          });
        }
      }
    }

    for (const ctx of db.cryptoTransactions.values()) {
      if (ctx.userId === userId && ctx.type === 'WITHDRAW' && ctx.status === 'PENDING') {
        const amt = BigInt(ctx.amount || '0');
        currencies.add(ctx.currency);
        if (amt > 0n) {
          withdrawalByCurr[ctx.currency] = (withdrawalByCurr[ctx.currency] || 0n) + amt;
          activeObligations.push({
            sourceType: 'WITHDRAWAL',
            referenceId: ctx.id,
            currency: ctx.currency,
            amount: amt,
          });
        }
      }
    }

    for (const [orderId, info] of activeDbOrdersMap.entries()) {
      if (info.locked > 0n) {
        activeObligations.push({
          sourceType: info.isBot ? 'BOT_ORDER' : 'SPOT_ORDER',
          referenceId: orderId,
          currency: info.currency,
          amount: info.locked,
          pairId: info.pairId,
        });
      }
    }

    // 4. Inspect BalanceReservations (DUPLICATE_RESERVATION & RECOVERY_MISMATCH)
    const activeReservationsByCurr: Record<string, bigint> = {};
    const seenRefMap = new Map<string, BalanceReservation[]>();
    const activeOrderIdsSet = new Set(activeDbOrdersMap.keys());
    const activeFuturesPosIds = new Set(
      activeObligations.filter(o => o.sourceType === 'FUTURES_POSITION').map(o => o.referenceId)
    );
    const activeFuturesOrdIds = new Set(
      activeObligations.filter(o => o.sourceType === 'FUTURES_ORDER').map(o => o.referenceId)
    );
    const activeWithdrawalIds = new Set(
      activeObligations.filter(o => o.sourceType === 'WITHDRAWAL').map(o => o.referenceId)
    );

    for (const res of db.balanceReservations.values()) {
      if (res.userId !== userId) continue;
      if (res.status !== 'ACTIVE' && res.status !== 'PARTIALLY_RELEASED') continue;
      const rem = BigInt(res.remainingAmount || '0');
      currencies.add(res.currency);
      activeReservationsByCurr[res.currency] = (activeReservationsByCurr[res.currency] || 0n) + rem;

      const refKey = `${res.sourceType}:${res.referenceId}`;
      const list = seenRefMap.get(refKey) || [];
      list.push(res);
      seenRefMap.set(refKey, list);

      // Check if an active reservation points to a closed/missing entity (excluding closed spot orders already caught above)
      let stillActive = false;
      if (res.sourceType === 'SPOT_ORDER' || res.sourceType === 'BOT_ORDER') {
        stillActive = activeOrderIdsSet.has(res.referenceId);
        if (!stillActive && !db.orders.has(res.referenceId)) {
          const acc = db.getAccount(userId, res.currency);
          const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
          const dec = this.getCurrencyDecimals(res.currency);
          discrepancies.push({
            id: `res-missing-src-${res.id}`,
            userId,
            userEmail: user?.email,
            currency: res.currency,
            category: 'RECOVERY_MISMATCH',
            safety: accLocked >= rem ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
            amountUnits: rem.toString(),
            humanAmount: PrecisionMath.formatFromUnits(rem, dec),
            referenceId: res.referenceId,
            sourceType: res.sourceType,
            reason: `Active reservation ${res.id} references pruned/missing order ${res.referenceId}.`,
            proposedAction:
              accLocked >= rem
                ? `Release orphaned reservation metadata for missing order ${res.referenceId}.`
                : 'Manual review required (account balanceLocked insufficient).',
          });
        }
      } else if (res.sourceType === 'FUTURES_POSITION') {
        stillActive = activeFuturesPosIds.has(res.referenceId);
        if (!stillActive) {
          const dec = this.getCurrencyDecimals(res.currency);
          const acc = db.getAccount(userId, res.currency);
          const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
          discrepancies.push({
            id: `res-closed-fpos-${res.id}`,
            userId,
            userEmail: user?.email,
            currency: res.currency,
            category: 'RECOVERY_MISMATCH',
            safety: accLocked >= rem ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
            amountUnits: rem.toString(),
            humanAmount: PrecisionMath.formatFromUnits(rem, dec),
            referenceId: res.referenceId,
            sourceType: res.sourceType,
            reason: `Active reservation ${res.id} points to closed futures position ${res.referenceId}.`,
            proposedAction: `Release stale FUTURES_POSITION reservation ${res.id}.`,
          });
        }
      } else if (res.sourceType === 'FUTURES_ORDER') {
        stillActive = activeFuturesOrdIds.has(res.referenceId);
        if (!stillActive) {
          const dec = this.getCurrencyDecimals(res.currency);
          const acc = db.getAccount(userId, res.currency);
          const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
          discrepancies.push({
            id: `res-closed-ford-${res.id}`,
            userId,
            userEmail: user?.email,
            currency: res.currency,
            category: 'RECOVERY_MISMATCH',
            safety: accLocked >= rem ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
            amountUnits: rem.toString(),
            humanAmount: PrecisionMath.formatFromUnits(rem, dec),
            referenceId: res.referenceId,
            sourceType: res.sourceType,
            reason: `Active reservation ${res.id} points to closed futures order ${res.referenceId}.`,
            proposedAction: `Release stale FUTURES_ORDER reservation ${res.id}.`,
          });
        }
      } else if (res.sourceType === 'WITHDRAWAL') {
        stillActive = activeWithdrawalIds.has(res.referenceId);
        if (!stillActive) {
          const dec = this.getCurrencyDecimals(res.currency);
          const acc = db.getAccount(userId, res.currency);
          const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
          discrepancies.push({
            id: `res-closed-wd-${res.id}`,
            userId,
            userEmail: user?.email,
            currency: res.currency,
            category: 'RECOVERY_MISMATCH',
            safety: accLocked >= rem ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
            amountUnits: rem.toString(),
            humanAmount: PrecisionMath.formatFromUnits(rem, dec),
            referenceId: res.referenceId,
            sourceType: res.sourceType,
            reason: `Active reservation ${res.id} points to non-pending withdrawal ${res.referenceId}.`,
            proposedAction: `Close stale WITHDRAWAL reservation ${res.id}.`,
          });
        }
      }
    }

    for (const [refKey, group] of seenRefMap.entries()) {
      if (group.length > 1) {
        const extraSum = group.slice(1).reduce((s, r) => s + BigInt(r.remainingAmount || '0'), 0n);
        const first = group[0];
        const dec = this.getCurrencyDecimals(first.currency);
        discrepancies.push({
          id: `dup-res-${refKey}`,
          userId,
          userEmail: user?.email,
          currency: first.currency,
          category: 'DUPLICATE_RESERVATION',
          safety: 'PROVABLY_SAFE',
          amountUnits: extraSum.toString(),
          humanAmount: PrecisionMath.formatFromUnits(extraSum, dec),
          referenceId: first.referenceId,
          sourceType: first.sourceType,
          reason: `Found ${group.length} duplicate active reservations for ${refKey}.`,
          proposedAction: `Deduplicate reservations for ${refKey} keeping primary record ${first.id}.`,
        });
      }
    }

    // Check active obligations missing BalanceReservation record
    for (const ob of activeObligations) {
      const existing =
        ob.sourceType === 'SPOT_ORDER' || ob.sourceType === 'BOT_ORDER'
          ? db.getReservationByOrderId(ob.referenceId)
          : db.getReservationByReference(ob.sourceType, ob.referenceId);
      const dec = this.getCurrencyDecimals(ob.currency);
      const acc = db.getAccount(userId, ob.currency);
      const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;

      if (!existing || (existing.status !== 'ACTIVE' && existing.status !== 'PARTIALLY_RELEASED')) {
        discrepancies.push({
          id: `missing-res-${ob.sourceType}-${ob.referenceId}`,
          userId,
          userEmail: user?.email,
          currency: ob.currency,
          category: 'RECOVERY_MISMATCH',
          safety: accLocked >= ob.amount ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
          amountUnits: ob.amount.toString(),
          humanAmount: PrecisionMath.formatFromUnits(ob.amount, dec),
          referenceId: ob.referenceId,
          sourceType: ob.sourceType,
          reason: `Active ${ob.sourceType} ${ob.referenceId} (${PrecisionMath.formatFromUnits(ob.amount, dec)} ${ob.currency}) lacks an active BalanceReservation record.`,
          proposedAction:
            accLocked >= ob.amount
              ? `Create authoritative BalanceReservation for ${ob.sourceType}:${ob.referenceId} matching existing balanceLocked.`
              : `Critical under-lock: ledger balanceLocked (${accLocked}) < active obligation (${ob.amount}).`,
        });
      } else if (BigInt(existing.remainingAmount || '0') !== ob.amount) {
        const diff =
          BigInt(existing.remainingAmount || '0') > ob.amount
            ? BigInt(existing.remainingAmount || '0') - ob.amount
            : ob.amount - BigInt(existing.remainingAmount || '0');
        discrepancies.push({
          id: `mismatch-res-${ob.sourceType}-${ob.referenceId}`,
          userId,
          userEmail: user?.email,
          currency: ob.currency,
          category: 'RECOVERY_MISMATCH',
          safety: accLocked >= ob.amount ? 'PROVABLY_SAFE' : 'MANUAL_APPROVAL_REQUIRED',
          amountUnits: diff.toString(),
          humanAmount: PrecisionMath.formatFromUnits(diff, dec),
          referenceId: ob.referenceId,
          sourceType: ob.sourceType,
          reason: `BalanceReservation ${existing.id} remainingAmount (${existing.remainingAmount}) disagrees with ${ob.sourceType}:${ob.referenceId} (${ob.amount}).`,
          proposedAction:
            accLocked >= ob.amount
              ? `Synchronize BalanceReservation remainingAmount for ${ob.referenceId} to ${ob.amount}.`
              : `Under-locked account prevents automatic reservation sync.`,
        });
      }
    }

    // 5. Check BOT_ALLOCATION_MISMATCH (bot references terminal/non-existent deployed orderIds)
    for (const bot of db.botInstances.values()) {
      if (bot.accountId !== userId && bot.ownerUserId !== userId) continue;
      const deployed = [
        ...(bot.deployedOrderIds || []),
        ...(bot.depthLiquidityConfig?.activeOrderIds || []),
        ...(bot.movementDepthConfig?.activeOrderIds || []),
        ...(bot.quantHftConfig?.activeOrderIds || []),
        ...(bot.smartHftConfig?.activeOrderIds || []),
        ...(bot.advancedMMConfig?.activeOrderIds || []),
      ];
      const staleIds = new Set<string>();
      for (const id of deployed) {
        const ord = db.orders.get(id);
        if (!ord || (ord.status !== 'NEW' && ord.status !== 'PARTIALLY_FILLED')) {
          staleIds.add(id);
        }
      }
      if (staleIds.size > 0) {
        const pair = db.tradingPairs.get(bot.pairId);
        const quoteCurr = pair?.quoteCurrency || 'USDT';
        discrepancies.push({
          id: `bot-stale-orders-${bot.id}`,
          userId,
          userEmail: user?.email,
          currency: quoteCurr,
          category: 'BOT_ALLOCATION_MISMATCH',
          safety: 'PROVABLY_SAFE',
          amountUnits: '0',
          humanAmount: '0',
          referenceId: bot.id,
          sourceType: 'BOT_ORDER',
          reason: `Bot ${bot.name} (${bot.id}) still tracks ${staleIds.size} closed/missing order IDs in active deployment lists.`,
          proposedAction: `Prune ${staleIds.size} closed order IDs from bot ${bot.id} active tracking arrays.`,
        });
      }
    }

    // 6. Per-currency reconciliation matrix + residual ORPHANED_LEDGER_RESERVATION check
    const sortedCurrencies = Array.from(currencies).sort((a, b) => {
      const ia = DEFAULT_DISPLAY_CURRENCIES.indexOf(a);
      const ib = DEFAULT_DISPLAY_CURRENCIES.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });

    const currencyBreakdowns: CurrencyReconciliationBreakdown[] = [];
    let accountDriftCount = 0;
    let hasCriticalUnderlock = false;
    let hasExplainedReserved = false;

    for (const curr of sortedCurrencies) {
      const decimals = this.getCurrencyDecimals(curr);
      const acc = accounts.find(a => a.currency === curr);
      const ledgerAvail = acc ? BigInt(acc.balanceAvailable || '0') : 0n;
      const ledgerLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
      const ledgerTotal = ledgerAvail + ledgerLocked;

      const orderBookLocked = liveBook.totalByCurrency[curr] || 0n;
      const spotUserLocked = liveBook.spotUserByCurrency[curr] || 0n;
      const botLocked = liveBook.botByCurrency[curr] || 0n;
      const futuresLocked = futuresByCurr[curr] || 0n;
      const withdrawalLocked = withdrawalByCurr[curr] || 0n;
      const dbOrdersLocked = (dbOrdersSpotUserByCurr[curr] || 0n) + (dbOrdersBotByCurr[curr] || 0n);
      const activeReservationRecordTotal = activeReservationsByCurr[curr] || 0n;

      // Exclude phantom ORPHANED_ENGINE_ORDER nodes from valid obligations, and include valid MISSING_ENGINE_ORDER obligations
      const orphanBookLock = discrepancies
        .filter(d => d.currency === curr && d.category === 'ORPHANED_ENGINE_ORDER')
        .reduce((sum, d) => sum + BigInt(d.amountUnits), 0n);
      const missingBookLock = discrepancies
        .filter(d => d.currency === curr && d.category === 'MISSING_ENGINE_ORDER')
        .reduce((sum, d) => sum + BigInt(d.amountUnits), 0n);

      // Authoritative expected locked obligation across live valid OrderBook + non-spot engines
      const validBookLocked = (orderBookLocked - orphanBookLock) + missingBookLock;
      const expectedReservedTotal = validBookLocked + futuresLocked + withdrawalLocked;
      const driftVsOrderBook = ledgerLocked - orderBookLocked;
      const driftVsExpected = ledgerLocked - expectedReservedTotal;
      const engineVsDbDrift = dbOrdersLocked - orderBookLocked;

      // Subtract unreleased cancelled order locks for this currency that already have their own item
      const accountedUnreleasedCancelled = discrepancies
        .filter(
          d =>
            d.currency === curr &&
            d.category === 'UNRELEASED_CANCELLED_ORDER' &&
            d.safety === 'PROVABLY_SAFE'
        )
        .reduce((sum, d) => sum + BigInt(d.amountUnits), 0n);

      const residualUnexplained = driftVsExpected - accountedUnreleasedCancelled;

      if (ledgerAvail < 0n || ledgerLocked < 0n) {
        hasCriticalUnderlock = true;
        const badAmt = ledgerLocked < 0n ? -ledgerLocked : -ledgerAvail;
        discrepancies.push({
          id: `neg-balance-${userId}-${curr}`,
          userId,
          userEmail: user?.email,
          currency: curr,
          category: 'LEDGER_JOURNAL_MISMATCH',
          safety: 'MANUAL_APPROVAL_REQUIRED',
          amountUnits: badAmt.toString(),
          humanAmount: PrecisionMath.formatFromUnits(badAmt, decimals),
          reason: `Negative balance invariant violation on ${userId}:${curr} (available=${ledgerAvail}, locked=${ledgerLocked}).`,
          proposedAction: 'Freeze affected withdrawals/trading and perform manual forensic journal recovery.',
        });
      }

      if (residualUnexplained > 0n) {
        discrepancies.push({
          id: `orphan-ledger-lock-${userId}-${curr}`,
          userId,
          userEmail: user?.email,
          currency: curr,
          category: 'ORPHANED_LEDGER_RESERVATION',
          safety: 'MANUAL_APPROVAL_REQUIRED',
          amountUnits: residualUnexplained.toString(),
          humanAmount: PrecisionMath.formatFromUnits(residualUnexplained, decimals),
          reason: `Account holds ${PrecisionMath.formatFromUnits(residualUnexplained, decimals)} ${curr} in balanceLocked without a matching active Spot/Bot/Futures/Withdrawal or recoverable cancelled order record.`,
          proposedAction: 'Requires explicit human audit sign-off before releasing unbacked locked funds.',
        });
      } else if (driftVsExpected < 0n) {
        hasCriticalUnderlock = true;
        const shortfall = -driftVsExpected;
        discrepancies.push({
          id: `underlock-${userId}-${curr}`,
          userId,
          userEmail: user?.email,
          currency: curr,
          category: 'RECOVERY_MISMATCH',
          safety: 'MANUAL_APPROVAL_REQUIRED',
          amountUnits: shortfall.toString(),
          humanAmount: PrecisionMath.formatFromUnits(shortfall, decimals),
          reason: `CRITICAL UNDER-LOCK on ${userId}:${curr}: balanceLocked (${ledgerLocked}) is short by ${shortfall} compared to expected active commitments (${expectedReservedTotal}).`,
          proposedAction: 'Do NOT auto-adjust; inspect historical journal settlement shortfall manually.',
        });
      }

      let status: ReconciliationStatus = 'SYNCHRONIZED';
      if (ledgerLocked < 0n || ledgerAvail < 0n || driftVsExpected < 0n || ledgerLocked < dbOrdersLocked) {
        status = 'CRITICAL_UNDERLOCK';
        accountDriftCount++;
      } else if (driftVsExpected !== 0n || engineVsDbDrift !== 0n) {
        status = 'DRIFT_DETECTED';
        accountDriftCount++;
      } else if (driftVsOrderBook !== 0n && (futuresLocked > 0n || withdrawalLocked > 0n)) {
        status = 'EXPLAINED_RESERVED';
        hasExplainedReserved = true;
      }

      const isSynced = status === 'SYNCHRONIZED' || status === 'EXPLAINED_RESERVED';

      currencyBreakdowns.push({
        currency: curr,
        decimals,
        status,
        isSynced,
        ledgerAvailable: PrecisionMath.formatFromUnits(ledgerAvail, decimals),
        ledgerLocked: PrecisionMath.formatFromUnits(ledgerLocked, decimals),
        ledgerTotal: PrecisionMath.formatFromUnits(ledgerTotal, decimals),
        orderBookLocked: PrecisionMath.formatFromUnits(orderBookLocked, decimals),
        spotUserLocked: PrecisionMath.formatFromUnits(spotUserLocked, decimals),
        botLocked: PrecisionMath.formatFromUnits(botLocked, decimals),
        futuresLocked: PrecisionMath.formatFromUnits(futuresLocked, decimals),
        withdrawalLocked: PrecisionMath.formatFromUnits(withdrawalLocked, decimals),
        expectedReservedTotal: PrecisionMath.formatFromUnits(expectedReservedTotal, decimals),
        activeReservationRecordTotal: PrecisionMath.formatFromUnits(activeReservationRecordTotal, decimals),
        dbOrdersLocked: PrecisionMath.formatFromUnits(dbOrdersLocked, decimals),
        engineLocked: PrecisionMath.formatFromUnits(expectedReservedTotal, decimals),
        drift: PrecisionMath.formatFromUnits(driftVsExpected, decimals),
        driftVsOrderBook: PrecisionMath.formatFromUnits(driftVsOrderBook, decimals),
        driftVsExpected: PrecisionMath.formatFromUnits(driftVsExpected, decimals),
        engineVsDbDrift: PrecisionMath.formatFromUnits(engineVsDbDrift, decimals),
        rawLedgerAvailable: ledgerAvail.toString(),
        rawLedgerLocked: ledgerLocked.toString(),
        rawLedgerTotal: ledgerTotal.toString(),
        rawOrderBookLocked: orderBookLocked.toString(),
        rawSpotUserLocked: spotUserLocked.toString(),
        rawBotLocked: botLocked.toString(),
        rawFuturesLocked: futuresLocked.toString(),
        rawWithdrawalLocked: withdrawalLocked.toString(),
        rawExpectedReservedTotal: expectedReservedTotal.toString(),
        rawActiveReservationRecordTotal: activeReservationRecordTotal.toString(),
        rawDbOrdersLocked: dbOrdersLocked.toString(),
        rawEngineLocked: expectedReservedTotal.toString(),
        rawDrift: driftVsExpected.toString(),
        rawDriftVsOrderBook: driftVsOrderBook.toString(),
        rawDriftVsExpected: driftVsExpected.toString(),
        rawEngineVsDbDrift: engineVsDbDrift.toString(),
      });
    }

    const overallStatus: ReconciliationStatus = hasCriticalUnderlock
      ? 'CRITICAL_UNDERLOCK'
      : accountDriftCount > 0
      ? 'DRIFT_DETECTED'
      : hasExplainedReserved
      ? 'EXPLAINED_RESERVED'
      : 'SYNCHRONIZED';

    return {
      userId,
      email: user?.email || userId,
      role: user?.role || 'unknown',
      status: overallStatus,
      totalDriftCount: accountDriftCount,
      currencies: currencyBreakdowns,
      discrepancies,
    };
  }

  private static aggregateCurrencies(accounts: AccountAuditReport[]): CurrencyReconciliationBreakdown[] {
    const map = new Map<
      string,
      {
        decimals: number;
        avail: bigint;
        locked: bigint;
        orderBook: bigint;
        spotUser: bigint;
        bot: bigint;
        futures: bigint;
        withdrawal: bigint;
        expected: bigint;
        resTotal: bigint;
        dbOrders: bigint;
        hasCritical: boolean;
        hasDrift: boolean;
        hasExplained: boolean;
      }
    >();

    for (const acc of accounts) {
      for (const c of acc.currencies) {
        const cur = map.get(c.currency) || {
          decimals: c.decimals,
          avail: 0n,
          locked: 0n,
          orderBook: 0n,
          spotUser: 0n,
          bot: 0n,
          futures: 0n,
          withdrawal: 0n,
          expected: 0n,
          resTotal: 0n,
          dbOrders: 0n,
          hasCritical: false,
          hasDrift: false,
          hasExplained: false,
        };
        cur.avail += BigInt(c.rawLedgerAvailable);
        cur.locked += BigInt(c.rawLedgerLocked);
        cur.orderBook += BigInt(c.rawOrderBookLocked);
        cur.spotUser += BigInt(c.rawSpotUserLocked);
        cur.bot += BigInt(c.rawBotLocked);
        cur.futures += BigInt(c.rawFuturesLocked);
        cur.withdrawal += BigInt(c.rawWithdrawalLocked);
        cur.expected += BigInt(c.rawExpectedReservedTotal);
        cur.resTotal += BigInt(c.rawActiveReservationRecordTotal);
        cur.dbOrders += BigInt(c.rawDbOrdersLocked);
        if (c.status === 'CRITICAL_UNDERLOCK') cur.hasCritical = true;
        else if (c.status === 'DRIFT_DETECTED') cur.hasDrift = true;
        else if (c.status === 'EXPLAINED_RESERVED') cur.hasExplained = true;
        map.set(c.currency, cur);
      }
    }

    const sorted = Array.from(map.keys()).sort((a, b) => {
      const ia = DEFAULT_DISPLAY_CURRENCIES.indexOf(a);
      const ib = DEFAULT_DISPLAY_CURRENCIES.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });

    return sorted.map(curr => {
      const s = map.get(curr)!;
      const total = s.avail + s.locked;
      const driftVsOrderBook = s.locked - s.orderBook;
      const driftVsExpected = s.locked - s.expected;
      const engineVsDbDrift = s.dbOrders - s.orderBook;
      const status: ReconciliationStatus = s.hasCritical
        ? 'CRITICAL_UNDERLOCK'
        : s.hasDrift || driftVsExpected !== 0n || engineVsDbDrift !== 0n
        ? 'DRIFT_DETECTED'
        : s.hasExplained
        ? 'EXPLAINED_RESERVED'
        : 'SYNCHRONIZED';
      const isSynced = status === 'SYNCHRONIZED' || status === 'EXPLAINED_RESERVED';
      const d = s.decimals;

      return {
        currency: curr,
        decimals: d,
        status,
        isSynced,
        ledgerAvailable: PrecisionMath.formatFromUnits(s.avail, d),
        ledgerLocked: PrecisionMath.formatFromUnits(s.locked, d),
        ledgerTotal: PrecisionMath.formatFromUnits(total, d),
        orderBookLocked: PrecisionMath.formatFromUnits(s.orderBook, d),
        spotUserLocked: PrecisionMath.formatFromUnits(s.spotUser, d),
        botLocked: PrecisionMath.formatFromUnits(s.bot, d),
        futuresLocked: PrecisionMath.formatFromUnits(s.futures, d),
        withdrawalLocked: PrecisionMath.formatFromUnits(s.withdrawal, d),
        expectedReservedTotal: PrecisionMath.formatFromUnits(s.expected, d),
        activeReservationRecordTotal: PrecisionMath.formatFromUnits(s.resTotal, d),
        dbOrdersLocked: PrecisionMath.formatFromUnits(s.dbOrders, d),
        engineLocked: PrecisionMath.formatFromUnits(s.expected, d),
        drift: PrecisionMath.formatFromUnits(driftVsExpected, d),
        driftVsOrderBook: PrecisionMath.formatFromUnits(driftVsOrderBook, d),
        driftVsExpected: PrecisionMath.formatFromUnits(driftVsExpected, d),
        engineVsDbDrift: PrecisionMath.formatFromUnits(engineVsDbDrift, d),
        rawLedgerAvailable: s.avail.toString(),
        rawLedgerLocked: s.locked.toString(),
        rawLedgerTotal: total.toString(),
        rawOrderBookLocked: s.orderBook.toString(),
        rawSpotUserLocked: s.spotUser.toString(),
        rawBotLocked: s.bot.toString(),
        rawFuturesLocked: s.futures.toString(),
        rawWithdrawalLocked: s.withdrawal.toString(),
        rawExpectedReservedTotal: s.expected.toString(),
        rawActiveReservationRecordTotal: s.resTotal.toString(),
        rawDbOrdersLocked: s.dbOrders.toString(),
        rawEngineLocked: s.expected.toString(),
        rawDrift: driftVsExpected.toString(),
        rawDriftVsOrderBook: driftVsOrderBook.toString(),
        rawDriftVsExpected: driftVsExpected.toString(),
        rawEngineVsDbDrift: engineVsDbDrift.toString(),
      };
    });
  }

  private static checkGlobalJournalIntegrity(discrepancies: DiscrepancyItem[]) {
    const byJournal = new Map<string, { debit: bigint; credit: bigint }>();
    for (const e of db.ledgerEntries) {
      const cur = byJournal.get(e.journalId) || { debit: 0n, credit: 0n };
      const amt = BigInt(e.amount || '0');
      if (e.entryType === 'DEBIT') cur.debit += amt;
      else cur.credit += amt;
      byJournal.set(e.journalId, cur);
    }
    for (const [jId, sums] of byJournal.entries()) {
      if (sums.debit !== sums.credit && sums.debit > 0n && sums.credit > 0n) {
        const diff = sums.debit > sums.credit ? sums.debit - sums.credit : sums.credit - sums.debit;
        discrepancies.push({
          id: `journal-imbalance-${jId}`,
          userId: 'SYSTEM',
          currency: 'MULTI',
          category: 'LEDGER_JOURNAL_MISMATCH',
          safety: 'MANUAL_APPROVAL_REQUIRED',
          amountUnits: diff.toString(),
          humanAmount: diff.toString(),
          referenceId: jId,
          reason: `Journal ${jId} violates double-entry balance: debit=${sums.debit}, credit=${sums.credit}.`,
          proposedAction: 'Manual forensic accounting audit required.',
        });
      }
    }
  }

  private static simulateDryRunCurrencies(
    baseCurrencies: CurrencyReconciliationBreakdown[],
    provablySafeItems: DiscrepancyItem[]
  ): CurrencyReconciliationBreakdown[] {
    const adjAvail = new Map<string, bigint>();
    const adjLocked = new Map<string, bigint>();
    const adjBook = new Map<string, bigint>();

    for (const item of provablySafeItems) {
      const amt = BigInt(item.amountUnits || '0');
      if (amt <= 0n) continue;
      if (item.category === 'UNRELEASED_CANCELLED_ORDER') {
        adjAvail.set(item.currency, (adjAvail.get(item.currency) || 0n) + amt);
        adjLocked.set(item.currency, (adjLocked.get(item.currency) || 0n) - amt);
      } else if (item.category === 'MISSING_ENGINE_ORDER') {
        adjBook.set(item.currency, (adjBook.get(item.currency) || 0n) + amt);
      } else if (item.category === 'ORPHANED_ENGINE_ORDER') {
        adjBook.set(item.currency, (adjBook.get(item.currency) || 0n) - amt);
      }
    }

    return baseCurrencies.map(c => {
      const avail = BigInt(c.rawLedgerAvailable) + (adjAvail.get(c.currency) || 0n);
      const locked = BigInt(c.rawLedgerLocked) + (adjLocked.get(c.currency) || 0n);
      const orderBook = BigInt(c.rawOrderBookLocked) + (adjBook.get(c.currency) || 0n);
      const futures = BigInt(c.rawFuturesLocked);
      const withdrawal = BigInt(c.rawWithdrawalLocked);
      const expected = orderBook + futures + withdrawal;
      const driftVsExpected = locked - expected;
      const driftVsOrderBook = locked - orderBook;
      const engineVsDbDrift = BigInt(c.rawDbOrdersLocked) - orderBook;
      const total = avail + locked;
      const d = c.decimals;

      const status: ReconciliationStatus =
        locked < 0n || avail < 0n || driftVsExpected < 0n
          ? 'CRITICAL_UNDERLOCK'
          : driftVsExpected !== 0n || engineVsDbDrift !== 0n
          ? 'DRIFT_DETECTED'
          : driftVsOrderBook !== 0n && (futures > 0n || withdrawal > 0n)
          ? 'EXPLAINED_RESERVED'
          : 'SYNCHRONIZED';

      return {
        ...c,
        status,
        isSynced: status === 'SYNCHRONIZED' || status === 'EXPLAINED_RESERVED',
        ledgerAvailable: PrecisionMath.formatFromUnits(avail, d),
        ledgerLocked: PrecisionMath.formatFromUnits(locked, d),
        ledgerTotal: PrecisionMath.formatFromUnits(total, d),
        orderBookLocked: PrecisionMath.formatFromUnits(orderBook, d),
        expectedReservedTotal: PrecisionMath.formatFromUnits(expected, d),
        engineLocked: PrecisionMath.formatFromUnits(expected, d),
        drift: PrecisionMath.formatFromUnits(driftVsExpected, d),
        driftVsOrderBook: PrecisionMath.formatFromUnits(driftVsOrderBook, d),
        driftVsExpected: PrecisionMath.formatFromUnits(driftVsExpected, d),
        engineVsDbDrift: PrecisionMath.formatFromUnits(engineVsDbDrift, d),
        rawLedgerAvailable: avail.toString(),
        rawLedgerLocked: locked.toString(),
        rawLedgerTotal: total.toString(),
        rawOrderBookLocked: orderBook.toString(),
        rawExpectedReservedTotal: expected.toString(),
        rawEngineLocked: expected.toString(),
        rawDrift: driftVsExpected.toString(),
        rawDriftVsOrderBook: driftVsOrderBook.toString(),
        rawDriftVsExpected: driftVsExpected.toString(),
        rawEngineVsDbDrift: engineVsDbDrift.toString(),
      };
    });
  }

  private static applyProvablySafeRepair(item: DiscrepancyItem): boolean {
    if (item.safety !== 'PROVABLY_SAFE') return false;

    if (item.category === 'MISSING_ENGINE_ORDER' && item.referenceId) {
      const order = db.orders.get(item.referenceId);
      if (!order || (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED')) return false;
      const book = matchingEngine.getOrderBook(order.pairId);
      if (!book.hasOrder(order.id)) {
        book.insertOrderIntoBook(order);
      }
      db.openOrderIds.add(order.id);
      return true;
    }

    if (item.category === 'ORPHANED_ENGINE_ORDER' && item.referenceId) {
      const order = db.orders.get(item.referenceId);
      let evicted = false;
      if (order) {
        const book = matchingEngine.getOrderBook(order.pairId);
        evicted = book.evictOrphanOrderNode(order.id);
      } else {
        for (const pair of db.tradingPairs.values()) {
          const book = matchingEngine.getOrderBook(pair.id);
          if (book.evictOrphanOrderNode(item.referenceId)) evicted = true;
        }
      }
      db.openOrderIds.delete(item.referenceId);
      return evicted || !order;
    }

    if (item.category === 'UNRELEASED_CANCELLED_ORDER' && item.referenceId) {
      const order = db.orders.get(item.referenceId);
      if (!order || (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED')) return false;
      const book = matchingEngine.getOrderBook(order.pairId);
      book.evictOrphanOrderNode(order.id);
      db.openOrderIds.delete(order.id);

      const lockAmt = BigInt(order.lockedAmount || '0');
      const res = db.getReservationByOrderId(order.id);
      const resRem = res ? BigInt(res.remainingAmount || '0') : 0n;
      const toRelease = lockAmt > resRem ? lockAmt : resRem;

      if (toRelease > 0n && order.status !== 'FILLED') {
        const acc = db.getAccount(order.userId, item.currency);
        const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
        if (accLocked < toRelease) return false;
        LedgerService.releaseReservation({
          sourceType: isBotOrderSafe(order),
          referenceId: order.id,
          amountUnits: toRelease,
          releaseToAvailable: true,
          fallbackUserId: order.userId,
          fallbackCurrency: item.currency,
        });
        order.lockedAmount = '0';
        order.updatedAt = Date.now();
        db.orders.set(order.id, order);
        return true;
      }
      return true;
    }

    if (item.category === 'DUPLICATE_RESERVATION' && item.referenceId && item.sourceType) {
      const dupes = Array.from(db.balanceReservations.values()).filter(
        r =>
          r.userId === item.userId &&
          r.sourceType === item.sourceType &&
          r.referenceId === item.referenceId &&
          (r.status === 'ACTIVE' || r.status === 'PARTIALLY_RELEASED')
      );
      if (dupes.length <= 1) return false;
      for (const extra of dupes.slice(1)) {
        extra.remainingAmount = '0';
        extra.status = 'RELEASED';
        extra.updatedAt = Date.now();
        db.balanceReservations.set(extra.id, extra);
      }
      return true;
    }

    if (item.category === 'RECOVERY_MISMATCH' && item.referenceId && item.sourceType) {
      const existing =
        item.sourceType === 'SPOT_ORDER' || item.sourceType === 'BOT_ORDER'
          ? db.getReservationByOrderId(item.referenceId)
          : db.getReservationByReference(item.sourceType, item.referenceId);

      // Case A: Stale reservation pointing to closed/missing source -> release reservation metadata cleanly (plus locked if covered)
      if (item.id.startsWith('res-missing-src-') || item.id.startsWith('res-closed-')) {
        if (!existing) return false;
        const rem = BigInt(existing.remainingAmount || '0');
        const acc = db.getAccount(item.userId, item.currency);
        const accLocked = acc ? BigInt(acc.balanceLocked || '0') : 0n;
        if (rem > 0n && accLocked < rem) return false;
        LedgerService.releaseReservation({
          sourceType: existing.sourceType,
          referenceId: existing.referenceId,
          amountUnits: rem,
          releaseToAvailable: true,
          fallbackUserId: existing.userId,
          fallbackCurrency: existing.currency,
        });
        return true;
      }

      // Case B: Missing or out-of-sync BalanceReservation for a valid active obligation
      const acc = db.createOrGetAccount(item.userId, item.currency);
      const targetAmt =
        item.sourceType === 'SPOT_ORDER' || item.sourceType === 'BOT_ORDER'
          ? BigInt(db.orders.get(item.referenceId)?.lockedAmount || '0')
          : item.sourceType === 'FUTURES_POSITION'
          ? BigInt(db.futuresPositions.get(item.referenceId)?.marginLockedUnits || '0')
          : item.sourceType === 'FUTURES_ORDER'
          ? BigInt(db.futuresOrders.get(item.referenceId)?.marginRequiredUnits || '0') +
            BigInt(db.futuresOrders.get(item.referenceId)?.feeReservedUnits || '0')
          : BigInt(
              db.fiatTransactions.get(item.referenceId)?.amount ||
                db.cryptoTransactions.get(item.referenceId)?.amount ||
                '0'
            );

      if (BigInt(acc.balanceLocked || '0') < targetAmt || targetAmt <= 0n) return false;
      const now = Date.now();
      if (!existing) {
        const res: BalanceReservation = {
          id: crypto.randomUUID(),
          userId: item.userId,
          accountId: acc.id,
          currency: item.currency,
          sourceType: item.sourceType,
          referenceId: item.referenceId,
          initialAmount: targetAmt.toString(),
          remainingAmount: targetAmt.toString(),
          consumedAmount: '0',
          releasedAmount: '0',
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        };
        db.balanceReservations.set(res.id, res);
      } else {
        existing.remainingAmount = targetAmt.toString();
        existing.status = 'ACTIVE';
        existing.updatedAt = now;
        db.balanceReservations.set(existing.id, existing);
      }
      return true;
    }

    if (item.category === 'BOT_ALLOCATION_MISMATCH' && item.referenceId) {
      const bot = db.botInstances.get(item.referenceId);
      if (!bot) return false;
      const isOpen = (id: string) => {
        const o = db.orders.get(id);
        return Boolean(o && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED'));
      };
      bot.deployedOrderIds = (bot.deployedOrderIds || []).filter(isOpen);
      if (bot.depthLiquidityConfig?.activeOrderIds) {
        bot.depthLiquidityConfig.activeOrderIds = bot.depthLiquidityConfig.activeOrderIds.filter(isOpen);
      }
      if (bot.movementDepthConfig?.activeOrderIds) {
        bot.movementDepthConfig.activeOrderIds = bot.movementDepthConfig.activeOrderIds.filter(isOpen);
      }
      if (bot.quantHftConfig?.activeOrderIds) {
        bot.quantHftConfig.activeOrderIds = bot.quantHftConfig.activeOrderIds.filter(isOpen);
      }
      if (bot.smartHftConfig?.activeOrderIds) {
        bot.smartHftConfig.activeOrderIds = bot.smartHftConfig.activeOrderIds.filter(isOpen);
      }
      if (bot.advancedMMConfig?.activeOrderIds) {
        bot.advancedMMConfig.activeOrderIds = bot.advancedMMConfig.activeOrderIds.filter(isOpen);
      }
      bot.updatedAt = Date.now();
      db.botInstances.set(bot.id, bot);
      return true;
    }

    return false;
  }

  public static runReconciliation(opts: RunReconciliationOptions): ReconciliationReport {
    const mode = opts.mode;

    // Fail-closed authorization & confirmation checks BEFORE reading/mutating on AUTHORIZED_REPAIR
    if (mode === 'AUTHORIZED_REPAIR') {
      const upperRole = String(opts.requesterRole || '').toUpperCase();
      if (upperRole !== 'ADMIN' && upperRole !== 'SUPERADMIN') {
        const err: any = new Error('AUTHORIZED_REPAIR requires ADMIN or SUPERADMIN privileges.');
        err.statusCode = 403;
        throw err;
      }
      if (opts.confirmRepair !== true) {
        const err: any = new Error('AUTHORIZED_REPAIR requires explicit confirmRepair=true confirmation.');
        err.statusCode = 400;
        throw err;
      }
      if (!opts.reason || !String(opts.reason).trim()) {
        const err: any = new Error('AUTHORIZED_REPAIR requires a non-empty audit reason.');
        err.statusCode = 400;
        throw err;
      }
    }

    const userIds = this.collectScopedUsers(opts.targetUserId);
    const scope: 'USER' | 'GLOBAL' = opts.targetUserId ? 'USER' : 'GLOBAL';

    const accountReports = userIds.map(id => this.auditSingleAccount(id));
    const currencies = this.aggregateCurrencies(accountReports);
    const discrepancies: DiscrepancyItem[] = [];
    for (const acc of accountReports) {
      discrepancies.push(...acc.discrepancies);
    }
    if (!opts.targetUserId) {
      this.checkGlobalJournalIntegrity(discrepancies);
    }

    const liveBookGlobal = matchingEngine.getLiveBookLockedSummary(opts.targetUserId);
    let openDbOrdersCount = 0;
    for (const id of db.openOrderIds) {
      const o = db.orders.get(id);
      if (o && (!opts.targetUserId || o.userId === opts.targetUserId)) openDbOrdersCount++;
    }
    let activeResCount = 0;
    for (const r of db.balanceReservations.values()) {
      if (
        (r.status === 'ACTIVE' || r.status === 'PARTIALLY_RELEASED') &&
        (!opts.targetUserId || r.userId === opts.targetUserId)
      ) {
        activeResCount++;
      }
    }
    let openFutOrd = 0;
    for (const fo of db.futuresOrders.values()) {
      if (fo.status === 'OPEN' && (!opts.targetUserId || fo.userId === opts.targetUserId)) openFutOrd++;
    }
    let openFutPos = 0;
    for (const fp of db.futuresPositions.values()) {
      if (fp.status === 'OPEN' && (!opts.targetUserId || fp.userId === opts.targetUserId)) openFutPos++;
    }
    let pendingWd = 0;
    for (const ftx of db.fiatTransactions.values()) {
      if (ftx.type === 'WITHDRAW' && ftx.status === 'PENDING' && (!opts.targetUserId || ftx.userId === opts.targetUserId)) {
        pendingWd++;
      }
    }
    for (const ctx of db.cryptoTransactions.values()) {
      if (ctx.type === 'WITHDRAW' && ctx.status === 'PENDING' && (!opts.targetUserId || ctx.userId === opts.targetUserId)) {
        pendingWd++;
      }
    }

    const provablySafeItems = discrepancies.filter(d => d.safety === 'PROVABLY_SAFE');
    const manualItems = discrepancies.filter(d => d.safety === 'MANUAL_APPROVAL_REQUIRED');

    const totalDriftCount = currencies.filter(c => !c.isSynced).length;
    const overallStatus: ReconciliationStatus = currencies.some(c => c.status === 'CRITICAL_UNDERLOCK')
      ? 'CRITICAL_UNDERLOCK'
      : totalDriftCount > 0 || discrepancies.length > 0
      ? 'DRIFT_DETECTED'
      : currencies.some(c => c.status === 'EXPLAINED_RESERVED')
      ? 'EXPLAINED_RESERVED'
      : 'SYNCHRONIZED';

    const report: ReconciliationReport = {
      timestamp: Date.now(),
      mode,
      scope,
      targetUserId: opts.targetUserId,
      status: overallStatus,
      totalDriftCount,
      totals: {
        accountsAudited: accountReports.length,
        openEngineOrders: liveBookGlobal.orderCount,
        openDbOrders: openDbOrdersCount,
        activeReservations: activeResCount,
        openFuturesOrders: openFutOrd,
        openFuturesPositions: openFutPos,
        pendingWithdrawals: pendingWd,
        discrepanciesTotal: discrepancies.length,
        provablySafeCount: provablySafeItems.length,
        manualApprovalCount: manualItems.length,
      },
      currencies,
      accounts: accountReports,
      discrepancies,
    };

    if (mode === 'DRY_RUN') {
      const projectedCurrencies = this.simulateDryRunCurrencies(currencies, provablySafeItems);
      const postDrift = projectedCurrencies.filter(c => !c.isSynced).length;
      const postStatus: ReconciliationStatus = projectedCurrencies.some(c => c.status === 'CRITICAL_UNDERLOCK')
        ? 'CRITICAL_UNDERLOCK'
        : postDrift > 0 || manualItems.length > 0
        ? 'DRIFT_DETECTED'
        : projectedCurrencies.some(c => c.status === 'EXPLAINED_RESERVED')
        ? 'EXPLAINED_RESERVED'
        : 'SYNCHRONIZED';

      report.repairSummary = {
        executed: false,
        dryRun: true,
        actorId: opts.requesterId,
        reason: opts.reason,
        appliedCount: provablySafeItems.length,
        skippedManualCount: manualItems.length,
        appliedItems: provablySafeItems.map(i => ({ ...i, applied: false })),
        skippedManualItems: manualItems.map(i => ({ ...i, applied: false })),
        projectedCurrencies,
        postRepairStatus: postStatus,
      };
      return report;
    }

    if (mode === 'AUTHORIZED_REPAIR') {
      const preSnapId = crypto.randomUUID();
      db.auditLogs.push({
        id: preSnapId,
        actorId: opts.requesterId,
        action: 'AUTHORIZED_REPAIR_PRE_SNAPSHOT',
        resource: opts.targetUserId ? `user:${opts.targetUserId}` : 'exchange:global',
        details: JSON.stringify({
          reason: opts.reason,
          statusBefore: overallStatus,
          currenciesBefore: currencies.map(c => ({
            currency: c.currency,
            avail: c.rawLedgerAvailable,
            locked: c.rawLedgerLocked,
            expected: c.rawExpectedReservedTotal,
            drift: c.rawDriftVsExpected,
          })),
        }),
        createdAt: Date.now(),
      });

      const appliedItems: DiscrepancyItem[] = [];
      for (const item of provablySafeItems) {
        if (this.applyProvablySafeRepair(item)) {
          appliedItems.push({ ...item, applied: true });
        }
      }

      const postSnapId = crypto.randomUUID();
      const postAccountReports = userIds.map(id => this.auditSingleAccount(id));
      const postCurrencies = this.aggregateCurrencies(postAccountReports);
      const postDriftCount = postCurrencies.filter(c => !c.isSynced).length;
      const postStatus: ReconciliationStatus = postCurrencies.some(c => c.status === 'CRITICAL_UNDERLOCK')
        ? 'CRITICAL_UNDERLOCK'
        : postDriftCount > 0 || manualItems.length > 0
        ? 'DRIFT_DETECTED'
        : postCurrencies.some(c => c.status === 'EXPLAINED_RESERVED')
        ? 'EXPLAINED_RESERVED'
        : 'SYNCHRONIZED';

      db.auditLogs.push({
        id: postSnapId,
        actorId: opts.requesterId,
        action: 'AUTHORIZED_REPAIR_EXECUTED',
        resource: opts.targetUserId ? `user:${opts.targetUserId}` : 'exchange:global',
        details: `Reason="${opts.reason}" | Applied=${appliedItems.length} PROVABLY_SAFE fixes | Skipped=${manualItems.length} MANUAL_APPROVAL_REQUIRED | PostStatus=${postStatus}`,
        createdAt: Date.now(),
      });

      if (appliedItems.length > 0) {
        db.scheduleSave();
      }

      report.repairSummary = {
        executed: true,
        dryRun: false,
        actorId: opts.requesterId,
        reason: opts.reason,
        preRepairAuditLogId: preSnapId,
        postRepairAuditLogId: postSnapId,
        appliedCount: appliedItems.length,
        skippedManualCount: manualItems.length,
        appliedItems,
        skippedManualItems: manualItems.map(i => ({ ...i, applied: false })),
        projectedCurrencies: postCurrencies,
        postRepairStatus: postStatus,
      };
      report.currencies = postCurrencies;
      report.accounts = postAccountReports;
      report.totalDriftCount = postDriftCount;
      report.status = postStatus;
    }

    return report;
  }
}

function isBotOrderSafe(order: { id?: string; clientOrderId?: string }): ReservationSourceType {
  return db.isBotManagedOrder(order) ? 'BOT_ORDER' : 'SPOT_ORDER';
}
