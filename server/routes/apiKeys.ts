/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * apiKeys.ts
 * Public API & API Key Management with HMAC-SHA256 signature authentication.
 */

import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { requireAuth } from './auth.js';
import { getSessionSigningKey } from '../auth/AuthService.js';
import { db } from '../db/database.js';
import { redisClient, RedisUnavailableError } from '../db/redisClient.js';
import { ApiKey } from '../db/types.js';

export const apiKeyRouter = Router();

function getApiKeyCipherKey(): Buffer {
  const master = (process.env.API_KEY_ENCRYPTION_KEY || '').trim() || getSessionSigningKey();
  return crypto.createHash('sha256').update(`dimonex-apikey-v1:${master}`).digest();
}

function encryptApiSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getApiKeyCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptApiSecret(stored: string): string {
  if (!stored.startsWith('enc:v1:')) return stored; // Backward-compatible legacy keys
  const parts = stored.split(':');
  if (parts.length !== 5) throw new Error('Corrupt encrypted API key');
  const [, , ivHex, tagHex, ctHex] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', getApiKeyCipherKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
}

// Middleware to verify HMAC signature for public REST endpoints
export const requireHmacAuth = async (req: Request, res: Response, next: NextFunction) => {
  const apiKey = req.headers['x-dimonex-apikey'] as string;
  const signature = req.headers['x-dimonex-signature'] as string;
  const timestamp = req.headers['x-dimonex-timestamp'] as string;
  const nonce = req.headers['x-dimonex-nonce'] as string | undefined;

  if (!apiKey || !signature || !timestamp) {
    return res.status(401).json({ error: 'Header autentikasi HMAC tidak lengkap (X-DIMONEX-APIKEY, X-DIMONEX-SIGNATURE, X-DIMONEX-TIMESTAMP)' });
  }

  // Check timestamp drift (30s window)
  const now = Date.now();
  const requestTime = parseInt(timestamp, 10);
  if (!Number.isFinite(requestTime) || Math.abs(now - requestTime) > 30000) {
    return res.status(401).json({ error: 'Permintaan kedaluwarsa atau perbedaan waktu jam (timestamp drift > 30s)' });
  }

  // Find API Key
  let foundKey: ApiKey | undefined;
  for (const k of db.apiKeys.values()) {
    if (k.keyId === apiKey && k.isActive) {
      foundKey = k;
      break;
    }
  }

  if (!foundKey) {
    return res.status(401).json({ error: 'API Key tidak valid atau telah dinonaktifkan' });
  }

  // Check IP whitelist if configured
  if (foundKey.ipWhitelist) {
    const clientIp = req.ip || req.socket.remoteAddress || '';
    const allowedIps = foundKey.ipWhitelist.split(',').map(s => s.trim());
    if (!allowedIps.includes(clientIp) && !allowedIps.includes('*')) {
      return res.status(403).json({ error: `Alamat IP ${clientIp} tidak terdaftar di IP whitelist kunci ini` });
    }
  }

  let secretPlain = '';
  try {
    secretPlain = decryptApiSecret(foundKey.secretHash);
  } catch {
    return res.status(401).json({ error: 'API Key tidak dapat didekripsi' });
  }

  // Validate HMAC SHA256 signature using constant-time comparison
  const rawBody = typeof (req as any).rawBody === 'string'
    ? (req as any).rawBody
    : (req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : '');
  const message = nonce
    ? `${req.method}${req.originalUrl}${timestamp}${nonce}${rawBody}`
    : `${req.method}${req.originalUrl}${timestamp}${rawBody}`;
  const computedSig = crypto.createHmac('sha256', secretPlain).update(message).digest('hex');

  const sigBuf = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  const expBuf = Buffer.from(computedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.status(401).json({ error: 'Tanda tangan digital HMAC-SHA256 tidak cocok' });
  }

  // Replay protection across the 30s validity window (fail-closed when Redis is configured)
  const replayToken = nonce ? `nonce:${apiKey}:${nonce}` : `sig:${apiKey}:${timestamp}:${computedSig.slice(0, 24)}`;
  try {
    const replayOk = await redisClient.acquireIdempotencyLock(`hmac:${replayToken}`, 35_000);
    if (!replayOk) {
      return res.status(409).json({ error: 'Permintaan duplikat/replay terdeteksi' });
    }
  } catch (err: any) {
    if (err instanceof RedisUnavailableError) {
      return res.status(503).json({
        error: 'Layanan proteksi replay HMAC sementara tidak tersedia, silakan coba lagi.',
        code: 'REDIS_UNAVAILABLE',
      });
    }
    throw err;
  }

  const user = db.users.get(foundKey.userId);
  if (!user || user.status !== 'active') {
    return res.status(403).json({ error: 'Akun pemilik API Key ini tidak aktif' });
  }

  (req as any).user = user;
  (req as any).apiKey = foundKey;
  next();
};

// Create New API Key
apiKeyRouter.post('/create', requireAuth, (req, res) => {
  try {
    const user = (req as any).user;
    const { label, permissions, ipWhitelist } = req.body;

    const keyId = 'dmx_live_' + crypto.randomBytes(16).toString('hex');
    const secretKey = crypto.randomBytes(32).toString('hex'); // shown only once to user

    const newKey: ApiKey = {
      id: crypto.randomUUID(),
      userId: user.id,
      keyId,
      secretHash: encryptApiSecret(secretKey),
      label: label || 'Trading Bot Key',
      permissions: permissions || ['read', 'trade'],
      ipWhitelist: ipWhitelist || '',
      isActive: true,
      createdAt: Date.now()
    };

    db.apiKeys.set(newKey.id, newKey);
    db.scheduleSave();

    res.json({
      success: true,
      apiKey: keyId,
      apiSecret: secretKey, // CRITICAL: displayed once
      label: newKey.label,
      permissions: newKey.permissions,
      message: 'Simpan API Secret Anda sekarang. Secret tidak akan pernah ditampilkan kembali demi keamanan!'
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// List User's API Keys
apiKeyRouter.get('/list', requireAuth, (req, res) => {
  const user = (req as any).user;
  const userKeys = Array.from(db.apiKeys.values())
    .filter(k => k.userId === user.id)
    .map(k => ({
      id: k.id,
      keyId: k.keyId,
      label: k.label,
      permissions: k.permissions,
      ipWhitelist: k.ipWhitelist,
      isActive: k.isActive,
      createdAt: k.createdAt
    }));

  res.json(userKeys);
});

// Revoke / Delete API Key
apiKeyRouter.post('/revoke', requireAuth, (req, res) => {
  const user = (req as any).user;
  const { id } = req.body;

  const key = db.apiKeys.get(id);
  if (!key || key.userId !== user.id) {
    return res.status(404).json({ error: 'Kunci API tidak ditemukan' });
  }

  db.apiKeys.delete(id);
  db.scheduleSave();
  res.json({ success: true, message: 'Kunci API berhasil dicabut' });
});
