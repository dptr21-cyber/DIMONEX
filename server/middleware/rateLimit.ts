/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * rateLimit.ts
 * Distributed Redis-backed rate limiter middleware for high-volume API protection.
 */

import type { Request, Response, NextFunction } from 'express';
import { redisClient } from '../db/redisClient.js';

export function createRateLimiter(options: {
  prefix: string;
  limit: number;
  windowMs: number;
  keyByUser?: boolean;
}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = options.keyByUser ? (req as any).user?.id : undefined;
      const ip =
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        req.socket?.remoteAddress ||
        'unknown';
      const identity = userId ? `u:${userId}` : `ip:${ip}`;
      const result = await redisClient.checkRateLimit(
        `${options.prefix}:${identity}`,
        options.limit,
        options.windowMs
      );

      res.setHeader('X-RateLimit-Limit', String(options.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        res.setHeader('Retry-After', String(Math.ceil(result.resetMs / 1000)));
        return res.status(429).json({
          error: 'Terlalu banyak permintaan dalam waktu singkat. Coba lagi sebentar.',
          retryAfterMs: result.resetMs,
        });
      }
      next();
    } catch {
      next();
    }
  };
}
