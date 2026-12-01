'use strict';

const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');
const { getRequestUserId } = require('../shared/tenant');
const permissions = require('../shared/permissions');
const { CORS_HEADERS } = require('../shared/auth');

// Patient form designs (the Patient Forms page). Each office keeps its own (dbo.PatientForms,
// created by database/patient-forms-migration.sql).
//   GET    /api/patient-forms                 -> [{ key, name, design, modifiedDate }]
//   PUT    /api/patient-forms  { key, name, design }   save (add or replace)
//   DELETE /api/patient-forms?key=...          remove (forms already sent keep their own copy)

const KEY = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_DESIGN_CHARS = 3 * 1024 * 1024;
const MAX_FORMS = 300;
const TABLE_CACHE_MS = 60 * 1000;
let tableCache = { at: 0, ready: false };

async function tablesReady(pool) {
    if (tableCache.ready && Date.now() - tableCache.at < TABLE_CACHE_MS) return true;
    const r = await pool.request().query(`
        SELECT CASE WHEN OBJECT_ID('dbo.PatientForms', 'U') IS NOT NULL
                     AND COL_LENGTH('dbo.PatientForms', 'SubscriptionId') IS NOT NULL
                     AND OBJECT_ID('dbo.PatientFormRequests', 'U') IS NOT NULL THEN 1 ELSE 0 END AS Ready`);
    const ready = !!(r.recordset && r.recordset[0] && r.recordset[0].Ready);
    tableCache = { at: Date.now(), ready };
    return ready;
}

function parseBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') { try { const p = JSON.parse(body); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; } }
    return typeof body === 'object' ? body : {};
}

// A design must look like one: pages with elements. The page that shows it checks the rest.
function checkDesign(design) {
    if (!design || typeof design !== 'object' || Array.isArray(design)) return 'The form is missing.';
    if (!Array.isArray(design.pages) || !design.pages.length || design.pages.length > 30) return 'A form has 1 to 30 pages.';
    for (const page of design.pages) {
        if (!page || !Array.isArray(page.elements) || page.elements.length > 400) return 'A page can hold up to 400 items.';
    }
    return '';
}

module.exports = async function (context, req) {
    const headers = Object.assign({}, CORS_HEADERS, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers, body }; };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }

    try {
        const pool = await getPool();
        if (!(await tablesReady(pool))) {
            reply(503, { error: 'Patient forms are not set up yet. Run database/patient-forms-migration.sql.', code: 'PATIENT_FORMS_MISSING' });
            return;
        }
        const scope = await listScope(pool, req, 'PatientForms');

        if (req.method === 'GET') {
            if (!(await permissions.requirePermission(context, pool, req, 'patient_forms', 'view', headers, 'readonly'))) return;
            const result = await scope.bind(pool.request()).query(`
                SELECT FormKey, Name, Design, ModifiedDate
                  FROM dbo.PatientForms
                 WHERE IsDeleted = 0 AND ${scope.where()}
                 ORDER BY ModifiedDate DESC, Id DESC`);
            const rows = [];
            (result.recordset || []).forEach((row) => {
                try { rows.push({ key: row.FormKey, name: row.Name, design: JSON.parse(row.Design), modifiedDate: row.ModifiedDate }); } catch (_) { /* unreadable: skip */ }
            });
            reply(200, rows);
            return;
        }

        if (!scope.canWrite) { reply(403, { error: 'Your account is not linked to an office yet.' }); return; }
        if (!(await permissions.requirePermission(context, pool, req, 'patient_forms', 'edit', headers))) return;
        const userId = getRequestUserId(req) || null;
        const body = parseBody(req.body);

        if (req.method === 'PUT') {
            const key = String(body.key || '').trim();
            if (!KEY.test(key)) { reply(400, { error: 'The form needs a key: letters, numbers, - _ . : (up to 80).' }); return; }
            const problem = checkDesign(body.design);
            if (problem) { reply(400, { error: problem }); return; }
            const design = JSON.stringify(body.design);
            if (design.length > MAX_DESIGN_CHARS) { reply(413, { error: 'This form is too large to save. Use smaller images.' }); return; }
            const name = String(body.name || body.design.name || 'Untitled form').trim().slice(0, 200) || 'Untitled form';

            const tx = new sql.Transaction(pool);
            await tx.begin();
            try {
                const result = await scope.bind(new sql.Request(tx)
                    .input('key', sql.NVarChar(80), key)
                    .input('name', sql.NVarChar(200), name)
                    .input('design', sql.NVarChar(sql.MAX), design)
                    .input('sub', sql.Int, scope.insertValue())
                    .input('by', sql.Int, userId))
                    .query(`
                        MERGE dbo.PatientForms WITH (HOLDLOCK) AS t
                        USING (SELECT @key AS FormKey) AS s
                           ON t.FormKey = s.FormKey AND ${scope.where('t')}
                        WHEN MATCHED THEN
                            UPDATE SET Name = @name, Design = @design, IsDeleted = 0, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @by
                        WHEN NOT MATCHED THEN
                            INSERT (SubscriptionId, FormKey, Name, Design, CreatedBy, ModifiedBy) VALUES (@sub, @key, @name, @design, @by, @by)
                        OUTPUT INSERTED.ModifiedDate;`);
                const count = await scope.bind(new sql.Request(tx)).query(`SELECT COUNT(*) AS Total FROM dbo.PatientForms WHERE IsDeleted = 0 AND ${scope.where()}`);
                if ((count.recordset && count.recordset[0] && count.recordset[0].Total) > MAX_FORMS) {
                    await tx.rollback();
                    reply(409, { error: `An office can keep up to ${MAX_FORMS} forms. Delete some first.`, code: 'PATIENT_FORMS_FULL' });
                    return;
                }
                await tx.commit();
                reply(200, { key, modifiedDate: result.recordset && result.recordset[0] && result.recordset[0].ModifiedDate });
            } catch (err) {
                try { await tx.rollback(); } catch (_) { /* already rolled back */ }
                throw err;
            }
            return;
        }

        if (req.method === 'DELETE') {
            const key = String((req.query && req.query.key) || body.key || '').trim();
            if (!KEY.test(key)) { reply(400, { error: 'Say which form to delete.' }); return; }
            const result = await scope.bind(pool.request().input('key', sql.NVarChar(80), key).input('by', sql.Int, userId)).query(`
                UPDATE dbo.PatientForms SET IsDeleted = 1, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @by
                 WHERE FormKey = @key AND IsDeleted = 0 AND ${scope.where()}`);
            reply(200, { removed: (result.rowsAffected && result.rowsAffected[0]) || 0 });
            return;
        }

        reply(405, { error: 'Method not allowed' });
    } catch (err) {
        context.log.error('Patient forms error:', err);
        reply(500, { error: err.message });
    }
};

module.exports._resetCache = () => { tableCache = { at: 0, ready: false }; };
module.exports = Object.assign(require('../shared/auth').withAuth(module.exports), { _resetCache: module.exports._resetCache });
