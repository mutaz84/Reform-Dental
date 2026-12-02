'use strict';

const { sql, getPool } = require('../shared/database');
const { peopleScope } = require('../shared/office');
const { CORS_HEADERS } = require('../shared/auth');
const N = require('../shared/notes');

// Sticky notes: each person's private notes plus the office board.
//   GET    /api/notes[?view=active|done|deleted][&team=1]  -> { personal, office, officeAccess, canManageOffice, me, team? }
//   POST   /api/notes                 { scope, title, text, color, checklist, pinned, dueDate, dueTime, assignedTo }
//   PUT    /api/notes/{id}            any of those fields, or { done }, { restore }, { toggle: { item, done } }
//   PUT    /api/notes                 { reorder: { scope, ids: [...] } }
//   DELETE /api/notes/{id}[?permanent=1]   to the recycle bin; permanent only from the bin
//   DELETE /api/notes?bin=1           empty the recycle bin (what you may delete)

const MAX_TEXT = 10000;
const MAX_TITLE = 200;
const MAX_ITEMS = 100;
const MAX_ITEM = 500;
const MAX_REORDER = 500;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') { try { const p = JSON.parse(body); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; } }
    return typeof body === 'object' ? body : {};
}
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function parseJson(text) { try { return text ? JSON.parse(text) : null; } catch (_) { return null; } }
function itemId() { return 'i' + Math.random().toString(36).slice(2, 10); }

function cleanChecklist(raw) {
    if (raw == null) return null;
    if (!Array.isArray(raw)) throw new N.NoteProblem('The checklist must be a list.');
    if (raw.length > MAX_ITEMS) throw new N.NoteProblem(`A checklist can have up to ${MAX_ITEMS} items.`);
    const seen = new Set();
    const items = raw.map((it) => {
        const text = String((it && it.text) || '').slice(0, MAX_ITEM);
        let id = String((it && it.id) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || itemId();
        while (seen.has(id)) id = itemId();
        seen.add(id);
        return { id, text, done: !!(it && it.done) };
    }).filter((it) => it.text.trim() || it.done);
    return items.length ? items : null;
}
function cleanDate(v) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    if (!DATE.test(s) || isNaN(new Date(s + 'T00:00:00Z').getTime())) throw new N.NoteProblem('The due date must look like 2026-12-31.');
    return s;
}
function cleanTime(v) {
    if (v == null || v === '') return null;
    const s = String(v).trim().slice(0, 5);
    if (!TIME.test(s)) throw new N.NoteProblem('The due time must look like 14:30.');
    return s;
}
function cleanColor(v) {
    const c = String(v || '').trim().toLowerCase();
    return N.COLORS.includes(c) ? c : 'yellow';
}

function shape(row, access, files) {
    const legacy = N.LEGACY_COLORS[String(row.Color || '').toLowerCase()];
    const color = N.COLORS.includes(String(row.Color || '').toLowerCase()) ? String(row.Color).toLowerCase() : (legacy || 'yellow');
    const due = row.DueDate instanceof Date ? row.DueDate.toISOString().slice(0, 10) : (row.DueDate ? String(row.DueDate).slice(0, 10) : null);
    let time = null;
    if (row.DueTime instanceof Date) time = String(row.DueTime.getUTCHours()).padStart(2, '0') + ':' + String(row.DueTime.getUTCMinutes()).padStart(2, '0');
    else if (row.DueTime) time = String(row.DueTime).slice(0, 5);
    return {
        id: row.Id,
        scope: row.Scope === 'office' ? 'office' : 'personal',
        title: row.Title || '',
        text: row.Content || '',
        color,
        checklist: parseJson(row.Checklist) || [],
        pinned: !!row.IsPinned,
        sortOrder: row.SortOrder == null ? null : row.SortOrder,
        dueDate: due,
        dueTime: due ? time : null,
        assignedTo: row.AssignedTo == null ? null : row.AssignedTo,
        assignedToName: row.AssignedToName || '',
        createdBy: row.UserId,
        createdByName: row.CreatedByName || '',
        createdAt: row.CreatedDate,
        modifiedAt: row.ModifiedDate,
        modifiedByName: row.ModifiedByName || '',
        doneAt: row.DoneAt || null,
        doneByName: row.DoneByName || '',
        deletedAt: row.IsDeleted ? (row.DeletedAt || row.ModifiedDate) : null,
        photos: files || [],
        canEdit: N.canEditRow(access, row),
        canDelete: N.canDeleteRow(access, row)
    };
}

