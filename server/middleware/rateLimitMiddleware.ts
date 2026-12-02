import { NextFunction, Request, Response } from 'express';

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
}

function resolveClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Lightweight bounded in-memory sliding-window rate limiter per IP + route prefix.
 * Note: On serverless platforms each instance tracks its own short-term burst budget.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, RateLimitBucket>();
  const MAX_TRACKED_KEYS = 5000;
  let lastCleanupAt = Date.now();

  const cleanupExpired = (now: number) => {
    if (now - lastCleanupAt < options.windowMs && buckets.size < MAX_TRACKED_KEYS) {
      return;
    }
    lastCleanupAt = now;
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
    while (buckets.size > MAX_TRACKED_KEYS) {
      const oldestKey = buckets.keys().next().value;
      if (!oldestKey) break;
      buckets.delete(oldestKey);
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    cleanupExpired(now);

    const key = `${options.keyPrefix}:${resolveClientIp(req)}`;
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, {
        count: 1,
        resetAt: now + options.windowMs,
      });
      next();
      return;
    }

    existing.count += 1;
    if (existing.count > options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many requests. Please wait ${retryAfterSec} second(s) and try again.`,
        code: 'RATE_LIMITED',
        retryable: true,
      });
      return;
    }

    next();
  };
}
