/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/routes/internalBridge.ts
 * Authenticated internal control & fallback bridge hosted by DIMONEX Core (dimonex-exchange).
 * Only accepts cryptographically signed HMAC-SHA256 requests from dimonex-mm-api
 * using INTERNAL_CORE_SECRET, then delegates to Core's authoritative mmConsoleRouter.
 */

import crypto from 'node:crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { db } from '../db/database.js';
import { getSessionSigningKey } from '../auth/tokenVerifier.js';
import { mmConsoleRouter } from './mmConsole.js';
import { adminRouter } from './admin.js';

export function getInternalBridgeSecret(): string {
  const configured = (process.env.INTERNAL_CORE_SECRET || '').trim();
  if (configured.length >= 24) return configured;
  return crypto.createHash('sha256').update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest('hex');
}

export function signInternalBridgeRequest(
  method: string,
  pathWithQuery: string,
  rawBody: string,
  timestamp: string,
  actorUserId: string
): string {
  const payload = `${method.toUpperCase()}:${pathWithQuery}:${timestamp}:${actorUserId}:${rawBody}`;
  return crypto.createHmac('sha256', getInternalBridgeSecret()).update(payload).digest('hex');
}

function verifyInternalBridgeAuth(req: Request, res: Response, next: NextFunction) {
  const sig = req.headers['x-internal-signature'] as string | undefined;
  const tsStr = req.headers['x-internal-timestamp'] as string | undefined;
  const actorId = (req.headers['x-internal-actor-id'] as string | undefined) || '';

  if (!sig || !tsStr) {
    return res.status(401).json({ error: 'Internal bridge signature required' });
  }

  const ts = parseInt(tsStr, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 30_000) {
    return res.status(401).json({ error: 'Internal bridge timestamp expired' });
  }

  const rawBody = typeof (req as any).rawBody === 'string'
    ? (req as any).rawBody
    : (req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : '');

  // req.originalUrl preserves mount prefix; compute relative path inside /internal/core/mm
  const pathWithQuery = req.originalUrl;
  const expected = signInternalBridgeRequest(req.method, pathWithQuery, rawBody, tsStr, actorId);
  const sigBuf = Buffer.from(sig.trim().toLowerCase(), 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.status(403).json({ error: 'Invalid internal bridge signature' });
  }

  if (actorId && actorId !== 'system') {
    const dbUser = db.users.get(actorId);
    if (!dbUser || dbUser.status !== 'active') {
      return res.status(403).json({ error: 'Internal bridge actor inactive or not found' });
    }
    const { passwordHash, passwordSalt, ...safeUser } = dbUser;
    (req as any).internalActor = safeUser;
  }

  next();
}

export const internalBridgeRouter = Router();

internalBridgeRouter.use(verifyInternalBridgeAuth);

// HMAC API key verification endpoint so dimonex-mm-api can authenticate external HMAC bot clients without touching db.apiKeys
internalBridgeRouter.post('/auth/verify-hmac', (req, res) => {
  const { apiKey, signature, timestamp, nonce, method, originalUrl, rawBody, clientIp } = req.body || {};
  if (!apiKey || !signature || !timestamp) {
    return res.status(400).json({ error: 'Missing HMAC verification fields' });
  }
  const now = Date.now();
  const reqTs = parseInt(String(timestamp), 10);
  if (!Number.isFinite(reqTs) || Math.abs(now - reqTs) > 30_000) {
    return res.status(401).json({ error: 'Timestamp drift > 30s' });
  }
  let foundKey: any;
  for (const k of db.apiKeys.values()) {
    if (k.keyId === apiKey && k.isActive) {
      foundKey = k;
      break;
    }
  }
  if (!foundKey) {
    return res.status(401).json({ error: 'API key invalid or inactive' });
  }
  if (foundKey.ipWhitelist) {
    const allowed = foundKey.ipWhitelist.split(',').map((s: string) => s.trim());
    if (!allowed.includes(clientIp) && !allowed.includes('*')) {
      return res.status(403).json({ error: 'IP not whitelisted' });
    }
  }
  const cipherKey = crypto
    .createHash('sha256')
    .update(`dimonex-apikey-v1:${(process.env.API_KEY_ENCRYPTION_KEY || '').trim() || getSessionSigningKey()}`)
    .digest();

  let secretPlain = foundKey.secretHash;
  if (typeof secretPlain === 'string' && secretPlain.startsWith('enc:v1:')) {
    const parts = secretPlain.split(':');
    const [, , ivHex, tagHex, ctHex] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', cipherKey, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    secretPlain = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
  }

  const msg = nonce
    ? `${method}${originalUrl}${timestamp}${nonce}${rawBody || ''}`
    : `${method}${originalUrl}${timestamp}${rawBody || ''}`;
  const computed = crypto.createHmac('sha256', secretPlain).update(msg).digest('hex');
  const sigBuf = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
  const expBuf = Buffer.from(computed, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.status(401).json({ error: 'Invalid HMAC signature' });
  }

  const dbUser = db.users.get(foundKey.userId);
  if (!dbUser || dbUser.status !== 'active') {
    return res.status(403).json({ error: 'Account inactive' });
  }
  const { passwordHash, passwordSalt, ...safeUser } = dbUser;
  res.json({ valid: true, user: safeUser });
});

// Mount Core's authoritative MM Console router behind the verified internal bridge
internalBridgeRouter.use('/mm', mmConsoleRouter);
internalBridgeRouter.use('/admin', adminRouter);