const SELECT = `SELECT n.Id, n.Scope, n.UserId, n.SubscriptionId, n.Title, n.Content, n.Color, n.Checklist, n.IsPinned, n.SortOrder,
        n.DueDate, n.DueTime, n.AssignedTo, n.DoneAt, n.DoneBy, n.IsDeleted, n.DeletedAt, n.CreatedDate, n.ModifiedDate,
        ${N.NAME_SQL('cu')} AS CreatedByName, ${N.NAME_SQL('au')} AS AssignedToName, ${N.NAME_SQL('du')} AS DoneByName, ${N.NAME_SQL('mu')} AS ModifiedByName
   FROM dbo.StickyNotes n
   LEFT JOIN Users cu ON cu.Id = n.UserId
   LEFT JOIN Users au ON au.Id = n.AssignedTo
   LEFT JOIN Users du ON du.Id = n.DoneBy
   LEFT JOIN Users mu ON mu.Id = n.ModifiedBy`;

async function filesFor(pool, hasFiles, ids) {
    const map = new Map();
    if (!hasFiles || !ids.length) return map;
    const r = pool.request();
    ids.forEach((id, i) => r.input(`f${i}`, sql.Int, id));
    const res = await r.query(`SELECT NoteId, FileKey, FileName, ContentType, SizeBytes FROM dbo.StickyNoteFiles
                                WHERE NoteId IN (${ids.map((_, i) => `@f${i}`).join(', ')}) ORDER BY Id`);
    (res.recordset || []).forEach((f) => {
        if (!map.has(f.NoteId)) map.set(f.NoteId, []);
        map.get(f.NoteId).push({ key: f.FileKey, name: f.FileName, type: f.ContentType, size: f.SizeBytes });
    });
    return map;
}

async function fetchOne(pool, access, hasFiles, id) {
    const r = await N.bindAccess(pool.request().input('id', sql.Int, id), access).query(`${SELECT} WHERE n.Id = @id AND ${N.visibleWhere(access)}`);
    const row = r.recordset && r.recordset[0];
    if (!row) return null;
    const files = await filesFor(pool, hasFiles, [row.Id]);
    return shape(row, access, files.get(row.Id));
}

