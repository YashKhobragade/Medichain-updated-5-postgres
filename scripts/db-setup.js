#!/usr/bin/env node
// ============================================================
// Set up PostgreSQL for MediChain:   npm run db:setup
// ------------------------------------------------------------
// 1. Connects using the settings in .env.local (never prints them)
// 2. Creates the "medichain" database if it doesn't exist yet
// 3. Creates the tables from config/schema.sql (recreates them if they exist)
// 4. Copies everything in data/*.json into the tables
// 5. Checks the copy: same rows, and every ledger hash still matches
// Safe to run again: your data stays in data/*.json and is copied back in.
// ============================================================

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const sync = require('../lib/pgSync');

const root = path.join(__dirname, '..');
const say = m => console.log(`\x1b[36m[db-setup]\x1b[0m ${m}`);
const fail = m => { console.error(`\x1b[31m[db-setup]\x1b[0m ${m}`); process.exit(1); };

// --- read .env.local / .env without printing anything from them ---
for (const name of ['.env.local', '.env']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!m || process.env[m[1]] !== undefined) continue;
        process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
}

function settings(database) {
    // Same rule as lib/pgStore.ts: DB_* settings win when DB_PASSWORD is set
    if (process.env.DB_PASSWORD || !process.env.DATABASE_URL) {
        return {
            host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'),
            database: database || process.env.DB_NAME || 'medichain', user: process.env.DB_USER || 'postgres',
            password: process.env.DB_PASSWORD || 'postgres', connectionTimeoutMillis: 5000,
        };
    }
    const url = new URL(process.env.DATABASE_URL);
    if (database) url.pathname = '/' + database;
    return { connectionString: url.toString(), connectionTimeoutMillis: 5000 };
}
const dbName = () => process.env.DB_PASSWORD || !process.env.DATABASE_URL
    ? (process.env.DB_NAME || 'medichain')
    : decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1) || 'medichain');

function explain(e) {
    if (e.code === 'ECONNREFUSED') return 'PostgreSQL is not running on that host/port. Start it (Windows: Services → postgresql-x64-18 → Start) and try again.';
    if (e.code === '28P01') return 'Wrong PostgreSQL password. Put the password you chose when installing PostgreSQL in DB_PASSWORD in .env.local.';
    if (e.code === 'ENOTFOUND') return 'The database host name was not found. Use DB_HOST=localhost.';
    return e.message;
}

const readJson = (file, fallback) => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'data', file), 'utf8')); } catch { return fallback; }
};

(async () => {
    // 1-2. connect, creating the database if needed
    let client = new Client(settings());
    try {
        await client.connect();
    } catch (e) {
        if (e.code !== '3D000') fail(explain(e));
        const name = dbName();
        if (!/^[A-Za-z0-9_]+$/.test(name)) fail(`Database "${name}" does not exist. Create it in pgAdmin, then run this again.`);
        say(`Database "${name}" does not exist yet, creating it...`);
        const admin = new Client(settings('postgres'));
        try { await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); } catch (e2) { fail(explain(e2)); } finally { await admin.end().catch(() => { }); }
        client = new Client(settings());
        try { await client.connect(); } catch (e3) { fail(explain(e3)); }
    }
    say(`Connected to database "${dbName()}".`);

    // 3. tables
    await client.query(fs.readFileSync(path.join(root, 'config', 'schema.sql'), 'utf8'));
    say('Tables created: companies, users, products, product_batches, ledger_entries, tracking_events, wallet_links, chain_receipts.');

    // 4. copy data/*.json
    const json = {
        users: readJson('users.json', []), batches: readJson('batches.json', []), ledger: readJson('ledger.json', []),
        wallets: readJson('wallet-links.json', []), receipts: readJson('chain-tx.json', {}),
    };
    await client.query('BEGIN');
    const { added, warning } = await sync.importJson(client, json, []);
    await client.query('COMMIT');
    if (warning) say(`Warning: ${warning}`);

    // 5. check the copy
    const db = await sync.loadAll(client);
    await client.end();
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const ledgerKey = e => [e.seq, e.type, e.batchId, e.from, e.fromType, e.to, e.toType, e.location, e.at, e.by ?? '', e.ref ?? '', e.prevHash, e.hash];
    const problems = [];
    if (db.users.length !== json.users.length) problems.push(`users: ${db.users.length} in PostgreSQL, ${json.users.length} in users.json`);
    if (db.batches.length !== json.batches.length) problems.push(`batches: ${db.batches.length} in PostgreSQL, ${json.batches.length} in batches.json`);
    if (!same(db.ledger.map(ledgerKey), [...json.ledger].sort((a, b) => a.seq - b.seq).map(ledgerKey))) problems.push('ledger entries differ from ledger.json');
    const sorted = list => list.map(o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null).sort()));
    if (!same(sorted(db.wallets), sorted(json.wallets))) problems.push('wallet links differ from wallet-links.json');
    if (Object.keys(db.receipts).length !== Object.keys(json.receipts).length) problems.push('blockchain receipts differ from chain-tx.json');

    const brokenJson = sync.brokenAt(json.ledger);
    const brokenDb = sync.brokenAt(db.ledger);
    if (brokenJson !== brokenDb) problems.push(`ledger hash check differs (ledger.json: ${brokenJson ?? 'ok'}, PostgreSQL: ${brokenDb ?? 'ok'})`);

    say(`Copied: ${added.users} users, ${added.batches} batches, ${added.ledger} ledger entries, ${added.wallets} wallet links, ${added.receipts} blockchain receipts.`);
    if (problems.length) fail('The copy does not match data/*.json:\n  - ' + problems.join('\n  - '));
    say(brokenDb === null
        ? `Ledger check passed: all ${db.ledger.length} hashes match, exactly as in data/ledger.json.`
        : `Ledger check: entry #${brokenDb} was already edited in data/ledger.json, so verification will show "tampered" just like before.`);
    if (process.env.USE_DATABASE !== 'true') say('Last step: set USE_DATABASE=true in .env.local, then start the app (npm run demo).');
    else say('All done. Start the app with: npm run demo');
})().catch(e => fail(explain(e)));
