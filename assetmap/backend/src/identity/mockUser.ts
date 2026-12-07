// MOCK_MODE: makes sure the fixed mock user exists, so rows keyed to it (net worth history, ...)
// don't violate foreign keys. Called at startup (runtime/processes.ts) through a lazy import.
import type { Pool } from 'pg'

export const MOCK_USER_ID = '00000000-0000-4000-a000-000000000001'

export async function ensureMockUser(pool: Pool): Promise<void> {
  await pool.query(`
    INSERT INTO users (id, name_encrypted, registered_at)
    VALUES ('${MOCK_USER_ID}', 'Mock User', NOW())
    ON CONFLICT (id) DO NOTHING
  `)
}
