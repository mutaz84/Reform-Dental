'use strict';

const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');
const { getRequestUserId, tenantVisibleUserIdsClause, TENANT_PARAM } = require('../shared/tenant');
const permissions = require('../shared/permissions');
const { CORS_HEADERS } = require('../shared/auth');
const { PROFILE_FIELDS, readProfile, applyProfile, InputProblem } = require('../shared/private-info');

// Forms sent by private link. Two kinds:
//   patient     the "Sent to patients" tab (Patient Forms permissions)
//   onboarding  a packet of forms for a new team member (Team: Users > Edit Users)
// Each keeps a copy of the form(s) as sent, a hashed one-time link, and the answers once sent back.
//   POST   /api/patient-form-requests  { formKey, patientName, note, expiresDays }  -> { key, token, expiresAt }
//   POST   /api/patient-form-requests  { kind: 'onboarding', userId, formKeys: [...], expiresDays }
//   GET    /api/patient-form-requests[?kind=onboarding]   -> list (no answers)
//   GET    /api/patient-form-requests/{key}          -> one, with the form, answers and files
//                                                       (onboarding: also what's on the profile now)
//   PUT    /api/patient-form-requests/{key}  { action: reviewed | unreviewed | cancel | newLink | apply, expiresDays, use: [...] }
//   DELETE /api/patient-form-requests/{key}          -> deletes it, its answers and files
// The link's secret part is only ever returned when it is made; the database keeps its SHA-256.

const KEY = /^[A-Za-z0-9_-]{4,40}$/;
const FORM_KEY = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_PER_OFFICE = 20000;
const MAX_PACKET_FORMS = 6;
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
function parseJson(text) { try { return text ? JSON.parse(text) : null; } catch (_) { return null; } }
const NAME_SQL = (alias) => `COALESCE(NULLIF(LTRIM(RTRIM(CONCAT(${alias}.FirstName, ' ', ${alias}.LastName))), ''), ${alias}.Username)`;

function listRow(row) {
    const out = {
        key: row.RequestKey, formKey: row.FormKey, formName: row.FormName, patientName: row.PatientName, note: row.Note || '',
        status: row.Status, createdDate: row.CreatedDate, createdByName: row.CreatedByName || '', expiresAt: row.ExpiresAt,
        openedAt: row.OpenedAt, submittedAt: row.SubmittedAt, reviewedAt: row.ReviewedAt, reviewedByName: row.ReviewedByName || ''
    };
    if (row.Kind === 'onboarding') {
        out.kind = 'onboarding';
        out.userId = row.UserId == null ? null : Number(row.UserId);
        out.appliedAt = row.AppliedAt || null;
        out.appliedByName = row.AppliedByName || '';
    }
    return out;
}

// One packet from several forms: their pages one after another, with field keys kept unique.
function mergeDesigns(forms, packetName) {
    const designs = forms.map((f) => parseJson(f.Design) || { pages: [] });
    const first = designs[0] || {};
    const usedKeys = new Set();
    const usedIds = new Set();
    const pages = [];
    designs.forEach((d, i) => {
        (Array.isArray(d.pages) ? d.pages : []).forEach((pg, pi) => {
            const elements = (Array.isArray(pg && pg.elements) ? pg.elements : []).map((raw) => {
                const el = Object.assign({}, raw);
                let id = String(el.id || `el_${i}_${pi}`);
                while (usedIds.has(id)) id = `${id}_${i + 1}`;
                usedIds.add(id);
                el.id = id;
                if (el.key) {
                    let k = String(el.key);
                    while (usedKeys.has(k)) k = `${k}_${i + 1}`;
                    usedKeys.add(k);
                    el.key = k;
                } else usedKeys.add(id);
                return el;
            });
            pages.push({ id: `pg_${i}_${pi}`, elements });
        });
    });
    return {
        v: first.v || 2,
        name: packetName,
        intro: designs.map((d) => d.intro).filter(Boolean)[0] || '',
        thankYou: designs.map((d) => d.thankYou).filter(Boolean)[0] || 'Thank you! Your forms have been sent to the office.',
        audience: 'employee',
        page: first.page || {},
        pages: pages.slice(0, 30)
    };
}

