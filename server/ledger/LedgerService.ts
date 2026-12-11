/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * LedgerService.ts
 * Double-Entry Immutable Atomic Ledger Service for DIMONEX.
 * 
 * INVARIANTS ENFORCED:
 * 1. For every journal: Sum(Debits) === Sum(Credits)
 * 2. User balance invariants: BalanceAvailable >= 0, BalanceLocked >= 0
 * 3. Total Balance = BalanceAvailable + BalanceLocked
 * 4. Idempotency: Duplicate idempotency keys return existing transaction
 * 5. Append-only ledger entries: Records cannot be updated or deleted
 */

import crypto from 'crypto';
import { db, SYSTEM_FEE_ID, SYSTEM_HOT_WALLET_ID } from '../db/database.js';
import { postgresStore } from '../db/postgresStore.js';
import {
  JournalTransaction,
  LedgerEntry,
  LedgerAccount,
  JournalTxType,
  BalanceReservation,
  ReservationSourceType,
  Order,
} from '../db/types.js';

export interface EntryDraft {
  accountId: string;
  entryType: 'DEBIT' | 'CREDIT';
  amount: bigint; // BigInt raw units
}

export interface JournalRequest {
  idempotencyKey: string;
  txType: JournalTxType;
  referenceId: string;
  description: string;
  entries: EntryDraft[];
}

export class LedgerService {
  /**
   * Execute a double-entry atomic journal transaction.
   * Atomic rollback occurs if any account balance becomes negative or if Debits != Credits.
   */
  static executeJournal(req: JournalRequest): { journal: JournalTransaction; entries: LedgerEntry[] } {
    // 1. Idempotency Check
    const existingJournalId = db.journalIdempotencyIndex.get(req.idempotencyKey);
    if (existingJournalId) {
      const existingJournal = db.journalTransactions.get(existingJournalId)!;
      const existingEntries = db.ledgerEntries.filter(e => e.journalId === existingJournalId);
      return { journal: existingJournal, entries: existingEntries };
    }

    // 2. Validate Double-Entry Invariant: Sum(Debit) === Sum(Credit)
    let totalDebit = 0n;
    let totalCredit = 0n;

    for (const draft of req.entries) {
      if (draft.amount <= 0n) {
        throw new Error(`Ledger entry amount must be strictly positive: got ${draft.amount}`);
      }
      if (draft.entryType === 'DEBIT') {
        totalDebit += draft.amount;
      } else if (draft.entryType === 'CREDIT') {
        totalCredit += draft.amount;
      }
    }

    if (totalDebit !== totalCredit) {
      throw new Error(
        `Double-entry balance violation: Total Debit (${totalDebit}) does not equal Total Credit (${totalCredit})`
      );
    }

    // 3. Snapshot accounts before applying mutations for atomic rollback
    const affectedAccounts: Map<string, LedgerAccount> = new Map();
    const mutatedAccounts: Map<string, LedgerAccount> = new Map();

    for (const draft of req.entries) {
      const account = db.ledgerAccounts.get(draft.accountId);
      if (!account) {
        throw new Error(`Ledger account not found: ${draft.accountId}`);
      }
      if (!affectedAccounts.has(account.id)) {
        affectedAccounts.set(account.id, { ...account });
        mutatedAccounts.set(account.id, { ...account });
      }
    }

    // 4. Apply mutations to clones & check negative balance invariants
    const createdEntries: LedgerEntry[] = [];
    const journalId = crypto.randomUUID();
    const now = Date.now();

    for (const draft of req.entries) {
      const acc = mutatedAccounts.get(draft.accountId)!;
      let avail = BigInt(acc.balanceAvailable);

      if (draft.entryType === 'CREDIT') {
        avail += draft.amount;
      } else {
        // DEBIT
        if (avail < draft.amount) {
          // Allow system hot wallet to balance deposits/withdraws as external source
          if (acc.userId !== SYSTEM_HOT_WALLET_ID && acc.userId !== 'sys-treasury-0000-0000-000000000000') {
            throw new Error(
              `Insufficient available balance in account ${acc.id} (${acc.currency}): available ${avail}, required ${draft.amount}`
            );
          }
        }
        avail -= draft.amount;
      }

      acc.balanceAvailable = avail.toString();
      acc.version += 1;
      acc.updatedAt = now;

      createdEntries.push({
        id: crypto.randomUUID(),
        journalId,
        accountId: acc.id,
        entryType: draft.entryType,
        amount: draft.amount.toString(),
        balanceAfter: (avail + BigInt(acc.balanceLocked)).toString(),
        createdAt: now
      });
    }

    // 5. Commit mutations to Database store
    for (const [accId, updatedAcc] of mutatedAccounts.entries()) {
      db.ledgerAccounts.set(accId, updatedAcc);
    }

    const journal: JournalTransaction = {
      id: journalId,
      idempotencyKey: req.idempotencyKey,
      txType: req.txType,
      referenceId: req.referenceId,
      description: req.description,
      createdAt: now
    };

    db.journalTransactions.set(journal.id, journal);
    db.journalIdempotencyIndex.set(req.idempotencyKey, journal.id);
    postgresStore.enqueueJournalTransaction(journal);
    db.ledgerEntries.push(...createdEntries);
    for (const entry of createdEntries) {
      postgresStore.enqueueLedgerEntry(entry);
    }
    db.scheduleSave();

    return { journal, entries: createdEntries };
  }

