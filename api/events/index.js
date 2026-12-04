const { sql, getPool, resetPool } = require('../shared/database');
const { getRequestUserId, tenantClinicScopeSql, resolveWritableClinicId, TENANT_PARAM } = require('../shared/tenant');
const permissions = require('../shared/permissions');

async function getTableColumns(pool, tableName) {
    const result = await pool.request()
        .input('tableName', sql.NVarChar(128), tableName)
        .query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName`);

    return new Set((result.recordset || []).map((row) => String(row.COLUMN_NAME || '').toLowerCase()));
}

function hasColumn(columns, name) {
    return columns.has(String(name).toLowerCase());
}

function normalizeNullableString(value) {
    if (value === null || value === undefined) return null;
    const str = String(value).trim();
    return str || null;
}

// Online meeting links (Zoom, Teams, Meet...): plain http(s) web addresses only.
function normalizeMeetingLink(value) {
    const text = normalizeNullableString(value);
    if (!text || text.length > 500 || !/^https?:\/\/[^\s<>"'`]+$/i.test(text)) return null;
    try {
        const url = new URL(text);
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname ? url.toString() : null;
    } catch (_) {
        return null;
    }
}

function toNullableInt(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) ? parsed : null;
}

function toIsoDate(value) {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString().slice(0, 10);
}

function toIsoTime(value, fallback = '00:00') {
    if (!value) return fallback;
    const match = String(value).match(/(\d{1,2}):(\d{2})/);
    if (!match) return fallback;
    const hh = String(Math.max(0, Math.min(23, Number.parseInt(match[1], 10) || 0))).padStart(2, '0');
    const mm = String(Math.max(0, Math.min(59, Number.parseInt(match[2], 10) || 0))).padStart(2, '0');
    return `${hh}:${mm}`;
}

function toDateTime(value, fallback = null) {
    if (!value) return fallback;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return fallback;
    return date;
}

function valueOrNull(value) {
    return value === undefined ? null : value;
}

function normalizeDashboardScope(value) {
    const scope = normalizeNullableString(value);
    if (!scope) return null;
    return /^office$/i.test(scope) ? 'office' : (/^mine$/i.test(scope) ? 'mine' : null);
}

async function ensureEventDashboardScopeColumn(pool, eventColumns) {
    if (hasColumn(eventColumns, 'DashboardScope') && hasColumn(eventColumns, 'CalendarLayoutId') && hasColumn(eventColumns, 'CalendarColumnId') && hasColumn(eventColumns, 'MeetingLink')) return eventColumns;
    await pool.request().query(`
        IF COL_LENGTH('Events', 'DashboardScope') IS NULL
        BEGIN
            ALTER TABLE Events ADD DashboardScope NVARCHAR(20) NULL
        END
        IF COL_LENGTH('Events', 'CalendarLayoutId') IS NULL
            ALTER TABLE Events ADD CalendarLayoutId NVARCHAR(80) NULL
        IF COL_LENGTH('Events', 'CalendarColumnId') IS NULL
            ALTER TABLE Events ADD CalendarColumnId NVARCHAR(80) NULL
        IF COL_LENGTH('Events', 'MeetingLink') IS NULL
            ALTER TABLE Events ADD MeetingLink NVARCHAR(500) NULL
    `);
    return await getTableColumns(pool, 'Events');
}

