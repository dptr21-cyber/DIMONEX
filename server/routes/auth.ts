/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * auth.ts
 * Authentication endpoints: register, login, 2FA TOTP setup, sessions.
 */

import { Router, Request, Response } from 'express';
import { AuthService, BlockedEmailDomainError } from '../auth/AuthService.js';
import {
  extractTokenFromRequest,
  isTokenRevokedDistributed,
  setSessionCookie,
  clearSessionCookie,
} from '../auth/tokenVerifier.js';
import { db } from '../db/database.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

export const authRouter = Router();

const authRateLimiter = createRateLimiter({
  prefix: 'auth-ip',
  limit: 30,
  windowMs: 60_000,
});

// Middleware to extract logged-in user (supports Bearer header, cross-subdomain HttpOnly cookie, or verified internal bridge actor)
export const requireAuth = async (req: Request, res: Response, next: Function) => {
  if ((req as any).internalActor) {
    (req as any).user = (req as any).internalActor;
    return next();
  }
  const token = extractTokenFromRequest(req);
  if (!token) {
    return res.status(401).json({ error: 'Otorisasi diperlukan: Token tidak ditemukan' });
  }
  if (await isTokenRevokedDistributed(token)) {
    return res.status(401).json({ error: 'Sesi telah dicabut atau kedaluwarsa' });
  }
  const user = AuthService.authenticateToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Sesi telah kedaluwarsa atau tidak valid' });
  }
  (req as any).user = user;
  (req as any).token = token;
  next();
};

// Middleware for Admin role
export const requireAdmin = (req: Request, res: Response, next: Function) => {
  requireAuth(req, res, () => {
    const user = (req as any).user;
    const role = (user.role || '').toUpperCase();
    if (role !== 'ADMIN' && role !== 'SUPERADMIN') {
      return res.status(403).json({ error: 'Akses ditolak: Memerlukan hak akses administrator (ADMIN)' });
    }
    next();
  });
};

// Middleware for MM (Market Maker) role
export const requireMM = (req: Request, res: Response, next: Function) => {
  requireAuth(req, res, () => {
    const user = (req as any).user;
    const role = (user.role || '').toUpperCase();
    if (role !== 'MM' && role !== 'ADMIN' && role !== 'SUPERADMIN') {
      return res.status(403).json({ error: 'Akses ditolak: Memerlukan hak akses Market Maker (MM)' });
    }
    next();
  });
};

authRouter.post('/register', authRateLimiter, (req, res) => {
  try {
    const { email, password, referralCode } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email dan kata sandi wajib diisi' });
    }
    const ip = req.ip || '127.0.0.1';
    const result = AuthService.register(
      email,
      password,
      ip,
      typeof referralCode === 'string' ? referralCode : undefined
    );
    if (result?.token) {
      setSessionCookie(res, result.token);
    }
    res.json(result);
  } catch (err: any) {
    if (err instanceof BlockedEmailDomainError) {
      return res.status(403).json({
        error: err.message,
        code: 'BLOCKED_EMAIL_DOMAIN',
        domain: err.domain
      });
    }
    res.status(400).json({ error: err.message });
  }
});