  /**
   * Deposit asset into user's account with atomic double-entry.
   * Debits external hot wallet / VA clearing account and Credits user's available account.
   */
  static deposit(
    userId: string,
    currency: string,
    amountUnits: bigint,
    referenceId: string,
    idempotencyKey: string
  ): void {
    const userAcc = db.createOrGetAccount(userId, currency);
    const hotWalletAcc = db.createOrGetAccount(SYSTEM_HOT_WALLET_ID, currency);

    this.executeJournal({
      idempotencyKey,
      txType: 'DEPOSIT',
      referenceId,
      description: `Deposit ${amountUnits} ${currency} for user ${userId}`,
      entries: [
        {
          accountId: hotWalletAcc.id,
          entryType: 'DEBIT',
          amount: amountUnits
        },
        {
          accountId: userAcc.id,
          entryType: 'CREDIT',
          amount: amountUnits
        }
      ]
    });
  }

  /**
   * Lock balance for placing a new order or withdrawal.
   * Moves amount from BalanceAvailable to BalanceLocked and enqueues PG persistence.
   */
  static lockBalance(userId: string, currency: string, amountUnits: bigint): void {
    if (amountUnits <= 0n) {
      throw new Error(`Lock amount must be strictly positive: got ${amountUnits}`);
    }
    const userAcc = db.createOrGetAccount(userId, currency);
    const avail = BigInt(userAcc.balanceAvailable);
    const locked = BigInt(userAcc.balanceLocked);

    if (avail < amountUnits) {
      throw new Error(`Insufficient available balance to lock: need ${amountUnits}, have ${avail} ${currency}`);
    }

    userAcc.balanceAvailable = (avail - amountUnits).toString();
    userAcc.balanceLocked = (locked + amountUnits).toString();
    userAcc.version += 1;
    userAcc.updatedAt = Date.now();
    db.ledgerAccounts.set(userAcc.id, userAcc);
    db.scheduleSave();
  }

  /**
   * Unlock balance when cancelling an order or after remaining IOC.
   * Moves amount from BalanceLocked back to BalanceAvailable and enqueues PG persistence.
   */
  static unlockBalance(userId: string, currency: string, amountUnits: bigint): void {
    if (amountUnits <= 0n) return;
    const userAcc = db.createOrGetAccount(userId, currency);
    const avail = BigInt(userAcc.balanceAvailable);
    const locked = BigInt(userAcc.balanceLocked);

    if (locked < amountUnits) {
      throw new Error(`Cannot unlock more than currently locked: locked ${locked}, requesting ${amountUnits}`);
    }

    userAcc.balanceAvailable = (avail + amountUnits).toString();
    userAcc.balanceLocked = (locked - amountUnits).toString();
    userAcc.version += 1;
    userAcc.updatedAt = Date.now();
    db.ledgerAccounts.set(userAcc.id, userAcc);
    db.scheduleSave();
  }