async function findExistingEventId(pool, eventColumns, values) {
    const request = pool.request()
        .input('title', sql.NVarChar(255), values.title)
        .input('startDateTime', sql.DateTime2, values.startDateTime)
        .input('endDateTime', sql.DateTime2, values.endDateTime);
    const where = [
        'LOWER(LTRIM(RTRIM(Title))) = LOWER(LTRIM(RTRIM(@title)))',
        'StartDateTime = @startDateTime',
        'EndDateTime = @endDateTime'
    ];

    if (hasColumn(eventColumns, 'ClinicId')) {
        request.input('clinicId', sql.Int, valueOrNull(values.clinicId));
        where.push('((ClinicId = @clinicId) OR (ClinicId IS NULL AND @clinicId IS NULL))');
    }
    if (hasColumn(eventColumns, 'EventCategory')) {
        request.input('eventCategory', sql.NVarChar(50), normalizeNullableString(values.eventCategory) || 'event');
        where.push('(EventCategory IS NULL OR LOWER(EventCategory) = LOWER(@eventCategory))');
    }
    if (hasColumn(eventColumns, 'OrganizerUserId')) {
        request.input('organizerUserId', sql.Int, valueOrNull(values.organizerUserId));
        where.push('((OrganizerUserId = @organizerUserId) OR (OrganizerUserId IS NULL AND @organizerUserId IS NULL))');
    }
    if (hasColumn(eventColumns, 'DashboardScope')) {
        request.input('dashboardScope', sql.NVarChar(20), normalizeDashboardScope(values.dashboardScope));
        where.push('((DashboardScope = @dashboardScope) OR (DashboardScope IS NULL AND @dashboardScope IS NULL))');
    }
    for (const column of ['CalendarLayoutId', 'CalendarColumnId']) {
        if (!hasColumn(eventColumns, column)) continue;
        request.input(column, sql.NVarChar(80), normalizeNullableString(values[column]));
        where.push(`((${column} = @${column}) OR (${column} IS NULL AND @${column} IS NULL))`);
    }

    const result = await request.query(`
        SELECT TOP 1 Id
        FROM Events
        WHERE ${where.join(' AND ')}
        ORDER BY Id ASC
    `);
    return result.recordset[0]?.Id || null;
}

async function getMutationActorUserId(pool, req) {
    const directUserId = getRequestUserId(req);
    if (directUserId) return directUserId;

    const headerIdentity = getHeaderValue(req, ['x-username', 'x-user-name', 'x-user-email', 'x-user']);
    return await resolveUserId(pool, headerIdentity);
}

// The event's creator may always change it. For updates, people with Office Calendar >
// Move Anyone's Events may change other people's events too (owner: false tells the caller
// to keep the original organizer).
async function authorizeEventMutation(pool, eventColumns, eventId, actorUserId, req = null, allowCalendarMover = false) {
    const ownerColumns = ['OrganizerUserId', 'CreatedBy'].filter((column) => hasColumn(eventColumns, column));
    const selectColumns = ['Id', ...ownerColumns].join(', ');
    const result = await pool.request()
        .input('id', sql.Int, eventId)
        .query(`SELECT TOP 1 ${selectColumns} FROM Events WHERE Id = @id`);
    const row = result.recordset?.[0] || null;
    if (!row) return { ok: false, status: 404, body: { error: 'Event not found' } };
    if (!ownerColumns.length) return { ok: true, owner: true };

    const actorId = Number(actorUserId) || 0;
    if (!actorId) return { ok: false, status: 401, body: { error: 'A valid X-User-Id is required to modify this event.' } };

    const ownsEvent = ownerColumns.some((column) => Number(row[column]) === actorId);
    if (ownsEvent) return { ok: true, owner: true };
    if (allowCalendarMover && req && await permissions.can(pool, req, 'calendar', 'move_events')) return { ok: true, owner: false };
    return { ok: false, status: 403, body: { error: 'Only the event creator can modify this event.', code: 'PERMISSION_DENIED' } };
}

function getHeaderValue(req, names) {
    const headers = req?.headers || {};
    const entries = Object.entries(headers);
    for (const name of names) {
        const found = entries.find(([key]) => String(key).toLowerCase() === String(name).toLowerCase());
        if (found && found[1] !== undefined && found[1] !== null) return found[1];
    }
    return null;
}

async function getEffectiveTenantUserId(pool, req) {
    const directUserId = getRequestUserId(req);
    if (directUserId) return directUserId;

    const candidates = [
        getHeaderValue(req, ['x-username', 'x-user-name', 'x-user-email', 'x-user']),
        req?.query?.username,
        req?.query?.userName,
        req?.query?.userEmail,
        req?.query?.email,
        req?.query?.name,
        req?.body?.organizerUsername,
        req?.body?.organizerName,
        req?.body?.organizer,
        req?.body?.createdByName
    ];

    for (const candidate of candidates) {
        const resolvedUserId = await resolveUserId(pool, candidate);
        if (resolvedUserId) return resolvedUserId;
    }

    return null;
}

async function resolveEventClinicId(pool, body, tenantUserId, hasClinicCol) {
    if (!hasClinicCol) return toNullableInt(body?.clinicId);
    const writableClinicId = await resolveWritableClinicId(pool, body, tenantUserId);
    if (writableClinicId) return writableClinicId;

    const request = pool.request().input(TENANT_PARAM, sql.Int, tenantUserId || 0);
    const result = await request.query(`
        SELECT TOP 1 Id
        FROM Clinics
        WHERE ${tenantClinicScopeSql('Id')}
        ORDER BY Id
    `);
    return result.recordset[0]?.Id || null;
}

