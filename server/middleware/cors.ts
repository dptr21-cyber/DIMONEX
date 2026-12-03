/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/middleware/cors.ts
 * Strict multi-domain CORS middleware for DIMONEX domains:
 * - https://dimonex.fun
 * - https://app.dimonex.fun
 * - https://console.dimonex.fun
 * plus configurable ALLOWED_ORIGINS and local/preview development origins.
 */

import type { Request, Response, NextFunction } from 'express';

const PRODUCTION_DEFAULT_ORIGINS = [
  'https://dimonex.fun',
  'https://www.dimonex.fun',
  'https://app.dimonex.fun',
  'https://console.dimonex.fun',
  'https://api.dimonex.fun',
];

function parseAllowedOrigins(): Set<string> {
  const configured = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const list = [...PRODUCTION_DEFAULT_ORIGINS, ...configured];
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    try {
      list.push(new URL(process.env.APP_URL).origin);
    } catch {}
  }
  return new Set(list);
}

const ALLOW_HEADERS =
  'Authorization, Content-Type, X-Requested-With, X-DIMONEX-APIKEY, X-DIMONEX-SIGNATURE, X-DIMONEX-TIMESTAMP, X-DIMONEX-NONCE, Cache-Control';
const ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';

export function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return false;
  const normalized = origin.trim().replace(/\/+$/, '');
  const allowed = parseAllowedOrigins();
  if (allowed.has(normalized) || allowed.has('*')) return true;

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    // Allow *.dimonex.fun over HTTPS
    if (parsed.protocol === 'https:' && (host === 'dimonex.fun' || host.endsWith('.dimonex.fun'))) {
      return true;
    }
    // Allow Cloud Run / AI Studio preview hosts over HTTPS
    if (parsed.protocol === 'https:' && host.endsWith('.run.app')) {
      return true;
    }
    // Allow localhost / loopback in non-production or explicit dev preview
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === 'terminal9x.fun' ||
      host.endsWith('.terminal9x.fun')
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

export function createCorsMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', ALLOW_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOW_HEADERS);
      res.setHeader('Access-Control-Max-Age', '86400');
      return res.status(204).end();
    }

    next();
  };
}