  static unlockBalanceUpToLocked(userId: string, currency: string, amountUnits: bigint): bigint {
    if (amountUnits <= 0n) return 0n;
    const userAcc = db.createOrGetAccount(userId, currency);
    const locked = BigInt(userAcc.balanceLocked);
    if (amountUnits > locked) {
      db.auditLogs.push({
        id: crypto.randomUUID(),
        actorId: userId,
        action: 'LEDGER_UNDERLOCK_WARNING',
        resource: `account:${userAcc.id}`,
        details: `Requested unlock ${amountUnits} ${currency} exceeds balanceLocked ${locked}; unlocked capped at ${locked}.`,
        createdAt: Date.now(),
      });
    }
    const toUnlock = amountUnits > locked ? locked : amountUnits;
    if (toUnlock > 0n) {
      this.unlockBalance(userId, currency, toUnlock);
    }
    return toUnlock;
  }

  /**
   * Authoritative Balance Reservation creation (Spot Order, Bot Order, Futures, Withdrawal).
   * Atomically moves funds Available -> Locked and persists provenance in BalanceReservation.
   */
  static reserveBalance(params: {
    userId: string;
    currency: string;
    amountUnits: bigint;
    sourceType: ReservationSourceType;
    referenceId: string;
    pairId?: string;
    botId?: string;
  }): BalanceReservation {
    const { userId, currency, amountUnits, sourceType, referenceId, pairId, botId } = params;
    if (amountUnits <= 0n) {
      throw new Error(`Reservation amount must be strictly positive: got ${amountUnits}`);
    }
    const existing = db.getReservationByReference(sourceType, referenceId);
    if (existing) {
      if (existing.status === 'ACTIVE' || existing.status === 'PARTIALLY_RELEASED') {
        return existing;
      }
      throw new Error(`Reservation reference already finalized (${sourceType}:${referenceId})`);
    }

    this.lockBalance(userId, currency, amountUnits);
    const acc = db.createOrGetAccount(userId, currency);
    const now = Date.now();
    const reservation: BalanceReservation = {
      id: crypto.randomUUID(),
      userId,
      accountId: acc.id,
      currency,
      sourceType,
      referenceId,
      botId,
      pairId,
      initialAmount: amountUnits.toString(),
      remainingAmount: amountUnits.toString(),
      consumedAmount: '0',
      releasedAmount: '0',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };
    db.balanceReservations.set(reservation.id, reservation);
    db.scheduleSave();
    return reservation;
  }

  /**
   * Synchronizes an order's BalanceReservation with order.lockedAmount after partial/full fills.
   */
  static syncReservationWithOrderLock(order: Order, sourceType?: ReservationSourceType): BalanceReservation | null {
    const res =
      (sourceType ? db.getReservationByReference(sourceType, order.id) : undefined) ||
      db.getReservationByOrderId(order.id);
    if (!res) return null;

    const prevRem = BigInt(res.remainingAmount || '0');
    const nextRem = BigInt(order.lockedAmount || '0');
    if (nextRem < 0n) return res;

    if (prevRem > nextRem) {
      const consumedDelta = prevRem - nextRem;
      res.consumedAmount = (BigInt(res.consumedAmount || '0') + consumedDelta).toString();
    }
    res.remainingAmount = nextRem.toString();
    if (nextRem === 0n) {
      res.status = BigInt(res.consumedAmount || '0') > 0n ? 'CONSUMED' : 'RELEASED';
    } else if (BigInt(res.releasedAmount || '0') > 0n) {
      res.status = 'PARTIALLY_RELEASED';
    } else {
      res.status = 'ACTIVE';
    }
    res.updatedAt = Date.now();
    db.balanceReservations.set(res.id, res);
    return res;
  }

  /**
   * Consumes part or all of a BalanceReservation (without touching balanceLocked directly).
   */
  static consumeReservation(
    sourceType: ReservationSourceType,
    referenceId: string,
    amountUnits?: bigint
  ): BalanceReservation | null {
    const res = db.getReservationByReference(sourceType, referenceId);
    if (!res) return null;

    const rem = BigInt(res.remainingAmount || '0');
    const toConsume = amountUnits !== undefined ? (amountUnits <= rem ? amountUnits : rem) : rem;
    if (toConsume > 0n) {
      res.remainingAmount = (rem - toConsume).toString();
      res.consumedAmount = (BigInt(res.consumedAmount || '0') + toConsume).toString();
    }
    const newRem = BigInt(res.remainingAmount || '0');
    if (newRem === 0n) {
      res.status = BigInt(res.consumedAmount || '0') > 0n ? 'CONSUMED' : 'RELEASED';
    } else if (BigInt(res.releasedAmount || '0') > 0n) {
      res.status = 'PARTIALLY_RELEASED';
    } else {
      res.status = 'ACTIVE';
    }
    res.updatedAt = Date.now();
    db.balanceReservations.set(res.id, res);
    return res;
  }