authRouter.post('/login', authRateLimiter, (req, res) => {
  try {
    const { email, password, totpCode } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email dan kata sandi wajib diisi' });
    }
    const ip = req.ip || '127.0.0.1';
    const result = AuthService.login(email, password, totpCode, ip);
    if (result?.token) {
      setSessionCookie(res, result.token);
    }
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

const VALID_SPOT_LAYOUTS = new Set(['CLASSIC', 'PRO_TERMINAL', 'CHART_FOCUS']);
const VALID_ORDERBOOK_PRECISIONS = new Set<string>(['auto', '2', '4', '6', '8', '10', '12', '14', '16', '18']);

function normalizeOrderBookDisplayPrecision(
  raw: unknown
): 'auto' | 2 | 4 | 6 | 8 | 10 | 12 | 14 | 16 | 18 {
  if (raw === 'auto' || raw === undefined || raw === null || raw === '') return 'auto';
  const s = String(raw).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (VALID_ORDERBOOK_PRECISIONS.has(s)) {
    return parseInt(s, 10) as 2 | 4 | 6 | 8 | 10 | 12 | 14 | 16 | 18;
  }
  return 'auto';
}

function getNormalizedPreferences(userId: string) {
  const dbUser = db.users.get(userId);
  const prefs = dbUser?.preferences;
  const spotLayout =
    prefs?.spotLayout && VALID_SPOT_LAYOUTS.has(prefs.spotLayout)
      ? prefs.spotLayout
      : 'CLASSIC';
  return {
    spotLayout,
    hideRecentTradesInChartFocus: prefs?.hideRecentTradesInChartFocus ?? true,
    orderBookDisplayPrecision: normalizeOrderBookDisplayPrecision(prefs?.orderBookDisplayPrecision),
    chartSettings: prefs?.chartSettings,
    updatedAt: prefs?.updatedAt || dbUser?.updatedAt || Date.now()
  };
}

authRouter.get('/me', requireAuth, (req, res) => {
  const user = (req as any).user;
  const kyc = db.kyc.get(user.id);
  const preferences = getNormalizedPreferences(user.id);
  res.json({ user: { ...user, preferences }, kyc, preferences });
});

authRouter.get('/preferences', requireAuth, (req, res) => {
  const user = (req as any).user;
  res.json(getNormalizedPreferences(user.id));
});

authRouter.put('/preferences', requireAuth, (req, res) => {
  const user = (req as any).user;
  const dbUser = db.users.get(user.id);
  if (!dbUser) {
    return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
  }

  const { spotLayout, hideRecentTradesInChartFocus, orderBookDisplayPrecision, chartSettings } = req.body || {};
  if (spotLayout !== undefined && !VALID_SPOT_LAYOUTS.has(spotLayout)) {
    return res.status(400).json({
      error: 'Preset layout tidak valid. Pilihan: CLASSIC, PRO_TERMINAL, CHART_FOCUS'
    });
  }
  if (
    orderBookDisplayPrecision !== undefined &&
    !VALID_ORDERBOOK_PRECISIONS.has(String(orderBookDisplayPrecision).trim().toLowerCase())
  ) {
    return res.status(400).json({
      error: 'Display precision tidak valid. Pilihan: auto, 2, 4, 6, 8, 10, 12, 14, 16, 18'
    });
  }

  const current = getNormalizedPreferences(user.id);
  const nextPrefs = {
    spotLayout: (spotLayout as 'CLASSIC' | 'PRO_TERMINAL' | 'CHART_FOCUS') || current.spotLayout,
    hideRecentTradesInChartFocus:
      typeof hideRecentTradesInChartFocus === 'boolean'
        ? hideRecentTradesInChartFocus
        : current.hideRecentTradesInChartFocus,
    orderBookDisplayPrecision:
      orderBookDisplayPrecision !== undefined
        ? normalizeOrderBookDisplayPrecision(orderBookDisplayPrecision)
        : current.orderBookDisplayPrecision,
    chartSettings:
      chartSettings && typeof chartSettings === 'object'
        ? { ...(current.chartSettings || {}), ...chartSettings }
        : current.chartSettings,
    updatedAt: Date.now()
  };

  dbUser.preferences = nextPrefs;
  dbUser.updatedAt = Date.now();

  if (process.env.VERCEL === '1') {
    db.saveToDisk();
  } else {
    db.scheduleSave();
  }

  res.json({ success: true, preferences: nextPrefs });
});

// Setup 2FA TOTP: Generate Secret & QR uri
authRouter.post('/2fa/generate', requireAuth, (req, res) => {
  const user = (req as any).user;
  const dbUser = db.users.get(user.id);
  if (!dbUser) {
    return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
  }
  if (dbUser.isTotpEnabled && dbUser.totpSecret) {
    const currentCode = typeof req.body?.code === 'string' ? req.body.code : '';
    if (!currentCode || !AuthService.verifyTotpCode(dbUser.totpSecret, currentCode)) {
      return res.status(403).json({
        error: '2FA sudah aktif. Masukkan kode TOTP saat ini yang valid sebelum membuat kunci rahasia baru.'
      });
    }
  }
  const { secret, otpauthUrl } = AuthService.generateTotpSecret();
  // Store secret temporarily until verified
  dbUser.totpSecret = secret;
  dbUser.updatedAt = Date.now();
  db.users.set(dbUser.id, dbUser);
  db.scheduleSave();
  res.json({ secret, otpauthUrl });
});

// Verify & Activate 2FA TOTP
authRouter.post('/2fa/enable', requireAuth, (req, res) => {
  const user = (req as any).user;
  const code = typeof req.body?.code === 'string' ? req.body.code : '';
  const dbUser = db.users.get(user.id);
  if (!dbUser) {
    return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
  }

  if (!dbUser.totpSecret) {
    return res.status(400).json({ error: 'Silakan generate kunci 2FA terlebih dahulu' });
  }

  const isValid = AuthService.verifyTotpCode(dbUser.totpSecret, code);
  if (!isValid) {
    return res.status(400).json({ error: 'Kode TOTP salah atau kedaluwarsa' });
  }

  dbUser.isTotpEnabled = true;
  dbUser.updatedAt = Date.now();
  db.users.set(dbUser.id, dbUser);
  db.scheduleSave();
  res.json({ success: true, message: '2FA TOTP berhasil diaktifkan' });
});

// Disable 2FA TOTP
authRouter.post('/2fa/disable', requireAuth, (req, res) => {
  const user = (req as any).user;
  const code = typeof req.body?.code === 'string' ? req.body.code : '';
  const dbUser = db.users.get(user.id);
  if (!dbUser) {
    return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
  }

  if (dbUser.isTotpEnabled && dbUser.totpSecret) {
    const isValid = AuthService.verifyTotpCode(dbUser.totpSecret, code);
    if (!isValid) {
      return res.status(400).json({ error: 'Kode TOTP diperlukan untuk menonaktifkan 2FA' });
    }
  }

  dbUser.isTotpEnabled = false;
  dbUser.totpSecret = undefined;
  dbUser.updatedAt = Date.now();
  db.users.set(dbUser.id, dbUser);
  db.scheduleSave();
  res.json({ success: true, message: '2FA TOTP berhasil dinonaktifkan' });
});

// List Active Sessions
authRouter.get('/sessions', requireAuth, (req, res) => {
  const user = (req as any).user;
  const currentToken = (req as any).token;

  const userSessions = Array.from(db.sessions.values())
    .filter(s => s.userId === user.id)
    .map(s => ({
      device: s.device,
      ip: s.ip,
      isCurrent: s.token === currentToken,
      expiresAt: s.expiresAt
    }));

  res.json(userSessions);
});

// Logout
authRouter.post('/logout', requireAuth, async (req, res) => {
  const token = (req as any).token;
  await AuthService.revokeTokenAsync(token);
  db.sessions.delete(token);
  db.scheduleSave();
  clearSessionCookie(res);
  res.json({ success: true, message: 'Berhasil keluar' });
});