async function resolveUserId(pool, key) {
    if (key === null || key === undefined) return null;
    const keyStr = String(key).trim();
    if (!keyStr) return null;
    const numericId = Number(keyStr);
    if (Number.isFinite(numericId) && Number.isInteger(numericId)) return numericId;

    const result = await pool.request()
        .input('key', sql.NVarChar, keyStr)
        .query(`
            SELECT TOP 1 Id
            FROM Users
            WHERE IsActive = 1 AND (
                Username = @key OR
                WorkEmail = @key OR
                PersonalEmail = @key OR
                LTRIM(RTRIM(CONCAT(FirstName, ' ', LastName))) = @key
            )
        `);

    return result.recordset[0]?.Id || null;
}

function normalizeAttendees(value) {
    if (!Array.isArray(value)) return [];
    return value
        .map((item) => {
            if (!item) return null;
            if (typeof item === 'string') {
                const raw = item.trim();
                if (!raw) return null;
                return { userId: null, displayName: raw, email: null, status: 'invited' };
            }

            const userId = toNullableInt(item.userId || item.id);
            const displayName = normalizeNullableString(item.displayName || item.name || item.username);
            const email = normalizeNullableString(item.email || item.workEmail || item.personalEmail);
            const status = normalizeNullableString(item.status) || 'invited';

            if (!userId && !displayName && !email) return null;
            return { userId, displayName, email, status };
        })
        .filter(Boolean);
}

async function upsertEventAttendees(pool, eventId, attendees, hasEventAttendeesTable) {
    if (!hasEventAttendeesTable) return;

    await pool.request()
        .input('eventId', sql.Int, eventId)
        .query('DELETE FROM EventAttendees WHERE EventId = @eventId');

    for (const attendee of attendees) {
        await pool.request()
            .input('eventId', sql.Int, eventId)
            .input('userId', sql.Int, attendee.userId)
            .input('displayName', sql.NVarChar(255), attendee.displayName)
            .input('email', sql.NVarChar(255), attendee.email)
            .input('status', sql.NVarChar(50), attendee.status || 'invited')
            .query(`
                INSERT INTO EventAttendees (EventId, UserId, DisplayName, Email, Status)
                VALUES (@eventId, @userId, @displayName, @email, @status)
            `);
    }
}

async function getAttendeesMap(pool, eventIds, hasEventAttendeesTable) {
    const map = new Map();
    if (!hasEventAttendeesTable || !Array.isArray(eventIds) || !eventIds.length) return map;

    const idList = eventIds.filter((id) => Number.isInteger(Number(id))).map((id) => Number(id));
    if (!idList.length) return map;

    const inClause = idList.join(',');
    const result = await pool.request().query(`
        SELECT
            ea.EventId,
            ea.UserId,
            ea.DisplayName,
            ea.Email,
            ea.Status,
            u.Username,
            LTRIM(RTRIM(CONCAT(COALESCE(u.FirstName, ''), ' ', COALESCE(u.LastName, '')))) AS UserFullName
        FROM EventAttendees ea
        LEFT JOIN Users u ON u.Id = ea.UserId
        WHERE ea.EventId IN (${inClause})
        ORDER BY ea.Id ASC
    `);

    (result.recordset || []).forEach((row) => {
        const key = Number(row.EventId);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push({
            userId: row.UserId || null,
            displayName: row.DisplayName || row.UserFullName || row.Username || null,
            email: row.Email || null,
            status: row.Status || 'invited'
        });
    });

    return map;
}