module.exports = async function (context, req) {
    const headers = Object.assign({}, CORS_HEADERS, { 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers, body }; };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }

    try {
        const pool = await getPool();
        const { ready, hasFiles } = await N.notesReady(pool);
        if (!ready) {
            reply(503, { error: 'Sticky notes need a one-time database update. Run database/sticky-notes-migration.sql.', code: 'NOTES_MISSING' });
            return;
        }
        const access = await N.notesAccess(pool, req);
        if (!access.me) { reply(401, { error: 'Please sign in again.' }); return; }
        const rawId = String((context.bindingData && context.bindingData.id) || (req.params && req.params.id) || '').trim();
        const id = rawId ? Number.parseInt(rawId, 10) : null;
        if (rawId && !(id > 0 && String(id) === rawId)) { reply(404, { error: 'Not found' }); return; }
        const q = req.query || {};
        const body = parseBody(req.body);

        // ---------------- list ----------------
        if (req.method === 'GET' && !id) {
            const view = ['done', 'deleted'].includes(String(q.view)) ? String(q.view) : 'active';
            const state = view === 'deleted' ? 'n.IsDeleted = 1'
                : view === 'done' ? 'ISNULL(n.IsDeleted, 0) = 0 AND n.DoneAt IS NOT NULL'
                    : 'ISNULL(n.IsDeleted, 0) = 0 AND n.DoneAt IS NULL';
            const order = view === 'active'
                ? 'n.IsPinned DESC, CASE WHEN n.SortOrder IS NULL THEN 1 ELSE 0 END, n.SortOrder, n.Id DESC'
                : view === 'done' ? 'n.DoneAt DESC, n.Id DESC' : 'COALESCE(n.DeletedAt, n.ModifiedDate) DESC, n.Id DESC';
            const r = await N.bindAccess(pool.request(), access).query(
                `SELECT TOP 600 * FROM (${SELECT} WHERE ${state} AND ${N.visibleWhere(access)}) n ORDER BY ${order}`);
            let rows = r.recordset || [];
            // The recycle bin shows only what you could put back.
            if (view === 'deleted') rows = rows.filter((row) => N.canDeleteRow(access, row));
            const files = await filesFor(pool, hasFiles, rows.map((row) => row.Id));
            const notes = rows.map((row) => shape(row, access, files.get(row.Id)));
            const out = {
                personal: notes.filter((n) => n.scope === 'personal'),
                office: access.office === 'hidden' ? null : notes.filter((n) => n.scope === 'office'),
                officeAccess: access.office,
                canManageOffice: access.manage,
                me: access.me,
                photos: hasFiles
            };
            if (String(q.team) === '1' && access.office === 'full') {
                const ps = await peopleScope(pool, req);
                const cols = await pool.request().query(`SELECT
                    CASE WHEN COL_LENGTH('dbo.Users', 'IsActive') IS NOT NULL THEN 1 ELSE 0 END AS HasActive,
                    CASE WHEN COL_LENGTH('dbo.Users', 'OnStaff') IS NOT NULL THEN 1 ELSE 0 END AS HasOnStaff`);
                const c = (cols.recordset && cols.recordset[0]) || {};
                const extra = (c.HasActive ? ' AND ISNULL(u.IsActive, 1) = 1' : '') + (c.HasOnStaff ? ' AND ISNULL(u.OnStaff, 1) = 1' : '');
                const t = await ps.bind(pool.request()).query(`SELECT TOP 500 u.Id, ${N.NAME_SQL('u')} AS Name FROM Users u
                    WHERE ${ps.where('u')} AND LOWER(u.Username) <> 'admin'${extra} ORDER BY Name`);
                out.team = (t.recordset || []).map((p) => ({ id: p.Id, name: p.Name }));
            }
            reply(200, out);
            return;
        }

        if (req.method === 'GET') {
            const note = await fetchOne(pool, access, hasFiles, id);
            if (!note) { reply(404, { error: 'Not found' }); return; }
            reply(200, note);
            return;
        }

        // ---------------- reorder ----------------
        if (req.method === 'PUT' && !id) {
            const ro = body.reorder;
            if (!ro || !Array.isArray(ro.ids)) { reply(400, { error: 'Nothing to change.' }); return; }
            const scope = ro.scope === 'office' ? 'office' : 'personal';
            if (scope === 'office' && access.office !== 'full') { reply(403, { error: "You can't rearrange the office board.", code: 'PERMISSION_DENIED', permission: 'notes.office' }); return; }
            const ids = Array.from(new Set(ro.ids.map((v) => Number.parseInt(v, 10)).filter((v) => v > 0))).slice(0, MAX_REORDER);
            if (!ids.length) { reply(200, { ok: true, changed: 0 }); return; }
            const r = N.bindAccess(pool.request(), access).input('by', sql.Int, access.me);
            ids.forEach((v, i) => r.input(`r${i}`, sql.Int, v).input(`o${i}`, sql.Int, i * 10));
            const where = scope === 'office' ? `n.Scope = 'office' AND ${access.scope.where('n')}` : `n.Scope = 'personal' AND n.UserId = @_me`;
            const res = await r.query(`UPDATE n SET n.SortOrder = v.O
                  FROM dbo.StickyNotes n JOIN (VALUES ${ids.map((_, i) => `(@r${i}, @o${i})`).join(', ')}) v(Id, O) ON v.Id = n.Id
                 WHERE ${where}`);
            reply(200, { ok: true, changed: (res.rowsAffected && res.rowsAffected[0]) || 0 });
            return;
        }

        // ---------------- add ----------------
        if (req.method === 'POST' && !id) {
            const scope = body.scope === 'office' ? 'office' : 'personal';
            if (scope === 'office' && access.office !== 'full') {
                reply(403, { error: "You don't have permission to add notes to the office board. Ask an admin to change it in Manage Permissions.", code: 'PERMISSION_DENIED', permission: 'notes.office' });
                return;
            }
            const title = String(body.title || '').trim().slice(0, MAX_TITLE);
            const text = String(body.text || '').slice(0, MAX_TEXT);
            const checklist = cleanChecklist(body.checklist);
            const dueDate = cleanDate(body.dueDate);
            const dueTime = dueDate ? cleanTime(body.dueTime) : null;
            let assignedTo = null;
            if (scope === 'office' && body.assignedTo != null && body.assignedTo !== '') {
                const person = await N.officePerson(pool, req, Number.parseInt(body.assignedTo, 10) || -1);
                if (!person) { reply(400, { error: 'That teammate wasn’t found in your office.' }); return; }
                assignedTo = person.Id;
            }
            if (!title && !text.trim() && !checklist) { reply(400, { error: 'Write something first.' }); return; }
            const sub = access.scope.insertValue();
            const ins = await pool.request()
                .input('sub', sql.Int, sub == null ? null : sub)
                .input('scope', sql.NVarChar(10), scope)
                .input('title', sql.NVarChar(MAX_TITLE), title || null)
                .input('text', sql.NVarChar(sql.MAX), text)
                .input('color', sql.NVarChar(20), cleanColor(body.color))
                .input('checklist', sql.NVarChar(sql.MAX), checklist ? JSON.stringify(checklist) : null)
                .input('pinned', sql.Bit, body.pinned ? 1 : 0)
                .input('due', sql.Date, dueDate)
                .input('time', sql.NVarChar(5), dueTime)
                .input('assigned', sql.Int, assignedTo)
                .input('me', sql.Int, access.me)
                .query(`DECLARE @top INT = (SELECT MIN(SortOrder) FROM dbo.StickyNotes
                                             WHERE Scope = @scope AND ISNULL(IsDeleted, 0) = 0
                                               AND ((@scope = 'personal' AND UserId = @me) OR (@scope = 'office' AND (SubscriptionId = @sub OR (@sub IS NULL AND SubscriptionId IS NULL)))));
                        INSERT INTO dbo.StickyNotes (Content, Color, UserId, SubscriptionId, Scope, Title, Checklist, IsPinned, SortOrder, DueDate, DueTime, AssignedTo, IsDeleted, CreatedDate, ModifiedDate, ModifiedBy)
                        OUTPUT INSERTED.Id
                        VALUES (@text, @color, @me, @sub, @scope, @title, @checklist, @pinned, ISNULL(@top, 0) - 10, @due, CAST(@time AS TIME(0)), @assigned, 0, SYSUTCDATETIME(), SYSUTCDATETIME(), @me)`);
            const newId = ins.recordset && ins.recordset[0] && ins.recordset[0].Id;
            reply(201, await fetchOne(pool, access, hasFiles, newId));
            return;
        }

        // ---------------- change ----------------
        if (req.method === 'PUT' && id) {
            const row = await N.loadNoteRow(pool, access, id);
            if (!row) { reply(404, { error: 'That note isn’t there anymore.' }); return; }
            if (has(body, 'restore')) {
                if (!N.canDeleteRow(access, row)) { reply(403, { error: "You can't put this note back.", code: 'PERMISSION_DENIED' }); return; }
                await pool.request().input('id', sql.Int, id).input('me', sql.Int, access.me).query(
                    'UPDATE dbo.StickyNotes SET IsDeleted = 0, DeletedAt = NULL, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id');
                reply(200, await fetchOne(pool, access, hasFiles, id));
                return;
            }
            if (!N.canEditRow(access, row)) { reply(403, { error: "You can't change this note. Only the person who wrote it, the person it's for, or a manager can.", code: 'PERMISSION_DENIED' }); return; }
            if (row.IsDeleted) { reply(409, { error: 'This note is in the recycle bin. Put it back first.' }); return; }

            // Tick one checklist item, so two people ticking at once don't undo each other.
            if (body.toggle && body.toggle.item) {
                const tx = new sql.Transaction(pool);
                await tx.begin();
                try {
                    const cur = await new sql.Request(tx).input('id', sql.Int, id).query('SELECT Checklist FROM dbo.StickyNotes WITH (UPDLOCK, ROWLOCK) WHERE Id = @id');
                    const list = parseJson(cur.recordset && cur.recordset[0] && cur.recordset[0].Checklist) || [];
                    const item = list.find((it) => it && it.id === String(body.toggle.item));
                    if (!item) { await tx.rollback(); reply(409, { error: 'That checklist item was changed by someone else. Refresh and try again.' }); return; }
                    item.done = !!body.toggle.done;
                    await new sql.Request(tx).input('id', sql.Int, id).input('list', sql.NVarChar(sql.MAX), JSON.stringify(list)).input('me', sql.Int, access.me)
                        .query('UPDATE dbo.StickyNotes SET Checklist = @list, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id');
                    await tx.commit();
                } catch (e) { try { await tx.rollback(); } catch (_) {} throw e; }
                reply(200, await fetchOne(pool, access, hasFiles, id));
                return;
            }

            const sets = [];
            const r = pool.request().input('id', sql.Int, id).input('me', sql.Int, access.me);
            if (has(body, 'title')) { sets.push('Title = @title'); r.input('title', sql.NVarChar(MAX_TITLE), String(body.title || '').trim().slice(0, MAX_TITLE) || null); }
            if (has(body, 'text')) { sets.push('Content = @text'); r.input('text', sql.NVarChar(sql.MAX), String(body.text || '').slice(0, MAX_TEXT)); }
            if (has(body, 'color')) { sets.push('Color = @color'); r.input('color', sql.NVarChar(20), cleanColor(body.color)); }
            if (has(body, 'checklist')) { const c = cleanChecklist(body.checklist); sets.push('Checklist = @checklist'); r.input('checklist', sql.NVarChar(sql.MAX), c ? JSON.stringify(c) : null); }
            if (has(body, 'pinned')) { sets.push('IsPinned = @pinned'); r.input('pinned', sql.Bit, body.pinned ? 1 : 0); }
            if (has(body, 'dueDate') || has(body, 'dueTime')) {
                const d = has(body, 'dueDate') ? cleanDate(body.dueDate) : undefined;
                if (d !== undefined) { sets.push('DueDate = @due'); r.input('due', sql.Date, d); }
                const t = d === null ? null : (has(body, 'dueTime') ? cleanTime(body.dueTime) : undefined);
                if (t !== undefined) { sets.push('DueTime = CAST(@time AS TIME(0))'); r.input('time', sql.NVarChar(5), t); }
            }
            if (has(body, 'done')) {
                if (body.done) { sets.push('DoneAt = COALESCE(DoneAt, SYSUTCDATETIME())', 'DoneBy = COALESCE(DoneBy, @me)'); }
                else sets.push('DoneAt = NULL', 'DoneBy = NULL');
            }
            let targetScope = row.Scope;
            if (has(body, 'scope') && (body.scope === 'office' || body.scope === 'personal') && body.scope !== row.Scope) {
                // Only the writer moves a note between their own notes and the office board.
                if (row.UserId !== access.me) { reply(403, { error: 'Only the person who wrote this note can move it.', code: 'PERMISSION_DENIED' }); return; }
                if (body.scope === 'office' && access.office !== 'full') { reply(403, { error: "You don't have permission to add notes to the office board.", code: 'PERMISSION_DENIED', permission: 'notes.office' }); return; }
                targetScope = body.scope;
                sets.push('Scope = @scope', 'SortOrder = NULL');
                r.input('scope', sql.NVarChar(10), targetScope);
                if (targetScope === 'office') { const sub = access.scope.insertValue(); sets.push('SubscriptionId = @sub'); r.input('sub', sql.Int, sub == null ? null : sub); }
                if (targetScope === 'personal' && !has(body, 'assignedTo')) sets.push('AssignedTo = NULL');
            }
            if (has(body, 'assignedTo')) {
                let assignedTo = null;
                if (body.assignedTo != null && body.assignedTo !== '') {
                    if (targetScope !== 'office') { reply(400, { error: 'Only office board notes can be assigned to someone.' }); return; }
                    const person = await N.officePerson(pool, req, Number.parseInt(body.assignedTo, 10) || -1);
                    if (!person) { reply(400, { error: 'That teammate wasn’t found in your office.' }); return; }
                    assignedTo = person.Id;
                }
                sets.push('AssignedTo = @assigned');
                r.input('assigned', sql.Int, assignedTo);
            }
            if (!sets.length) { reply(200, await fetchOne(pool, access, hasFiles, id)); return; }
            await r.query(`UPDATE dbo.StickyNotes SET ${sets.join(', ')}, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id`);
            const note = await fetchOne(pool, access, hasFiles, id);
            reply(200, note || { id, gone: true });
            return;
        }

        // ---------------- delete ----------------
        if (req.method === 'DELETE' && !id) {
            if (String(q.bin) !== '1') { reply(400, { error: 'Choose a note to delete.' }); return; }
            const r = await N.bindAccess(pool.request(), access).query(
                `SELECT n.Id, n.Scope, n.UserId, n.AssignedTo FROM dbo.StickyNotes n WHERE n.IsDeleted = 1 AND ${N.visibleWhere(access)}`);
            const ids = (r.recordset || []).filter((row) => N.canDeleteRow(access, row)).map((row) => row.Id);
            let removed = 0;
            for (let i = 0; i < ids.length; i += 200) {
                const chunk = ids.slice(i, i + 200);
                const d = pool.request();
                chunk.forEach((v, j) => d.input(`d${j}`, sql.Int, v));
                const res = await d.query(`DELETE FROM dbo.StickyNotes WHERE IsDeleted = 1 AND Id IN (${chunk.map((_, j) => `@d${j}`).join(', ')})`);
                removed += (res.rowsAffected && res.rowsAffected[0]) || 0;
            }
            reply(200, { ok: true, removed });
            return;
        }

        if (req.method === 'DELETE' && id) {
            const row = await N.loadNoteRow(pool, access, id);
            if (!row) { reply(404, { error: 'That note isn’t there anymore.' }); return; }
            if (!N.canDeleteRow(access, row)) { reply(403, { error: "You can't delete this note. Only the person who wrote it or a manager can.", code: 'PERMISSION_DENIED' }); return; }
            const permanent = String(q.permanent) === '1' || String(q.permanent) === 'true';
            if (permanent) {
                if (!row.IsDeleted) { reply(409, { error: 'Move the note to the recycle bin first.' }); return; }
                await pool.request().input('id', sql.Int, id).query('DELETE FROM dbo.StickyNotes WHERE Id = @id AND IsDeleted = 1');
            } else {
                await pool.request().input('id', sql.Int, id).input('me', sql.Int, access.me).query(
                    'UPDATE dbo.StickyNotes SET IsDeleted = 1, DeletedAt = SYSUTCDATETIME(), ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id');
            }
            reply(200, { ok: true });
            return;
        }

        reply(405, { error: 'Method not allowed' });
    } catch (err) {
        if (err instanceof N.NoteProblem) { reply(err.status, { error: err.message }); return; }
        context.log.error('Notes error:', err);
        reply(500, { error: 'Something went wrong with notes. Please try again.' });
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
