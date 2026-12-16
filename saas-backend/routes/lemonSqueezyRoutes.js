import express from 'express';
import { authenticateToken } from '../middleware/authMiddleware.js';
import {
    createCheckoutSession,
    createCustomerPortalSession,
    handleLemonSqueezyWebhook
} from '../controllers/lemonSqueezyController.js';

const router = express.Router();

router.post('/create-checkout', authenticateToken, createCheckoutSession);
router.post('/customer-portal', authenticateToken, createCustomerPortalSession);

// Webhook handling routes
router.post('/lemon-squeezy-webhook', handleLemonSqueezyWebhook);
router.post('/webhook', handleLemonSqueezyWebhook);

export default router;