function mapEventRow(row, attendees = []) {
    const startDateTime = row.StartDateTime || row.startDateTime || null;
    const endDateTime = row.EndDateTime || row.endDateTime || null;
    const eventDate = row.EventDate || row.eventDate || toIsoDate(startDateTime);
    const startTime = row.StartTime || row.startTime || toIsoTime(startDateTime);
    const endTime = row.EndTime || row.endTime || toIsoTime(endDateTime, startTime);

    const organizerName = row.OrganizerName || row.organizerName || row.CreatedByName || null;
    const clinicName = row.ClinicName || row.clinicName || null;

    return {
        id: row.Id,
        title: row.Title,
        description: row.Description || '',
        eventType: row.EventType || 'other',
        eventCategory: row.EventCategory || null,
        startDateTime: startDateTime ? new Date(startDateTime).toISOString() : null,
        endDateTime: endDateTime ? new Date(endDateTime).toISOString() : null,
        eventDate,
        startTime,
        endTime,
        allDay: !!row.AllDay,
        clinicId: row.ClinicId || null,
        clinicName,
        clinic: clinicName,
        office: clinicName,
        roomId: row.RoomId || null,
        location: row.Location || null,
        meetingLink: row.MeetingLink || null,
        color: row.Color || null,
        priority: row.Priority || 'medium',
        status: row.Status || 'scheduled',
        dashboardScope: row.DashboardScope || null,
        calendarLayoutId: row.CalendarLayoutId || null,
        calendarColumnId: row.CalendarColumnId || null,
        organizerUserId: row.OrganizerUserId || null,
        organizerName,
        attendees: Array.isArray(attendees) ? attendees : []
    };
}

function eventPrivateVisibilitySql(organizerExpr = 'e.OrganizerUserId', scopeExpr = null) {
    const adminClause = `EXISTS (SELECT 1 FROM Users WHERE Id = @${TENANT_PARAM} AND LOWER(Username) = 'admin')`;
    if (scopeExpr) {
        return `(
            ${adminClause}
            OR LOWER(COALESCE(${scopeExpr}, CASE WHEN ${organizerExpr} IS NULL THEN 'office' ELSE 'mine' END)) = 'office'
            OR ${organizerExpr} = @${TENANT_PARAM}
        )`;
    }
    return `(
        ${organizerExpr} IS NULL
        OR ${organizerExpr} = @${TENANT_PARAM}
        OR ${adminClause}
    )`;
}

