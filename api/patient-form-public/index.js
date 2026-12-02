'use strict';

const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');

// The patient's side of a form link (form.html). No sign-in: the link's secret, sent in the
// X-Form-Token header, is the key. Only its SHA-256 is stored, so the database can't reveal links.
//   GET  /api/patient-form-public   -> { formName, design, expiresAt }   (marks the link opened)
//   POST /api/patient-form-public   { answers }  -> { ok, thankYou }   (once; the link then stops working)
//   POST /api/patient-form-public   { upload: { field, name, data } }  -> { file: { key, name, size, type } }
//        (a photo or PDF for a file field, up to 5 MB; kept in dbo.FormFiles with the form)
// Nothing else about the office or the patient is returned.

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
const FIELD_TYPES = new Set(['shortText', 'longText', 'date', 'number', 'phone', 'email', 'checkbox', 'checkboxes', 'radio', 'dropdown', 'yesno', 'signature', 'initials', 'file']);
const MAX_TEXT = 5000;
const MAX_SIGNATURE = 400 * 1024;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_REQUEST = 7 * 1024 * 1024 + 4096;          // a 5 MB file, base64-encoded
const MAX_FILE = 5 * 1024 * 1024;
const MAX_FILES_PER_FORM = 15;
const MAX_FILE_TOTAL = 40 * 1024 * 1024;
const WINDOW_MS = 10 * 60 * 1000;
const LIMITS = { GET: 120, POST: 40 };
const seen = new Map();

const HEADERS = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Form-Token'
};

// Azure sets x-azure-clientip / x-client-ip itself; x-forwarded-for is the fallback.
function clientIp(req) {
    const h = req.headers || {};
    let ip = String(h['x-azure-clientip'] || h['x-client-ip'] || h['x-forwarded-for'] || '').split(',')[0].trim();
    if (/^\[[^\]]+\](:\d+)?$/.test(ip)) ip = ip.slice(1, ip.indexOf(']'));          // [IPv6]:port
    else if ((ip.match(/:/g) || []).length === 1) ip = ip.replace(/:\d+$/, '');        // IPv4:port
    return ip.toLowerCase() || 'unknown';
}
function allow(ip, method) {
    const now = Date.now(), key = method + ' ' + ip;
    const list = (seen.get(key) || []).filter((t) => now - t < WINDOW_MS);
    if (list.length >= (LIMITS[method] || 60)) { seen.set(key, list); return false; }
    list.push(now);
    seen.set(key, list);
    if (seen.size > 20000) seen.clear();
    return true;
}
function hash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function parseBody(req) {
    if (typeof req.rawBody === 'string' && req.rawBody.length > MAX_REQUEST) return { tooBig: true };
    const b = req.body;
    if (b == null) return {};
    if (typeof b === 'string') { try { const p = JSON.parse(b); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; } }
    return typeof b === 'object' ? b : {};
}

function fieldsOf(design) {
    const out = [];
    ((design && design.pages) || []).forEach((page) => ((page && page.elements) || []).forEach((el) => {
        if (el && FIELD_TYPES.has(el.type)) out.push(el);
    }));
    return out;
}
function isEmpty(el, v) {
    if (el.type === 'checkbox') return v !== true;
    if (el.type === 'file') return !v;
    if (el.type === 'checkboxes') return !Array.isArray(v) || !v.length;
    return v == null || String(v).trim() === '';
}

// Keep only answers to this form's fields, in the right shape; list what's missing or wrong.
// files: Map of file key -> { FieldKey, FileName, ContentType, SizeBytes } uploaded for this form.
function checkAnswers(design, raw, files) {
    const answers = {}, problems = [];
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    fieldsOf(design).forEach((el) => {
        const key = String(el.key || el.id || '');
        if (!key) return;
        const options = Array.isArray(el.options) ? el.options.map(String) : [];
        let v = input[key];
        if (el.type === 'checkbox') v = v === true;
        else if (el.type === 'checkboxes') v = Array.isArray(v) ? v.map(String).filter((x) => options.includes(x)) : [];
        else if (el.type === 'radio' || el.type === 'dropdown') v = options.includes(String(v)) ? String(v) : '';
        else if (el.type === 'yesno') v = v === 'Yes' || v === 'No' ? v : '';
        else if (el.type === 'signature' || el.type === 'initials') {
            v = typeof v === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= MAX_SIGNATURE ? v : '';
        } else if (el.type === 'file') {
            // Only a file uploaded for this field of this form counts; its details come from what was stored.
            const f = v && typeof v === 'object' && files ? files.get(String(v.key || '')) : null;
            v = f && f.FieldKey === key ? { key: String(v.key), name: f.FileName, size: f.SizeBytes, type: f.ContentType } : null;
        } else v = v == null ? '' : String(v).slice(0, MAX_TEXT);
        const label = String(el.label || el.text || el.type).slice(0, 120);
        if (el.profileField === 'ssn' && !isEmpty(el, v)) {
            // Only the last 4 digits are ever kept, even if the whole number is typed.
            const digits = String(v).replace(/\D/g, '');
            if (digits.length < 4) { problems.push('Enter the last 4 digits: ' + label); return; }
            v = digits.slice(-4);
        }
        if (el.required && isEmpty(el, v)) { problems.push('Missing: ' + label); return; }
        if (!isEmpty(el, v)) {
            if (el.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v).trim())) problems.push('Check the email address: ' + label);
            if (el.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) problems.push('Check the date: ' + label);
            if (el.type === 'number' && !isFinite(Number(v))) problems.push('Enter a number: ' + label);
            answers[key] = v;
        }
    });
    return { answers, problems };
}