  /**
   * Moves locked margin ownership from a filled Futures Order reservation into a Futures Position reservation.
   */
  static reassignFuturesOrderReservationToPosition(params: {
    orderId: string;
    positionId: string;
    userId: string;
    currency: string;
    pairId: string;
    marginUnits: bigint;
  }): BalanceReservation {
    this.consumeReservation('FUTURES_ORDER', params.orderId, params.marginUnits);
    const now = Date.now();
    const existingPosRes = db.getReservationByReference('FUTURES_POSITION', params.positionId);
    if (existingPosRes) {
      existingPosRes.initialAmount = (BigInt(existingPosRes.initialAmount || '0') + params.marginUnits).toString();
      existingPosRes.remainingAmount = (BigInt(existingPosRes.remainingAmount || '0') + params.marginUnits).toString();
      existingPosRes.status = 'ACTIVE';
      existingPosRes.updatedAt = now;
      db.balanceReservations.set(existingPosRes.id, existingPosRes);
      return existingPosRes;
    }

    const acc = db.createOrGetAccount(params.userId, params.currency);
    const posRes: BalanceReservation = {
      id: crypto.randomUUID(),
      userId: params.userId,
      accountId: acc.id,
      currency: params.currency,
      sourceType: 'FUTURES_POSITION',
      referenceId: params.positionId,
      pairId: params.pairId,
      initialAmount: params.marginUnits.toString(),
      remainingAmount: params.marginUnits.toString(),
      consumedAmount: '0',
      releasedAmount: '0',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };
    db.balanceReservations.set(posRes.id, posRes);
    return posRes;
  }

  /**
   * Idempotently releases remaining (or partial) reservation back from balanceLocked to balanceAvailable.
   */
  static releaseReservation(params: {
    sourceType?: ReservationSourceType;
    referenceId: string;
    amountUnits?: bigint;
    releaseToAvailable?: boolean;
    fallbackUserId?: string;
    fallbackCurrency?: string;
  }): bigint {
    const { sourceType, referenceId, amountUnits, releaseToAvailable = true, fallbackUserId, fallbackCurrency } = params;
    let res: BalanceReservation | undefined;
    if (sourceType) {
      res = db.getReservationByReference(sourceType, referenceId);
    } else {
      res =
        db.getReservationByOrderId(referenceId) ||
        db.getReservationByReference('FUTURES_ORDER', referenceId) ||
        db.getReservationByReference('FUTURES_POSITION', referenceId) ||
        db.getReservationByReference('WITHDRAWAL', referenceId);
    }

    if (!res) {
      if (releaseToAvailable && fallbackUserId && fallbackCurrency && amountUnits && amountUnits > 0n) {
        return this.unlockBalanceUpToLocked(fallbackUserId, fallbackCurrency, amountUnits);
      }
      return 0n;
    }

    const rem = BigInt(res.remainingAmount || '0');
    const toRelease = amountUnits !== undefined ? (amountUnits <= rem ? amountUnits : rem) : rem;
    if (toRelease <= 0n && rem === 0n) {
      return 0n;
    }

    let unlocked = 0n;
    if (releaseToAvailable && toRelease > 0n) {
      unlocked = this.unlockBalanceUpToLocked(res.userId, res.currency, toRelease);
    } else {
      unlocked = toRelease;
    }

    const newRem = rem - toRelease;
    res.remainingAmount = newRem.toString();
    res.releasedAmount = (BigInt(res.releasedAmount || '0') + toRelease).toString();
    if (newRem === 0n) {
      res.status = BigInt(res.consumedAmount || '0') > 0n ? 'CONSUMED' : 'RELEASED';
    } else {
      res.status = 'PARTIALLY_RELEASED';
    }
    res.updatedAt = Date.now();
    db.balanceReservations.set(res.id, res);
    return unlocked;
  }

