/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/routes/futures.ts
 * Real Perpetual Futures API Router for DIMONEX.
 */

import { Router } from 'express';
import { requireAuth } from './auth.js';
import { futuresEngine } from '../services/FuturesEngine.js';
import { db } from '../db/database.js';
import { redisClient, RedisUnavailableError } from '../db/redisClient.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

export const futuresRouter = Router();

const futuresOrderRateLimiter = createRateLimiter({
  prefix: 'futures-order',
  limit: 60,
  windowMs: 10_000,
  keyByUser: true,
});

// Public: List all active Perpetual Futures Markets (exact decimal metadata & live funding)
futuresRouter.get('/markets', (_req, res) => {
  try {
    const markets = futuresEngine.getFuturesMarkets();
    res.json({ success: true, markets });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Gagal memuat pasar Futures.' });
  }
});

// Authenticated: Get user's live futures positions, resting open limit orders, history & balances
futuresRouter.get('/state', requireAuth, (req, res) => {
  try {
    const user = (req as any).user;
    const state = futuresEngine.getUserFuturesState(user.id);
    const balances = db.getUserAccounts(user.id).map((acc) => ({
      currency: acc.currency,
      balanceAvailable: acc.balanceAvailable,
      balanceLocked: acc.balanceLocked,
      balanceTotal: (BigInt(acc.balanceAvailable) + BigInt(acc.balanceLocked)).toString(),
    }));
    res.json({ success: true, ...state, balances });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Gagal memuat status akun Futures.' });
  }
});

// Authenticated: Place real Perpetual Futures MARKET or LIMIT order
futuresRouter.post('/order', requireAuth, futuresOrderRateLimiter, async (req, res) => {
  try {
    const user = (req as any).user;
    const { pairId, side, orderType, marginMode, leverage, quantity, limitPrice } = req.body;

    if (!pairId || !side || !orderType || !quantity) {
      return res.status(400).json({ error: 'Parameter pairId, side, orderType, dan quantity wajib diisi.' });
    }
    if (side !== 'LONG' && side !== 'SHORT') {
      return res.status(400).json({ error: 'Parameter side harus LONG atau SHORT.' });
    }
    if (orderType !== 'LIMIT' && orderType !== 'MARKET') {
      return res.status(400).json({ error: 'Parameter orderType harus LIMIT atau MARKET.' });
    }
    const resolvedMarginMode = marginMode === undefined ? 'CROSS' : marginMode;
    if (resolvedMarginMode !== 'CROSS' && resolvedMarginMode !== 'ISOLATED') {
      return res.status(400).json({ error: 'Parameter marginMode harus CROSS atau ISOLATED.' });
    }
    const resolvedLeverage = leverage === undefined ? 10 : Number(leverage);
    if (!Number.isFinite(resolvedLeverage) || resolvedLeverage < 1 || resolvedLeverage > 125) {
      return res.status(400).json({ error: 'Parameter leverage harus bernilai angka antara 1 sampai 125.' });
    }

    const idempKey = req.headers['x-idempotency-key'] as string | undefined;
    if (idempKey && idempKey.trim()) {
      const acquired = await redisClient.acquireIdempotencyLock(`futures-ord:${user.id}:${idempKey.trim()}`, 10_000);
      if (!acquired) {
        return res.status(409).json({ error: 'Duplicate futures order request detected (idempotency protection).' });
      }
    }

    const result = futuresEngine.placeOrder({
      userId: user.id,
      pairId: String(pairId),
      side,
      orderType,
      marginMode: resolvedMarginMode,
      leverage: Math.round(resolvedLeverage),
      quantity: String(quantity),
      limitPrice: limitPrice !== undefined ? String(limitPrice) : undefined,
    });

    const state = futuresEngine.getUserFuturesState(user.id);
    res.json({
      success: true,
      message: result.executedImmediately
        ? `Posisi ${result.order.side} ${result.order.pairId} dibuka.`
        : `Order Limit ${result.order.side} ${result.order.pairId} ditempatkan di buku order.`,
      ...result,
      ...state,
    });
  } catch (err: any) {
    if (err instanceof RedisUnavailableError) {
      return res.status(503).json({ error: err.message, code: err.code });
    }
    res.status(400).json({ error: err?.message || 'Gagal menempatkan order Futures.' });
  }
});

// Authenticated: Cancel open LIMIT futures order & unlock collateral
futuresRouter.delete('/order/:orderId', requireAuth, futuresOrderRateLimiter, (req, res) => {
  try {
    const user = (req as any).user;
    const order = futuresEngine.cancelOrder(user.id, req.params.orderId);
    const state = futuresEngine.getUserFuturesState(user.id);
    res.json({
      success: true,
      message: `Order Limit ${order.pairId} dibatalkan dan margin dibuka kembali.`,
      order,
      ...state,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Gagal membatalkan order Futures.' });
  }
});

// Authenticated: Close open Futures position at live market price & settle realized PnL
futuresRouter.post('/position/:positionId/close', requireAuth, futuresOrderRateLimiter, async (req, res) => {
  try {
    const user = (req as any).user;
    const posId = req.params.positionId;
    const lockAcquired = await redisClient.acquireIdempotencyLock(`futures-close:${user.id}:${posId}`, 5_000);
    if (!lockAcquired) {
      return res.status(409).json({ error: 'Permintaan penutupan posisi sedang diproses.' });
    }
    const position = futuresEngine.closePosition(user.id, posId, false);
    const state = futuresEngine.getUserFuturesState(user.id);
    res.json({
      success: true,
      message: `Posisi ${position.side} ${position.pairId} berhasil ditutup di market.`,
      position,
      ...state,
    });
  } catch (err: any) {
    if (err instanceof RedisUnavailableError) {
      return res.status(503).json({ error: err.message, code: err.code });
    }
    res.status(400).json({ error: err?.message || 'Gagal menutup posisi Futures.' });
  }
});
