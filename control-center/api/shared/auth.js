'use strict';

// Sign-in is handled by Azure Static Web Apps (Microsoft or GitHub account).
// Only people you invite with the "controladmin" role get in. The site config blocks
// everyone else before they reach the API; this check is a second lock behind it.
const { header } = require('./http');

const ADMIN_ROLE = 'controladmin';

function readPrincipal(req) {
    const raw = header(req, 'x-ms-client-principal');
    if (!raw) return null;
    try {
        const p = JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8'));
        return p && p.userId ? p : null;
    } catch (_) {
        return null;
    }
}

function requireAdmin(req) {
    const p = readPrincipal(req);
    if (!p) return { ok: false, status: 401, error: 'Please sign in.' };
    const roles = Array.isArray(p.userRoles) ? p.userRoles : [];
    if (!roles.includes(ADMIN_ROLE)) return { ok: false, status: 403, error: 'Your account has not been given access to the Control Center.' };
    return { ok: true, user: { id: p.userId, name: String(p.userDetails || ''), provider: String(p.identityProvider || ''), roles } };
}

module.exports = { ADMIN_ROLE, readPrincipal, requireAdmin };
