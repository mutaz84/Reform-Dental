'use strict';

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

function send(context, status, body) {
    context.res = { status, headers: HEADERS, body: body === undefined ? '' : body };
    return context.res;
}

function header(req, name) {
    const h = req && req.headers;
    if (!h) return '';
    if (typeof h.get === 'function') return h.get(name) || '';
    const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? h[key] : '';
}

function bodyOf(req) {
    const b = req && req.body;
    if (b && typeof b === 'object') return b;
    if (typeof b === 'string' && b.trim()) {
        try { return JSON.parse(b); } catch (_) { return null; }
    }
    return {};
}

function idParam(req) {
    const raw = req && req.params ? req.params.id : undefined;
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : NaN;
}

// Wraps a handler: sign-in check first, then friendly errors.
function handler(fn, { requireAdmin }) {
    return async function (context, req) {
        const auth = requireAdmin(req);
        if (!auth.ok) return send(context, auth.status, { error: auth.error });
        try {
            return await fn(context, req, auth.user);
        } catch (err) {
            if (err && err.status) return send(context, err.status, { error: err.message, fields: err.fields });
            if (context.log && context.log.error) context.log.error('Control Center API error', err);
            return send(context, 500, { error: 'Something went wrong on the server. Please try again.' });
        }
    };
}

function fail(status, message, fields) {
    const err = new Error(message);
    err.status = status;
    if (fields) err.fields = fields;
    return err;
}

module.exports = { send, header, bodyOf, idParam, handler, fail };