async function lookup(pool, token) {
    const r = await pool.request().input('h', sql.Char(64), hash(token)).query(`
        SELECT TOP 1 Id, SubscriptionId, FormName, Design, Status, ExpiresAt, OpenedAt, SubmittedAt,
               CASE WHEN ExpiresAt <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS Expired
          FROM dbo.PatientFormRequests WHERE TokenHash = @h`);
    return r.recordset && r.recordset[0];
}
function closedReason(row) {
    if (!row) return [404, 'NOT_FOUND', 'This link isn’t valid. Please check it, or ask the office for a new one.'];
    if (row.SubmittedAt) return [409, 'SUBMITTED', 'This form has already been sent to the office. Thank you!'];
    if (row.Status === 'cancelled') return [410, 'CANCELLED', 'This link was cancelled by the office. Please contact them if you still need to fill in the form.'];
    if (row.Expired) return [410, 'EXPIRED', 'This link has expired. Please ask the office for a new one.'];
    return null;
}

// What a file really is, from its first bytes (the name and the browser's type can't be trusted).
function sniff(buf) {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length >= 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
    if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    if (buf.length >= 12 && buf.slice(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(buf.slice(8, 12).toString('latin1'))) return 'image/heic';
    return null;
}
function cleanFileName(name, type) {
    let n = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim().slice(0, 150);
    if (!n) n = 'file';
    const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'application/pdf': '.pdf', 'image/webp': '.webp', 'image/heic': '.heic' }[type];
    if (ext && !/\.[A-Za-z0-9]{2,5}$/.test(n)) n += ext;
    return n;
}
async function filesTableReady(pool) {
    const r = await pool.request().query(`SELECT CASE WHEN OBJECT_ID('dbo.FormFiles', 'U') IS NOT NULL THEN 1 ELSE 0 END AS Ready`);
    return !!(r.recordset && r.recordset[0] && r.recordset[0].Ready);
}
async function storedFiles(pool, requestId) {
    const r = await pool.request().input('rid', sql.Int, requestId).query(
        'SELECT FileKey, FieldKey, FileName, ContentType, SizeBytes FROM dbo.FormFiles WHERE RequestId = @rid');
    return new Map((r.recordset || []).map((f) => [f.FileKey, f]));
}

async function saveUpload(pool, row, design, upload) {
    if (!(await filesTableReady(pool))) return [503, { error: 'Sending files isn’t set up yet. Please contact the office.', code: 'UPLOADS_MISSING' }];
    const fieldKey = String((upload && upload.field) || '');
    const field = fieldsOf(design).filter((el) => el.type === 'file' && String(el.key || el.id || '') === fieldKey)[0];
    if (!field) return [400, { error: 'This form doesn’t ask for that file.' }];
    const data = typeof upload.data === 'string' ? upload.data.replace(/\s/g, '') : '';
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return [400, { error: 'That file couldn’t be read. Please try another one.' }];
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) return [400, { error: 'That file is empty.' }];
    if (buf.length > MAX_FILE) return [413, { error: 'That file is larger than 5 MB. Please choose a smaller one or take a new photo.' }];
    const type = sniff(buf);
    if (!type) return [415, { error: 'Please choose a photo (JPG, PNG or HEIC) or a PDF.' }];
    const existing = await storedFiles(pool, row.Id);
    let total = buf.length;
    existing.forEach((f) => { total += Number(f.SizeBytes) || 0; });
    if (existing.size >= MAX_FILES_PER_FORM || total > MAX_FILE_TOTAL) return [409, { error: 'That’s too many files for one form. Please contact the office.' }];
    const fileKey = 'ff_' + crypto.randomBytes(15).toString('base64url');
    const name = cleanFileName(upload.name, type);
    await pool.request()
        .input('fk', sql.NVarChar(40), fileKey)
        .input('sub', sql.Int, row.SubscriptionId == null ? null : row.SubscriptionId)
        .input('rid', sql.Int, row.Id)
        .input('field', sql.NVarChar(80), fieldKey.slice(0, 80))
        .input('name', sql.NVarChar(200), name)
        .input('type', sql.NVarChar(100), type)
        .input('size', sql.Int, buf.length)
        .input('content', sql.VarBinary(sql.MAX), buf)
        .query(`INSERT INTO dbo.FormFiles (FileKey, SubscriptionId, RequestId, FieldKey, FileName, ContentType, SizeBytes, Content)
                VALUES (@fk, @sub, @rid, @field, @name, @type, @size, @content)`);
    return [200, { file: { key: fileKey, name, size: buf.length, type } }];
}

