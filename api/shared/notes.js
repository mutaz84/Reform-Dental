'use strict';

// Sticky notes: who can see and change a note.
//   personal  only the person who wrote it
//   office    everyone in the office with Sticky Notes > Office board (read only = look only).
//             The writer and the person it's assigned to can change it; people with
//             "Manage the office board" can change or delete any of them.

const { sql } = require('./database');
const { listScope, peopleScope } = require('./office');
const { getRequestUserId } = require('./tenant');
const permissions = require('./permissions');

const COLORS = ['yellow', 'pink', 'blue', 'green', 'purple', 'orange', 'gray'];
const LEGACY_COLORS = { '#fef3c7': 'yellow', '#fff59d': 'yellow', '#f48fb1': 'pink', '#81d4fa': 'blue', '#a5d6a7': 'green', '#ce93d8': 'purple', '#ffb74d': 'orange' };
const NAME_SQL = (alias) => `COALESCE(NULLIF(LTRIM(RTRIM(CONCAT(${alias}.FirstName, ' ', ${alias}.LastName))), ''), ${alias}.Username)`;

class NoteProblem extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

async function notesReady(pool) {
    const r = await pool.request().query(`SELECT
        CASE WHEN OBJECT_ID('dbo.StickyNotes', 'U') IS NOT NULL AND COL_LENGTH('dbo.StickyNotes', 'Scope') IS NOT NULL
              AND COL_LENGTH('dbo.StickyNotes', 'DueDate') IS NOT NULL THEN 1 ELSE 0 END AS Ready,
        CASE WHEN OBJECT_ID('dbo.StickyNoteFiles', 'U') IS NOT NULL THEN 1 ELSE 0 END AS HasFiles`);
    const row = (r.recordset && r.recordset[0]) || {};
    return { ready: !!row.Ready, hasFiles: !!row.HasFiles };
}

// What the caller may do: their id, office scope and office-board access.
async function notesAccess(pool, req) {
    const me = getRequestUserId(req) || null;
    const scope = await listScope(pool, req, 'StickyNotes');
    const officeFull = scope.canWrite && await permissions.can(pool, req, 'notes', 'office');
    const officeLook = officeFull || (scope.canWrite && await permissions.can(pool, req, 'notes', 'office', 'readonly'));
    const manage = officeFull && await permissions.can(pool, req, 'notes', 'manage_office');
    return { me, scope, office: officeFull ? 'full' : officeLook ? 'readonly' : 'hidden', manage };
}

// SQL that limits StickyNotes (alias n) to what the caller can see.
function visibleWhere(access, alias = 'n') {
    const mine = `(${alias}.Scope = 'personal' AND ${alias}.UserId = @_me)`;
    if (access.office === 'hidden') return mine;
    return `(${mine} OR (${alias}.Scope = 'office' AND ${access.scope.where(alias)}))`;
}
function bindAccess(request, access) {
    request.input('_me', sql.Int, access.me || -1);
    if (access.office !== 'hidden') access.scope.bind(request);
    return request;
}

function canEditRow(access, row) {
    if (!row) return false;
    if (row.Scope !== 'office') return row.UserId === access.me;
    if (access.office !== 'full') return false;
    return access.manage || row.UserId === access.me || (row.AssignedTo != null && row.AssignedTo === access.me);
}
function canDeleteRow(access, row) {
    if (!row) return false;
    if (row.Scope !== 'office') return row.UserId === access.me;
    return access.office === 'full' && (access.manage || row.UserId === access.me);
}

async function loadNoteRow(pool, access, id) {
    const r = await bindAccess(pool.request().input('id', sql.Int, id), access).query(`
        SELECT TOP 1 n.Id, n.Scope, n.UserId, n.AssignedTo, n.SubscriptionId, n.IsDeleted, n.DoneAt, n.Checklist
          FROM dbo.StickyNotes n WHERE n.Id = @id AND ${visibleWhere(access)}`);
    return (r.recordset && r.recordset[0]) || null;
}

// Someone in the caller's office (for assigning a note).
async function officePerson(pool, req, userId) {
    const ps = await peopleScope(pool, req);
    const r = await ps.bind(pool.request().input('pid', sql.Int, userId)).query(
        `SELECT TOP 1 u.Id, ${NAME_SQL('u')} AS Name FROM Users u WHERE u.Id = @pid AND ${ps.where('u')}`);
    return (r.recordset && r.recordset[0]) || null;
}

module.exports = { COLORS, LEGACY_COLORS, NAME_SQL, NoteProblem, notesReady, notesAccess, visibleWhere, bindAccess, canEditRow, canDeleteRow, loadNoteRow, officePerson };
