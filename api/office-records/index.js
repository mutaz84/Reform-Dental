'use strict';

const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');
const { getRequestUserId } = require('../shared/tenant');

// Office records: things an office keeps that used to live only in one browser - procedures,
// instrument service tickets, the assignment archive log and the task activity log. One row per
// record (dbo.OfficeRecords, created by database/office-records-migration.sql), saved one at a
// time so two people editing different records never overwrite each other. Each office sees and
// changes only its own rows (shared/office.js listScope).
//
//   GET    /api/office-records?kind=procedures            -> [{ key, data, modifiedDate }]
//   PUT    /api/office-records  { kind, key, data }        -> save one (add or replace)
//          /api/office-records  { kind, items: [{ key, data }, ...] }   -> save several
//   DELETE /api/office-records?kind=procedures&key=proc-1  -> remove one
//          /api/office-records  { kind, keys: [...] }      -> remove several

const KINDS = {
    'procedures': { max: 2000 },
    'instrument-tickets': { max: 10000 },
    'assignment-log': { max: 2000 },
    'task-activity': { max: 500 }
};
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_DATA_CHARS = 512 * 1024;
const MAX_BATCH = 200;
const TABLE_CACHE_MS = 60 * 1000;

let tableCache = { at: 0, ready: false };

async function tableReady(pool) {
    if (tableCache.ready && Date.now() - tableCache.at < TABLE_CACHE_MS) return true;
    const r = await pool.request().query(`
        SELECT CASE WHEN OBJECT_ID('dbo.OfficeRecords', 'U') IS NOT NULL
                     AND COL_LENGTH('dbo.OfficeRecords', 'SubscriptionId') IS NOT NULL THEN 1 ELSE 0 END AS Ready`);
    const ready = !!(r.recordset && r.recordset[0] && r.recordset[0].Ready);
    tableCache = { at: Date.now(), ready };
    return ready;
}

function parseBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') {
        try { const parsed = JSON.parse(body); return parsed && typeof parsed === 'object' ? parsed : {}; } catch (_) { return {}; }
    }
    return typeof body === 'object' ? body : {};
}

// -> { key, data } with data as a JSON string, or { error }
function cleanItem(raw) {
    const key = String(raw && raw.key != null ? raw.key : '').trim();
    if (!KEY_PATTERN.test(key)) return { error: 'Each record needs a key: letters, numbers, - _ . : (up to 120).' };
    const value = raw.data;
    if (value === null || typeof value !== 'object') return { error: `Record "${key}" has no data.` };
    let data;
    try { data = JSON.stringify(value); } catch (_) { return { error: `Record "${key}" can't be saved.` }; }
    if (data.length > MAX_DATA_CHARS) return { error: `Record "${key}" is too large.` };
    return { key, data };
}