module.exports = async function (context, req) {
    const reply = (status, body) => { context.res = { status, headers: HEADERS, body }; };
    const method = String(req.method || '').toUpperCase();
    if (method === 'OPTIONS') { context.res = { status: 204, headers: HEADERS }; return; }
    if (method !== 'GET' && method !== 'POST') { reply(405, { error: 'Method not allowed' }); return; }
    if (!allow(clientIp(req), method)) { reply(429, { error: 'Too many tries. Please wait a few minutes and try again.', code: 'SLOW_DOWN' }); return; }
    const token = String((req.headers && req.headers['x-form-token']) || '').trim();
    if (!TOKEN.test(token)) { reply(404, { error: 'This link isn’t valid. Please check it, or ask the office for a new one.', code: 'NOT_FOUND' }); return; }

    try {
        const pool = await getPool();
        const ready = await pool.request().query(`SELECT CASE WHEN OBJECT_ID('dbo.PatientFormRequests', 'U') IS NOT NULL THEN 1 ELSE 0 END AS Ready`);
        if (!(ready.recordset && ready.recordset[0] && ready.recordset[0].Ready)) { reply(503, { error: 'Forms aren’t available right now.', code: 'UNAVAILABLE' }); return; }
        const row = await lookup(pool, token);
        const closed = closedReason(row);
        if (closed) { reply(closed[0], { error: closed[2], code: closed[1] }); return; }
        let design;
        try { design = JSON.parse(row.Design); } catch (_) { reply(500, { error: 'This form can’t be shown. Please contact the office.' }); return; }

        if (method === 'GET') {
            if (!row.OpenedAt) {
                await pool.request().input('id', sql.Int, row.Id).query(`UPDATE dbo.PatientFormRequests SET OpenedAt = SYSUTCDATETIME(), Status = 'opened' WHERE Id = @id AND OpenedAt IS NULL AND SubmittedAt IS NULL`);
            }
            reply(200, { formName: row.FormName, design, expiresAt: row.ExpiresAt });
            return;
        }

        const body = parseBody(req);
        if (body.tooBig) { reply(413, { error: 'That’s too much to send. If you drew a very large signature, clear it and sign again.' }); return; }
        if (body.upload) {
            const [status, out] = await saveUpload(pool, row, design, body.upload);
            reply(status, out);
            return;
        }
        if (typeof req.rawBody === 'string' && req.rawBody.length > MAX_BODY) { reply(413, { error: 'That’s too much to send.' }); return; }
        const hasFileFields = fieldsOf(design).some((el) => el.type === 'file');
        const files = hasFileFields && (await filesTableReady(pool)) ? await storedFiles(pool, row.Id) : new Map();
        const { answers, problems } = checkAnswers(design, body.answers, files);
        if (problems.length) { reply(400, { error: 'Some answers need attention.', problems: problems.slice(0, 20), code: 'CHECK_ANSWERS' }); return; }
        const json = JSON.stringify(answers);
        if (json.length > MAX_BODY) { reply(413, { error: 'That’s too much to send.' }); return; }
        const result = await pool.request().input('id', sql.Int, row.Id).input('answers', sql.NVarChar(sql.MAX), json).query(`
            UPDATE dbo.PatientFormRequests
               SET Answers = @answers, SubmittedAt = SYSUTCDATETIME(), Status = 'submitted', ModifiedDate = SYSUTCDATETIME()
             WHERE Id = @id AND SubmittedAt IS NULL AND Status <> 'cancelled' AND ExpiresAt > SYSUTCDATETIME()`);
        if (!(result.rowsAffected && result.rowsAffected[0])) {
            const again = closedReason(await lookup(pool, token)) || [409, 'SUBMITTED', 'This form has already been sent to the office.'];
            reply(again[0], { error: again[2], code: again[1] });
            return;
        }
        if (files.size) {
            // Drop files that were replaced or removed before sending.
            const kept = new Set(Object.values(answers).filter((v) => v && typeof v === 'object' && v.key).map((v) => v.key));
            const unused = Array.from(files.keys()).filter((k) => !kept.has(k));
            for (const fk of unused) {
                await pool.request().input('fk', sql.NVarChar(40), fk).input('rid', sql.Int, row.Id).query('DELETE FROM dbo.FormFiles WHERE FileKey = @fk AND RequestId = @rid');
            }
        }
        reply(200, { ok: true, thankYou: String(design.thankYou || 'Thank you! Your form has been sent to our office.').slice(0, 1000) });
    } catch (err) {
        context.log.error('Patient form (public) error:', err && err.message);
        reply(500, { error: 'Something went wrong. Please try again in a moment.' });
    }
};

module.exports.checkAnswers = checkAnswers;
module.exports._sniff = sniff;
module.exports._reset = () => seen.clear();
module.exports._clientIp = clientIp;
