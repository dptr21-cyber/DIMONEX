/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/services/MmCoreClient.ts
 * Signed internal HTTP client used by dimonex-mm-api to send authoritative
 * MM mutations and cold-cache read fallbacks to DIMONEX Core (dimonex-exchange).
 */

import crypto from 'node:crypto';
import { getSessionSigningKey } from '../auth/tokenVerifier.js';

function getInternalCoreBaseUrl(): string {
  const configured = (process.env.CORE_INTERNAL_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const corePort = process.env.CORE_PORT || process.env.PORT || '3000';
  return `http://127.0.0.1:${corePort}`;
}

function getInternalSecret(): string {
  const configured = (process.env.INTERNAL_CORE_SECRET || '').trim();
  if (configured.length >= 24) return configured;
  return crypto.createHash('sha256').update(`dimonex-internal-bridge:${getSessionSigningKey()}`).digest('hex');
}

function signRequest(
  method: string,
  fullPathWithQuery: string,
  rawBody: string,
  timestamp: string,
  actorUserId: string
): string {
  const payload = `${method.toUpperCase()}:${fullPathWithQuery}:${timestamp}:${actorUserId}:${rawBody}`;
  return crypto.createHmac('sha256', getInternalSecret()).update(payload).digest('hex');
}

export interface CoreForwardResult<T = any> {
  ok: boolean;
  status: number;
  data: T;
  contentType?: string;
  rawText?: string;
}

export async function forwardToCoreBridge<T = any>(
  method: string,
  mmSubPathWithQuery: string,
  body: unknown,
  actorUserId: string,
  mountPrefix: '/mm' | '/admin' | '/auth' = '/mm'
): Promise<CoreForwardResult<T>> {
  const normalizedSub = mmSubPathWithQuery.startsWith('/') ? mmSubPathWithQuery : `/${mmSubPathWithQuery}`;
  const fullPath = `/internal/core${mountPrefix === '/auth' ? '/mm/auth' : mountPrefix}${normalizedSub}`;
  const url = `${getInternalCoreBaseUrl()}${fullPath}`;
  const timestamp = String(Date.now());
  const hasBody = method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD' && body !== undefined;
  const rawBody = hasBody ? JSON.stringify(body) : '';
  const signature = signRequest(method, fullPath, rawBody, timestamp, actorUserId || 'system');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();

  try {
    const res = await fetch(url, {
      method: method.toUpperCase(),
      headers: {
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        'X-Internal-Timestamp': timestamp,
        'X-Internal-Actor-Id': actorUserId || 'system',
        'X-Internal-Signature': signature,
      },
      body: hasBody ? rawBody : undefined,
      signal: controller.signal,
    });

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = (await res.json()) as T;
      return { ok: res.ok, status: res.status, data: json, contentType };
    }
    const text = await res.text();
    return { ok: res.ok, status: res.status, data: text as unknown as T, contentType, rawText: text };
  } catch (err: any) {
    return {
      ok: false,
      status: 503,
      data: { error: `DIMONEX Core bridge unavailable: ${err?.message || 'connection failed'}` } as unknown as T,
    };
  } finally {
    clearTimeout(timer);
  }
}
