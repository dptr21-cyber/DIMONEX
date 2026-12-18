/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/middleware/requestId.ts
 * Request correlation ID middleware and safe log-sanitization helpers.
 * Never logs Authorization headers, cookies, passwords, API secrets, or tokens.
 */

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SAFE_REQ_ID_RE = /^[A-Za-z0-9._:-]{4,64}$/;

export function getRequestId(req?: Request | null): string {
  const existing = (req as any)?.requestId;
  if (typeof existing === 'string' && existing.length > 0) {
    return existing;
  }
  return 'no-req-id';
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-request-id'];
  const cleanIncoming =
    typeof incoming === 'string' && SAFE_REQ_ID_RE.test(incoming.trim())
      ? incoming.trim()
      : null;

  const requestId = cleanIncoming || crypto.randomUUID().slice(0, 12);
  (req as any).requestId = requestId;
  if (!res.headersSent) {
    res.setHeader('X-Request-Id', requestId);
  }
  next();
}

export function sanitizeForLog(value: unknown, maxLen = 64): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  let raw: string;
  if (typeof value === 'string') {
    raw = value;
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    raw = String(value);
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = `[${typeof value}]`;
    }
  }
  const stripped = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .trim();
  if (stripped.length > maxLen) {
    return `${stripped.slice(0, maxLen)}…`;
  }
  return stripped;
}
