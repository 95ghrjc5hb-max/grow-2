import express from 'express';
import { authenticateToken } from '../middleware/authMiddleware.js';
import { handlePlaygroundChat } from '../controllers/playgroundController.js';

const router = express.Router();

router.post('/chat', authenticateToken, handlePlaygroundChat);

export default router;