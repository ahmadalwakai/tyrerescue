import 'server-only';
import { Pool, type PoolClient } from '@neondatabase/serverless';
import { StripePaymentConflict } from '@/lib/stripe';

/** How long a request waits for another in-flight payment action on the same key. */
const LOCK_WAIT = '15s';
const LOCK_NOT_AVAILABLE = '55P03';

/** Serialize payment creation across Vercel instances, including iOS/web retries. */
export async function withStripePaymentLock<T>(key: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    // Bound only the wait for this lock: a stuck holder must surface as a
    // retryable conflict, not a request hanging until the platform timeout.
    // The setting is reset so the callback's own queries keep their defaults.
    await client.query(`SET lock_timeout = '${LOCK_WAIT}'`);
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`tyrerescue:payment:${key}`]);
    } catch (error) {
      if ((error as { code?: string }).code === LOCK_NOT_AVAILABLE) {
        throw new StripePaymentConflict('Another payment action for this booking is still in progress. Try again shortly.');
      }
      throw error;
    }
    await client.query('RESET lock_timeout');
    return await work(client);
  } finally {
    // Destroy the dedicated connection so session locks cannot escape to a
    // reused connection, including when the callback throws.
    client.release(true);
    await pool.end();
  }
}