module.exports = async function (context, req) {
    const headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Auth-Token'
    };
    const reply = (status, body) => { context.res = { status, headers, body }; };

    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers };
        return;
    }

    try {
        const pool = await getPool();
        if (!(await tableReady(pool))) {
            reply(503, { error: 'Office records are not set up yet. Run database/office-records-migration.sql.', code: 'OFFICE_RECORDS_MISSING' });
            return;
        }
        const scope = await listScope(pool, req, 'OfficeRecords');
        if (!scope.enabled) {
            reply(503, { error: 'Office records are not set up yet. Run database/office-records-migration.sql.', code: 'OFFICE_RECORDS_MISSING' });
            return;
        }

        const body = parseBody(req.body);
        const kind = String((req.query && req.query.kind) || body.kind || '').trim();
        const rules = KINDS[kind];
        if (!rules) {
            reply(400, { error: `Unknown kind. Use one of: ${Object.keys(KINDS).join(', ')}.` });
            return;
        }

        if (req.method === 'GET') {
            const result = await scope.bind(pool.request().input('kind', sql.NVarChar(50), kind)).query(`
                SELECT RecordKey, Data, ModifiedDate
                  FROM dbo.OfficeRecords
                 WHERE Kind = @kind AND IsDeleted = 0 AND ${scope.where()}
                 ORDER BY CreatedDate, Id`);
            const records = [];
            (result.recordset || []).forEach((row) => {
                try { records.push({ key: row.RecordKey, data: JSON.parse(row.Data), modifiedDate: row.ModifiedDate }); } catch (_) { /* skip unreadable */ }
            });
            reply(200, records);
            return;
        }

        if (!scope.canWrite) {
            reply(403, { error: 'Your account is not linked to an office yet.' });
            return;
        }
        const userId = getRequestUserId(req) || null;

        if (req.method === 'PUT') {
            const rawItems = Array.isArray(body.items) ? body.items : [body];
            if (!rawItems.length || rawItems.length > MAX_BATCH) {
                reply(400, { error: `Send between 1 and ${MAX_BATCH} records at a time.` });
                return;
            }
            const items = [];
            for (const raw of rawItems) {
                const item = cleanItem(raw);
                if (item.error) { reply(400, { error: item.error }); return; }
                items.push(item);
            }

            const tx = new sql.Transaction(pool);
            await tx.begin();
            try {
                for (const item of items) {
                    await scope.bind(new sql.Request(tx)
                        .input('kind', sql.NVarChar(50), kind)
                        .input('key', sql.NVarChar(120), item.key)
                        .input('data', sql.NVarChar(sql.MAX), item.data)
                        .input('sub', sql.Int, scope.insertValue())
                        .input('by', sql.Int, userId))
                        .query(`
                            MERGE dbo.OfficeRecords WITH (HOLDLOCK) AS t
                            USING (SELECT @kind AS Kind, @key AS RecordKey) AS s
                               ON t.Kind = s.Kind AND t.RecordKey = s.RecordKey AND ${scope.where('t')}
                            WHEN MATCHED THEN
                                UPDATE SET Data = @data, IsDeleted = 0, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @by
                            WHEN NOT MATCHED THEN
                                INSERT (SubscriptionId, Kind, RecordKey, Data, ModifiedBy) VALUES (@sub, @kind, @key, @data, @by);`);
                }
                const count = await scope.bind(new sql.Request(tx).input('kind', sql.NVarChar(50), kind)).query(`
                    SELECT COUNT(*) AS Total FROM dbo.OfficeRecords WHERE Kind = @kind AND IsDeleted = 0 AND ${scope.where()}`);
                const total = Number(count.recordset && count.recordset[0] && count.recordset[0].Total) || 0;
                if (total > rules.max) {
                    await tx.rollback();
                    reply(409, { error: `An office can keep up to ${rules.max} of these. Remove some first.`, code: 'OFFICE_RECORDS_FULL' });
                    return;
                }
                await tx.commit();
            } catch (err) {
                try { await tx.rollback(); } catch (_) { /* already rolled back */ }
                throw err;
            }
            reply(200, { saved: items.length });
            return;
        }

        if (req.method === 'DELETE') {
            const keys = (Array.isArray(body.keys) ? body.keys : [req.query && req.query.key])
                .map((k) => String(k == null ? '' : k).trim())
                .filter(Boolean);
            if (!keys.length || keys.length > MAX_BATCH || keys.some((k) => !KEY_PATTERN.test(k))) {
                reply(400, { error: `Name between 1 and ${MAX_BATCH} records to remove.` });
                return;
            }
            const request = scope.bind(pool.request().input('kind', sql.NVarChar(50), kind).input('by', sql.Int, userId));
            const names = keys.map((k, i) => { request.input(`k${i}`, sql.NVarChar(120), k); return `@k${i}`; });
            const result = await request.query(`
                UPDATE dbo.OfficeRecords
                   SET IsDeleted = 1, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @by
                 WHERE Kind = @kind AND RecordKey IN (${names.join(', ')}) AND IsDeleted = 0 AND ${scope.where()}`);
            reply(200, { removed: (result.rowsAffected && result.rowsAffected[0]) || 0 });
            return;
        }

        reply(405, { error: 'Method not allowed' });
    } catch (err) {
        context.log.error('Office records error:', err);
        reply(500, { error: err.message });
    }
};

module.exports._resetCache = () => { tableCache = { at: 0, ready: false }; };
module.exports.KINDS = KINDS;
module.exports = Object.assign(require('../shared/auth').withAuth(module.exports), { _resetCache: module.exports._resetCache, KINDS });
