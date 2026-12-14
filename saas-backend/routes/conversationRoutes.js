import express from 'express';
import { authenticateToken } from '../middleware/authMiddleware.js';
import {
  getConversations,
  toggleAiState,
  getStorePauseStatus,
  toggleStorePause,
} from '../controllers/conversationController.js';

const router = express.Router();

// Fetch all conversations
router.get('/', authenticateToken, getConversations);

// Overall Store AI pause/resume (must stay BEFORE /:id routes)
router.get('/store-pause', authenticateToken, getStorePauseStatus);
router.patch('/store-pause', authenticateToken, toggleStorePause);

// Toggle AI state (Pause/Resume) for a specific conversation
router.patch('/:id/ai-toggle', authenticateToken, toggleAiState);

export default router;