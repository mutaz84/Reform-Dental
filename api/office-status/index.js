const { getPool } = require('../shared/database');
const { officeAccessForUser, READ_ONLY_DAYS } = require('../shared/access');

// GET /api/office-status: what the signed-in person's office may do right now
// (full / trial / readonly / locked, with dates). The app uses it for the note at the top
// and the locked screen. Always answers, even for a locked office.
module.exports = async function (context, req) {
    const headers = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Id, X-Auth-Token'
    };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }
    try {
        const access = await officeAccessForUser(await getPool(), req.authUser && req.authUser.id);
        context.res = { status: 200, headers, body: { ...access, readOnlyDays: READ_ONLY_DAYS, now: new Date().toISOString() } };
    } catch (err) {
        context.log.error('Office status error:', err);
        context.res = { status: 200, headers, body: { state: 'full', reason: null, readOnlyDays: READ_ONLY_DAYS } };
    }
};

module.exports = require('../shared/auth').withAuth(module.exports, { officeAccess: 'skip' });
