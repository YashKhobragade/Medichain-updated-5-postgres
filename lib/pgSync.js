// ============================================================
// PostgreSQL read/write helpers (server only, plain JavaScript)
// ------------------------------------------------------------
// Shared by the app (lib/pgStore.ts) and by scripts/db-setup.js,
// so the website and the setup script save data the same way.
// Every function takes a connected `pg` client.
// ============================================================

const crypto = require('crypto');

const GENESIS = '0'.repeat(64);
const ROLE_KIND = { manufacturer: 'Manufacturer', distributor: 'Distributor', vendor: 'Pharmacy', hospital: 'Hospital' };

/** Same hash as lib/shipments.ts — fixed field order. */
function hashOf(e) {
    const body = [e.seq, e.type, e.batchId, e.from, e.fromType, e.to, e.toType, e.location, e.at, e.by, e.ref ?? '', e.prevHash].join('|');
    return crypto.createHash('sha256').update(body).digest('hex');
}

/** Recompute every hash; returns the first seq that doesn't match, or null. */
function brokenAt(list) {
    let prev = GENESIS;
    for (const e of list) {
        const { hash, ...rest } = e;
        if (e.prevHash !== prev || hashOf(rest) !== hash) return e.seq;
        prev = hash;
    }
    return null;
}

const num = v => (Number.isFinite(Number(v)) && v !== '' && v !== null && v !== undefined ? Math.trunc(Number(v)) : null);
const str = v => (v === undefined || v === null ? null : String(v));

// ---------- writes ----------

async function upsertCompany(c, name, type, location) {
    if (!name) return null;
    const { rows } = await c.query(
        `INSERT INTO companies (company_name, company_type, location) VALUES ($1, $2, $3)
         ON CONFLICT (company_name) DO UPDATE SET company_type = COALESCE(companies.company_type, EXCLUDED.company_type)
         RETURNING id`,
        [name, type || null, location || null]);
    return rows[0].id;
}

