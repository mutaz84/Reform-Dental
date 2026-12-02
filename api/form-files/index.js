'use strict';

const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');
const permissions = require('../shared/permissions');
const { CORS_HEADERS } = require('../shared/auth');

// A file someone sent with a form (photo ID, license, PDF), for the office to look at.
//   GET /api/form-files/{key}  -> the file itself
// Only people in the same office who may see that form's answers can open it:
// patient forms need Patient Forms > View answers; onboarding needs Users > Edit Users (read only is enough).

const KEY = /^ff_[A-Za-z0-9_-]{10,40}$/;
const SAFE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']);

function asciiName(name) {
    return String(name || 'file').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'file';
}

module.exports = async function (context, req) {
    const jsonHeaders = Object.assign({}, CORS_HEADERS, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers: jsonHeaders, body }; };
    const method = String(req.method || '').toUpperCase();
    if (method === 'OPTIONS') { context.res = { status: 204, headers: jsonHeaders }; return; }
    if (method !== 'GET') { reply(405, { error: 'Method not allowed' }); return; }

    try {
        const key = String((context.bindingData && context.bindingData.key) || (req.params && req.params.key) || '').trim();
        if (!KEY.test(key)) { reply(404, { error: 'Not found' }); return; }
        const pool = await getPool();
        const ready = await pool.request().query(`SELECT
                CASE WHEN OBJECT_ID('dbo.FormFiles', 'U') IS NOT NULL THEN 1 ELSE 0 END AS Ready,
                CASE WHEN COL_LENGTH('dbo.PatientFormRequests', 'Kind') IS NOT NULL THEN 1 ELSE 0 END AS HasKind`);
        const flags = (ready.recordset && ready.recordset[0]) || {};
        if (!flags.Ready) { reply(404, { error: 'Not found' }); return; }

        const scope = await listScope(pool, req, 'PatientFormRequests');
        const found = await scope.bind(pool.request().input('key', sql.NVarChar(40), key)).query(`
            SELECT TOP 1 f.Id, f.FileName, f.ContentType, f.SizeBytes${flags.HasKind ? ', r.Kind' : ''}
              FROM dbo.FormFiles f
              JOIN dbo.PatientFormRequests r ON r.Id = f.RequestId
             WHERE f.FileKey = @key AND ${scope.where('r')}`);
        const file = found.recordset && found.recordset[0];
        const onboarding = !!(file && file.Kind === 'onboarding');
        const ok = onboarding
            ? await permissions.can(pool, req, 'users', 'edit', 'readonly')
            : await permissions.can(pool, req, 'patient_forms', 'view_answers', 'readonly');
        if (!ok) {
            reply(403, { error: "You don't have permission to open this file.", code: 'PERMISSION_DENIED', permission: onboarding ? 'users.edit' : 'patient_forms.view_answers' });
            return;
        }
        if (!file) { reply(404, { error: 'Not found' }); return; }

        const content = await pool.request().input('id', sql.Int, file.Id).query('SELECT Content FROM dbo.FormFiles WHERE Id = @id');
        const bytes = content.recordset && content.recordset[0] && content.recordset[0].Content;
        if (!bytes) { reply(404, { error: 'Not found' }); return; }
        const type = SAFE_TYPES.has(String(file.ContentType)) ? String(file.ContentType) : 'application/octet-stream';
        const name = String(file.FileName || 'file');
        context.res = {
            status: 200,
            isRaw: true,
            headers: Object.assign({}, CORS_HEADERS, {
                'Content-Type': type,
                'Content-Length': String(bytes.length),
                'Content-Disposition': `inline; filename="${asciiName(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`,
                'X-Content-Type-Options': 'nosniff',
                'Content-Security-Policy': "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; sandbox",
                'Cache-Control': 'private, no-store'
            }),
            body: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
        };
    } catch (err) {
        context.log.error('Form files error:', err && err.message);
        reply(500, { error: 'Something went wrong opening that file.' });
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
