import express, { Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../middleware/authMiddleware';
import { db, isValidEntityId } from '../db/database';

export const analyticsRouter = express.Router();
analyticsRouter.use(requireAuth);

const ALLOWED_DAYS = new Set([7, 14, 30]);

/**
 * GET /api/analytics
 * Returns real, database-derived analytics scoped strictly to the authenticated user
 * and optional owned notebookId / timeframe (7, 14, or 30 days).
 */
analyticsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;

    let notebookId: string | undefined;
    if (req.query.notebookId !== undefined && req.query.notebookId !== '') {
      if (typeof req.query.notebookId !== 'string' || !isValidEntityId(req.query.notebookId)) {
        return res.status(400).json({ error: 'Valid notebookId query parameter is required.' });
      }
      notebookId = req.query.notebookId.trim();
    }

    let days: 7 | 14 | 30 = 30;
    if (req.query.days !== undefined && req.query.days !== '') {
      const parsedDays = Number(req.query.days);
      if (!Number.isInteger(parsedDays) || !ALLOWED_DAYS.has(parsedDays)) {
        return res.status(400).json({ error: 'days query parameter must be 7, 14, or 30.' });
      }
      days = parsedDays as 7 | 14 | 30;
    }

    const analytics = await db.getAnalyticsOverview(userId, { notebookId, days });
    if (!analytics) {
      return res.status(404).json({ error: 'Notebook not found for your account.' });
    }

    return res.json({ analytics });
  } catch (err: any) {
    console.error('Get analytics error:', err);
    return res.status(500).json({ error: 'Failed to load learning analytics.' });
  }
});
