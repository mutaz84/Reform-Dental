'use strict';

const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');
const { getRequestUserId } = require('../shared/tenant');
const permissions = require('../shared/permissions');
const { CORS_HEADERS } = require('../shared/auth');

// Forms sent to patients (the "Sent to patients" tab). Each one keeps a copy of the form as it
// was sent, a hashed one-time link, and the patient's answers once they send them.
//   POST   /api/patient-form-requests  { formKey, patientName, note, expiresDays }  -> { key, token, expiresAt }
//   GET    /api/patient-form-requests                -> list (no answers)
//   GET    /api/patient-form-requests/{key}          -> one, with the form and answers
//   PUT    /api/patient-form-requests/{key}  { action: reviewed | unreviewed | cancel | newLink, expiresDays }
//   DELETE /api/patient-form-requests/{key}          -> deletes it and the answers
// The link's secret part is only ever returned when it is made; the database keeps its SHA-256.

const KEY = /^[A-Za-z0-9_-]{4,40}$/;
const FORM_KEY = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_PER_OFFICE = 20000;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') { try { const p = JSON.parse(body); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; } }
    return typeof body === 'object' ? body : {};
}
function newToken() {
    const token = crypto.randomBytes(32).toString('base64url');
    return { token, hash: crypto.createHash('sha256').update(token).digest('hex') };
}
function days(value) {
    const n = Math.round(Number(value) || 7);
    return Math.max(1, Math.min(60, n));
}
const NAME_SQL = (alias) => `COALESCE(NULLIF(LTRIM(RTRIM(CONCAT(${alias}.FirstName, ' ', ${alias}.LastName))), ''), ${alias}.Username)`;

function listRow(row) {
    return {
        key: row.RequestKey, formKey: row.FormKey, formName: row.FormName, patientName: row.PatientName, note: row.Note || '',
        status: row.Status, createdDate: row.CreatedDate, createdByName: row.CreatedByName || '', expiresAt: row.ExpiresAt,
        openedAt: row.OpenedAt, submittedAt: row.SubmittedAt, reviewedAt: row.ReviewedAt, reviewedByName: row.ReviewedByName || ''
    };
}

