import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { config } from '../config';

export class ServiceConfigError extends Error {
  public readonly statusCode: number = 503;
  public readonly code: string;

  constructor(message: string, code: string = 'SUPABASE_NOT_CONFIGURED') {
    super(message);
    this.name = 'ServiceConfigError';
    this.code = code;
  }
}

let cachedSupabaseAdmin: SupabaseClient | null = null;
let cachedPool: Pool | null = null;
let warnedPoolerPort = false;

export function getMissingServerEnvVars(): string[] {
  const missing: string[] = [];
  const supaUrlUpper = (config.SUPABASE_URL || '').toUpperCase();
  const serviceKeyUpper = (config.SUPABASE_SERVICE_ROLE_KEY || '').toUpperCase();
  const dbUrlUpper = (config.DATABASE_URL || '').toUpperCase();
  if (
    !config.SUPABASE_URL ||
    !/^https?:\/\//i.test(config.SUPABASE_URL) ||
    supaUrlUpper.includes('YOUR_PROJECT_REF')
  ) {
    missing.push('SUPABASE_URL');
  }
  if (
    !config.SUPABASE_SERVICE_ROLE_KEY ||
    serviceKeyUpper.includes('YOUR_SUPABASE_SERVICE_ROLE_KEY') ||
    config.SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_publishable_')
  ) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY');
  }
  if (
    !config.DATABASE_URL ||
    dbUrlUpper.includes('YOUR_PROJECT_REF') ||
    dbUrlUpper.includes('YOUR_DB_PASSWORD')
  ) {
    missing.push('DATABASE_URL');
  }
  return missing;
}

export function isSupabaseBackendConfigured(): boolean {
  return getMissingServerEnvVars().length === 0;
}

/**
 * In-memory fallback is strictly disabled in production and on Vercel.
 * Locally, it only activates if explicitly opted-in via ALLOW_IN_MEMORY_FALLBACK=true
 * and Supabase environment variables are not configured.
 */
export function isLocalInMemoryMode(): boolean {
  if (config.IS_VERCEL || config.IS_PRODUCTION) {
    return false;
  }
  return config.ALLOW_IN_MEMORY_FALLBACK && !isSupabaseBackendConfigured();
}

export function getSupabaseAdmin(): SupabaseClient {
  if (config.SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_publishable_')) {
    throw new ServiceConfigError(
      'SUPABASE_SERVICE_ROLE_KEY cannot be a publishable key (sb_publishable_...). Provide your Supabase Secret key (sb_secret_...) or legacy service_role key.',
      'SUPABASE_INVALID_SERVER_KEY'
    );
  }

  if (
    !config.SUPABASE_URL ||
    !/^https?:\/\//i.test(config.SUPABASE_URL) ||
    !config.SUPABASE_SERVICE_ROLE_KEY ||
    config.SUPABASE_URL.toUpperCase().includes('YOUR_PROJECT_REF') ||
    config.SUPABASE_SERVICE_ROLE_KEY.toUpperCase().includes('YOUR_SUPABASE_SERVICE_ROLE_KEY')
  ) {
    throw new ServiceConfigError(
      `Supabase server credentials are missing or invalid (${getMissingServerEnvVars().join(', ')}). Configure your Supabase project environment variables before continuing.`,
      'SUPABASE_NOT_CONFIGURED'
    );
  }

  if (!cachedSupabaseAdmin) {
    cachedSupabaseAdmin = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
  }

  return cachedSupabaseAdmin;
}

function resolveSslOptions(connectionString: string) {
  const isLocal =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1');
  if (isLocal) {
    return undefined;
  }
  if (config.DATABASE_SSL_CA) {
    return {
      ca: config.DATABASE_SSL_CA.replace(/\\n/g, '\n'),
      rejectUnauthorized: true,
    };
  }
  return {
    rejectUnauthorized: config.DATABASE_SSL_REJECT_UNAUTHORIZED,
  };
}