module.exports = async function (context, req) {
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Id, X-Username, X-User-Name, X-User-Email'
    };

    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers };
        return;
    }

    let pool;
    try {
        pool = await getPool();
        const id = toNullableInt(req.params.id);
        let eventColumns = await getTableColumns(pool, 'Events');
        eventColumns = await ensureEventDashboardScopeColumn(pool, eventColumns);
        const attendeesColumns = await getTableColumns(pool, 'EventAttendees').catch(() => new Set());
        const hasEventAttendeesTable = attendeesColumns.size > 0;

        const hasEventCategory = hasColumn(eventColumns, 'EventCategory');
        const hasDashboardScope = hasColumn(eventColumns, 'DashboardScope');
        const hasLocation = hasColumn(eventColumns, 'Location');
        const hasOrganizerUserId = hasColumn(eventColumns, 'OrganizerUserId');
        const hasCreatedBy = hasColumn(eventColumns, 'CreatedBy');
        const hasOrganizerName = hasColumn(eventColumns, 'OrganizerName');
        const hasEventDate = hasColumn(eventColumns, 'EventDate');
        const hasStartTime = hasColumn(eventColumns, 'StartTime');
        const hasEndTime = hasColumn(eventColumns, 'EndTime');
        const hasModifiedDate = hasColumn(eventColumns, 'ModifiedDate');
        const hasClinicCol = hasColumn(eventColumns, 'ClinicId');
        const clinicColumns = hasClinicCol ? await getTableColumns(pool, 'Clinics').catch(() => new Set()) : new Set();
        const hasClinicName = hasColumn(clinicColumns, 'Name');
        const clinicSelect = hasClinicName ? ', c.Name AS ClinicName' : '';
        const clinicJoin = hasClinicName ? 'LEFT JOIN Clinics c ON c.Id = e.ClinicId' : '';
        const organizerJoinColumn = hasOrganizerUserId ? 'e.OrganizerUserId' : (hasCreatedBy ? 'e.CreatedBy' : 'NULL');
        const tenantUserId = await getEffectiveTenantUserId(pool, req);

        if (req.method === 'GET') {
            if (hasClinicCol && !tenantUserId) {
                context.res = { status: 200, headers, body: id ? null : [] };
                return;
            }
            if (id) {
                const tenantClause = hasClinicCol ? ` AND ${tenantClinicScopeSql('e.ClinicId')}` : '';
                const privateEventClause = hasOrganizerUserId ? ` AND ${eventPrivateVisibilitySql('e.OrganizerUserId', hasDashboardScope ? 'e.DashboardScope' : null)}` : '';
                const query = `
                    SELECT
                        e.*,
                        u.Username AS CreatedByName,
                        LTRIM(RTRIM(CONCAT(COALESCE(u.FirstName, ''), ' ', COALESCE(u.LastName, '')))) AS CreatedByFullName
                        ${clinicSelect}
                    FROM Events e
                    LEFT JOIN Users u ON u.Id = ${organizerJoinColumn}
                    ${clinicJoin}
                    WHERE e.Id = @id${tenantClause}${privateEventClause}
                `;
                const reqBuilder = pool.request().input('id', sql.Int, id);
                if (hasClinicCol) reqBuilder.input(TENANT_PARAM, sql.Int, tenantUserId);
                else if (hasOrganizerUserId) reqBuilder.input(TENANT_PARAM, sql.Int, tenantUserId || 0);
                const result = await reqBuilder.query(query);
                const row = result.recordset[0] || null;
                if (!row) {
                    context.res = { status: 404, headers, body: { error: 'Event not found' } };
                    return;
                }

                const attendeesMap = await getAttendeesMap(pool, [row.Id], hasEventAttendeesTable);
                const mapped = mapEventRow(row, attendeesMap.get(Number(row.Id)) || []);
                context.res = { status: 200, headers, body: mapped };
                return;
            }

            const startQuery = normalizeNullableString(req.query?.start);
            const endQuery = normalizeNullableString(req.query?.end);

            const request = pool.request();
            let whereClause = '';
            if (startQuery) {
                request.input('startQuery', sql.DateTime2, toDateTime(startQuery));
                whereClause += ` AND e.EndDateTime >= @startQuery`;
            }
            if (endQuery) {
                request.input('endQuery', sql.DateTime2, toDateTime(endQuery));
                whereClause += ` AND e.StartDateTime <= @endQuery`;
            }
            if (hasClinicCol) {
                request.input(TENANT_PARAM, sql.Int, tenantUserId);
                whereClause += ` AND ${tenantClinicScopeSql('e.ClinicId')}`;
            }
            if (hasOrganizerUserId) {
                if (!hasClinicCol) request.input(TENANT_PARAM, sql.Int, tenantUserId || 0);
                whereClause += ` AND ${eventPrivateVisibilitySql('e.OrganizerUserId', hasDashboardScope ? 'e.DashboardScope' : null)}`;
            }

            const query = `
                SELECT
                    e.*,
                    u.Username AS CreatedByName,
                    LTRIM(RTRIM(CONCAT(COALESCE(u.FirstName, ''), ' ', COALESCE(u.LastName, '')))) AS CreatedByFullName
                    ${clinicSelect}
                FROM Events e
                LEFT JOIN Users u ON u.Id = ${organizerJoinColumn}
                ${clinicJoin}
                WHERE 1=1 ${whereClause}
                ORDER BY e.StartDateTime, e.Title
            `;

            const result = await request.query(query);
            const rows = result.recordset || [];
            const attendeesMap = await getAttendeesMap(pool, rows.map((r) => r.Id), hasEventAttendeesTable);
            const mapped = rows.map((row) => mapEventRow(row, attendeesMap.get(Number(row.Id)) || []));
            context.res = { status: 200, headers, body: mapped };
            return;
        }

        if (req.method === 'POST') {
            const body = req.body || {};
            const title = normalizeNullableString(body.title);
            if (!title) {
                context.res = { status: 400, headers, body: { error: 'title is required' } };
                return;
            }

            const eventType = normalizeNullableString(body.eventType) || 'other';
            const startDateTime = toDateTime(body.startDateTime || `${body.eventDate || ''}T${toIsoTime(body.startTime)}:00`);
            const endDateTime = toDateTime(body.endDateTime || `${body.eventDate || ''}T${toIsoTime(body.endTime, toIsoTime(body.startTime))}:00`, startDateTime);
            if (!startDateTime || !endDateTime) {
                context.res = { status: 400, headers, body: { error: 'Valid startDateTime and endDateTime are required' } };
                return;
            }

            const hasOrganizerUserIdInBody = Object.prototype.hasOwnProperty.call(body, 'organizerUserId') || Object.prototype.hasOwnProperty.call(body, 'OrganizerUserId');
            const requestedOrganizerUserId = body.organizerUserId ?? body.OrganizerUserId;
            const providedOrganizerId = toNullableInt(requestedOrganizerUserId);
            const organizerLookup = body.organizerName || body.organizer || body.organizerUsername || null;
            const createdByUserId = toNullableInt(body.createdBy || body.CreatedBy) || providedOrganizerId || await resolveUserId(pool, organizerLookup) || tenantUserId;
            const organizerUserId = hasOrganizerUserIdInBody ? providedOrganizerId : createdByUserId;
            const eventClinicId = await resolveEventClinicId(pool, body, tenantUserId || createdByUserId || organizerUserId, hasClinicCol);
            const attendees = normalizeAttendees(body.attendees);
            const eventCategory = normalizeNullableString(body.eventCategory) || 'event';
            const dashboardScope = normalizeDashboardScope(body.dashboardScope || body.DashboardScope);

            const existingEventId = await findExistingEventId(pool, eventColumns, {
                title,
                startDateTime,
                endDateTime,
                clinicId: eventClinicId,
                eventCategory,
                organizerUserId,
                dashboardScope,
                CalendarLayoutId: body.calendarLayoutId,
                CalendarColumnId: body.calendarColumnId
            });
            if (existingEventId) {
                await upsertEventAttendees(pool, existingEventId, attendees, hasEventAttendeesTable);
                context.res = { status: 200, headers, body: { id: existingEventId, deduped: true } };
                return;
            }

            const insertDefs = [
                { column: 'Title', param: 'title', type: sql.NVarChar(255), value: title },
                { column: 'Description', param: 'description', type: sql.NVarChar(sql.MAX), value: normalizeNullableString(body.description) },
                { column: 'EventType', param: 'eventType', type: sql.NVarChar(50), value: eventType },
                { column: 'StartDateTime', param: 'startDateTime', type: sql.DateTime2, value: startDateTime },
                { column: 'EndDateTime', param: 'endDateTime', type: sql.DateTime2, value: endDateTime },
                { column: 'AllDay', param: 'allDay', type: sql.Bit, value: !!body.allDay },
                { column: 'ClinicId', param: 'clinicId', type: sql.Int, value: valueOrNull(eventClinicId) },
                { column: 'RoomId', param: 'roomId', type: sql.Int, value: toNullableInt(body.roomId) },
                { column: 'Color', param: 'color', type: sql.NVarChar(20), value: normalizeNullableString(body.color) },
                { column: 'Priority', param: 'priority', type: sql.NVarChar(20), value: normalizeNullableString(body.priority) || 'medium' },
                { column: 'Status', param: 'status', type: sql.NVarChar(50), value: normalizeNullableString(body.status) || 'scheduled' },
                { column: 'CreatedBy', param: 'createdBy', type: sql.Int, value: createdByUserId }
            ];

            if (hasEventCategory) {
                insertDefs.push({ column: 'EventCategory', param: 'eventCategory', type: sql.NVarChar(50), value: eventCategory });
            }
            if (hasDashboardScope) {
                insertDefs.push({ column: 'DashboardScope', param: 'dashboardScope', type: sql.NVarChar(20), value: dashboardScope });
            }
            for (const [column, param] of [['CalendarLayoutId', 'calendarLayoutId'], ['CalendarColumnId', 'calendarColumnId']]) {
                if (hasColumn(eventColumns, column)) insertDefs.push({ column, param, type: sql.NVarChar(80), value: normalizeNullableString(body[param]) });
            }
            if (hasLocation) {
                insertDefs.push({ column: 'Location', param: 'location', type: sql.NVarChar(255), value: normalizeNullableString(body.location) });
            }
            if (hasColumn(eventColumns, 'MeetingLink')) {
                insertDefs.push({ column: 'MeetingLink', param: 'meetingLink', type: sql.NVarChar(500), value: normalizeMeetingLink(body.meetingLink) });
            }
            if (hasOrganizerUserId) {
                insertDefs.push({ column: 'OrganizerUserId', param: 'organizerUserId', type: sql.Int, value: organizerUserId });
            }
            if (hasOrganizerName) {
                insertDefs.push({ column: 'OrganizerName', param: 'organizerName', type: sql.NVarChar(255), value: normalizeNullableString(body.organizerName || body.organizer) });
            }
            if (hasEventDate) {
                insertDefs.push({ column: 'EventDate', param: 'eventDate', type: sql.Date, value: toIsoDate(startDateTime) });
            }
            if (hasStartTime) {
                insertDefs.push({ column: 'StartTime', param: 'startTime', type: sql.NVarChar(20), value: toIsoTime(startDateTime) });
            }
            if (hasEndTime) {
                insertDefs.push({ column: 'EndTime', param: 'endTime', type: sql.NVarChar(20), value: toIsoTime(endDateTime) });
            }

            const filteredDefs = insertDefs.filter((def) => hasColumn(eventColumns, def.column));
            const request = pool.request();
            filteredDefs.forEach((def) => request.input(def.param, def.type, def.value));

            const insertColumns = filteredDefs.map((def) => def.column).join(', ');
            const insertValues = filteredDefs.map((def) => `@${def.param}`).join(', ');
            const result = await request.query(`INSERT INTO Events (${insertColumns}) OUTPUT INSERTED.Id VALUES (${insertValues})`);
            const newId = result.recordset[0]?.Id;

            await upsertEventAttendees(pool, newId, attendees, hasEventAttendeesTable);

            context.res = { status: 201, headers, body: { id: newId } };
            return;
        }

        if (req.method === 'PUT') {
            if (!id) {
                context.res = { status: 400, headers, body: { error: 'id is required for update' } };
                return;
            }

            const body = req.body || {};
            const startDateTime = toDateTime(body.startDateTime || `${body.eventDate || ''}T${toIsoTime(body.startTime)}:00`);
            const endDateTime = toDateTime(body.endDateTime || `${body.eventDate || ''}T${toIsoTime(body.endTime, toIsoTime(body.startTime))}:00`, startDateTime);
            const hasOrganizerUserIdInBody = Object.prototype.hasOwnProperty.call(body, 'organizerUserId') || Object.prototype.hasOwnProperty.call(body, 'OrganizerUserId');
            const requestedOrganizerUserId = body.organizerUserId ?? body.OrganizerUserId;
            const providedOrganizerId = toNullableInt(requestedOrganizerUserId);
            const organizerLookup = body.organizerName || body.organizer || body.organizerUsername || null;
            const organizerUserId = hasOrganizerUserIdInBody ? providedOrganizerId : (providedOrganizerId || await resolveUserId(pool, organizerLookup) || tenantUserId);
            const eventClinicId = await resolveEventClinicId(pool, body, tenantUserId || organizerUserId, hasClinicCol);
            const attendees = normalizeAttendees(body.attendees);
            const dashboardScope = normalizeDashboardScope(body.dashboardScope || body.DashboardScope);
            const actorUserId = await getMutationActorUserId(pool, req);
            const auth = await authorizeEventMutation(pool, eventColumns, id, actorUserId, req, true);
            if (!auth.ok) {
                context.res = { status: auth.status, headers, body: auth.body };
                return;
            }

            const updateDefs = [
                { column: 'Title', param: 'title', type: sql.NVarChar(255), value: normalizeNullableString(body.title) },
                { column: 'Description', param: 'description', type: sql.NVarChar(sql.MAX), value: normalizeNullableString(body.description) },
                { column: 'EventType', param: 'eventType', type: sql.NVarChar(50), value: normalizeNullableString(body.eventType) || 'other' },
                { column: 'StartDateTime', param: 'startDateTime', type: sql.DateTime2, value: startDateTime },
                { column: 'EndDateTime', param: 'endDateTime', type: sql.DateTime2, value: endDateTime },
                { column: 'AllDay', param: 'allDay', type: sql.Bit, value: !!body.allDay },
                { column: 'ClinicId', param: 'clinicId', type: sql.Int, value: valueOrNull(eventClinicId) },
                { column: 'RoomId', param: 'roomId', type: sql.Int, value: toNullableInt(body.roomId) },
                { column: 'Color', param: 'color', type: sql.NVarChar(20), value: normalizeNullableString(body.color) },
                { column: 'Priority', param: 'priority', type: sql.NVarChar(20), value: normalizeNullableString(body.priority) || 'medium' },
                { column: 'Status', param: 'status', type: sql.NVarChar(50), value: normalizeNullableString(body.status) || 'scheduled' }
            ];

            if (hasEventCategory) {
                updateDefs.push({ column: 'EventCategory', param: 'eventCategory', type: sql.NVarChar(50), value: normalizeNullableString(body.eventCategory) || 'event' });
            }
            if (hasDashboardScope) {
                updateDefs.push({ column: 'DashboardScope', param: 'dashboardScope', type: sql.NVarChar(20), value: dashboardScope });
            }
            for (const [column, param] of [['CalendarLayoutId', 'calendarLayoutId'], ['CalendarColumnId', 'calendarColumnId']]) {
                if (hasColumn(eventColumns, column) && Object.prototype.hasOwnProperty.call(body, param)) updateDefs.push({ column, param, type: sql.NVarChar(80), value: normalizeNullableString(body[param]) });
            }
            if (hasLocation) {
                updateDefs.push({ column: 'Location', param: 'location', type: sql.NVarChar(255), value: normalizeNullableString(body.location) });
            }
            // Older screens don't send a link; only change it when one is sent (empty clears it).
            if (hasColumn(eventColumns, 'MeetingLink') && Object.prototype.hasOwnProperty.call(body, 'meetingLink')) {
                updateDefs.push({ column: 'MeetingLink', param: 'meetingLink', type: sql.NVarChar(500), value: normalizeMeetingLink(body.meetingLink) });
            }
            if (hasOrganizerUserId) {
                updateDefs.push({ column: 'OrganizerUserId', param: 'organizerUserId', type: sql.Int, value: organizerUserId });
            }
            if (hasOrganizerName) {
                updateDefs.push({ column: 'OrganizerName', param: 'organizerName', type: sql.NVarChar(255), value: normalizeNullableString(body.organizerName || body.organizer) });
            }
            if (hasEventDate) {
                updateDefs.push({ column: 'EventDate', param: 'eventDate', type: sql.Date, value: toIsoDate(startDateTime) });
            }
            if (hasStartTime) {
                updateDefs.push({ column: 'StartTime', param: 'startTime', type: sql.NVarChar(20), value: toIsoTime(startDateTime) });
            }
            if (hasEndTime) {
                updateDefs.push({ column: 'EndTime', param: 'endTime', type: sql.NVarChar(20), value: toIsoTime(endDateTime) });
            }

            // Someone moving another person's event keeps that person as the organizer.
            const allowedDefs = auth.owner === false
                ? updateDefs.filter((def) => def.column !== 'OrganizerUserId' && def.column !== 'OrganizerName')
                : updateDefs;
            const filteredDefs = allowedDefs.filter((def) => hasColumn(eventColumns, def.column));
            const request = pool.request().input('id', sql.Int, id);
            filteredDefs.forEach((def) => request.input(def.param, def.type, def.value));

            const setClauses = filteredDefs.map((def) => `${def.column}=@${def.param}`);
            if (hasModifiedDate) {
                setClauses.push('ModifiedDate=GETUTCDATE()');
            }

            if (!setClauses.length) {
                context.res = { status: 500, headers, body: { error: 'No updatable columns found for Events.' } };
                return;
            }

            await request.query(`UPDATE Events SET ${setClauses.join(', ')} WHERE Id=@id`);
            await upsertEventAttendees(pool, id, attendees, hasEventAttendeesTable);

            context.res = { status: 200, headers, body: { message: 'Event updated' } };
            return;
        }

        if (req.method === 'DELETE') {
            if (!id) {
                context.res = { status: 400, headers, body: { error: 'id is required for delete' } };
                return;
            }

            const actorUserId = await getMutationActorUserId(pool, req);
            const auth = await authorizeEventMutation(pool, eventColumns, id, actorUserId);
            if (!auth.ok) {
                context.res = { status: auth.status, headers, body: auth.body };
                return;
            }

            if (hasEventAttendeesTable) {
                await pool.request()
                    .input('id', sql.Int, id)
                    .query('DELETE FROM EventAttendees WHERE EventId = @id');
            }

            await pool.request()
                .input('id', sql.Int, id)
                .query('DELETE FROM Events WHERE Id = @id');

            context.res = { status: 200, headers, body: { message: 'Event deleted' } };
            return;
        }

        context.res = { status: 405, headers, body: { error: 'Method not allowed' } };
    } catch (err) {
        context.log.error('Events API error:', err);
        await resetPool();
        context.res = { status: 500, headers, body: { error: err.message } };
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
module.exports._normalizeMeetingLink = normalizeMeetingLink;