  /**
   * Settle a completed withdrawal by consuming locked funds and crediting external hot wallet clearing.
   */
  static settleLockedWithdrawal(params: {
    userId: string;
    currency: string;
    amountUnits: bigint;
    referenceId: string;
    idempotencyKey: string;
    description?: string;
  }): void {
    const { userId, currency, amountUnits, referenceId, idempotencyKey, description } = params;
    if (amountUnits <= 0n) throw new Error('Withdrawal amount must be positive');
    if (db.journalIdempotencyIndex.has(idempotencyKey)) return;

    const userAcc = db.createOrGetAccount(userId, currency);
    const hotWalletAcc = db.createOrGetAccount(SYSTEM_HOT_WALLET_ID, currency);
    const locked = BigInt(userAcc.balanceLocked);
    if (locked < amountUnits) {
      throw new Error(`Insufficient locked balance for withdrawal settlement: locked ${locked}, required ${amountUnits} ${currency}`);
    }

    const now = Date.now();
    userAcc.balanceLocked = (locked - amountUnits).toString();
    userAcc.version += 1;
    userAcc.updatedAt = now;

    hotWalletAcc.balanceAvailable = (BigInt(hotWalletAcc.balanceAvailable) + amountUnits).toString();
    hotWalletAcc.version += 1;
    hotWalletAcc.updatedAt = now;

    db.ledgerAccounts.set(userAcc.id, userAcc);
    db.ledgerAccounts.set(hotWalletAcc.id, hotWalletAcc);
    this.consumeReservation('WITHDRAWAL', referenceId, amountUnits);

    const journalId = crypto.randomUUID();
    const journal: JournalTransaction = {
      id: journalId,
      idempotencyKey,
      txType: 'WITHDRAW',
      referenceId,
      description: description || `Withdrawal settled ${amountUnits} ${currency} for user ${userId}`,
      createdAt: now,
    };
    const entries: LedgerEntry[] = [
      {
        id: crypto.randomUUID(),
        journalId,
        accountId: userAcc.id,
        entryType: 'DEBIT',
        amount: amountUnits.toString(),
        balanceAfter: (BigInt(userAcc.balanceAvailable) + BigInt(userAcc.balanceLocked)).toString(),
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        journalId,
        accountId: hotWalletAcc.id,
        entryType: 'CREDIT',
        amount: amountUnits.toString(),
        balanceAfter: (BigInt(hotWalletAcc.balanceAvailable) + BigInt(hotWalletAcc.balanceLocked)).toString(),
        createdAt: now,
      },
    ];
    db.journalTransactions.set(journal.id, journal);
    db.journalIdempotencyIndex.set(idempotencyKey, journal.id);
    postgresStore.enqueueJournalTransaction(journal);
    db.ledgerEntries.push(...entries);
    for (const entry of entries) {
      postgresStore.enqueueLedgerEntry(entry);
    }
    db.scheduleSave();
  }

  /**
   * Refund a rejected/failed withdrawal from balanceLocked back to balanceAvailable.
   */
  static refundLockedWithdrawal(params: {
    userId: string;
    currency: string;
    amountUnits: bigint;
    referenceId: string;
    idempotencyKey: string;
    description?: string;
  }): void {
    const { userId, currency, amountUnits, referenceId, idempotencyKey, description } = params;
    if (amountUnits <= 0n) throw new Error('Refund amount must be positive');
    if (db.journalIdempotencyIndex.has(idempotencyKey)) return;

    this.releaseReservation({
      sourceType: 'WITHDRAWAL',
      referenceId,
      amountUnits,
      releaseToAvailable: true,
      fallbackUserId: userId,
      fallbackCurrency: currency,
    });
    const now = Date.now();
    const journal: JournalTransaction = {
      id: crypto.randomUUID(),
      idempotencyKey,
      txType: 'ORDER_UNLOCK',
      referenceId,
      description: description || `Withdrawal rejected/refunded ${amountUnits} ${currency} for user ${userId}`,
      createdAt: now,
    };
    db.journalTransactions.set(journal.id, journal);
    db.journalIdempotencyIndex.set(idempotencyKey, journal.id);
    postgresStore.enqueueJournalTransaction(journal);
    db.scheduleSave();
  }

