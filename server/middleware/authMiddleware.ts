import { Request, Response, NextFunction } from 'express';
import { getSupabaseAdmin, isLocalInMemoryMode, pgQuery, ServiceConfigError } from '../db/supabaseClient';
import { inMemoryDb } from '../db/inMemoryDatabase';

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  degree: string;
  semester: string;
  university: string;
  avatar: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

export function extractBearerToken(authHeader: unknown): string | null {
  if (typeof authHeader !== 'string') return null;
  const trimmed = authHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;
  const token = trimmed.slice(7).trim();
  if (!token || token === 'null' || token === 'undefined') return null;
  return token;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({
        error: 'Authentication required. Please sign in to your StudyAI account.',
        code: 'AUTH_REQUIRED',
      });
      return;
    }

    if (isLocalInMemoryMode()) {
      const localUser = inMemoryDb.getUserBySessionToken(token);
      if (!localUser) {
        res.status(401).json({
          error: 'Your session is invalid or has expired. Please sign in again.',
          code: 'INVALID_SESSION',
        });
        return;
      }
      req.user = {
        id: localUser.id,
        email: localUser.email,
        name: localUser.name,
        avatar: localUser.avatar || 'ST',
        degree: localUser.degree,
        semester: localUser.semester,
        university: localUser.university,
      };
      next();
      return;
    }

    const supabaseAdmin = getSupabaseAdmin();
    const { data, error } = await supabaseAdmin.auth.getUser(token);

    if (error || !data?.user) {
      console.info('[AuthMiddleware] Unauthorized session rejected (401):', {
        route: req.originalUrl,
        code: error?.code || 'INVALID_SESSION',
      });
      res.status(401).json({
        error: 'Your session is invalid or has expired. Please sign in again.',
        code: 'INVALID_SESSION',
      });
      return;
    }

    const supaUser = data.user;
    const email = (supaUser.email || '').toLowerCase();
    const meta = (supaUser.user_metadata || {}) as Record<string, any>;
    const defaultName = email ? email.split('@')[0] : 'Student';
    const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : defaultName;
    const avatar =
      typeof meta.avatar === 'string' && meta.avatar.trim()
        ? meta.avatar.trim().slice(0, 2).toUpperCase()
        : name
            .split(' ')
            .filter(Boolean)
            .map((p) => p[0])
            .join('')
            .slice(0, 2)
            .toUpperCase() || 'ST';

    const degree =
      typeof meta.degree === 'string' && meta.degree.trim()
        ? meta.degree.trim()
        : 'Master of Computer Applications (MCA)';
    const semester =
      typeof meta.semester === 'string' && meta.semester.trim()
        ? meta.semester.trim()
        : 'Semester II';
    const university =
      typeof meta.university === 'string' && meta.university.trim()
        ? meta.university.trim()
        : 'Department of Computer Science';

    type UserRow = {
      id: string;
      email: string;
      name: string;
      avatar: string;
      degree: string;
      semester: string;
      university: string;
    };

    // Fast read-only lookup first; only insert if the auth trigger row is absent
    let profileRes = await pgQuery<UserRow>(
      `SELECT id, email, name, avatar, degree, semester, university
       FROM public.users
       WHERE id = $1
       LIMIT 1`,
      [supaUser.id]
    );

    let profileSource: 'found' | 'created' = 'found';
    if (!profileRes.rows[0]) {
      profileSource = 'created';
      profileRes = await pgQuery<UserRow>(
        `INSERT INTO public.users (id, email, name, avatar, degree, semester, university)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           email = COALESCE(NULLIF(EXCLUDED.email, ''), public.users.email)
         RETURNING id, email, name, avatar, degree, semester, university`,
        [supaUser.id, email, name, avatar, degree, semester, university]
      );
    }

    if (req.path === '/auth/me') {
      console.info('[AuthMiddleware] Session verified', {
        userId: supaUser.id,
        profileRecord: profileSource,
      });
    }

    const row = profileRes.rows[0];
    req.user = {
      id: row.id,
      email: row.email,
      name: row.name,
      avatar: row.avatar || avatar,
      degree: row.degree,
      semester: row.semester,
      university: row.university,
    };

    next();
  } catch (err: any) {
    if (err instanceof ServiceConfigError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    console.error('[AuthMiddleware] Backend database/verification error:', err?.message || err);
    res.status(500).json({
      error: 'Database error while verifying student profile session.',
      code: 'AUTH_DB_ERROR',
    });
  }
}