module.exports = async function (context, req) {
    const headers = Object.assign({}, CORS_HEADERS, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers, body }; };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }

    try {
        const pool = await getPool();
        const ready = await pool.request().query(`SELECT CASE WHEN OBJECT_ID('dbo.PatientFormRequests', 'U') IS NOT NULL AND COL_LENGTH('dbo.PatientFormRequests', 'SubscriptionId') IS NOT NULL THEN 1 ELSE 0 END AS Ready`);
        if (!(ready.recordset && ready.recordset[0] && ready.recordset[0].Ready)) {
            reply(503, { error: 'Patient forms are not set up yet. Run database/patient-forms-migration.sql.', code: 'PATIENT_FORMS_MISSING' });
            return;
        }
        const scope = await listScope(pool, req, 'PatientFormRequests');
        const userId = getRequestUserId(req) || null;
        const key = String((context.bindingData && context.bindingData.key) || (req.params && req.params.key) || '').trim();
        if (key && !KEY.test(key)) { reply(404, { error: 'Not found' }); return; }
        const body = parseBody(req.body);
        const can = (perm, level) => permissions.can(pool, req, 'patient_forms', perm, level || 'full');

        if (req.method === 'GET' && !key) {
            if (!(await can('send')) && !(await can('view_answers', 'readonly'))) {
                return void await permissions.requirePermission(context, pool, req, 'patient_forms', 'send', headers);
            }
            const result = await scope.bind(pool.request()).query(`
                SELECT TOP 1000 r.RequestKey, r.FormKey, r.FormName, r.PatientName, r.Note, r.Status, r.CreatedDate, r.ExpiresAt,
                       r.OpenedAt, r.SubmittedAt, r.ReviewedAt, ${NAME_SQL('cu')} AS CreatedByName, ${NAME_SQL('ru')} AS ReviewedByName
                  FROM dbo.PatientFormRequests r
                  LEFT JOIN dbo.Users cu ON cu.Id = r.CreatedBy
                  LEFT JOIN dbo.Users ru ON ru.Id = r.ReviewedBy
                 WHERE ${scope.where('r')}
                 ORDER BY COALESCE(r.SubmittedAt, r.CreatedDate) DESC, r.Id DESC`);
            reply(200, (result.recordset || []).map(listRow));
            return;
        }

        if (req.method === 'GET') {
            if (!(await permissions.requirePermission(context, pool, req, 'patient_forms', 'view_answers', headers, 'readonly'))) return;
            const result = await scope.bind(pool.request().input('key', sql.NVarChar(40), key)).query(`
                SELECT TOP 1 r.*, ${NAME_SQL('cu')} AS CreatedByName, ${NAME_SQL('ru')} AS ReviewedByName
                  FROM dbo.PatientFormRequests r
                  LEFT JOIN dbo.Users cu ON cu.Id = r.CreatedBy
                  LEFT JOIN dbo.Users ru ON ru.Id = r.ReviewedBy
                 WHERE r.RequestKey = @key AND ${scope.where('r')}`);
            const row = result.recordset && result.recordset[0];
            if (!row) { reply(404, { error: 'Not found' }); return; }
            let design = null, answers = null;
            try { design = JSON.parse(row.Design); } catch (_) { design = null; }
            try { answers = row.Answers ? JSON.parse(row.Answers) : null; } catch (_) { answers = null; }
            reply(200, Object.assign(listRow(row), { design, answers }));
            return;
        }

        if (!scope.canWrite) { reply(403, { error: 'Your account is not linked to an office yet.' }); return; }

        if (req.method === 'POST' && !key) {
            if (!(await permissions.requirePermission(context, pool, req, 'patient_forms', 'send', headers))) return;
            const formKey = String(body.formKey || '').trim();
            const patientName = String(body.patientName || '').trim().slice(0, 200);
            if (!FORM_KEY.test(formKey)) { reply(400, { error: 'Choose a form to send.' }); return; }
            if (!patientName) { reply(400, { error: 'Enter the patient’s name.' }); return; }
            const formScope = await listScope(pool, req, 'PatientForms');
            const form = await formScope.bind(pool.request().input('fk', sql.NVarChar(80), formKey)).query(`
                SELECT TOP 1 Name, Design FROM dbo.PatientForms WHERE FormKey = @fk AND IsDeleted = 0 AND ${formScope.where()}`);
            const f = form.recordset && form.recordset[0];
            if (!f) { reply(404, { error: 'That form wasn’t found. Save it and try again.' }); return; }
            const count = await scope.bind(pool.request()).query(`SELECT COUNT(*) AS Total FROM dbo.PatientFormRequests WHERE ${scope.where()}`);
            if ((count.recordset && count.recordset[0] && count.recordset[0].Total) >= MAX_PER_OFFICE) {
                reply(409, { error: 'This office has too many sent forms. Delete old ones first.', code: 'PATIENT_FORMS_FULL' });
                return;
            }
            const { token, hash } = newToken();
            const requestKey = 'pr_' + crypto.randomBytes(12).toString('base64url');
            const expiresAt = new Date(Date.now() + days(body.expiresDays) * DAY_MS);
            await pool.request()
                .input('sub', sql.Int, scope.insertValue())
                .input('rk', sql.NVarChar(40), requestKey)
                .input('fk', sql.NVarChar(80), formKey)
                .input('fn', sql.NVarChar(200), f.Name)
                .input('design', sql.NVarChar(sql.MAX), f.Design)
                .input('pn', sql.NVarChar(200), patientName)
                .input('note', sql.NVarChar(500), String(body.note || '').trim().slice(0, 500) || null)
                .input('hash', sql.Char(64), hash)
                .input('exp', sql.DateTime2, expiresAt)
                .input('by', sql.Int, userId)
                .query(`INSERT INTO dbo.PatientFormRequests (SubscriptionId, RequestKey, FormKey, FormName, Design, PatientName, Note, TokenHash, Status, ExpiresAt, CreatedBy)
                        VALUES (@sub, @rk, @fk, @fn, @design, @pn, @note, @hash, 'sent', @exp, @by)`);
            reply(201, { key: requestKey, token, expiresAt });
            return;
        }

        if (req.method === 'PUT' && key) {
            const action = String(body.action || '').trim();
            const perm = action === 'reviewed' || action === 'unreviewed' ? 'view_answers' : 'send';
            if (!['reviewed', 'unreviewed', 'cancel', 'newLink'].includes(action)) { reply(400, { error: 'Unknown action.' }); return; }
            if (!(await permissions.requirePermission(context, pool, req, 'patient_forms', perm, headers, perm === 'view_answers' ? 'readonly' : 'full'))) return;
            const r = scope.bind(pool.request().input('key', sql.NVarChar(40), key).input('by', sql.Int, userId));
            let result, extra = {};
            if (action === 'reviewed') {
                result = await r.query(`UPDATE dbo.PatientFormRequests SET ReviewedAt = SYSUTCDATETIME(), ReviewedBy = @by, ModifiedDate = SYSUTCDATETIME()
                                         WHERE RequestKey = @key AND SubmittedAt IS NOT NULL AND ${scope.where()}`);
            } else if (action === 'unreviewed') {
                result = await r.query(`UPDATE dbo.PatientFormRequests SET ReviewedAt = NULL, ReviewedBy = NULL, ModifiedDate = SYSUTCDATETIME()
                                         WHERE RequestKey = @key AND ${scope.where()}`);
            } else if (action === 'cancel') {
                result = await r.query(`UPDATE dbo.PatientFormRequests SET Status = 'cancelled', ModifiedDate = SYSUTCDATETIME()
                                         WHERE RequestKey = @key AND SubmittedAt IS NULL AND ${scope.where()}`);
            } else {
                const { token, hash } = newToken();
                const expiresAt = new Date(Date.now() + days(body.expiresDays) * DAY_MS);
                result = await r.input('hash', sql.Char(64), hash).input('exp', sql.DateTime2, expiresAt).query(`
                    UPDATE dbo.PatientFormRequests SET TokenHash = @hash, ExpiresAt = @exp, Status = 'sent', OpenedAt = NULL, ModifiedDate = SYSUTCDATETIME()
                     WHERE RequestKey = @key AND SubmittedAt IS NULL AND ${scope.where()}`);
                extra = { token, expiresAt };
            }
            if (!(result.rowsAffected && result.rowsAffected[0])) {
                reply(409, { error: action === 'reviewed' ? 'The patient hasn’t sent this form back yet.' : 'This form was already sent back by the patient, or it wasn’t found.' });
                return;
            }
            reply(200, Object.assign({ ok: true }, extra));
            return;
        }

        if (req.method === 'DELETE' && key) {
            if (!(await permissions.requirePermission(context, pool, req, 'patient_forms', 'delete', headers))) return;
            const result = await scope.bind(pool.request().input('key', sql.NVarChar(40), key)).query(`DELETE FROM dbo.PatientFormRequests WHERE RequestKey = @key AND ${scope.where()}`);
            if (!(result.rowsAffected && result.rowsAffected[0])) { reply(404, { error: 'Not found' }); return; }
            reply(200, { ok: true });
            return;
        }

        reply(405, { error: 'Method not allowed' });
    } catch (err) {
        context.log.error('Patient form requests error:', err);
        reply(500, { error: err.message });
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