  /**
   * Settle a trade match between Maker and Taker atomically with snapshot rollback and immutable LedgerEntry logs.
   */
  static settleTrade(params: {
    tradeId: string;
    pairId: string;
    baseCurrency: string;
    quoteCurrency: string;
    makerUserId: string;
    takerUserId: string;
    makerSide: 'BUY' | 'SELL';
    matchPriceUnits: bigint;
    matchQuantityUnits: bigint;
    quoteVolumeUnits: bigint;
    makerFeeUnits: bigint;
    takerFeeUnits: bigint;
    makerLockedSliceUnits?: bigint;
    takerLockedSliceUnits?: bigint;
  }): void {
    const {
      tradeId,
      baseCurrency,
      quoteCurrency,
      makerUserId,
      takerUserId,
      makerSide,
      matchQuantityUnits,
      quoteVolumeUnits,
      makerFeeUnits,
      takerFeeUnits,
      makerLockedSliceUnits,
      takerLockedSliceUnits
    } = params;

    const idempKey = `trade-settle-${tradeId}`;
    if (db.journalIdempotencyIndex.has(idempKey)) {
      return;
    }

    // Accounts involved
    const makerBaseAcc = db.createOrGetAccount(makerUserId, baseCurrency);
    const makerQuoteAcc = db.createOrGetAccount(makerUserId, quoteCurrency);
    const takerBaseAcc = db.createOrGetAccount(takerUserId, baseCurrency);
    const takerQuoteAcc = db.createOrGetAccount(takerUserId, quoteCurrency);
    const feeQuoteAcc = db.createOrGetAccount(SYSTEM_FEE_ID, quoteCurrency);

    const uniqueAccounts = Array.from(
      new Set([makerBaseAcc, makerQuoteAcc, takerBaseAcc, takerQuoteAcc, feeQuoteAcc])
    );
    const snapshots = uniqueAccounts.map(acc => ({
      acc,
      balanceAvailable: acc.balanceAvailable,
      balanceLocked: acc.balanceLocked,
      totalBefore: BigInt(acc.balanceAvailable) + BigInt(acc.balanceLocked),
      version: acc.version,
      updatedAt: acc.updatedAt,
    }));

    try {
      if (makerSide === 'BUY') {
        // 1. Release Maker's locked quote slice & settle exact Maker cost (quoteVolume + makerFee):
        const makerQuoteLocked = BigInt(makerQuoteAcc.balanceLocked);
        const totalMakerCost = quoteVolumeUnits + makerFeeUnits;

        if (makerLockedSliceUnits !== undefined) {
          const releaseFromLocked = makerLockedSliceUnits <= makerQuoteLocked ? makerLockedSliceUnits : makerQuoteLocked;
          makerQuoteAcc.balanceLocked = (makerQuoteLocked - releaseFromLocked).toString();

          if (releaseFromLocked >= totalMakerCost) {
            const refund = releaseFromLocked - totalMakerCost;
            if (refund > 0n) {
              makerQuoteAcc.balanceAvailable = (BigInt(makerQuoteAcc.balanceAvailable) + refund).toString();
            }
          } else {
            const shortfall = totalMakerCost - releaseFromLocked;
            const makerAvail = BigInt(makerQuoteAcc.balanceAvailable);
            if (makerAvail >= shortfall) {
              makerQuoteAcc.balanceAvailable = (makerAvail - shortfall).toString();
            } else {
              // NEVER deduct shortfall from other active orders' balanceLocked!
              throw new Error('Maker insufficient quote balance during trade settlement');
            }
          }
        } else {
          if (makerQuoteLocked < quoteVolumeUnits) {
            throw new Error('Maker locked quote balance underflow during trade settlement');
          }
          makerQuoteAcc.balanceLocked = (makerQuoteLocked - quoteVolumeUnits).toString();
          if (makerFeeUnits > 0n) {
            const makerAvail = BigInt(makerQuoteAcc.balanceAvailable);
            if (makerAvail < makerFeeUnits) {
              throw new Error('Maker insufficient available quote balance for fee settlement');
            }
            makerQuoteAcc.balanceAvailable = (makerAvail - makerFeeUnits).toString();
          }
        }

        // 2. Transfer Base: Taker -> Maker (deduct from Taker's LOCKED balance FIRST)
        const takerBaseLocked = BigInt(takerBaseAcc.balanceLocked);
        if (takerBaseLocked >= matchQuantityUnits) {
          takerBaseAcc.balanceLocked = (takerBaseLocked - matchQuantityUnits).toString();
        } else {
          const rem = matchQuantityUnits - takerBaseLocked;
          const takerBaseAvail = BigInt(takerBaseAcc.balanceAvailable);
          if (takerBaseAvail < rem) {
            throw new Error('Taker insufficient base balance');
          }
          takerBaseAcc.balanceLocked = '0';
          takerBaseAcc.balanceAvailable = (takerBaseAvail - rem).toString();
        }
        // Credit Maker Base:
        makerBaseAcc.balanceAvailable = (BigInt(makerBaseAcc.balanceAvailable) + matchQuantityUnits).toString();

        // 3. Transfer Quote: Maker -> Taker (minus taker fee) & Fee Collector
        const netTakerQuote = quoteVolumeUnits > takerFeeUnits ? quoteVolumeUnits - takerFeeUnits : 0n;
        if (netTakerQuote > 0n) {
          takerQuoteAcc.balanceAvailable = (BigInt(takerQuoteAcc.balanceAvailable) + netTakerQuote).toString();
        }

        // Collect fees into exchange revenue account
        const totalFee = makerFeeUnits + takerFeeUnits;
        if (totalFee > 0n) {
          feeQuoteAcc.balanceAvailable = (BigInt(feeQuoteAcc.balanceAvailable) + totalFee).toString();
        }
      } else {
        // Maker was SELLING Base (already locked base)
        // Taker is BUYING Base, paying Quote (already locked quote + est takerFee)

        // 1. Release Maker's locked Base:
        const makerBaseLocked = BigInt(makerBaseAcc.balanceLocked);
        if (makerBaseLocked < matchQuantityUnits) {
          throw new Error('Maker locked base balance underflow during settlement');
        }
        makerBaseAcc.balanceLocked = (makerBaseLocked - matchQuantityUnits).toString();

        // 2. Transfer Base to Taker:
        takerBaseAcc.balanceAvailable = (BigInt(takerBaseAcc.balanceAvailable) + matchQuantityUnits).toString();

        // 3. Deduct Quote from Taker (deduct from LOCKED balance FIRST, refund unused fee/price improvement):
        const totalTakerCost = quoteVolumeUnits + takerFeeUnits;
        const takerLocked = BigInt(takerQuoteAcc.balanceLocked);

        if (takerLockedSliceUnits !== undefined) {
          const releaseFromLocked = takerLockedSliceUnits <= takerLocked ? takerLockedSliceUnits : takerLocked;
          takerQuoteAcc.balanceLocked = (takerLocked - releaseFromLocked).toString();

          if (releaseFromLocked >= totalTakerCost) {
            const refund = releaseFromLocked - totalTakerCost;
            if (refund > 0n) {
              takerQuoteAcc.balanceAvailable = (BigInt(takerQuoteAcc.balanceAvailable) + refund).toString();
            }
          } else {
            const shortfall = totalTakerCost - releaseFromLocked;
            const takerQuoteAvail = BigInt(takerQuoteAcc.balanceAvailable);
            if (takerQuoteAvail >= shortfall) {
              takerQuoteAcc.balanceAvailable = (takerQuoteAvail - shortfall).toString();
            } else {
              // NEVER deduct shortfall from other active orders' balanceLocked!
              throw new Error('Taker insufficient quote balance during settlement');
            }
          }
        } else {
          if (takerLocked >= totalTakerCost) {
            takerQuoteAcc.balanceLocked = (takerLocked - totalTakerCost).toString();
          } else {
            const rem = totalTakerCost - takerLocked;
            const takerQuoteAvail = BigInt(takerQuoteAcc.balanceAvailable);
            if (takerQuoteAvail < rem) {
              throw new Error('Taker insufficient quote balance during settlement');
            }
            takerQuoteAcc.balanceLocked = '0';
            takerQuoteAcc.balanceAvailable = (takerQuoteAvail - rem).toString();
          }
        }

        // 4. Credit Quote to Maker (minus maker fee):
        const netMakerQuote = quoteVolumeUnits > makerFeeUnits ? quoteVolumeUnits - makerFeeUnits : 0n;
        if (netMakerQuote > 0n) {
          makerQuoteAcc.balanceAvailable = (BigInt(makerQuoteAcc.balanceAvailable) + netMakerQuote).toString();
        }

        // Collect fees
        const totalFee = makerFeeUnits + takerFeeUnits;
        if (totalFee > 0n) {
          feeQuoteAcc.balanceAvailable = (BigInt(feeQuoteAcc.balanceAvailable) + totalFee).toString();
        }
      }

      // Post-settlement strict non-negativity guard prior to commit
      for (const snap of snapshots) {
        const availNow = BigInt(snap.acc.balanceAvailable);
        const lockedNow = BigInt(snap.acc.balanceLocked);
        if (lockedNow < 0n || (availNow < 0n && snap.acc.userId !== SYSTEM_HOT_WALLET_ID && snap.acc.userId !== 'sys-treasury-0000-0000-000000000000')) {
          throw new Error(`Settlement invariant violation on account ${snap.acc.id}: avail=${availNow}, locked=${lockedNow}`);
        }
      }
    } catch (err) {
      for (const snap of snapshots) {
        snap.acc.balanceAvailable = snap.balanceAvailable;
        snap.acc.balanceLocked = snap.balanceLocked;
        snap.acc.version = snap.version;
        snap.acc.updatedAt = snap.updatedAt;
      }
      throw err;
    }

    // Update timestamps, versions, TrackedMap PostgreSQL enqueue, and immutable double-entry LedgerEntry rows
    const now = Date.now();
    const journalId = crypto.randomUUID();
    const createdEntries: LedgerEntry[] = [];

    for (const snap of snapshots) {
      const acc = snap.acc;
      acc.version += 1;
      acc.updatedAt = now;
      db.ledgerAccounts.set(acc.id, acc);

      const totalAfter = BigInt(acc.balanceAvailable) + BigInt(acc.balanceLocked);
      const netDelta = totalAfter - snap.totalBefore;
      if (netDelta !== 0n) {
        const entry: LedgerEntry = {
          id: crypto.randomUUID(),
          journalId,
          accountId: acc.id,
          entryType: netDelta > 0n ? 'CREDIT' : 'DEBIT',
          amount: (netDelta > 0n ? netDelta : -netDelta).toString(),
          balanceAfter: totalAfter.toString(),
          createdAt: now,
        };
        createdEntries.push(entry);
      }
    }

    // Record Journal Transaction
    const journal: JournalTransaction = {
      id: journalId,
      idempotencyKey: idempKey,
      txType: 'TRADE_SETTLEMENT',
      referenceId: tradeId,
      description: `Trade settlement ${matchQuantityUnits} units @ ${params.matchPriceUnits}`,
      createdAt: now
    };
    db.journalTransactions.set(journal.id, journal);
    db.journalIdempotencyIndex.set(journal.idempotencyKey, journal.id);
    postgresStore.enqueueJournalTransaction(journal);
    if (createdEntries.length > 0) {
      db.ledgerEntries.push(...createdEntries);
      for (const entry of createdEntries) {
        postgresStore.enqueueLedgerEntry(entry);
      }
    }
  }

