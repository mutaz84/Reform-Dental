'use strict';

const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');

// The patient's side of a form link (form.html). No sign-in: the link's secret, sent in the
// X-Form-Token header, is the key. Only its SHA-256 is stored, so the database can't reveal links.
//   GET  /api/patient-form-public   -> { formName, design, expiresAt }   (marks the link opened)
//   POST /api/patient-form-public   { answers }  -> { ok, thankYou }   (once; the link then stops working)
// Nothing else about the office or the patient is returned.

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
const FIELD_TYPES = new Set(['shortText', 'longText', 'date', 'number', 'phone', 'email', 'checkbox', 'checkboxes', 'radio', 'dropdown', 'yesno', 'signature', 'initials']);
const MAX_TEXT = 5000;
const MAX_SIGNATURE = 400 * 1024;
const MAX_BODY = 4 * 1024 * 1024;
const WINDOW_MS = 10 * 60 * 1000;
const LIMITS = { GET: 120, POST: 20 };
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
    if (typeof req.rawBody === 'string' && req.rawBody.length > MAX_BODY) return { tooBig: true };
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
    if (el.type === 'checkboxes') return !Array.isArray(v) || !v.length;
    return v == null || String(v).trim() === '';
}

// Keep only answers to this form's fields, in the right shape; list what's missing or wrong.
function checkAnswers(design, raw) {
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
        } else v = v == null ? '' : String(v).slice(0, MAX_TEXT);
        const label = String(el.label || el.text || el.type).slice(0, 120);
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
        SELECT TOP 1 Id, FormName, Design, Status, ExpiresAt, OpenedAt, SubmittedAt,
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
        const { answers, problems } = checkAnswers(design, body.answers);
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
        reply(200, { ok: true, thankYou: String(design.thankYou || 'Thank you! Your form has been sent to our office.').slice(0, 1000) });
    } catch (err) {
        context.log.error('Patient form (public) error:', err && err.message);
        reply(500, { error: 'Something went wrong. Please try again in a moment.' });
    }
};

module.exports.checkAnswers = checkAnswers;
module.exports._reset = () => seen.clear();
module.exports._clientIp = clientIp;
