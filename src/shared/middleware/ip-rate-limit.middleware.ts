import { Request, RequestHandler } from 'express';
import type Redis from 'ioredis';
import { RateLimitError } from '../errors';

/**
 * Fixed-window request throttle (Redis INCR + EXPIRE) for public, unauthenticated routes, where
 * nothing but the client IP (or a value from the URL, such as a share token) can key the limit.
 * Same convention as the main backend's createIpRateLimit. Applied per route. Fails open when
 * Redis is down: a throttle must not take the public page down with it.
 */
export function createRateLimit(opts: {
  redis: Redis;
  keyPrefix: string;
  limit: number;
  windowSeconds: number;
  /** What the limit counts per; defaults to the client IP (needs `trust proxy` behind an LB). */
  keyOf?: (req: Request) => string;
}): RequestHandler {
  const keyOf = opts.keyOf ?? ((req: Request) => req.ip ?? 'unknown');
  return async (req, res, next) => {
    const key = `ratelimit:${opts.keyPrefix}:${keyOf(req)}`;
    let count: number;
    try {
      count = await opts.redis.incr(key);
      // The first hit opens the window.
      if (count === 1) await opts.redis.expire(key, opts.windowSeconds);
    } catch (err) {
      req.log?.warn({ err }, 'rate limit check failed; allowing the request');
      next();
      return;
    }
    if (count > opts.limit) {
      res.setHeader('Retry-After', String(opts.windowSeconds));
      throw new RateLimitError('Too many requests, please try again later');
    }
    next();
  };
}