// Profile field -> the answer that fills it, from the packet's form(s).
function profileAnswers(design, answers) {
    const out = {};
    ((design && design.pages) || []).forEach((pg) => ((pg && pg.elements) || []).forEach((el) => {
        if (!el || !el.profileField || !PROFILE_FIELDS[el.profileField]) return;
        const key = String(el.key || el.id || '');
        const v = answers ? answers[key] : undefined;
        if (v == null || typeof v === 'object' || String(v).trim() === '') return;
        if (out[el.profileField] == null) out[el.profileField] = String(v).trim();
    }));
    return out;
}

module.exports = async function (context, req) {
    const headers = Object.assign({}, CORS_HEADERS, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers, body }; };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }

    try {
        const pool = await getPool();
        const ready = await pool.request().query(`SELECT
                CASE WHEN OBJECT_ID('dbo.PatientFormRequests', 'U') IS NOT NULL AND COL_LENGTH('dbo.PatientFormRequests', 'SubscriptionId') IS NOT NULL THEN 1 ELSE 0 END AS Ready,
                CASE WHEN COL_LENGTH('dbo.PatientFormRequests', 'Kind') IS NOT NULL THEN 1 ELSE 0 END AS HasKind,
                CASE WHEN OBJECT_ID('dbo.FormFiles', 'U') IS NOT NULL THEN 1 ELSE 0 END AS HasFiles`);
        const flags = (ready.recordset && ready.recordset[0]) || {};
        if (!flags.Ready) {
            reply(503, { error: 'Patient forms are not set up yet. Run database/patient-forms-migration.sql.', code: 'PATIENT_FORMS_MISSING' });
            return;
        }
        const hasKind = !!flags.HasKind;
        const hasFiles = !!flags.HasFiles;
        const scope = await listScope(pool, req, 'PatientFormRequests');
        const userId = getRequestUserId(req) || null;
        const key = String((context.bindingData && context.bindingData.key) || (req.params && req.params.key) || '').trim();
        if (key && !KEY.test(key)) { reply(404, { error: 'Not found' }); return; }
        const body = parseBody(req.body);
        const onboardingMissing = () => reply(503, { error: 'Onboarding is not set up yet. Run database/onboarding-migration.sql.', code: 'ONBOARDING_MISSING' });

        // Which permission covers what, for each kind of form.
        async function allowed(kind, what) {
            if (kind === 'onboarding') return permissions.can(pool, req, 'users', 'edit', what === 'look' ? 'readonly' : 'full');
            if (what === 'list') return (await permissions.can(pool, req, 'patient_forms', 'send')) || permissions.can(pool, req, 'patient_forms', 'view_answers', 'readonly');
            if (what === 'look') return permissions.can(pool, req, 'patient_forms', 'view_answers', 'readonly');
            if (what === 'delete') return permissions.can(pool, req, 'patient_forms', 'delete');
            return permissions.can(pool, req, 'patient_forms', 'send');
        }
        function refuse(kind, what) {
            const permission = kind === 'onboarding' ? 'users.edit'
                : what === 'look' ? 'patient_forms.view_answers' : what === 'delete' ? 'patient_forms.delete' : 'patient_forms.send';
            reply(403, { error: "You don't have permission to do that. Ask an admin to change it in Manage Permissions.", code: 'PERMISSION_DENIED', permission });
        }
        // The request (any kind) by its key, in this office.
        async function findRequest(columns) {
            const result = await scope.bind(pool.request().input('key', sql.NVarChar(40), key)).query(
                `SELECT TOP 1 ${columns} FROM dbo.PatientFormRequests r WHERE r.RequestKey = @key AND ${scope.where('r')}`);
            return (result.recordset && result.recordset[0]) || null;
        }

        if (req.method === 'GET' && !key) {
            const kind = String((req.query && req.query.kind) || '') === 'onboarding' ? 'onboarding' : 'patient';
            if (kind === 'onboarding' && !hasKind) { onboardingMissing(); return; }
            if (!(await allowed(kind, 'list'))) { refuse(kind, 'list'); return; }
            const kindFilter = hasKind ? `AND ISNULL(r.Kind, 'patient') = '${kind}'` : '';
            const extra = hasKind ? `, r.Kind, r.UserId, r.AppliedAt, ${NAME_SQL('au')} AS AppliedByName` : '';
            const extraJoin = hasKind ? 'LEFT JOIN dbo.Users au ON au.Id = r.AppliedBy' : '';
            const result = await scope.bind(pool.request()).query(`
                SELECT TOP 1000 r.RequestKey, r.FormKey, r.FormName, r.PatientName, r.Note, r.Status, r.CreatedDate, r.ExpiresAt,
                       r.OpenedAt, r.SubmittedAt, r.ReviewedAt, ${NAME_SQL('cu')} AS CreatedByName, ${NAME_SQL('ru')} AS ReviewedByName${extra}
                  FROM dbo.PatientFormRequests r
                  LEFT JOIN dbo.Users cu ON cu.Id = r.CreatedBy
                  LEFT JOIN dbo.Users ru ON ru.Id = r.ReviewedBy
                  ${extraJoin}
                 WHERE ${scope.where('r')} ${kindFilter}
                 ORDER BY COALESCE(r.SubmittedAt, r.CreatedDate) DESC, r.Id DESC`);
            reply(200, (result.recordset || []).map(listRow));
            return;
        }

        if (req.method === 'GET') {
            const extra = hasKind ? `, ${NAME_SQL('au')} AS AppliedByName` : '';
            const extraJoin = hasKind ? 'LEFT JOIN dbo.Users au ON au.Id = r.AppliedBy' : '';
            const result = await scope.bind(pool.request().input('key', sql.NVarChar(40), key)).query(`
                SELECT TOP 1 r.*, ${NAME_SQL('cu')} AS CreatedByName, ${NAME_SQL('ru')} AS ReviewedByName${extra}
                  FROM dbo.PatientFormRequests r
                  LEFT JOIN dbo.Users cu ON cu.Id = r.CreatedBy
                  LEFT JOIN dbo.Users ru ON ru.Id = r.ReviewedBy
                  ${extraJoin}
                 WHERE r.RequestKey = @key AND ${scope.where('r')}`);
            const row = result.recordset && result.recordset[0];
            const kind = row && row.Kind === 'onboarding' ? 'onboarding' : 'patient';
            if (!(await allowed(kind, 'look'))) { refuse(kind, 'look'); return; }
            if (!row) { reply(404, { error: 'Not found' }); return; }
            const design = parseJson(row.Design);
            const answers = parseJson(row.Answers);
            const out = Object.assign(listRow(row), { design, answers });
            if (hasFiles) {
                const files = await pool.request().input('rid', sql.Int, row.Id).query(
                    'SELECT FileKey, FieldKey, FileName, ContentType, SizeBytes FROM dbo.FormFiles WHERE RequestId = @rid ORDER BY Id');
                out.files = (files.recordset || []).map((f) => ({ key: f.FileKey, field: f.FieldKey, name: f.FileName, type: f.ContentType, size: f.SizeBytes }));
            }
            if (kind === 'onboarding' && row.UserId) {
                out.profile = await readProfile(pool, row.UserId);
                out.fromAnswers = profileAnswers(design, answers);
            }
            reply(200, out);
            return;
        }

        if (!scope.canWrite) { reply(403, { error: 'Your account is not linked to an office yet.' }); return; }

        if (req.method === 'POST' && !key) {
            const kind = body.kind === 'onboarding' ? 'onboarding' : 'patient';
            if (kind === 'onboarding' && !hasKind) { onboardingMissing(); return; }
            if (!(await allowed(kind, 'send'))) { refuse(kind, 'send'); return; }
            const formKeys = kind === 'onboarding'
                ? Array.from(new Set((Array.isArray(body.formKeys) ? body.formKeys : [body.formKey]).map((k) => String(k || '').trim()).filter(Boolean)))
                : [String(body.formKey || '').trim()];
            if (!formKeys.length || formKeys.some((k) => !FORM_KEY.test(k))) { reply(400, { error: kind === 'onboarding' ? 'Choose the forms for the packet.' : 'Choose a form to send.' }); return; }
            if (formKeys.length > MAX_PACKET_FORMS) { reply(400, { error: `A packet can have up to ${MAX_PACKET_FORMS} forms.` }); return; }

            let personName = String(body.patientName || '').trim().slice(0, 200);
            let personId = null;
            if (kind === 'onboarding') {
                personId = Number.parseInt(String(body.userId), 10);
                if (!(personId > 0)) { reply(400, { error: 'Choose the new team member.' }); return; }
                // Someone in this office (the same rule as the Team page).
                const who = await pool.request().input('pid', sql.Int, personId).input(TENANT_PARAM, sql.Int, userId || -1).query(`
                    SELECT TOP 1 u.Id, ${NAME_SQL('u')} AS Name FROM Users u
                     WHERE u.Id = @pid AND (${tenantVisibleUserIdsClause('u.Id')}
                        OR (u.SubscriptionId IS NOT NULL AND u.SubscriptionId = (SELECT TOP 1 c.SubscriptionId FROM Users c WHERE c.Id = @${TENANT_PARAM})))`);
                const person = who.recordset && who.recordset[0];
                if (!person) { reply(404, { error: 'That team member wasn’t found.' }); return; }
                personName = String(person.Name || '').slice(0, 200);
            } else if (!personName) { reply(400, { error: 'Enter the patient’s name.' }); return; }

            const formScope = await listScope(pool, req, 'PatientForms');
            const formsRequest = formScope.bind(pool.request());
            formKeys.forEach((k, i) => formsRequest.input(`fk${i}`, sql.NVarChar(80), k));
            const found = await formsRequest.query(`
                SELECT FormKey, Name, Design FROM dbo.PatientForms
                 WHERE FormKey IN (${formKeys.map((_, i) => `@fk${i}`).join(', ')}) AND IsDeleted = 0 AND ${formScope.where()}`);
            const byKey = new Map((found.recordset || []).map((f) => [f.FormKey, f]));
            const forms = formKeys.map((k) => byKey.get(k)).filter(Boolean);
            if (forms.length !== formKeys.length) { reply(404, { error: 'A form wasn’t found. Save it and try again.' }); return; }

            const count = await scope.bind(pool.request()).query(`SELECT COUNT(*) AS Total FROM dbo.PatientFormRequests WHERE ${scope.where()}`);
            if ((count.recordset && count.recordset[0] && count.recordset[0].Total) >= MAX_PER_OFFICE) {
                reply(409, { error: 'This office has too many sent forms. Delete old ones first.', code: 'PATIENT_FORMS_FULL' });
                return;
            }
            let formName = forms[0].Name;
            let design = forms[0].Design;
            if (kind === 'onboarding') {
                formName = forms.length === 1 ? forms[0].Name : String(body.packetName || 'New hire packet').trim().slice(0, 200) || 'New hire packet';
                design = JSON.stringify(mergeDesigns(forms, formName));
            }
            const { token, hash } = newToken();
            const requestKey = 'pr_' + crypto.randomBytes(12).toString('base64url');
            const expiresAt = new Date(Date.now() + days(body.expiresDays) * DAY_MS);
            const insert = pool.request()
                .input('sub', sql.Int, scope.insertValue())
                .input('rk', sql.NVarChar(40), requestKey)
                .input('fk', sql.NVarChar(80), formKeys.join('+').slice(0, 80))
                .input('fn', sql.NVarChar(200), formName)
                .input('design', sql.NVarChar(sql.MAX), design)
                .input('pn', sql.NVarChar(200), personName)
                .input('note', sql.NVarChar(500), String(body.note || '').trim().slice(0, 500) || null)
                .input('hash', sql.Char(64), hash)
                .input('exp', sql.DateTime2, expiresAt)
                .input('by', sql.Int, userId);
            if (hasKind) {
                insert.input('kind', sql.NVarChar(20), kind).input('uid', sql.Int, personId);
                await insert.query(`INSERT INTO dbo.PatientFormRequests (SubscriptionId, RequestKey, FormKey, FormName, Design, PatientName, Note, TokenHash, Status, ExpiresAt, CreatedBy, Kind, UserId)
                        VALUES (@sub, @rk, @fk, @fn, @design, @pn, @note, @hash, 'sent', @exp, @by, @kind, @uid)`);
            } else {
                await insert.query(`INSERT INTO dbo.PatientFormRequests (SubscriptionId, RequestKey, FormKey, FormName, Design, PatientName, Note, TokenHash, Status, ExpiresAt, CreatedBy)
                        VALUES (@sub, @rk, @fk, @fn, @design, @pn, @note, @hash, 'sent', @exp, @by)`);
            }
            reply(201, { key: requestKey, token, expiresAt });
            return;
        }

        if (req.method === 'PUT' && key) {
            const action = String(body.action || '').trim();
            if (!['reviewed', 'unreviewed', 'cancel', 'newLink', 'apply'].includes(action)) { reply(400, { error: 'Unknown action.' }); return; }
            const current = await findRequest(`r.Id, r.SubmittedAt${hasKind ? ', r.Kind, r.UserId, r.Design, r.Answers' : ''}`);
            const kind = current && current.Kind === 'onboarding' ? 'onboarding' : 'patient';
            const what = action === 'reviewed' || action === 'unreviewed' ? 'look' : 'send';
            if (!(await allowed(kind, what))) { refuse(kind, what); return; }
            if (!current) { reply(404, { error: 'Not found' }); return; }

            if (action === 'apply') {
                if (kind !== 'onboarding' || !current.UserId) { reply(400, { error: 'Only onboarding answers can fill a profile.' }); return; }
                if (!current.SubmittedAt) { reply(409, { error: 'They haven’t sent their forms back yet.' }); return; }
                const fromAnswers = profileAnswers(parseJson(current.Design), parseJson(current.Answers));
                const wanted = Array.isArray(body.use) ? body.use.map(String) : Object.keys(fromAnswers);
                const values = {};
                wanted.forEach((f) => { if (Object.prototype.hasOwnProperty.call(fromAnswers, f)) values[f] = fromAnswers[f]; });
                let applied;
                try {
                    applied = await applyProfile(pool, current.UserId, values, userId);
                } catch (problem) {
                    if (problem instanceof InputProblem) { reply(400, { error: problem.message }); return; }
                    throw problem;
                }
                await pool.request().input('id', sql.Int, current.Id).input('by', sql.Int, userId).query(`
                    UPDATE dbo.PatientFormRequests
                       SET AppliedAt = SYSUTCDATETIME(), AppliedBy = @by, ReviewedAt = COALESCE(ReviewedAt, SYSUTCDATETIME()), ReviewedBy = COALESCE(ReviewedBy, @by), ModifiedDate = SYSUTCDATETIME()
                     WHERE Id = @id`);
                reply(200, { ok: true, applied });
                return;
            }

            const r = pool.request().input('id', sql.Int, current.Id).input('by', sql.Int, userId);
            let result, extra = {};
            if (action === 'reviewed') {
                result = await r.query(`UPDATE dbo.PatientFormRequests SET ReviewedAt = SYSUTCDATETIME(), ReviewedBy = @by, ModifiedDate = SYSUTCDATETIME()
                                         WHERE Id = @id AND SubmittedAt IS NOT NULL`);
            } else if (action === 'unreviewed') {
                result = await r.query(`UPDATE dbo.PatientFormRequests SET ReviewedAt = NULL, ReviewedBy = NULL, ModifiedDate = SYSUTCDATETIME()
                                         WHERE Id = @id`);
            } else if (action === 'cancel') {
                result = await r.query(`UPDATE dbo.PatientFormRequests SET Status = 'cancelled', ModifiedDate = SYSUTCDATETIME()
                                         WHERE Id = @id AND SubmittedAt IS NULL`);
            } else {
                const { token, hash } = newToken();
                const expiresAt = new Date(Date.now() + days(body.expiresDays) * DAY_MS);
                result = await r.input('hash', sql.Char(64), hash).input('exp', sql.DateTime2, expiresAt).query(`
                    UPDATE dbo.PatientFormRequests SET TokenHash = @hash, ExpiresAt = @exp, Status = 'sent', OpenedAt = NULL, ModifiedDate = SYSUTCDATETIME()
                     WHERE Id = @id AND SubmittedAt IS NULL`);
                extra = { token, expiresAt };
            }
            if (!(result.rowsAffected && result.rowsAffected[0])) {
                reply(409, { error: action === 'reviewed' ? 'The form hasn’t been sent back yet.' : 'This form was already sent back, or it wasn’t found.' });
                return;
            }
            reply(200, Object.assign({ ok: true }, extra));
            return;
        }

        if (req.method === 'DELETE' && key) {
            const current = await findRequest(`r.Id${hasKind ? ', r.Kind' : ''}`);
            const kind = current && current.Kind === 'onboarding' ? 'onboarding' : 'patient';
            if (!(await allowed(kind, kind === 'onboarding' ? 'send' : 'delete'))) { refuse(kind, 'delete'); return; }
            if (!current) { reply(404, { error: 'Not found' }); return; }
            await pool.request().input('id', sql.Int, current.Id).query('DELETE FROM dbo.PatientFormRequests WHERE Id = @id');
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
module.exports._mergeDesigns = mergeDesigns;
module.exports._profileAnswers = profileAnswers;
