'use strict';

// The Library and the calendar: a Library meeting can be linked to the calendar event it came from
// (dbo.Meetings.EventId). The calendar says when and where; the Library keeps what happened.
//
// Calendar times (dbo.Events.StartDateTime) are stored in UTC, while Library meeting times are the
// office's local time as people typed them, so the browser sends its time zone (?tz=America/Chicago)
// and times are converted here.

const { sql } = require('./database');
const { TENANT_PARAM, tenantClinicScopeSql } = require('./tenant');

const MEETING_TYPES_SQL = (a) => `(LOWER(COALESCE(${a}.EventType, '')) LIKE '%meeting%' OR LOWER(COALESCE(${a}.EventType, '')) IN ('training', 'huddle'))`;

// A real IANA time zone name from the browser, or null.
function zoneOf(value) {
    const s = String(value == null ? '' : value).trim();
    if (!s || s.length > 64 || !/^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2})$/.test(s)) return null;
    try { new Intl.DateTimeFormat('en-US', { timeZone: s }); return s; } catch (_) { return null; }
}

// A UTC instant -> 'YYYY-MM-DDTHH:MM' on the wall clock of that time zone.
function localFromUtc(d, tz) {
    if (!(d instanceof Date) || Number.isNaN(d.getTime()) || !tz) return null;
    const parts = {};
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(d).forEach((p) => { parts[p.type] = p.value; });
    const hour = parts.hour === '24' ? '00' : parts.hour;
    return `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}`;
}

// What this database has: the link column, and the calendar's columns (they differ between databases).
async function info(pool) {
    const r = await pool.request().query(`SELECT COL_LENGTH('dbo.Meetings', 'EventId') AS Link, OBJECT_ID('dbo.Events', 'U') AS Ev,
            COL_LENGTH('dbo.Events', 'ClinicId') AS Clinic, COL_LENGTH('dbo.Events', 'DashboardScope') AS Scope,
            COL_LENGTH('dbo.Events', 'OrganizerUserId') AS Organizer, COL_LENGTH('dbo.Events', 'Location') AS Loc,
            COL_LENGTH('dbo.Events', 'EventType') AS EvType, COL_LENGTH('dbo.Events', 'MeetingLink') AS Link2,
            OBJECT_ID('dbo.EventAttendees', 'U') AS Att`);
    const x = (r.recordset && r.recordset[0]) || {};
    const events = x.Ev != null;
    return {
        linkReady: x.Link != null,
        events,
        ready: x.Link != null && events,
        clinic: events && x.Clinic != null,
        scope: events && x.Scope != null,
        organizer: events && x.Organizer != null,
        location: events && x.Loc != null,
        type: events && x.EvType != null,
        meetingLink: events && x.Link2 != null,
        attendees: events && x.Att != null
    };
}

// Calendar events this person may see: the same rule as /api/events (their offices, and private
// events only for the person who made them). Needs the TENANT_PARAM input set to their user id.
function visibleSql(cal, a = 'e') {
    const admin = `EXISTS (SELECT 1 FROM Users WHERE Id = @${TENANT_PARAM} AND LOWER(Username) = 'admin')`;
    const parts = [];
    if (cal.clinic) parts.push(tenantClinicScopeSql(`${a}.ClinicId`));
    if (cal.organizer) {
        parts.push(cal.scope
            ? `(${admin} OR LOWER(COALESCE(${a}.DashboardScope, CASE WHEN ${a}.OrganizerUserId IS NULL THEN 'office' ELSE 'mine' END)) = 'office' OR ${a}.OrganizerUserId = @${TENANT_PARAM})`
            : `(${a}.OrganizerUserId IS NULL OR ${a}.OrganizerUserId = @${TENANT_PARAM} OR ${admin})`);
    }
    return parts.length ? parts.join(' AND ') : '1 = 1';
}

function eventColumns(cal, a = 'e') {
    return [`${a}.Id`, `${a}.Title`, `${a}.StartDateTime`, `${a}.EndDateTime`,
        cal.location ? `${a}.Location` : 'CAST(NULL AS NVARCHAR(255)) AS Location',
        cal.type ? `${a}.EventType` : 'CAST(NULL AS NVARCHAR(50)) AS EventType',
        cal.meetingLink ? `${a}.MeetingLink` : 'CAST(NULL AS NVARCHAR(500)) AS MeetingLink'].join(', ');
}

