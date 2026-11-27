import express from 'express';
import { authenticateToken, verifyShopifyWebhook } from '../middleware/authMiddleware.js';
import { redisConnection } from '../config/queue.js';
import {
  beginShopifyAuth,
  handleShopifyCallback,
  handleStorefrontChat,
  handleShopifyWebhook,
  handleShopifyBillingCallback,
  createShopifyBillingSubscription
} from '../controllers/shopifyController.js';

const router = express.Router();

// Atomic Redis rate-limit script (single round-trip, auto-heals missing TTL)
const RATE_LIMIT_LUA = `
  local current = redis.call('INCR', KEYS[1])
  if current == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  elseif redis.call('TTL', KEYS[1]) == -1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return current
`;

const createRateLimiter = ({ prefix, windowSec, maxRequests, includeChatReply = false }) => {
  return async (req, res, next) => {
    try {
      const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
      const key = `rl:shopify:${prefix}:${clientIp}`;

      const count = await Promise.race([
        redisConnection.eval(RATE_LIMIT_LUA, 1, key, windowSec),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Rate limit Redis timeout')), 1500)
        )
      ]);

      if (Number(count) > maxRequests) {
        const body = {
          success: false,
          error: 'Too many requests. Please try again in a moment.'
        };
        if (includeChatReply) {
          body.reply = 'You are sending messages too quickly. Please wait a moment and try again.';
        }
        return res.status(429).json(body);
      }
    } catch (err) {
      // Fail-open if Redis is temporarily unavailable so legitimate users are never blocked
      console.warn(`[SHOPIFY RATE LIMIT WARN] (${prefix}):`, err.message);
    }

    return next();
  };
};

const chatRateLimiter = createRateLimiter({
  prefix: 'chat',
  windowSec: 60,
  maxRequests: 20,
  includeChatReply: true
});

const authRateLimiter = createRateLimiter({
  prefix: 'auth',
  windowSec: 60,
  maxRequests: 30
});

const billingRateLimiter = createRateLimiter({
  prefix: 'billing',
  windowSec: 60,
  maxRequests: 15
});

// ---------------------------------------------------------
// 1. SHOPIFY APP INSTALLATION & OAUTH ROUTES
// ---------------------------------------------------------
// Route: GET /api/v1/shopify/auth
router.get('/auth', authRateLimiter, beginShopifyAuth);

// Route: GET /api/v1/shopify/callback
router.get('/callback', authRateLimiter, handleShopifyCallback);

// ---------------------------------------------------------
// 2. PUBLIC STOREFRONT CHAT WIDGET & WEBHOOK ROUTES
// ---------------------------------------------------------
// Route: POST /api/v1/shopify/chat
router.post('/chat', chatRateLimiter, handleStorefrontChat);

// Route: POST /api/v1/shopify/webhook (no IP rate limit so bulk Shopify syncs never drop)
router.post('/webhook', verifyShopifyWebhook, handleShopifyWebhook);

// ---------------------------------------------------------
// 3. SHOPIFY BILLING ROUTES
// ---------------------------------------------------------
// Route: GET /api/v1/shopify/billing/callback
router.get('/billing/callback', authRateLimiter, handleShopifyBillingCallback);

// Route: POST /api/v1/shopify/billing/subscribe
router.post('/billing/subscribe', authenticateToken, billingRateLimiter, createShopifyBillingSubscription);

export default router;