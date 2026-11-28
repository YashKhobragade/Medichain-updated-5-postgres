// ============================================================
// Where MediChain keeps its data (server only)
// ------------------------------------------------------------
// USE_DATABASE=true  → PostgreSQL is the database. At the start of
//   each request the data is loaded from PostgreSQL, and every save
//   is written to PostgreSQL. data/*.json is still written as a
//   backup copy.
// USE_DATABASE=false, or PostgreSQL not reachable → the app uses
//   data/*.json exactly as before.
//
// The rest of the app doesn't change: lib/localUsers, localBatches,
// shipments, walletLinks and chainTx ask dbData() for the data and
// call dbWrite.* when they save.
// ============================================================

import fs from 'fs';
import path from 'path';
import { Pool, type PoolClient } from 'pg';
import { DEMO_COMPANIES } from '@/utils/demo';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sync = require('./pgSync');

export interface StoreData {
    users: any[];
    batches: any[];
    ledger: any[];
    wallets: any[];
    receipts: Record<string, any>;
}

const WANTED = process.env.USE_DATABASE === 'true';
const RETRY_MS = 15_000;   // after a failed connection, try PostgreSQL again after this long
const RELOAD_MS = 1_000;   // reload from PostgreSQL at most once a second

interface State {
    mode: 'json' | 'db';
    pool: Pool | null;
    data: StoreData | null;
    loadedAt: number;
    failedAt: number;
    queue: Promise<void>;
    warned: boolean;
}
const g = globalThis as any;
const S: State = g.__medichainStore ?? (g.__medichainStore = { mode: 'json', pool: null, data: null, loadedAt: 0, failedAt: 0, queue: Promise.resolve(), warned: false });

function pool(): Pool {
    if (!S.pool) {
        const common = { max: 5, connectionTimeoutMillis: 2000, idleTimeoutMillis: 30000 };
        // DB_* settings win when DB_PASSWORD is set (no URL-encoding problems with special characters)
        S.pool = process.env.DB_PASSWORD || !process.env.DATABASE_URL
            ? new Pool({
                ...common,
                host: process.env.DB_HOST || 'localhost',
                port: parseInt(process.env.DB_PORT || '5432'),
                database: process.env.DB_NAME || 'medichain',
                user: process.env.DB_USER || 'postgres',
                password: process.env.DB_PASSWORD || 'postgres',
            })
            : new Pool({ ...common, connectionString: process.env.DATABASE_URL });
        S.pool.on('error', err => console.error('[db] PostgreSQL connection error:', err.message));
    }
    return S.pool;
}

/** Forget the JSON copies cached in memory, so JSON mode re-reads data/*.json. */
function dropJsonCaches() {
    delete g.DEMO_DB_MOCK;
    delete g.__medichainLedger;
    delete g.__medichainChainTx;
}

function useJson(reason: string) {
    if (S.mode === 'db' || !S.warned) console.warn(`[db] Using data/*.json: ${reason}`);
    S.warned = true;
    S.mode = 'json';
    S.data = null;
    S.failedAt = Date.now();
    dropJsonCaches();
}

function readJson(file: string, fallback: any) {
    try { return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', file), 'utf8')); } catch { return fallback; }
}

async function inTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool().connect();
    try {
        await c.query('BEGIN');
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
    } catch (e) {
        await c.query('ROLLBACK').catch(() => { });
        throw e;
    } finally {
        c.release();
    }
}

/**
 * Call at the start of every API route that reads or saves data.
 * Loads the latest data from PostgreSQL (when it's on); otherwise does nothing.
 */
export async function dbReady(): Promise<void> {
    if (!WANTED) return;
    if (S.mode === 'json' && Date.now() - S.failedAt < RETRY_MS) return;
    await S.queue; // let earlier saves finish first
    if (S.mode === 'db' && S.data && Date.now() - S.loadedAt < RELOAD_MS) return;
    try {
        const c = await pool().connect();
        try {
            if (S.mode !== 'db') {
                // (Re)connected: copy anything saved to data/*.json while PostgreSQL was off
                await c.query('BEGIN');
                const { added, warning } = await sync.importJson(c, {
                    users: readJson('users.json', []), batches: readJson('batches.json', []), ledger: readJson('ledger.json', []),
                    wallets: readJson('wallet-links.json', []), receipts: readJson('chain-tx.json', {}),
                }, DEMO_COMPANIES);
                await c.query('COMMIT');
                if (warning) console.warn('[db]', warning);
                const n = Object.values(added as Record<string, number>).reduce((a, b) => a + b, 0);
                console.log(`[db] Connected to PostgreSQL${n ? ` (copied ${n} new rows from data/*.json)` : ''}`);
            }
            S.data = await sync.loadAll(c);
            S.loadedAt = Date.now();
            S.mode = 'db';
            S.warned = false;
        } catch (e) {
            await c.query('ROLLBACK').catch(() => { });
            throw e;
        } finally {
            c.release();
        }
    } catch (e: any) {
        useJson(e?.code === '42P01' ? 'the tables are missing (run: node scripts/db-setup.js)' : `PostgreSQL is not reachable (${e?.message ?? e})`);
    }
}

/** The data loaded from PostgreSQL, or null when the app is using data/*.json. */
export function dbData(): StoreData | null {
    return S.mode === 'db' ? S.data : null;
}

export function usingDatabase(): boolean {
    return S.mode === 'db';
}

/** Queue a save to PostgreSQL. Saves run one at a time, in order; dbReady() waits for them. */
function persist(what: string, fn: (c: PoolClient) => Promise<void>) {
    S.queue = S.queue
        .then(() => (S.mode === 'db' ? inTransaction(fn) : undefined))
        .catch((e: any) => {
            // The JSON copy already has this change; it is copied in when PostgreSQL is back
            console.error(`[db] Could not save ${what} to PostgreSQL:`, e?.message ?? e);
            useJson('a save failed');
        });
}

/** Also keep data/*.json up to date, as a backup copy. */
export function writeJsonCopy(file: string, value: unknown) {
    try {
        const p = path.join(process.cwd(), 'data', file);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, JSON.stringify(value, null, 2));
    } catch { /* read-only host: PostgreSQL still has it */ }
}

export const dbWrite = {
    user: (u: any) => persist(`user ${u.email}`, async c => { await sync.insertUser(c, u); }),
    batch: (b: any) => persist(`batch ${b.batch_id}`, async c => { await sync.insertBatch(c, b); }),
    ledger: (e: any) => persist(`ledger entry #${e.seq}`, c => sync.insertLedger(c, e)),
    wallets: (list: any[]) => persist('wallet links', c => sync.replaceWallets(c, list)),
    receipt: (key: string, r: any) => persist(`receipt ${key}`, c => sync.upsertReceipt(c, key, r)),
};