/** Returns true when the user was added (false if that id or email already exists). */
async function insertUser(c, u) {
    const companyId = u.company ? await upsertCompany(c, u.company, ROLE_KIND[u.role] || null, null) : null;
    const r = await c.query(
        `INSERT INTO users (id, company_id, email, password_hash, full_name, role, company)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [u.id, companyId, u.email, u.password_hash || '', u.full_name || u.email, u.role, u.company ?? null]);
    return r.rowCount > 0;
}

/** Returns true when the batch was added. */
async function insertBatch(c, b) {
    const name = b.product_name || b.product_id || 'Unknown product';
    const { rows: p } = await c.query(
        `INSERT INTO products (product_name, product_category, sku) VALUES ($1, $2, $3)
         ON CONFLICT (product_name, (COALESCE(sku, ''))) DO UPDATE SET product_category = COALESCE(products.product_category, EXCLUDED.product_category)
         RETURNING id`,
        [name, b.product_category || null, b.sku || null]);
    const r = await c.query(
        `INSERT INTO product_batches (batch_id, product_id, product_name, product_category, sku, manufacturer_name, manufacturer_address,
            quantity, production_date, expiry_date, origin_location, status, trust_score, created_by, created_at, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (batch_id) DO NOTHING`,
        [b.batch_id, p[0].id, name, str(b.product_category), str(b.sku), str(b.manufacturer_name), str(b.manufacturer_address),
            num(b.quantity), str(b.production_date || b.manufacturing_date), str(b.expiry_date), str(b.origin_location),
            str(b.status), num(b.trust_score), str(b.created_by), str(b.created_at), JSON.stringify(b)]);
    if (r.rowCount > 0) {
        await c.query(
            `INSERT INTO tracking_events (batch_id, event_type, actor_name, stage, location, at, signed_by, metadata)
             VALUES ($1, 'CREATED', $2, 'Manufacturer', $3, $4, $5, $6)`,
            [b.batch_id, str(b.manufacturer_name), str(b.origin_location), str(b.created_at), str(b.created_by),
                JSON.stringify({ quantity: b.quantity ?? null, expiry_date: b.expiry_date ?? null })]);
    }
    return r.rowCount > 0;
}

async function insertLedger(c, e) {
    await c.query(
        `INSERT INTO ledger_entries (seq, type, batch_id, from_party, from_type, to_party, to_type, location, at, signed_by, ref, prev_hash, hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [e.seq, e.type, e.batchId, e.from, e.fromType, e.to, e.toType, e.location ?? '', e.at, e.by ?? null, e.ref ?? null, e.prevHash, e.hash]);
    await c.query(
        `INSERT INTO tracking_events (batch_id, event_type, actor_name, stage, location, at, ledger_seq, signed_by, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [e.batchId, e.type === 'SENT' ? 'TRANSFERRED' : 'RECEIVED', e.type === 'SENT' ? e.from : e.to, e.toType, e.location ?? '', e.at,
            e.seq, e.by ?? null, JSON.stringify({ from: e.from, to: e.to, ref: e.ref ?? null, hash: e.hash })]);
}

async function replaceWallets(c, list) {
    await c.query('DELETE FROM wallet_links');
    for (let i = 0; i < list.length; i++) {
        const w = list[i];
        await c.query(
            `INSERT INTO wallet_links (pos, company, role, address, source, linked_by, linked_at, approved_tx, approved_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [i, w.company, w.role, w.address, w.source || 'app', w.linkedBy ?? null, w.linkedAt ?? null, w.approvedTx ?? null, w.approvedAt ?? null]);
    }
}

async function upsertReceipt(c, key, r) {
    await c.query(
        `INSERT INTO chain_receipts (key, tx_hash, network, chain_id, at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (key) DO UPDATE SET tx_hash = EXCLUDED.tx_hash, network = EXCLUDED.network, chain_id = EXCLUDED.chain_id, at = EXCLUDED.at`,
        [key, r.txHash, r.network ?? null, r.chainId ?? null, r.at ?? null]);
}

// ---------- reads: rebuild exactly the objects the app keeps in data/*.json ----------

async function loadAll(c) {
    // one query at a time: a single client can't run queries in parallel
    const u = await c.query('SELECT id, email, full_name, role, company, password_hash FROM users ORDER BY pos');
    const b = await c.query('SELECT data FROM product_batches ORDER BY pos');
    const l = await c.query('SELECT * FROM ledger_entries ORDER BY seq');
    const w = await c.query('SELECT * FROM wallet_links ORDER BY pos');
    const r = await c.query('SELECT * FROM chain_receipts ORDER BY pos');
    const users = u.rows.map(x => ({ id: x.id, email: x.email, full_name: x.full_name, role: x.role, company: x.company, password_hash: x.password_hash }));
    const batches = b.rows.map(x => x.data);
    const ledger = l.rows.map(x => {
        const e = {
            type: x.type, batchId: x.batch_id, from: x.from_party, fromType: x.from_type, to: x.to_party, toType: x.to_type,
            location: x.location, at: x.at, by: x.signed_by ?? undefined, seq: x.seq, prevHash: x.prev_hash, hash: x.hash,
        };
        if (x.ref !== null) e.ref = x.ref;
        if (e.by === undefined) delete e.by;
        return e;
    });
    const wallets = w.rows.map(x => {
        const e = { company: x.company, role: x.role, address: x.address, source: x.source };
        if (x.linked_by !== null) e.linkedBy = x.linked_by;
        if (x.linked_at !== null) e.linkedAt = x.linked_at;
        if (x.approved_tx !== null) e.approvedTx = x.approved_tx;
        if (x.approved_at !== null) e.approvedAt = x.approved_at;
        return e;
    });
    const receipts = {};
    for (const x of r.rows) receipts[x.key] = { txHash: x.tx_hash, network: x.network, chainId: x.chain_id, at: x.at };
    return { users, batches, ledger, wallets, receipts };
}

// ---------- copy data/*.json into PostgreSQL (adds what is missing, never deletes) ----------

/**
 * json: { users, batches, ledger, wallets, receipts }, demoCompanies: [{ company_name, company_type, location }]
 * Returns counts of rows added, plus a warning if the JSON ledger and the database ledger disagree.
 */
async function importJson(c, json, demoCompanies = []) {
    const added = { companies: 0, users: 0, batches: 0, ledger: 0, wallets: 0, receipts: 0 };
    let warning = null;
    for (const co of demoCompanies) await upsertCompany(c, co.company_name, co.company_type, co.location);

    for (const u of json.users || []) if (await insertUser(c, u)) added.users++;
    for (const b of json.batches || []) if (b && b.batch_id && await insertBatch(c, b)) added.batches++;

    // Ledger: only entries that continue the database's chain are added
    const { rows } = await c.query('SELECT seq, hash FROM ledger_entries ORDER BY seq DESC LIMIT 1');
    let lastSeq = rows[0] ? rows[0].seq : 0;
    let lastHash = rows[0] ? rows[0].hash.trim() : GENESIS;
    const ledger = [...(json.ledger || [])].sort((a, b) => a.seq - b.seq);
    const dbHashes = new Map((await c.query('SELECT seq, hash FROM ledger_entries')).rows.map(r => [r.seq, r.hash.trim()]));
    for (const e of ledger) {
        if (e.seq <= lastSeq) {
            if (!warning && dbHashes.get(e.seq) !== e.hash) {
                warning = `data/ledger.json and the database have different entries from #${e.seq} on (the app was used with USE_DATABASE switched off). The database copy is kept. To use the JSON copy instead, run: npm run db:setup`;
            }
            continue;
        }
        if (warning || e.seq !== lastSeq + 1 || e.prevHash !== lastHash) {
            warning = warning || `Ledger entry #${e.seq} in data/ledger.json does not continue the database's chain, so it was not copied. To use the JSON copy instead, run: npm run db:setup`;
            break;
        }
        await insertLedger(c, e);
        lastSeq = e.seq; lastHash = e.hash; added.ledger++;
    }

    // Wallet links: add missing companies; a newer link/approval in JSON replaces the database copy
    const db = (await loadAll(c)).wallets;
    const stamp = w => w.approvedAt || w.linkedAt || '';
    let changed = false;
    for (const w of json.wallets || []) {
        const i = db.findIndex(x => x.company.toLowerCase() === w.company.toLowerCase());
        if (i < 0) { db.push(w); changed = true; added.wallets++; }
        else if (stamp(w) > stamp(db[i])) { db[i] = w; changed = true; added.wallets++; }
    }
    if (changed) await replaceWallets(c, db);

    for (const [key, r] of Object.entries(json.receipts || {})) {
        const x = await c.query('INSERT INTO chain_receipts (key, tx_hash, network, chain_id, at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING',
            [key, r.txHash, r.network ?? null, r.chainId ?? null, r.at ?? null]);
        added.receipts += x.rowCount;
    }
    return { added, warning };
}

module.exports = { GENESIS, hashOf, brokenAt, insertUser, insertBatch, insertLedger, replaceWallets, upsertReceipt, loadAll, importJson, upsertCompany };
