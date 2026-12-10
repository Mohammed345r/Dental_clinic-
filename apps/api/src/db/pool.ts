import pg from 'pg';
import { config } from '../config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
/** A transaction client; afterCommit runs work once the transaction has committed (set by db/tx.ts). */
export type Db = pg.PoolClient & { afterCommit?: (fn: () => void) => void };