function buildPgPoolConfig(connectionString: string) {
  const ssl = resolveSslOptions(connectionString);
  const max = config.IS_VERCEL ? 2 : 10;
  const idleTimeoutMillis = config.IS_VERCEL ? 10000 : 20000;
  const connectionTimeoutMillis = 10000;

  if (
    config.IS_VERCEL &&
    !warnedPoolerPort &&
    connectionString.includes(':5432') &&
    connectionString.includes('supabase')
  ) {
    warnedPoolerPort = true;
    console.warn(
      '[Database] DATABASE_URL appears to use port 5432 on Vercel. For serverless deployments, Supabase Supavisor Transaction Pooler (port 6543, pooler.supabase.com) is strongly recommended.'
    );
  }

  try {
    // Verify standard URL parsing first
    new URL(connectionString);
    return {
      connectionString,
      max,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      ssl,
    };
  } catch {
    // Fallback parser when password contains unencoded special characters like '@' or '#'
    const match = connectionString.match(
      /^postgres(?:ql)?:\/\/([^:]+):(.+)@([^@/?#]+?)(?::(\d+))?\/([^?#]+)(?:\?.*)?$/i
    );
    if (match) {
      const [, rawUser, rawPassword, host, portStr, database] = match;
      const safeDecode = (val: string) => {
        try {
          return decodeURIComponent(val);
        } catch {
          return val;
        }
      };
      return {
        user: safeDecode(rawUser),
        password: safeDecode(rawPassword),
        host,
        port: portStr ? parseInt(portStr, 10) : 5432,
        database: safeDecode(database),
        max,
        idleTimeoutMillis,
        connectionTimeoutMillis,
        ssl,
      };
    }

    return {
      connectionString,
      max,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      ssl,
    };
  }
}

export function getPgPool(): Pool {
  const dbUrlUpper = (config.DATABASE_URL || '').toUpperCase();
  if (
    !config.DATABASE_URL ||
    dbUrlUpper.includes('YOUR_PROJECT_REF') ||
    dbUrlUpper.includes('YOUR_DB_PASSWORD')
  ) {
    throw new ServiceConfigError(
      'DATABASE_URL is missing or contains a placeholder value. Configure your Supabase PostgreSQL connection string.',
      'SUPABASE_NOT_CONFIGURED'
    );
  }

  if (!cachedPool) {
    cachedPool = new Pool(buildPgPoolConfig(config.DATABASE_URL));
    cachedPool.on('error', (err) => {
      console.error('[PostgreSQL Pool Error]', err);
    });
  }

  return cachedPool;
}

export async function pgQuery<T extends QueryResultRow = any>(
  text: string,
  params: any[] = []
): Promise<QueryResult<T>> {
  const pool = getPgPool();
  return pool.query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('[PostgreSQL Rollback Error]', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

export function validateEmbeddingVector(vector: number[], label: string = 'vector'): number[] {
  if (!Array.isArray(vector) || vector.length !== config.DEFAULT_EMBEDDING_DIM) {
    throw new Error(
      `Expected ${config.DEFAULT_EMBEDDING_DIM}-dimensional ${label}, got length ${vector?.length ?? 0}.`
    );
  }
  let normSq = 0;
  const sanitized = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const val = vector[i];
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid non-finite component at index ${i} in ${label}.`);
    }
    normSq += val * val;
    sanitized[i] = Number(val.toFixed(8));
  }
  if (normSq <= 1e-12) {
    throw new Error(`Refusing to store empty or zero-valued ${label}.`);
  }
  return sanitized;
}

export function formatVectorLiteral(vector: number[]): string {
  const sanitized = validateEmbeddingVector(vector, 'embedding vector');
  return `[${sanitized.join(',')}]`;
}

export async function testDatabaseConnection(): Promise<{ ok: boolean; pgvectorEnabled: boolean; error?: string }> {
  if (isLocalInMemoryMode()) {
    return {
      ok: false,
      pgvectorEnabled: false,
      error: 'Running in explicit local demo fallback mode (ALLOW_IN_MEMORY_FALLBACK=true)',
    };
  }
  const missing = getMissingServerEnvVars();
  if (missing.length > 0) {
    return {
      ok: false,
      pgvectorEnabled: false,
      error: `Missing server configuration: ${missing.join(', ')}`,
    };
  }
  try {
    const res = await pgQuery<{ ok: number; has_vector: boolean }>(
      `SELECT 1 AS ok, EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector') AS has_vector`
    );
    return {
      ok: res.rows[0]?.ok === 1,
      pgvectorEnabled: Boolean(res.rows[0]?.has_vector),
    };
  } catch (err: any) {
    return {
      ok: false,
      pgvectorEnabled: false,
      error: err?.message || 'Database connection failed',
    };
  }
}
