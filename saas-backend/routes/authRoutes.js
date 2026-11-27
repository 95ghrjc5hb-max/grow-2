import express from 'express';
import { beginShopifyAuth, handleShopifyCallback } from '../controllers/shopifyController.js';
import { handleMetaCallback, handleInstagramCallback, generateOAuthState } from '../controllers/authController.js';
import { authenticateToken } from '../middleware/authMiddleware.js';

const router = express.Router();

router.get('/oauth-state', authenticateToken, generateOAuthState);

router.get('/meta/callback', handleMetaCallback);
router.get('/instagram/callback', handleInstagramCallback);

router.get('/shopify', authenticateToken, beginShopifyAuth);
router.get('/shopify/callback', handleShopifyCallback);

export default router;