  /**
   * Verify mathematical balance consistency across all accounts in the exchange.
   * Used in automated health checks and property-based tests.
   */
  static verifyGlobalInvariants(): { isConsistent: boolean; totalAssets: Record<string, string>; errors: string[] } {
    const errors: string[] = [];
    const totalAssets: Record<string, bigint> = {};

    for (const [_, acc] of db.ledgerAccounts.entries()) {
      const avail = BigInt(acc.balanceAvailable);
      const locked = BigInt(acc.balanceLocked);

      if (avail < 0n && acc.userId !== SYSTEM_HOT_WALLET_ID && acc.userId !== 'sys-treasury-0000-0000-000000000000') {
        errors.push(`Account ${acc.id} (${acc.userId}, ${acc.currency}) has negative available balance: ${avail}`);
      }
      if (locked < 0n) {
        errors.push(`Account ${acc.id} (${acc.userId}, ${acc.currency}) has negative locked balance: ${locked}`);
      }

      totalAssets[acc.currency] = (totalAssets[acc.currency] || 0n) + (avail + locked);
    }

    const formattedTotals: Record<string, string> = {};
    for (const [curr, total] of Object.entries(totalAssets)) {
      formattedTotals[curr] = total.toString();
    }

    return {
      isConsistent: errors.length === 0,
      totalAssets: formattedTotals,
      errors
    };
  }
}