// One calendar event, with whether this person can see it. null when it no longer exists.
async function loadEvent(pool, cal, me, eventId) {
    if (!cal.events || !eventId) return null;
    const r = await pool.request().input('eid', sql.Int, eventId).input(TENANT_PARAM, sql.Int, me)
        .query(`SELECT ${eventColumns(cal)}, CASE WHEN ${visibleSql(cal)} THEN 1 ELSE 0 END AS Visible FROM dbo.Events e WHERE e.Id = @eid`);
    const row = r.recordset && r.recordset[0];
    return row ? Object.assign(row, { Visible: !!row.Visible }) : null;
}

// The people invited to a calendar event, shaped like Library attendees ({ id, name }).
async function eventPeople(pool, cal, eventId) {
    if (!cal.attendees) return [];
    const r = await pool.request().input('eid', sql.Int, eventId).query(`SELECT TOP 100 ea.UserId,
            COALESCE(NULLIF(LTRIM(RTRIM(ea.DisplayName)), ''), NULLIF(LTRIM(RTRIM(CONCAT(u.FirstName, ' ', u.LastName))), ''), u.Username, ea.Email) AS Name
          FROM EventAttendees ea LEFT JOIN Users u ON u.Id = ea.UserId WHERE ea.EventId = @eid ORDER BY ea.Id`);
    const seen = new Set();
    return (r.recordset || []).map((p) => ({ id: p.UserId || null, name: String(p.Name || '').trim().slice(0, 120) }))
        .filter((p) => p.name && !seen.has(p.id ? 'u' + p.id : 'n' + p.name.toLowerCase()) && seen.add(p.id ? 'u' + p.id : 'n' + p.name.toLowerCase()));
}

// Upcoming calendar meetings this person can see that don't have notes in the Library yet.
// from: the browser's today ('YYYY-MM-DD'); days: how far ahead.
async function upcoming(pool, cal, me, scope, { from, tz, days = 14 }) {
    if (!cal.ready) return [];
    const start = new Date(`${from}T00:00:00Z`);
    const lo = new Date(start.getTime() - 24 * 3600 * 1000);
    const hi = new Date(start.getTime() + (days + 1) * 24 * 3600 * 1000);
    const r = await scope.bind(pool.request().input('lo', sql.DateTime2, lo).input('hi', sql.DateTime2, hi).input(TENANT_PARAM, sql.Int, me))
        .query(`SELECT TOP 80 ${eventColumns(cal)} FROM dbo.Events e
                 WHERE e.StartDateTime >= @lo AND e.StartDateTime < @hi
                   ${cal.type ? `AND ${MEETING_TYPES_SQL('e')}` : ''}
                   AND ${visibleSql(cal)}
                   AND NOT EXISTS (SELECT 1 FROM dbo.Meetings m WHERE m.EventId = e.Id AND m.IsDeleted = 0 AND ${scope.where('m')})
                 ORDER BY e.StartDateTime, e.Id`);
    const last = new Date(start.getTime() + days * 24 * 3600 * 1000).toISOString().slice(0, 10);
    return (r.recordset || []).map((e) => {
        const startsAt = localFromUtc(e.StartDateTime, tz);
        return { eventId: e.Id, title: e.Title || 'Meeting', startsAt, endsAt: localFromUtc(e.EndDateTime, tz), location: e.Location || '', type: e.EventType || '', link: e.MeetingLink || '' };
    }).filter((e) => e.startsAt && e.startsAt.slice(0, 10) >= from && e.startsAt.slice(0, 10) < last).slice(0, 25);
}

// SQL Server's "duplicate key" errors (the one-notes-per-event index).
function isDuplicate(err) {
    const n = err && (err.number || (err.originalError && err.originalError.info && err.originalError.info.number));
    return n === 2601 || n === 2627;
}

module.exports = { zoneOf, localFromUtc, info, visibleSql, loadEvent, eventPeople, upcoming, isDuplicate, MEETING_TYPES_SQL };
