/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/auth/tokenVerifier.ts
 * Pure cryptographic HMAC-SHA256 token verification, cookie extraction, and
 * Redis-backed distributed revocation — intentionally decoupled from ExchangeDatabase
 * so independent services (e.g. dimonex-mm-api) never instantiate a second DB singleton.
 */

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import { redisClient } from '../db/redisClient.js';

export interface SessionTokenPayload {
  userId: string;
  email: string;
  role: string;
  iat: number;
  exp: number;
}

export interface VerifiedTokenPrincipal {
  id: string;
  email: string;
  role: string;
  status: 'active';
}

export const SESSION_COOKIE_NAME = 'dimonex_session';

const SESSION_SECRET: string = (() => {
  const configured = (process.env.SESSION_SECRET || '').trim();
  if (configured.length >= 32) return configured;
  if (process.env.NODE_ENV === 'production') {
    console.warn(
      '[DIMONEX Auth] WARNING: SESSION_SECRET is unset or <32 chars; generating ephemeral runtime key (tokens will not survive restarts).'
    );
  }
  return configured || crypto.randomBytes(32).toString('hex');
})();

export function getSessionSigningKey(): string {
  return SESSION_SECRET;
}

const localRevokedTokens: Map<string, number> = new Map();

export function hashTokenForRevocation(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function pruneLocalRevokedTokens(now = Date.now()): void {
  for (const [hash, exp] of localRevokedTokens.entries()) {
    if (exp <= now) localRevokedTokens.delete(hash);
  }
  if (localRevokedTokens.size > 10_000) {
    const overflow = localRevokedTokens.size - 10_000;
    let removed = 0;
    for (const key of localRevokedTokens.keys()) {
      localRevokedTokens.delete(key);
      removed++;
      if (removed >= overflow) break;
    }
  }
}

export function extractTokenExpiryMs(token: string): number {
  let exp = Date.now() + 14 * 24 * 3600 * 1000;
  if (token.includes('.')) {
    const parts = token.split('.');
    if (parts.length === 2) {
      try {
        const payload: SessionTokenPayload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8'));
        if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
          exp = payload.exp;
        }
      } catch {}
    }
  }
  return exp;
}

export function revokeTokenSync(token: string, expiresAtMs?: number): void {
  if (!token || typeof token !== 'string') return;
  const exp = expiresAtMs || extractTokenExpiryMs(token);
  const hash = hashTokenForRevocation(token);
  if (localRevokedTokens.size > 1000) pruneLocalRevokedTokens();
  localRevokedTokens.set(hash, exp);
  const ttlMs = Math.max(1000, exp - Date.now());
  void redisClient.setFlagWithTtl(`revoked:token:${hash}`, '1', ttlMs);
}

export async function revokeTokenDistributed(token: string, expiresAtMs?: number): Promise<void> {
  if (!token || typeof token !== 'string') return;
  const exp = expiresAtMs || extractTokenExpiryMs(token);
  const hash = hashTokenForRevocation(token);
  if (localRevokedTokens.size > 1000) pruneLocalRevokedTokens();
  localRevokedTokens.set(hash, exp);
  const ttlMs = Math.max(1000, exp - Date.now());
  await redisClient.setFlagWithTtl(`revoked:token:${hash}`, '1', ttlMs);
}

export function isTokenRevokedSync(token: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const hash = hashTokenForRevocation(token);
  const exp = localRevokedTokens.get(hash);
  if (!exp) return false;
  if (exp <= Date.now()) {
    localRevokedTokens.delete(hash);
    return false;
  }
  return true;
}

export async function isTokenRevokedDistributed(token: string): Promise<boolean> {
  if (isTokenRevokedSync(token)) return true;
  const hash = hashTokenForRevocation(token);
  return redisClient.hasKey(`revoked:token:${hash}`);
}

export function signSessionToken(payload: SessionTokenPayload): string {
  const payloadEncoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payloadEncoded).digest('base64url');
  return `${payloadEncoded}.${signature}`;
}

export function verifyStatelessToken(token: string): SessionTokenPayload | null {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  if (isTokenRevokedSync(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadEncoded, signature] = parts;
  try {
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadEncoded).digest('base64url');
    if (signature.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) return null;
    const payload = JSON.parse(Buffer.from(payloadEncoded, 'base64url').toString('utf-8')) as SessionTokenPayload;
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= Date.now() || !payload.userId) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function authenticateStatelessTokenAsync(token: string): Promise<VerifiedTokenPrincipal | null> {
  const payload = verifyStatelessToken(token);
  if (!payload) return null;
  if (await isTokenRevokedDistributed(token)) return null;
  return {
    id: payload.userId,
    email: payload.email,
    role: payload.role,
    status: 'active',
  };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  const pairs = cookieHeader.split(';');
  for (const part of pairs) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function extractTokenFromRequest(req: Pick<Request, 'headers'> | IncomingMessage): string | null {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && bearer !== 'null' && bearer !== 'undefined') return bearer;
  }
  const cookies = parseCookies(typeof req.headers?.cookie === 'string' ? req.headers.cookie : undefined);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  return cookieToken ? cookieToken.trim() : null;
}

export function setSessionCookie(res: Response, token: string): void {
  const cookieDomain = (process.env.COOKIE_DOMAIN || '').trim();
  const isProd = process.env.NODE_ENV === 'production';
  const maxAgeSec = 14 * 24 * 3600;
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (cookieDomain) {
    attrs.push(`Domain=${cookieDomain}`);
  }
  if (isProd || cookieDomain) {
    attrs.push('Secure');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(res: Response): void {
  const cookieDomain = (process.env.COOKIE_DOMAIN || '').trim();
  const isProd = process.env.NODE_ENV === 'production';
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (cookieDomain) {
    attrs.push(`Domain=${cookieDomain}`);
  }
  if (isProd || cookieDomain) {
    attrs.push('Secure');
  }
  res.append('Set-Cookie', attrs.join('; '));
}
