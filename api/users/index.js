const { sql, getPool, resetPool } = require('../shared/database');
const { TENANT_PARAM, getRequestUserId, tenantVisibleUserIdsClause } = require('../shared/tenant');
const crypto = require('crypto');
const { withAuth, hashPassword, validateNewPassword, isAdminOrManager } = require('../shared/auth');
const permissions = require('../shared/permissions');

// Fields only admins, managers and people with Users > Edit Users (Read or Full) may see for
// other people. Everyone still gets their own record in full.
const PRIVATE_USER_FIELDS = [
    'SSN', 'Salary', 'HourlyRate', 'HRInfo', 'SeparationReason', 'Documents', 'FailedLoginAttempts',
    'EmergencyContactName', 'EmergencyContactRelationship', 'EmergencyContactPhone', 'EmergencyContactEmail',
    'Address', 'City', 'State', 'ZipCode', 'HomePhone', 'PersonalEmail',
    'DateOfBirth', 'Gender', 'NextReviewDate', 'SeparationDate'
];

function actorIsAdmin(actor) {
    if (!actor) return false;
    return String(actor.username || '').trim().toLowerCase() === 'admin' || permissions.isAdminRole(actor.role);
}

async function canSeePrivateUserFields(pool, req) {
    if (isAdminOrManager(req.authUser)) return true;
    return permissions.can(pool, req, 'users', 'edit', 'readonly');
}

function redactUserRow(row, viewerId, canSeePrivate) {
    if (!row || canSeePrivate) return row;
    if (Number(row.Id || row.id || 0) === Number(viewerId || -1)) return row;
    const copy = { ...row };
    PRIVATE_USER_FIELDS.forEach((field) => {
        if (Object.prototype.hasOwnProperty.call(copy, field)) copy[field] = field === 'HRInfo' ? {} : null;
    });
    // Tells the app these blanks are hidden, not empty, so it drops any copy it kept from before.
    copy.PrivateFieldsHidden = true;
    return copy;
}

// The person being changed must be someone the caller can see: themself or someone in their
// office (the platform admin sees everyone). Same rule as the staff list.
async function loadVisibleTarget(pool, req, id) {
    const targetId = Number.parseInt(String(id), 10);
    if (!Number.isInteger(targetId) || targetId <= 0) return null;
    const userColumns = await getTableColumns(pool, 'Users');
    // Someone in the same office who isn't linked to a clinic yet still counts.
    const sameOffice = hasColumn(userColumns, 'SubscriptionId')
        ? ` OR (u.SubscriptionId IS NOT NULL AND u.SubscriptionId = (SELECT TOP 1 c.SubscriptionId FROM Users c WHERE c.Id = @${TENANT_PARAM}))`
        : '';
    const result = await pool.request()
        .input('targetId', sql.Int, targetId)
        .input(TENANT_PARAM, sql.Int, getRequestUserId(req) || -1)
        .query(`SELECT TOP 1 u.Id, u.Username, u.Role FROM Users u WHERE u.Id = @targetId AND (${tenantVisibleUserIdsClause('u.Id')}${sameOffice})`);
    return (result.recordset && result.recordset[0]) || null;
}

function isPlatformAdminName(username) {
    return String(username || '').trim().toLowerCase() === 'admin';
}

// Without Users > Edit Users, people can still keep their own profile up to date, but not
// their pay, job, status, sign-in name, clinics or HR file.
const SELF_EDITABLE_FIELDS = [
    ['title', 'Title'], ['firstName', 'FirstName'], ['middleName', 'MiddleName'], ['lastName', 'LastName'],
    ['gender', 'Gender'], ['dateOfBirth', 'DateOfBirth', 'date'], ['personalEmail', 'PersonalEmail'], ['workEmail', 'WorkEmail'],
    ['homePhone', 'HomePhone'], ['cellPhone', 'CellPhone'], ['address', 'Address'], ['city', 'City'], ['state', 'State'], ['zipCode', 'ZipCode'],
    ['ssn', 'SSN'],
    ['emergencyContactName', 'EmergencyContactName'], ['emergencyContactRelationship', 'EmergencyContactRelationship'],
    ['emergencyContactPhone', 'EmergencyContactPhone'], ['emergencyContactEmail', 'EmergencyContactEmail'],
    ['profileImage', 'ProfileImage', 'max', ['photoData', 'PhotoData']], ['photoFileName', 'PhotoFileName'],
    ['color', 'Color'], ['documents', 'Documents', 'json']
];

// Private details live in dbo.EmployeePrivateInfo once employee-hr-migration.sql has run
// (before that, in dbo.Users as always). SSNs keep only the last 4 digits either way.
const PRIVATE_STORE = [
    { col: 'SSN', store: 'SSNLast4', keys: ['ssn', 'SSN'], kind: 'ssn' },
    { col: 'DateOfBirth', keys: ['dateOfBirth', 'DateOfBirth'], kind: 'date' },
    { col: 'Gender', keys: ['gender', 'Gender'] },
    { col: 'Address', keys: ['address', 'Address'] },
    { col: 'City', keys: ['city', 'City'] },
    { col: 'State', keys: ['state', 'State'] },
    { col: 'ZipCode', keys: ['zipCode', 'ZipCode'] },
    { col: 'HomePhone', keys: ['homePhone', 'HomePhone'] },
    { col: 'PersonalEmail', keys: ['personalEmail', 'PersonalEmail'] },
    { col: 'EmergencyContactName', keys: ['emergencyContactName', 'EmergencyContactName'] },
    { col: 'EmergencyContactRelationship', keys: ['emergencyContactRelationship', 'EmergencyContactRelationship'] },
    { col: 'EmergencyContactPhone', keys: ['emergencyContactPhone', 'EmergencyContactPhone'] },
    { col: 'EmergencyContactEmail', keys: ['emergencyContactEmail', 'EmergencyContactEmail'] },
    { col: 'HourlyRate', keys: ['hourlyRate', 'HourlyRate'], kind: 'rate' },
    { col: 'Salary', keys: ['salary', 'Salary'], kind: 'salary' },
    { col: 'NextReviewDate', keys: ['nextReviewDate', 'NextReviewDate'], kind: 'date' },
    { col: 'SeparationDate', keys: ['separationDate', 'SeparationDate'], kind: 'date' },
    { col: 'SeparationReason', keys: ['separationReason', 'SeparationReason'], kind: 'max' },
    { col: 'Documents', keys: ['documents', 'Documents'], kind: 'json' }
];
const PRIVATE_STORE_BY_COL = new Map(PRIVATE_STORE.map((f) => [f.col.toLowerCase(), f]));

class InputProblem extends Error {}

function ssnLast4(raw) {
    if (raw === undefined || raw === null) return null;
    const digits = String(raw).replace(/\D/g, '');
    if (!digits) return null;
    if (digits.length < 4) throw new InputProblem('Enter the last 4 digits of the Social Security number.');
    return digits.slice(-4);
}

function maskSsnInRow(row) {
    if (!row || !Object.prototype.hasOwnProperty.call(row, 'SSN')) return row;
    const digits = String(row.SSN == null ? '' : row.SSN).replace(/\D/g, '');
    row.SSN = digits.length >= 4 ? digits.slice(-4) : null;
    return row;
}

function privateValue(field, raw) {
    switch (field.kind) {
        case 'ssn': return ssnLast4(raw);
        case 'date': return toNullableDate(raw);
        case 'rate':
        case 'salary': return toNullableNumber(raw);
        case 'json': return toJsonString(raw);
        default: return toNullableString(raw);
    }
}

// { present: Set of columns the body mentions, values: { Column: value } } (may throw InputProblem)
function readPrivateValues(body) {
    const present = new Set();
    const values = {};
    PRIVATE_STORE.forEach((field) => {
        const key = field.keys.find((k) => hasOwn(body || {}, k));
        if (key) present.add(field.col);
        values[field.col] = privateValue(field, key ? body[key] : null);
    });
    return { present, values };
}

async function hasPrivateStore(pool) {
    const columns = await getTableColumns(pool, 'EmployeePrivateInfo');
    return columns.size > 0 && hasColumn(columns, 'UserId');
}

function privateSqlType(field) {
    if (field.kind === 'ssn') return sql.Char(4);
    if (field.kind === 'date') return sql.Date;
    if (field.kind === 'rate') return sql.Decimal(10, 2);
    if (field.kind === 'salary') return sql.Decimal(12, 2);
    if (field.kind === 'json' || field.kind === 'max') return sql.NVarChar(sql.MAX);
    return sql.NVarChar(500);
}

// Saves private details. onlyPresent: change only what the body mentions (own-profile edits).
async function savePrivateInfo(requestFactory, userId, privateInput, actorId, onlyPresent) {
    const fields = PRIVATE_STORE.filter((f) => !onlyPresent || privateInput.present.has(f.col));
    if (!fields.length) return;
    const request = requestFactory()
        .input('pi_userId', sql.Int, Number(userId))
        .input('pi_by', sql.Int, actorId ? Number(actorId) : null);
    fields.forEach((f) => request.input(`pi_${f.col}`, privateSqlType(f), privateInput.values[f.col]));
    const column = (f) => `[${f.store || f.col}]`;
    await request.query(`
        MERGE dbo.EmployeePrivateInfo WITH (HOLDLOCK) AS t
        USING (SELECT @pi_userId AS UserId) AS s ON t.UserId = s.UserId
        WHEN MATCHED THEN UPDATE SET ${fields.map((f) => `${column(f)} = @pi_${f.col}`).join(', ')}, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @pi_by
        WHEN NOT MATCHED THEN INSERT (UserId, ${fields.map(column).join(', ')}, ModifiedBy)
            VALUES (@pi_userId, ${fields.map((f) => `@pi_${f.col}`).join(', ')}, @pi_by);`);
}

const USERNAME_PATTERN = /^[A-Za-z0-9._@+-]{3,50}$/;

// A sign-in name for someone added without a login (they never see it).
async function generateUsername(requestFactory, body) {
    const base = [body.firstName || body.FirstName, body.lastName || body.LastName]
        .map((part) => String(part || '').toLowerCase().replace(/[^a-z0-9]/g, ''))
        .filter(Boolean).join('.').slice(0, 36) || 'team';
    for (let attempt = 0; attempt < 6; attempt += 1) {
        const candidate = `${base}.${crypto.randomBytes(3).toString('hex')}`;
        const taken = await requestFactory().input('candidate', sql.NVarChar(50), candidate)
            .query('SELECT TOP 1 Id FROM Users WHERE LOWER(Username) = LOWER(@candidate)');
        if (!taken.recordset || !taken.recordset.length) return candidate;
    }
    throw new Error('Could not make a unique sign-in name.');
}

async function updateOwnProfile(pool, id, body, userColumns, privateStore) {
    const request = pool.request().input('id', sql.Int, Number(id));
    const sets = [];
    let changed = 0;
    if (privateStore) {
        const privateInput = readPrivateValues(body);
        const ownPrivate = new Set(SELF_EDITABLE_FIELDS.map(([, column]) => column).filter((c) => PRIVATE_STORE_BY_COL.has(c.toLowerCase())));
        privateInput.present.forEach((c) => { if (!ownPrivate.has(c)) privateInput.present.delete(c); });
        if (privateInput.present.size) {
            await savePrivateInfo(() => pool.request(), id, privateInput, id, true);
            changed += 1;
        }
    }
    SELF_EDITABLE_FIELDS.forEach(([camel, column, kind, aliases]) => {
        if (!hasColumn(userColumns, column)) return;
        if (privateStore && PRIVATE_STORE_BY_COL.has(column.toLowerCase())) return;
        const keys = [camel, column].concat(aliases || []);
        const key = keys.find((k) => hasOwn(body, k));
        if (!key) return;
        const raw = body[key];
        const param = `p_${column}`;
        if (column === 'SSN') request.input(param, sql.NVarChar, ssnLast4(raw));
        else if (kind === 'date') request.input(param, sql.Date, toNullableDate(raw));
        else if (kind === 'json') request.input(param, sql.NVarChar(sql.MAX), toJsonString(raw));
        else if (kind === 'max') request.input(param, sql.NVarChar(sql.MAX), toNullableString(raw));
        else request.input(param, sql.NVarChar, toNullableString(raw));
        sets.push(`[${column}] = @${param}`);
    });
    if (!sets.length) return changed;
    if (hasColumn(userColumns, 'ModifiedDate')) sets.push('ModifiedDate = GETUTCDATE()');
    const result = await request.query(`UPDATE Users SET ${sets.join(', ')} WHERE Id = @id`);
    return changed + (Array.isArray(result.rowsAffected) ? result.rowsAffected.reduce((a, n) => a + Number(n || 0), 0) : 0);
}

async function getTableColumns(pool, tableName) {
    const result = await pool.request()
        .input('tableName', sql.NVarChar(128), tableName)
        .query('SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName');
    return new Set((result.recordset || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
}

function hasColumn(columns, name) {
    return columns.has(String(name).toLowerCase());
}

async function ensureUserPermissionsColumn(pool, userColumns) {
    if (hasColumn(userColumns, 'Permissions')) return userColumns;

    await pool.request().query(`
        IF COL_LENGTH('dbo.Users', 'Permissions') IS NULL
        BEGIN
            ALTER TABLE dbo.Users ADD Permissions NVARCHAR(MAX) NULL
        END
    `);

    return await getTableColumns(pool, 'Users');
}

async function ensureUserPermissionsTable(pool) {
    await pool.request().query(`
        IF OBJECT_ID('dbo.UserPermissions', 'U') IS NULL
        BEGIN
            CREATE TABLE dbo.UserPermissions (
                Id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_UserPermissions PRIMARY KEY,
                UserId INT NOT NULL,
                CategoryKey NVARCHAR(100) NOT NULL,
                PermissionKey NVARCHAR(100) NOT NULL,
                AccessLevel NVARCHAR(20) NOT NULL,
                CreatedDate DATETIME2 NOT NULL CONSTRAINT DF_UserPermissions_CreatedDate DEFAULT SYSUTCDATETIME(),
                ModifiedDate DATETIME2 NOT NULL CONSTRAINT DF_UserPermissions_ModifiedDate DEFAULT SYSUTCDATETIME(),
                CONSTRAINT FK_UserPermissions_Users_UserId FOREIGN KEY (UserId) REFERENCES dbo.Users(Id) ON DELETE CASCADE,
                CONSTRAINT CK_UserPermissions_AccessLevel CHECK (AccessLevel IN ('full', 'readonly', 'hidden')),
                CONSTRAINT UX_UserPermissions_User_Category_Permission UNIQUE (UserId, CategoryKey, PermissionKey)
            );
        END;

        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_UserPermissions_UserId' AND object_id = OBJECT_ID('dbo.UserPermissions'))
        BEGIN
            CREATE INDEX IX_UserPermissions_UserId ON dbo.UserPermissions(UserId);
        END;
    `);
}

async function ensureUserPermissionsStorage(pool, userColumns) {
    const refreshedUserColumns = await ensureUserPermissionsColumn(pool, userColumns);
    await ensureUserPermissionsTable(pool);
    return refreshedUserColumns;
}

function normalizePermissionAccessLevel(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized === 'full' || normalized === 'readonly' || normalized === 'hidden' ? normalized : null;
}

function buildPermissionRowsFromValue(value) {
    const permissions = parseJsonSafe(value, null);
    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return [];

    const rows = [];
    Object.entries(permissions).forEach(([categoryKey, categoryValue]) => {
        if (!categoryKey || !categoryValue || typeof categoryValue !== 'object' || Array.isArray(categoryValue)) return;
        Object.entries(categoryValue).forEach(([permissionKey, accessValue]) => {
            const accessLevel = normalizePermissionAccessLevel(accessValue);
            if (!permissionKey || !accessLevel) return;
            rows.push({
                categoryKey: String(categoryKey).slice(0, 100),
                permissionKey: String(permissionKey).slice(0, 100),
                accessLevel
            });
        });
    });
    return rows;
}

async function replaceUserPermissionRows(connectionOrTransaction, userId, permissionsValue) {
    const targetUserId = Number(userId || 0);
    if (!(targetUserId > 0)) return;

    const rows = buildPermissionRowsFromValue(permissionsValue);
    await new sql.Request(connectionOrTransaction)
        .input('userId', sql.Int, targetUserId)
        .query('DELETE FROM dbo.UserPermissions WHERE UserId = @userId');

    for (const row of rows) {
        await new sql.Request(connectionOrTransaction)
            .input('userId', sql.Int, targetUserId)
            .input('categoryKey', sql.NVarChar(100), row.categoryKey)
            .input('permissionKey', sql.NVarChar(100), row.permissionKey)
            .input('accessLevel', sql.NVarChar(20), row.accessLevel)
            .query(`
                INSERT INTO dbo.UserPermissions (UserId, CategoryKey, PermissionKey, AccessLevel)
                VALUES (@userId, @categoryKey, @permissionKey, @accessLevel)
            `);
    }

    return rows.length;
}

async function hydrateUserPermissionsFromRows(pool, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return rows;

    const userIds = Array.from(new Set(rows.map((row) => Number(row?.Id || 0)).filter((id) => Number.isInteger(id) && id > 0)));
    if (!userIds.length) return rows;

    const result = await pool.request().query(`
        SELECT UserId, CategoryKey, PermissionKey, AccessLevel
        FROM dbo.UserPermissions
        WHERE UserId IN (${userIds.join(',')})
        ORDER BY UserId, CategoryKey, PermissionKey
    `);

    const permissionsByUserId = new Map();
    (result.recordset || []).forEach((permissionRow) => {
        const userId = Number(permissionRow.UserId || 0);
        const categoryKey = String(permissionRow.CategoryKey || '').trim();
        const permissionKey = String(permissionRow.PermissionKey || '').trim();
        const accessLevel = normalizePermissionAccessLevel(permissionRow.AccessLevel);
        if (!(userId > 0) || !categoryKey || !permissionKey || !accessLevel) return;
        if (!permissionsByUserId.has(userId)) permissionsByUserId.set(userId, {});
        const permissions = permissionsByUserId.get(userId);
        if (!permissions[categoryKey]) permissions[categoryKey] = {};
        permissions[categoryKey][permissionKey] = accessLevel;
    });

    rows.forEach((row) => {
        const userId = Number(row?.Id || 0);
        const permissions = permissionsByUserId.get(userId);
        if (permissions && Object.keys(permissions).length > 0) {
            row.Permissions = JSON.stringify(permissions);
            row.permissions = row.Permissions;
        }
    });

    return rows;
}

function toNullableString(value) {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized === '' ? null : normalized;
}

function toNullableNumber(value) {
    if (value === undefined || value === null || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}

function toNullableDate(value) {
    if (!value) return null;
    return value;
}

function toBooleanBit(value) {
    return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';
}

function toJsonString(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch (_) {
        return null;
    }
}

function parseJsonSafe(value, fallback = null) {
    if (value == null) return fallback;
    if (typeof value === 'object') return value;
    if (typeof value !== 'string') return fallback;
    try {
        return JSON.parse(value);
    } catch (_) {
        return fallback;
    }
}

function parseRequestBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') return parseJsonSafe(body, {}) || {};
    if (typeof body === 'object') return body;
    return {};
}

function toBitInt(value) {
    return value === true || value === 1 || value === '1' || String(value || '').toLowerCase() === 'true' ? 1 : 0;
}

function normalizeConstrainedString(value, allowedValues, fallbackValue = null) {
    const normalized = toNullableString(value);
    if (normalized == null) return fallbackValue;

    const match = (allowedValues || []).find((candidate) => String(candidate).toLowerCase() === String(normalized).toLowerCase());
    return match || fallbackValue;
}

function normalizeStaffType(value, fallbackValue = null) {
    return normalizeConstrainedString(value, ['clinical', 'non-clinical'], fallbackValue);
}

function normalizeEmployeeType(value, fallbackValue = null) {
    return normalizeConstrainedString(value, ['provider', 'assistant'], fallbackValue);
}

function normalizeEmployeeStatus(value, fallbackValue = null) {
    return normalizeConstrainedString(value, ['Active', 'Inactive', 'On Leave', 'Terminated'], fallbackValue);
}

function normalizeRoleValue(value, fallbackValue = null) {
    const normalized = String(value || '').trim().toLowerCase();
    const aliasMap = {
        owner: 'admin',
        administrator: 'admin',
        superadmin: 'admin',
        employee: 'user',
        staff: 'user'
    };
    const canonical = aliasMap[normalized] || normalized;
    return normalizeConstrainedString(canonical, ['user', 'manager', 'admin'], fallbackValue);
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function isInactiveEmployeeStatus(statusValue) {
    const normalized = String(statusValue || '').trim().toLowerCase();
    return normalized === 'inactive' || normalized === 'terminated' || normalized === 'on leave' || normalized === 'leave';
}

function resolveScheduleLifecycleState(body) {
    const hasIsActive = hasOwn(body, 'isActive') || hasOwn(body, 'IsActive');
    const hasEmployeeStatus = hasOwn(body, 'employeeStatus') || hasOwn(body, 'EmployeeStatus');

    if (!hasIsActive && !hasEmployeeStatus) {
        return null;
    }

    const isActiveValue = hasIsActive ? toBooleanBit(body.isActive ?? body.IsActive) : null;
    const employeeStatusValue = hasEmployeeStatus ? (body.employeeStatus ?? body.EmployeeStatus) : null;

    if (hasIsActive && isActiveValue === false) {
        return { isActive: false, includeAssistantAssignments: true };
    }

    if (hasEmployeeStatus && isInactiveEmployeeStatus(employeeStatusValue)) {
        return { isActive: false, includeAssistantAssignments: true };
    }

    if ((hasIsActive && isActiveValue === true) || hasEmployeeStatus) {
        return { isActive: true, includeAssistantAssignments: false };
    }

    return null;
}

async function syncUserSchedulesLifecycle(connectionOrTx, userId, lifecycleState) {
    if (!(Number(userId) > 0) || !lifecycleState) return;

    const scheduleColumns = await getTableColumns(connectionOrTx, 'Schedules');
    const hasSchedules =
        scheduleColumns.size > 0 &&
        hasColumn(scheduleColumns, 'UserId') &&
        hasColumn(scheduleColumns, 'IsActive');

    if (!hasSchedules) return;

    const canUseAssistant = hasColumn(scheduleColumns, 'AssistantId');
    const includeAssistantAssignments = lifecycleState.includeAssistantAssignments === true && canUseAssistant;
    const setParts = ['IsActive = @scheduleIsActive'];
    if (hasColumn(scheduleColumns, 'ModifiedDate')) {
        setParts.push('ModifiedDate = GETUTCDATE()');
    }

    const where = includeAssistantAssignments
        ? '(UserId = @userId OR AssistantId = @userId)'
        : 'UserId = @userId';

    await new sql.Request(connectionOrTx)
        .input('userId', sql.Int, Number(userId))
        .input('scheduleIsActive', sql.Bit, lifecycleState.isActive ? 1 : 0)
        .query(`UPDATE Schedules SET ${setParts.join(', ')} WHERE ${where}`);
}

async function upsertNormalizedHrInfoAndBenefits(transaction, userId, hrInfoRaw) {
    if (!hrInfoRaw) return;

    const hrInfoObj = typeof hrInfoRaw === 'string' ? (parseJsonSafe(hrInfoRaw, {}) || {}) : (hrInfoRaw || {});
    const hrDataJson = toJsonString(hrInfoObj) || '{}';

    const targetUserId = Number(userId);
    const candidateHrColumns = ['HRDataJson', 'HRData', 'HRInfo'];
    const queryTemplates = [
        (col) => `
            IF OBJECT_ID('dbo.UserHRInfo', 'U') IS NULL
            BEGIN
                RAISERROR('UserHRInfo table not found.', 16, 1);
            END;

            UPDATE dbo.UserHRInfo
            SET [${col}] = @hrDataJson
            WHERE UserId = @userId;

            IF @@ROWCOUNT = 0
            BEGIN
                INSERT INTO dbo.UserHRInfo (UserId, [${col}])
                VALUES (@userId, @hrDataJson);
            END;
        `,
        (col) => `
            IF OBJECT_ID('dbo.UserHRInfo', 'U') IS NULL
            BEGIN
                RAISERROR('UserHRInfo table not found.', 16, 1);
            END;

            UPDATE dbo.UserHRInfo
            SET [${col}] = @hrDataJson,
                LastUpdated = SYSUTCDATETIME(),
                UpdatedAt = SYSUTCDATETIME()
            WHERE UserId = @userId;

            IF @@ROWCOUNT = 0
            BEGIN
                INSERT INTO dbo.UserHRInfo (UserId, [${col}], LastUpdated, CreatedAt, UpdatedAt)
                VALUES (@userId, @hrDataJson, SYSUTCDATETIME(), SYSUTCDATETIME(), SYSUTCDATETIME());
            END;
        `
    ];

    let persistedToUserHrInfo = false;
    let lastPersistError = null;

    for (const columnName of candidateHrColumns) {
        for (const buildQuery of queryTemplates) {
            try {
                await new sql.Request(transaction)
                    .input('userId', sql.Int, targetUserId)
                    .input('hrDataJson', sql.NVarChar(sql.MAX), hrDataJson)
                    .query(buildQuery(columnName));

                const verifyRow = await new sql.Request(transaction)
                    .input('userId', sql.Int, targetUserId)
                    .query('SELECT TOP 1 Id FROM dbo.UserHRInfo WHERE UserId = @userId');

                if (verifyRow.recordset && verifyRow.recordset[0]) {
                    persistedToUserHrInfo = true;
                    break;
                }
            } catch (persistError) {
                lastPersistError = persistError;
            }
        }

        if (persistedToUserHrInfo) {
            break;
        }
    }

    if (!persistedToUserHrInfo) {
        const details = String(lastPersistError?.message || lastPersistError || '').trim();
        throw new Error(`UserHRInfo upsert verification failed: row was not created.${details ? ` Last error: ${details}` : ''}`);
    }

    const userHrBenefitsColumns = await getTableColumns(transaction, 'UserHRBenefits');
    const hasUserHrBenefits = userHrBenefitsColumns.size > 0 && hasColumn(userHrBenefitsColumns, 'UserHRInfoId') && hasColumn(userHrBenefitsColumns, 'BenefitKey');
    if (!hasUserHrBenefits) return;

    const hasBenefitName = hasColumn(userHrBenefitsColumns, 'BenefitName');
    const hasIsEnabled = hasColumn(userHrBenefitsColumns, 'IsEnabled');
    if (!hasIsEnabled) return;
    const hasBenefitsCreatedAt = hasColumn(userHrBenefitsColumns, 'CreatedAt');
    const hasBenefitsUpdatedAt = hasColumn(userHrBenefitsColumns, 'UpdatedAt');

    const infoRow = await new sql.Request(transaction)
        .input('userId', sql.Int, Number(userId))
        .query('SELECT TOP 1 Id FROM UserHRInfo WHERE UserId = @userId');
    const userHrInfoId = Number(infoRow.recordset?.[0]?.Id || 0);
    if (!(userHrInfoId > 0)) return;

    const rawBenefits = hrInfoObj && typeof hrInfoObj === 'object' ? hrInfoObj.benefits : null;
    const benefits = rawBenefits && typeof rawBenefits === 'object' ? rawBenefits : {};

    await new sql.Request(transaction)
        .input('userHrInfoId', sql.Int, userHrInfoId)
        .query('DELETE FROM UserHRBenefits WHERE UserHRInfoId = @userHrInfoId');

    for (const [benefitKeyRaw, enabledRaw] of Object.entries(benefits)) {
        const benefitKey = String(benefitKeyRaw || '').trim();
        if (!benefitKey) continue;
        const benefitName = benefitKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

        const insertColumns = [
            'UserHRInfoId',
            'BenefitKey',
            hasBenefitName ? 'BenefitName' : null,
            'IsEnabled',
            hasBenefitsCreatedAt ? 'CreatedAt' : null,
            hasBenefitsUpdatedAt ? 'UpdatedAt' : null
        ].filter(Boolean);

        const insertValues = [
            '@userHrInfoId',
            '@benefitKey',
            hasBenefitName ? '@benefitName' : null,
            '@isEnabled',
            hasBenefitsCreatedAt ? 'SYSUTCDATETIME()' : null,
            hasBenefitsUpdatedAt ? 'SYSUTCDATETIME()' : null
        ].filter(Boolean);

        await new sql.Request(transaction)
            .input('userHrInfoId', sql.Int, userHrInfoId)
            .input('benefitKey', sql.NVarChar(150), benefitKey)
            .input('benefitName', sql.NVarChar(200), benefitName)
            .input('isEnabled', sql.Bit, toBitInt(enabledRaw))
            .query(`
                INSERT INTO UserHRBenefits (${insertColumns.join(', ')})
                VALUES (${insertValues.join(', ')})
            `);
    }
}

async function hydrateBenefitsForUsers(pool, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return rows;

    const userIds = Array.from(new Set(rows.map((r) => Number(r?.Id || 0)).filter((n) => Number.isInteger(n) && n > 0)));
    if (!userIds.length) return rows;

    const userHrBenefitsColumns = await getTableColumns(pool, 'UserHRBenefits');
    const userHrInfoColumns = await getTableColumns(pool, 'UserHRInfo');
    const canQueryBenefits =
        userHrBenefitsColumns.size > 0 &&
        userHrInfoColumns.size > 0 &&
        hasColumn(userHrBenefitsColumns, 'UserHRInfoId') &&
        hasColumn(userHrBenefitsColumns, 'BenefitKey') &&
        hasColumn(userHrBenefitsColumns, 'IsEnabled') &&
        hasColumn(userHrInfoColumns, 'Id') &&
        hasColumn(userHrInfoColumns, 'UserId');

    if (!canQueryBenefits) return rows;

    const benefitsResult = await pool.request().query(`
        SELECT uhr.UserId, b.BenefitKey, b.IsEnabled
        FROM UserHRBenefits b
        JOIN UserHRInfo uhr ON uhr.Id = b.UserHRInfoId
        WHERE uhr.UserId IN (${userIds.join(',')})
    `);

    const map = new Map();
    (benefitsResult.recordset || []).forEach((r) => {
        const uid = Number(r?.UserId || 0);
        const key = String(r?.BenefitKey || '').trim();
        if (!(uid > 0) || !key) return;
        if (!map.has(uid)) map.set(uid, {});
        map.get(uid)[key] = !!r?.IsEnabled;
    });

    rows.forEach((row) => {
        const uid = Number(row?.Id || 0);
        const hrInfo = parseJsonSafe(row?.HRInfo, {}) || {};
        const benefits = map.get(uid);
        if (benefits) {
            hrInfo.benefits = {
                ...(hrInfo.benefits && typeof hrInfo.benefits === 'object' ? hrInfo.benefits : {}),
                ...benefits
            };
        }
        row.HRInfo = hrInfo;
    });

    return rows;
}

module.exports = async function (context, req) {
    // Handle CORS
    const headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Id'
    };

    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers };
        return;
    }

    try {
        const pool = await getPool();
        const id = req.params.id;
        const includeInactive = (() => {
            const raw = req?.query?.includeInactive ?? req?.query?.IncludeInactive;
            if (raw === undefined || raw === null || raw === '') return false;
            if (typeof raw === 'boolean') return raw;
            const normalized = String(raw).trim().toLowerCase();
            return normalized === '1' || normalized === 'true' || normalized === 'yes';
        })();

        const parseClinicIds = (value) => {
            if (!value) return [];
            const raw = Array.isArray(value) ? value : [value];
            const ids = raw
                .flatMap((v) => {
                    if (v == null) return [];
                    if (typeof v === 'number') return [v];
                    if (typeof v === 'string') {
                        // Allow comma-separated list
                        return v.split(',').map((x) => x.trim()).filter(Boolean);
                    }
                    return [];
                })
                .map((v) => Number.parseInt(String(v), 10))
                .filter((n) => Number.isInteger(n) && n > 0);
            return Array.from(new Set(ids));
        };

        if (req.method === 'GET') {
            let userColumns = await getTableColumns(pool, 'Users');
            if (userColumns.size === 0) {
                context.res = { status: 500, headers, body: { error: 'Users table not found.' } };
                return;
            }
            userColumns = await ensureUserPermissionsStorage(pool, userColumns);

            const userClinicColumns = await getTableColumns(pool, 'UserClinics');
            const clinicColumns = await getTableColumns(pool, 'Clinics');

            const hasUserIsActive = hasColumn(userColumns, 'IsActive');
            const hasUserClinics = userClinicColumns.size > 0 && hasColumn(userClinicColumns, 'UserId') && hasColumn(userClinicColumns, 'ClinicId');
            const hasClinicsForJoin = clinicColumns.size > 0 && hasColumn(clinicColumns, 'Id') && hasColumn(clinicColumns, 'Name');
            const hasClinicIsActive = hasColumn(clinicColumns, 'IsActive');
            const userHrInfoColumns = await getTableColumns(pool, 'UserHRInfo');
            const hasUserHrInfoJoin = userHrInfoColumns.size > 0 && hasColumn(userHrInfoColumns, 'UserId');
            const hrDataColumn = hasColumn(userHrInfoColumns, 'HRDataJson')
                ? 'HRDataJson'
                : (hasColumn(userHrInfoColumns, 'HRData')
                    ? 'HRData'
                    : (hasColumn(userHrInfoColumns, 'HRInfo') ? 'HRInfo' : null));

            const preferredColumns = [
                'Id', 'Username', 'FirstName', 'MiddleName', 'LastName', 'Gender', 'DateOfBirth',
                'PersonalEmail', 'WorkEmail', 'HomePhone', 'CellPhone', 'Address', 'City', 'State', 'ZipCode',
                'JobTitle', 'StaffType', 'EmployeeType', 'Department', 'EmployeeStatus', 'Role', 'HireDate',
                'HourlyRate', 'Salary', 'Color', 'ProfileImage', 'Permissions', 'CreatedDate', 'ModifiedDate',
                'IsActive', 'IsOnline', 'LastSeen', 'RoleId', 'SSN', 'Title', 'EmergencyContactName',
                'EmergencyContactRelationship', 'EmergencyContactPhone', 'EmergencyContactEmail', 'NextReviewDate',
                'OfficeLocation', 'DirectSupervisor', 'SeparationDate', 'SeparationReason', 'PhotoFileName',
                'Documents', 'HRInfo', 'FailedLoginAttempts', 'CanSignIn', 'OnStaff'
            ].filter((name) => hasColumn(userColumns, name));

            if (!preferredColumns.some((c) => c.toLowerCase() === 'id')) {
                preferredColumns.unshift('Id');
            }

            const privateStore = await hasPrivateStore(pool);
            const baseSelect = preferredColumns.map((c) => {
                const field = privateStore ? PRIVATE_STORE_BY_COL.get(c.toLowerCase()) : null;
                // People with a row in the private table get their details from it.
                return field ? `CASE WHEN epi.UserId IS NULL THEN u.${c} ELSE epi.[${field.store || field.col}] END AS ${c}` : `u.${c}`;
            }).join(', ');
            const privateJoin = privateStore ? 'LEFT JOIN dbo.EmployeePrivateInfo epi ON epi.UserId = u.Id' : '';
            const clinicIdsJson = hasUserClinics
                ? `, ISNULL((SELECT uc.ClinicId AS Id FROM UserClinics uc WHERE uc.UserId = u.Id FOR JSON PATH), '[]') AS ClinicIdsJson`
                : `, '[]' AS ClinicIdsJson`;
            const clinicsJson = (hasUserClinics && hasClinicsForJoin)
                ? `, ISNULL((SELECT c.Id AS Id, c.Name AS Name FROM UserClinics uc JOIN Clinics c ON c.Id = uc.ClinicId WHERE uc.UserId = u.Id ${hasClinicIsActive ? 'AND c.IsActive = 1' : ''} FOR JSON PATH), '[]') AS ClinicsJson`
                : `, '[]' AS ClinicsJson`;
            const hrDataSelect = (hasUserHrInfoJoin && hrDataColumn)
                ? `, uhr.${hrDataColumn} AS UserHRDataJson`
                : '';
            const hrJoin = (hasUserHrInfoJoin && hrDataColumn)
                ? 'LEFT JOIN UserHRInfo uhr ON uhr.UserId = u.Id'
                : '';

            if (id) {
                const where = ['u.Id = @id'];
                if (hasUserIsActive && !includeInactive) {
                    where.push('ISNULL(u.IsActive, 1) = 1');
                }
                where.push(tenantVisibleUserIdsClause('u.Id'));

                const result = await pool.request()
                    .input('id', sql.Int, id)
                    .input(TENANT_PARAM, sql.Int, getRequestUserId(req) || -1)
                    .query(`SELECT ${baseSelect}${clinicIdsJson}${clinicsJson}${hrDataSelect} FROM Users u ${hrJoin} ${privateJoin} WHERE ${where.join(' AND ')}`);

                if (result.recordset.length === 0) {
                    context.res = { status: 404, headers, body: { error: 'User not found' } };
                } else {
                    await hydrateUserPermissionsFromRows(pool, result.recordset);
                    const row = result.recordset[0];
                    const clinicIdObjs = parseJsonSafe(row.ClinicIdsJson, []);
                    const clinics = parseJsonSafe(row.ClinicsJson, []);
                    const clinicIds = Array.isArray(clinicIdObjs)
                        ? clinicIdObjs.map((o) => o && o.Id).map((n) => Number.parseInt(String(n), 10)).filter((n) => Number.isInteger(n) && n > 0)
                        : [];

                    delete row.ClinicIdsJson;
                    delete row.ClinicsJson;
                    if (row.UserHRDataJson != null) row.HRInfo = row.UserHRDataJson;
                    delete row.UserHRDataJson;
                    maskSsnInRow(row);

                    const hydrated = await hydrateBenefitsForUsers(pool, [row]);
                    const canSeePrivate = await canSeePrivateUserFields(pool, req);
                    const hydratedRow = redactUserRow(hydrated[0] || row, req.authUser && req.authUser.id, canSeePrivate);

                    context.res = {
                        status: 200,
                        headers,
                        body: {
                            ...hydratedRow,
                            ClinicIds: clinicIds,
                            Clinics: Array.isArray(clinics) ? clinics : []
                        }
                    };
                }
            } else {
                const wherePartsList = [];
                if (hasUserIsActive && !includeInactive) wherePartsList.push('ISNULL(u.IsActive, 1) = 1');
                wherePartsList.push(tenantVisibleUserIdsClause('u.Id'));
                const whereClause = `WHERE ${wherePartsList.join(' AND ')}`;
                const orderBy = hasColumn(userColumns, 'FirstName') ? 'ORDER BY u.FirstName' : 'ORDER BY u.Id';

                const result = await pool.request()
                    .input(TENANT_PARAM, sql.Int, getRequestUserId(req) || -1)
                    .query(`SELECT ${baseSelect}${clinicIdsJson}${clinicsJson}${hrDataSelect} FROM Users u ${hrJoin} ${privateJoin} ${whereClause} ${orderBy}`);

                const permissionHydratedRows = await hydrateUserPermissionsFromRows(pool, result.recordset || []);
                const users = permissionHydratedRows.map((row) => {
                    const clinicIdObjs = parseJsonSafe(row.ClinicIdsJson, []);
                    const clinics = parseJsonSafe(row.ClinicsJson, []);
                    const clinicIds = Array.isArray(clinicIdObjs)
                        ? clinicIdObjs.map((o) => o && o.Id).map((n) => Number.parseInt(String(n), 10)).filter((n) => Number.isInteger(n) && n > 0)
                        : [];
                    if (row.UserHRDataJson != null) row.HRInfo = row.UserHRDataJson;
                    const { ClinicIdsJson, ClinicsJson, ...rest } = row;
                    delete rest.UserHRDataJson;
                    maskSsnInRow(rest);
                    return {
                        ...rest,
                        ClinicIds: clinicIds,
                        Clinics: Array.isArray(clinics) ? clinics : []
                    };
                });

                const hydratedUsers = await hydrateBenefitsForUsers(pool, users);
                const canSeePrivate = await canSeePrivateUserFields(pool, req);
                const viewerId = req.authUser && req.authUser.id;

                context.res = { status: 200, headers, body: hydratedUsers.map((u) => redactUserRow(u, viewerId, canSeePrivate)) };
            }
        } else if (req.method === 'POST') {
            if (!(await permissions.can(pool, req, 'users', 'create'))) {
                context.res = { status: 403, headers, body: { error: "You don't have permission to add users. Ask an admin to change it in Manage Permissions.", code: 'PERMISSION_DENIED' } };
                return;
            }
            const rawCreateBody = parseRequestBody(req.body) || {};
            if (permissions.isAdminRole(rawCreateBody.role || rawCreateBody.Role) && !actorIsAdmin(req.authUser)) {
                context.res = { status: 403, headers, body: { error: 'Only an admin can add someone with the admin role.', code: 'PERMISSION_DENIED' } };
                return;
            }
            const requestedPassword = rawCreateBody.password || rawCreateBody.newPassword || '';
            if (requestedPassword) {
                const passwordProblem = validateNewPassword(requestedPassword);
                if (passwordProblem) {
                    context.res = { status: 400, headers, body: { error: passwordProblem } };
                    return;
                }
            }
            // No password given: store a random one so the account can't be used until a password is set.
            const newUserPasswordHash = hashPassword(requestedPassword || crypto.randomBytes(24).toString('base64'));
            const body = parseRequestBody(req.body);
            let userColumns = await getTableColumns(pool, 'Users');
            userColumns = await ensureUserPermissionsStorage(pool, userColumns);
            const hasUsersHrInfoColumn = hasColumn(userColumns, 'HRInfo');
            const hasUsersSubscriptionId = hasColumn(userColumns, 'SubscriptionId');
            const callerUserId = getRequestUserId(req);
            let privateInput;
            try {
                privateInput = readPrivateValues(body);
            } catch (problem) {
                if (problem instanceof InputProblem) { context.res = { status: 400, headers, body: { error: problem.message } }; return; }
                throw problem;
            }
            const privateStore = await hasPrivateStore(pool);
            const usersCopy = (column) => (privateStore ? null : privateInput.values[column]);
            const hasCanSignIn = hasColumn(userColumns, 'CanSignIn');
            const hasOnStaff = hasColumn(userColumns, 'OnStaff');
            const canSignIn = (hasOwn(body, 'canSignIn') || hasOwn(body, 'CanSignIn')) ? toBooleanBit(body.canSignIn ?? body.CanSignIn) : true;
            const onStaff = (hasOwn(body, 'onStaff') || hasOwn(body, 'OnStaff')) ? toBooleanBit(body.onStaff ?? body.OnStaff) : true;
            let newUsername = String(body.username || body.Username || '').trim();
            if (!newUsername) {
                if (canSignIn) { context.res = { status: 400, headers, body: { error: 'A sign-in name is required for someone who can sign in.' } }; return; }
                newUsername = await generateUsername(() => pool.request(), body);
            } else if (!USERNAME_PATTERN.test(newUsername) || isPlatformAdminName(newUsername)) {
                context.res = { status: 400, headers, body: { error: 'Sign-in names are 3 to 50 letters, numbers, dots, dashes, underscores or @.' } };
                return;
            }
            const clinicIds = parseClinicIds(body.clinicIds || body.ClinicIds || body.clinicId || body.ClinicId);
            const permissionsValue = toJsonString(body.permissions || body.Permissions);
            const documentsValue = toJsonString(body.documents || body.Documents);
            const hrInfoValue = toJsonString(body.hrInfo || body.HRInfo);

            const transaction = new sql.Transaction(pool);
            await transaction.begin();
            try {
                const insertReq = new sql.Request(transaction);
                if (hasUsersSubscriptionId) {
                    insertReq.input(TENANT_PARAM, sql.Int, callerUserId || -1);
                }
                const result = await insertReq
                    .input('username', sql.NVarChar, newUsername)
                    .input('passwordHash', sql.NVarChar, newUserPasswordHash)
                    .input('canSignIn', sql.Bit, canSignIn ? 1 : 0)
                    .input('onStaff', sql.Bit, onStaff ? 1 : 0)
                    .input('firstName', sql.NVarChar, toNullableString(body.firstName || body.FirstName))
                    .input('middleName', sql.NVarChar, toNullableString(body.middleName || body.MiddleName))
                    .input('lastName', sql.NVarChar, toNullableString(body.lastName || body.LastName))
                    .input('gender', sql.NVarChar, usersCopy('Gender'))
                    .input('dateOfBirth', sql.Date, usersCopy('DateOfBirth'))
                    .input('personalEmail', sql.NVarChar, usersCopy('PersonalEmail'))
                    .input('workEmail', sql.NVarChar, toNullableString(body.workEmail || body.WorkEmail))
                    .input('homePhone', sql.NVarChar, usersCopy('HomePhone'))
                    .input('cellPhone', sql.NVarChar, toNullableString(body.cellPhone || body.CellPhone))
                    .input('address', sql.NVarChar, usersCopy('Address'))
                    .input('city', sql.NVarChar, usersCopy('City'))
                    .input('state', sql.NVarChar, usersCopy('State'))
                    .input('zipCode', sql.NVarChar, usersCopy('ZipCode'))
                    .input('jobTitle', sql.NVarChar, toNullableString(body.jobTitle || body.JobTitle))
                    .input('staffType', sql.NVarChar, normalizeStaffType(body.staffType || body.StaffType, 'non-clinical'))
                    .input('employeeType', sql.NVarChar, normalizeEmployeeType(body.employeeType || body.EmployeeType, 'assistant'))
                    .input('department', sql.NVarChar, toNullableString(body.department || body.Department))
                    .input('employeeStatus', sql.NVarChar, normalizeEmployeeStatus(body.employeeStatus || body.EmployeeStatus, 'Active'))
                    .input('role', sql.NVarChar, normalizeRoleValue(body.role || body.Role, 'user'))
                    .input('hireDate', sql.Date, toNullableDate(body.hireDate || body.HireDate))
                    .input('hourlyRate', sql.Decimal(10,2), usersCopy('HourlyRate'))
                    .input('salary', sql.Decimal(12,2), usersCopy('Salary'))
                    .input('color', sql.NVarChar, body.color || '#3b82f6')
                    .input('profileImage', sql.NVarChar(sql.MAX), toNullableString(body.profileImage || body.ProfileImage || body.photoData || body.PhotoData))
                    .input('permissions', sql.NVarChar(sql.MAX), permissionsValue)
                    .input('ssn', sql.NVarChar, usersCopy('SSN'))
                    .input('title', sql.NVarChar, toNullableString(body.title || body.Title))
                    .input('emergencyContactName', sql.NVarChar, usersCopy('EmergencyContactName'))
                    .input('emergencyContactRelationship', sql.NVarChar, usersCopy('EmergencyContactRelationship'))
                    .input('emergencyContactPhone', sql.NVarChar, usersCopy('EmergencyContactPhone'))
                    .input('emergencyContactEmail', sql.NVarChar, usersCopy('EmergencyContactEmail'))
                    .input('nextReviewDate', sql.Date, usersCopy('NextReviewDate'))
                    .input('officeLocation', sql.NVarChar, toNullableString(body.officeLocation || body.OfficeLocation))
                    .input('directSupervisor', sql.NVarChar, toNullableString(body.directSupervisor || body.DirectSupervisor))
                    .input('separationDate', sql.Date, usersCopy('SeparationDate'))
                    .input('separationReason', sql.NVarChar, usersCopy('SeparationReason'))
                    .input('photoFileName', sql.NVarChar, toNullableString(body.photoFileName || body.PhotoFileName))
                    .input('documents', sql.NVarChar(sql.MAX), usersCopy('Documents'))
                    .input('hrInfo', sql.NVarChar(sql.MAX), hrInfoValue)
                    .input('failedLoginAttempts', sql.Int, toNullableNumber(body.failedLoginAttempts || body.FailedLoginAttempts) ?? 0)
                    .input('isActive', sql.Bit, body.isActive === undefined && body.IsActive === undefined ? 1 : toBooleanBit(body.isActive ?? body.IsActive))
                    .input('isOnline', sql.Bit, toBooleanBit(body.isOnline || body.IsOnline))
                    .input('lastSeen', sql.DateTime2, body.lastSeen || body.LastSeen || null)
                    .input('roleId', sql.Int, toNullableNumber(body.roleId || body.RoleId))
                        .query(`INSERT INTO Users (Username, PasswordHash, FirstName, MiddleName, LastName, Gender, DateOfBirth,
                            PersonalEmail, WorkEmail, HomePhone, CellPhone, Address, City, State, ZipCode,
                            JobTitle, StaffType, EmployeeType, Department, EmployeeStatus, Role, HireDate,
                            HourlyRate, Salary, Color, ProfileImage, Permissions, SSN, Title,
                            EmergencyContactName, EmergencyContactRelationship, EmergencyContactPhone,
                            EmergencyContactEmail, NextReviewDate, OfficeLocation, DirectSupervisor,
                            SeparationDate, SeparationReason, PhotoFileName, Documents${hasUsersHrInfoColumn ? ', HRInfo' : ''},
                            FailedLoginAttempts, IsActive, IsOnline, LastSeen, RoleId${hasUsersSubscriptionId ? ', SubscriptionId' : ''}${hasCanSignIn ? ', CanSignIn' : ''}${hasOnStaff ? ', OnStaff' : ''})
                            OUTPUT INSERTED.Id
                            VALUES (@username, @passwordHash, @firstName, @middleName, @lastName, @gender, @dateOfBirth,
                            @personalEmail, @workEmail, @homePhone, @cellPhone, @address, @city, @state, @zipCode,
                            @jobTitle, @staffType, @employeeType, @department, @employeeStatus, @role, @hireDate,
                            @hourlyRate, @salary, @color, @profileImage, @permissions, @ssn, @title,
                            @emergencyContactName, @emergencyContactRelationship, @emergencyContactPhone,
                            @emergencyContactEmail, @nextReviewDate, @officeLocation, @directSupervisor,
                            @separationDate, @separationReason, @photoFileName, @documents${hasUsersHrInfoColumn ? ', @hrInfo' : ''},
                            @failedLoginAttempts, @isActive, @isOnline, @lastSeen, @roleId${hasUsersSubscriptionId ? `, (SELECT TOP 1 SubscriptionId FROM Users WHERE Id = @${TENANT_PARAM})` : ''}${hasCanSignIn ? ', @canSignIn' : ''}${hasOnStaff ? ', @onStaff' : ''})`);

                const userId = result.recordset[0].Id;

                if (privateStore) await savePrivateInfo(() => new sql.Request(transaction), userId, privateInput, callerUserId, false);
                await upsertNormalizedHrInfoAndBenefits(transaction, userId, hrInfoValue);
                await replaceUserPermissionRows(transaction, userId, permissionsValue);

                if (clinicIds.length) {
                    for (const clinicId of clinicIds) {
                        await new sql.Request(transaction)
                            .input('userId', sql.Int, userId)
                            .input('clinicId', sql.Int, clinicId)
                            .query('INSERT INTO UserClinics (UserId, ClinicId) VALUES (@userId, @clinicId)');
                    }
                }

                await transaction.commit();
                context.res = { status: 201, headers, body: { id: userId, username: newUsername, message: 'User created' } };
            } catch (e) {
                await transaction.rollback();
                throw e;
            }
        } else if (req.method === 'PUT' && id) {
            const body = parseRequestBody(req.body);
            const actor = req.authUser || null;
            const actorIsManager = isAdminOrManager(actor);
            const isSelf = !!actor && Number(id) === Number(actor.id);
            const target = await loadVisibleTarget(pool, req, id);
            if (!target) {
                context.res = { status: 404, headers, body: { error: 'User not found' } };
                return;
            }
            if (isPlatformAdminName(target.Username) && !isPlatformAdminName(actor && actor.username)) {
                context.res = { status: 403, headers, body: { error: 'Only the admin account can change the admin account.', code: 'PERMISSION_DENIED' } };
                return;
            }
            const actorCanEditOthers = await permissions.can(pool, req, 'users', 'edit');
            if (!isSelf && !actorCanEditOthers) {
                context.res = { status: 403, headers, body: { error: "You don't have permission to change other people's profiles.", code: 'PERMISSION_DENIED' } };
                return;
            }
            const restrictedSelf = isSelf && !actorCanEditOthers;
            const actorCanManagePermissions = actorIsManager || await permissions.can(pool, req, 'users', 'manage_permissions');

            // Logins & Access: sign-in name, access level, password, "can sign in" and "on staff".
            if (body && (body.accessOnly === true || String(body.accessOnly || '').toLowerCase() === 'true')) {
                if (!actorCanEditOthers) {
                    context.res = { status: 403, headers, body: { error: "You don't have permission to change sign-in details.", code: 'PERMISSION_DENIED' } };
                    return;
                }
                const accessColumns = await getTableColumns(pool, 'Users');
                const sets = [];
                const request = pool.request().input('id', sql.Int, Number(id));
                const result = { Id: Number(id) };
                const mentions = (camel, pascal) => hasOwn(body, camel) || hasOwn(body, pascal);
                const targetIsAdminAccount = isPlatformAdminName(target.Username);

                if (mentions('username', 'Username')) {
                    const wanted = String(body.username ?? body.Username ?? '').trim();
                    if (wanted.toLowerCase() !== String(target.Username || '').toLowerCase()) {
                        if (targetIsAdminAccount || isPlatformAdminName(wanted)) {
                            context.res = { status: 400, headers, body: { error: "The admin account's sign-in name can't be changed or reused." } };
                            return;
                        }
                        if (!USERNAME_PATTERN.test(wanted)) {
                            context.res = { status: 400, headers, body: { error: 'Sign-in names are 3 to 50 letters, numbers, dots, dashes, underscores or @.' } };
                            return;
                        }
                        const taken = await pool.request().input('wanted', sql.NVarChar(50), wanted).input('id', sql.Int, Number(id))
                            .query('SELECT TOP 1 Id FROM Users WHERE LOWER(Username) = LOWER(@wanted) AND Id <> @id');
                        if (taken.recordset && taken.recordset.length) {
                            context.res = { status: 409, headers, body: { error: 'That sign-in name is already taken. Try another.', code: 'USERNAME_TAKEN' } };
                            return;
                        }
                        request.input('username', sql.NVarChar(50), wanted);
                        sets.push('Username = @username');
                        result.Username = wanted;
                    }
                }

                if (mentions('role', 'Role')) {
                    const wantedRole = normalizeRoleValue(body.role ?? body.Role, null);
                    if (!wantedRole) {
                        context.res = { status: 400, headers, body: { error: 'Choose an access level.' } };
                        return;
                    }
                    if (String(wantedRole).toLowerCase() !== String(target.Role || '').toLowerCase()) {
                        if (!actorCanManagePermissions) {
                            context.res = { status: 403, headers, body: { error: 'Only an admin or manager can change access levels.', code: 'PERMISSION_DENIED' } };
                            return;
                        }
                        if ((permissions.isAdminRole(wantedRole) || permissions.isAdminRole(target.Role)) && !actorIsAdmin(actor)) {
                            context.res = { status: 403, headers, body: { error: 'Only an admin can give or take away the admin access level.', code: 'PERMISSION_DENIED' } };
                            return;
                        }
                        if (isSelf) {
                            context.res = { status: 400, headers, body: { error: "You can't change your own access level." } };
                            return;
                        }
                        request.input('role', sql.NVarChar(50), wantedRole);
                        sets.push('Role = @role');
                        result.Role = wantedRole;
                    }
                }

                let turnedSignInOff = false;
                for (const [camel, pascal] of [['canSignIn', 'CanSignIn'], ['onStaff', 'OnStaff']]) {
                    if (!mentions(camel, pascal)) continue;
                    if (!hasColumn(accessColumns, pascal)) {
                        context.res = { status: 503, headers, body: { error: 'Run database/employee-hr-migration.sql first.', code: 'EMPLOYEE_SPLIT_MISSING' } };
                        return;
                    }
                    const on = toBooleanBit(body[camel] ?? body[pascal]);
                    if (camel === 'canSignIn' && !on && (isSelf || targetIsAdminAccount)) {
                        context.res = { status: 400, headers, body: { error: isSelf ? "You can't turn off your own sign-in." : "The admin account's sign-in can't be turned off." } };
                        return;
                    }
                    request.input(camel, sql.Bit, on ? 1 : 0);
                    sets.push(`${pascal} = @${camel}`);
                    result[pascal] = on;
                    if (camel === 'canSignIn' && !on) turnedSignInOff = true;
                }

                const accessPassword = body.newPassword ?? body.NewPassword;
                if (accessPassword !== undefined && accessPassword !== null && accessPassword !== '') {
                    const passwordProblem = validateNewPassword(accessPassword);
                    if (passwordProblem) {
                        context.res = { status: 400, headers, body: { error: passwordProblem } };
                        return;
                    }
                    request.input('passwordHash', sql.NVarChar, hashPassword(accessPassword));
                    sets.push('PasswordHash = @passwordHash');
                    if (hasColumn(accessColumns, 'FailedLoginAttempts')) sets.push('FailedLoginAttempts = 0');
                    result.passwordChanged = true;
                }

                if (!sets.length) {
                    context.res = { status: 200, headers, body: { message: 'Nothing to change', user: result } };
                    return;
                }
                if (hasColumn(accessColumns, 'ModifiedDate')) sets.push('ModifiedDate = GETUTCDATE()');
                await request.query(`UPDATE Users SET ${sets.join(', ')} WHERE Id = @id`);

                if (turnedSignInOff) {
                    // Sign them out everywhere: the app checks this and returns to the sign-in page.
                    try {
                        await pool.request().input('id', sql.Int, Number(id)).input('by', sql.NVarChar(120), String((actor && actor.username) || '').slice(0, 120))
                            .query(`IF OBJECT_ID('dbo.UserLoginSessions', 'U') IS NOT NULL
                                UPDATE dbo.UserLoginSessions SET IsActive = 0, LogoutAt = SYSUTCDATETIME(), LastSeenAt = SYSUTCDATETIME(),
                                    LogoutReason = 'forced_logout', ForcedLogoutAt = SYSUTCDATETIME(), ForcedBy = @by, ModifiedDate = SYSUTCDATETIME()
                                WHERE UserId = @id AND IsActive = 1`);
                        result.signedOut = true;
                    } catch (signOutError) {
                        context.log.warn('Could not end sessions after turning sign-in off:', signOutError.message);
                    }
                }
                context.res = { status: 200, headers, body: { message: 'Sign-in details updated', user: result } };
                return;
            }
            const requestedRole = body ? (body.role ?? body.Role) : undefined;
            if (actorCanManagePermissions && requestedRole && permissions.isAdminRole(requestedRole) && !actorIsAdmin(actor)) {
                const current = await pool.request().input('id', sql.Int, id).query('SELECT Role FROM Users WHERE Id = @id');
                const currentRole = current.recordset && current.recordset[0] ? current.recordset[0].Role : '';
                if (!permissions.isAdminRole(currentRole)) {
                    context.res = { status: 403, headers, body: { error: 'Only an admin can give someone the admin role.', code: 'PERMISSION_DENIED' } };
                    return;
                }
            }
            if (body && !actorCanManagePermissions) {
                // Staff editing their own profile can't change their role or permissions.
                if (body.permissionsOnly === true || String(body.permissionsOnly || '').toLowerCase() === 'true') {
                    context.res = { status: 403, headers, body: { error: 'Only an admin or manager can change permissions.' } };
                    return;
                }
                ['role', 'Role', 'roleId', 'RoleId', 'permissions', 'Permissions'].forEach((key) => { delete body[key]; });
            }

            const newPassword = body && (body.newPassword ?? body.NewPassword);
            if (newPassword !== undefined && newPassword !== null && newPassword !== '') {
                const passwordProblem = validateNewPassword(newPassword);
                if (passwordProblem) {
                    context.res = { status: 400, headers, body: { error: passwordProblem } };
                    return;
                }
                const pwResult = await pool.request()
                    .input('id', sql.Int, id)
                    .input('passwordHash', sql.NVarChar, hashPassword(newPassword))
                    .query('UPDATE Users SET PasswordHash = @passwordHash WHERE Id = @id');
                const pwRows = Array.isArray(pwResult.rowsAffected) ? pwResult.rowsAffected.reduce((a, n) => a + Number(n || 0), 0) : 0;
                if (pwRows === 0) {
                    context.res = { status: 404, headers, body: { error: 'User not found' } };
                    return;
                }
                if (body.passwordOnly === true || String(body.passwordOnly || '').toLowerCase() === 'true') {
                    context.res = { status: 200, headers, body: { message: 'Password updated', user: { Id: Number(id) } } };
                    return;
                }
            }
            let userColumns = await getTableColumns(pool, 'Users');
            userColumns = await ensureUserPermissionsStorage(pool, userColumns);
            const hasUsersHrInfoColumn = hasColumn(userColumns, 'HRInfo');

            if (restrictedSelf) {
                const flag = (name) => body && (body[name] === true || String(body[name] || '').toLowerCase() === 'true');
                if (flag('hrInfoOnly') || flag('HRInfoOnly') || flag('deactivateOnly') || flag('DeactivateOnly')) {
                    context.res = { status: 403, headers, body: { error: 'Ask a manager to change this part of your profile.', code: 'PERMISSION_DENIED' } };
                    return;
                }
                let changed = 0;
                try {
                    changed = await updateOwnProfile(pool, id, body || {}, userColumns, await hasPrivateStore(pool));
                } catch (problem) {
                    if (problem instanceof InputProblem) { context.res = { status: 400, headers, body: { error: problem.message } }; return; }
                    throw problem;
                }
                context.res = changed > 0 || !body
                    ? { status: 200, headers, body: { message: 'Profile updated', user: { Id: Number(id) } } }
                    : { status: 200, headers, body: { message: 'Nothing to change', user: { Id: Number(id) } } };
                return;
            }

            if (body && (
                body.hrInfoOnly === true || body.HRInfoOnly === true ||
                String(body.hrInfoOnly || '').toLowerCase() === 'true' ||
                String(body.HRInfoOnly || '').toLowerCase() === 'true'
            )) {
                const hrInfoValueForUsers = toJsonString(body.hrInfo ?? body.HRInfo ?? null);
                const transaction = new sql.Transaction(pool);
                await transaction.begin();
                try {
                    await upsertNormalizedHrInfoAndBenefits(transaction, id, body.hrInfo ?? body.HRInfo ?? null);

                    if (hasUsersHrInfoColumn && hrInfoValueForUsers != null) {
                        await new sql.Request(transaction)
                            .input('id', sql.Int, id)
                            .input('hrInfo', sql.NVarChar(sql.MAX), hrInfoValueForUsers)
                            .query(`UPDATE Users SET HRInfo = @hrInfo${hasColumn(userColumns, 'ModifiedDate') ? ', ModifiedDate = GETUTCDATE()' : ''} WHERE Id = @id`);
                    }

                    await transaction.commit();
                    context.res = {
                        status: 200,
                        headers,
                        body: {
                            message: 'HR info updated',
                            user: {
                                Id: Number(id),
                                HRInfo: body.hrInfo ?? body.HRInfo ?? null
                            }
                        }
                    };
                    return;
                } catch (e) {
                    await transaction.rollback();
                    throw e;
                }
            }

            if (body && (
                body.permissionsOnly === true || body.PermissionsOnly === true ||
                String(body.permissionsOnly || '').toLowerCase() === 'true' ||
                String(body.PermissionsOnly || '').toLowerCase() === 'true'
            )) {
                if (!hasColumn(userColumns, 'Permissions')) {
                    context.res = { status: 400, headers, body: { error: 'Users.Permissions column not found.' } };
                    return;
                }

                const permissionsSource = hasOwn(body, 'permissions') ? body.permissions : body.Permissions;
                const permissionsValue = toJsonString(permissionsSource);
                if (permissionsValue == null) {
                    context.res = { status: 400, headers, body: { error: 'permissions payload is required.' } };
                    return;
                }

                const setParts = ['Permissions = @permissions'];
                if (hasColumn(userColumns, 'ModifiedDate')) {
                    setParts.push('ModifiedDate = GETUTCDATE()');
                }

                const permissionsResult = await pool.request()
                    .input('id', sql.Int, id)
                    .input('permissions', sql.NVarChar(sql.MAX), permissionsValue)
                    .query(`UPDATE Users SET ${setParts.join(', ')} WHERE Id = @id`);

                const affectedRows = Array.isArray(permissionsResult.rowsAffected)
                    ? permissionsResult.rowsAffected.reduce((sum, n) => sum + Number(n || 0), 0)
                    : 0;

                if (affectedRows === 0) {
                    context.res = { status: 404, headers, body: { error: 'User not found or permissions not updated' } };
                } else {
                    const permissionRowCount = await replaceUserPermissionRows(pool, id, permissionsValue);
                    context.res = {
                        status: 200,
                        headers,
                        body: {
                            message: 'Permissions updated',
                            user: {
                                Id: Number(id),
                                Permissions: permissionsValue
                            },
                            permissionRowCount
                        }
                    };
                }
                return;
            }

            if (body && (
                body.deactivateOnly === true || body.DeactivateOnly === true ||
                String(body.deactivateOnly || '').toLowerCase() === 'true' ||
                String(body.DeactivateOnly || '').toLowerCase() === 'true'
            )) {
                const userColumns = await getTableColumns(pool, 'Users');
                const setParts = [];

                if (hasColumn(userColumns, 'IsActive')) {
                    const hasIsActiveValue = !(body.isActive === undefined && body.IsActive === undefined);
                    if (hasIsActiveValue) {
                        setParts.push('IsActive = @isActive');
                    }
                }

                if (hasColumn(userColumns, 'IsOnline')) {
                    const hasIsOnlineValue = !(body.isOnline === undefined && body.IsOnline === undefined);
                    if (hasIsOnlineValue) {
                        setParts.push('IsOnline = @isOnline');
                    }
                }

                if (hasColumn(userColumns, 'ModifiedDate')) {
                    setParts.push('ModifiedDate = GETUTCDATE()');
                }

                if (setParts.length === 0) {
                    context.res = {
                        status: 400,
                        headers,
                        body: { error: 'No supported deactivation fields found on Users table.' }
                    };
                    return;
                }

                const request = pool.request().input('id', sql.Int, id);
                if (setParts.some((part) => part.includes('@isActive'))) {
                    request.input('isActive', sql.Bit, toBooleanBit(body.isActive ?? body.IsActive));
                }
                if (setParts.some((part) => part.includes('@isOnline'))) {
                    request.input('isOnline', sql.Bit, toBooleanBit(body.isOnline ?? body.IsOnline));
                }

                const deactivateResult = await request.query(`UPDATE Users SET ${setParts.join(', ')} WHERE Id = @id`);
                const affectedRows = Array.isArray(deactivateResult.rowsAffected)
                    ? deactivateResult.rowsAffected.reduce((sum, n) => sum + Number(n || 0), 0)
                    : 0;

                if (affectedRows === 0) {
                    context.res = { status: 404, headers, body: { error: 'User not found or not updated' } };
                } else {
                    const lifecycleState = resolveScheduleLifecycleState(body);
                    if (lifecycleState) {
                        await syncUserSchedulesLifecycle(pool, id, lifecycleState);
                    }
                    context.res = { status: 200, headers, body: { message: 'User deactivated', user: { Id: Number(id) } } };
                }
                await pool.close();
                return;
            }

            const clinicIds = parseClinicIds(body.clinicIds || body.ClinicIds || body.clinicId || body.ClinicId);
            const permissionsValue = hasOwn(body, 'permissions')
                ? toJsonString(body.permissions)
                : (hasOwn(body, 'Permissions') ? toJsonString(body.Permissions) : null);
            const documentsValue = toJsonString(body.documents || body.Documents);
            const hrInfoValue = toJsonString(body.hrInfo || body.HRInfo);
            const hasClinicFields = hasOwn(body, 'clinicIds') || hasOwn(body, 'ClinicIds') || hasOwn(body, 'clinicId') || hasOwn(body, 'ClinicId');
            const clearClinicsRequested = toBooleanBit(body.clearClinics ?? body.ClearClinics);
            // Only mutate UserClinics when clinics are explicitly supplied or caller explicitly requests clearing.
            const shouldUpdateClinics = clearClinicsRequested || (hasClinicFields && clinicIds.length > 0);
            const lifecycleState = resolveScheduleLifecycleState(body);
            let privateInput;
            try {
                privateInput = readPrivateValues(body);
            } catch (problem) {
                if (problem instanceof InputProblem) { context.res = { status: 400, headers, body: { error: problem.message } }; return; }
                throw problem;
            }
            const privateStore = await hasPrivateStore(pool);
            const usersCopy = (column) => (privateStore ? null : privateInput.values[column]);

            const transaction = new sql.Transaction(pool);
            await transaction.begin();
            try {
                const updateResult = await new sql.Request(transaction)
                    .input('id', sql.Int, id)
                    .input('username', sql.NVarChar, toNullableString(body.username || body.Username))
                    .input('firstName', sql.NVarChar, toNullableString(body.firstName || body.FirstName))
                    .input('middleName', sql.NVarChar, toNullableString(body.middleName || body.MiddleName))
                    .input('lastName', sql.NVarChar, toNullableString(body.lastName || body.LastName))
                    .input('gender', sql.NVarChar, usersCopy('Gender'))
                    .input('dateOfBirth', sql.Date, usersCopy('DateOfBirth'))
                    .input('personalEmail', sql.NVarChar, usersCopy('PersonalEmail'))
                    .input('workEmail', sql.NVarChar, toNullableString(body.workEmail || body.WorkEmail))
                    .input('homePhone', sql.NVarChar, usersCopy('HomePhone'))
                    .input('cellPhone', sql.NVarChar, toNullableString(body.cellPhone || body.CellPhone))
                    .input('address', sql.NVarChar, usersCopy('Address'))
                    .input('city', sql.NVarChar, usersCopy('City'))
                    .input('state', sql.NVarChar, usersCopy('State'))
                    .input('zipCode', sql.NVarChar, usersCopy('ZipCode'))
                    .input('jobTitle', sql.NVarChar, toNullableString(body.jobTitle || body.JobTitle))
                    .input('staffType', sql.NVarChar, normalizeStaffType(body.staffType || body.StaffType, null))
                    .input('employeeType', sql.NVarChar, normalizeEmployeeType(body.employeeType || body.EmployeeType, null))
                    .input('department', sql.NVarChar, toNullableString(body.department || body.Department))
                    .input('employeeStatus', sql.NVarChar, normalizeEmployeeStatus(body.employeeStatus || body.EmployeeStatus, null))
                    .input('role', sql.NVarChar, normalizeRoleValue(body.role || body.Role, null))
                    .input('hireDate', sql.Date, toNullableDate(body.hireDate || body.HireDate))
                    .input('hourlyRate', sql.Decimal(10,2), usersCopy('HourlyRate'))
                    .input('salary', sql.Decimal(12,2), usersCopy('Salary'))
                    .input('color', sql.NVarChar, toNullableString(body.color || body.Color))
                    .input('profileImage', sql.NVarChar(sql.MAX), toNullableString(body.profileImage || body.ProfileImage || body.photoData || body.PhotoData))
                    .input('permissions', sql.NVarChar(sql.MAX), permissionsValue)
                    .input('ssn', sql.NVarChar, usersCopy('SSN'))
                    .input('title', sql.NVarChar, toNullableString(body.title || body.Title))
                    .input('emergencyContactName', sql.NVarChar, usersCopy('EmergencyContactName'))
                    .input('emergencyContactRelationship', sql.NVarChar, usersCopy('EmergencyContactRelationship'))
                    .input('emergencyContactPhone', sql.NVarChar, usersCopy('EmergencyContactPhone'))
                    .input('emergencyContactEmail', sql.NVarChar, usersCopy('EmergencyContactEmail'))
                    .input('nextReviewDate', sql.Date, usersCopy('NextReviewDate'))
                    .input('officeLocation', sql.NVarChar, toNullableString(body.officeLocation || body.OfficeLocation))
                    .input('directSupervisor', sql.NVarChar, toNullableString(body.directSupervisor || body.DirectSupervisor))
                    .input('separationDate', sql.Date, usersCopy('SeparationDate'))
                    .input('separationReason', sql.NVarChar, usersCopy('SeparationReason'))
                    .input('photoFileName', sql.NVarChar, toNullableString(body.photoFileName || body.PhotoFileName))
                    .input('documents', sql.NVarChar(sql.MAX), usersCopy('Documents'))
                    .input('hrInfo', sql.NVarChar(sql.MAX), hrInfoValue)
                    .input('failedLoginAttempts', sql.Int, toNullableNumber(body.failedLoginAttempts || body.FailedLoginAttempts) ?? 0)
                    .input('isActive', sql.Bit, body.isActive === undefined && body.IsActive === undefined ? null : toBooleanBit(body.isActive || body.IsActive))
                    .input('isOnline', sql.Bit, toBooleanBit(body.isOnline || body.IsOnline))
                    .input('lastSeen', sql.DateTime2, body.lastSeen || body.LastSeen || null)
                    .input('roleId', sql.Int, toNullableNumber(body.roleId || body.RoleId))
                    .query(`UPDATE Users SET FirstName=@firstName, MiddleName=@middleName, LastName=@lastName, 
                            Username = COALESCE(@username, Username),
                            Gender=@gender, DateOfBirth=@dateOfBirth, PersonalEmail=@personalEmail, WorkEmail=@workEmail,
                            HomePhone=@homePhone, CellPhone=@cellPhone, Address=@address, City=@city, State=@state, ZipCode=@zipCode,
                            JobTitle=@jobTitle,
                            StaffType = COALESCE(@staffType,
                                CASE
                                    WHEN StaffType IN ('clinical', 'non-clinical') THEN StaffType
                                    ELSE 'non-clinical'
                                END
                            ),
                            EmployeeType = COALESCE(@employeeType,
                                CASE
                                    WHEN EmployeeType IN ('provider', 'assistant') THEN EmployeeType
                                    WHEN LOWER(ISNULL(JobTitle, '')) LIKE '%dentist%' OR LOWER(ISNULL(JobTitle, '')) LIKE '%doctor%' THEN 'provider'
                                    WHEN LOWER(ISNULL(StaffType, '')) = 'clinical' THEN 'provider'
                                    ELSE 'assistant'
                                END
                            ),
                            Department=@department,
                            EmployeeStatus = COALESCE(@employeeStatus,
                                CASE
                                    WHEN EmployeeStatus IN ('Active', 'Inactive', 'On Leave', 'Terminated') THEN EmployeeStatus
                                    ELSE 'Active'
                                END
                            ),
                            Role = COALESCE(@role,
                                CASE
                                    WHEN Role IN ('user', 'manager', 'admin') THEN Role
                                    ELSE 'user'
                                END
                            ),
                            HireDate=@hireDate, HourlyRate=@hourlyRate, Salary=@salary,
                            Color=@color, ProfileImage=@profileImage, Permissions=COALESCE(@permissions, Permissions),
                            SSN=@ssn, Title=@title, EmergencyContactName=@emergencyContactName,
                            EmergencyContactRelationship=@emergencyContactRelationship,
                            EmergencyContactPhone=@emergencyContactPhone, EmergencyContactEmail=@emergencyContactEmail,
                            NextReviewDate=@nextReviewDate, OfficeLocation=@officeLocation,
                            DirectSupervisor=@directSupervisor, SeparationDate=@separationDate,
                            SeparationReason=@separationReason, PhotoFileName=@photoFileName,
                            Documents=@documents${hasUsersHrInfoColumn ? ', HRInfo=@hrInfo' : ''}, FailedLoginAttempts=@failedLoginAttempts,
                            IsActive=COALESCE(@isActive, IsActive, 1), IsOnline=@isOnline, LastSeen=@lastSeen, RoleId=COALESCE(@roleId, RoleId),
                            ModifiedDate=GETUTCDATE() WHERE Id=@id`);

                const affectedRows = Array.isArray(updateResult.rowsAffected)
                    ? updateResult.rowsAffected.reduce((sum, n) => sum + Number(n || 0), 0)
                    : 0;
                if (affectedRows === 0) {
                    await transaction.rollback();
                    context.res = { status: 404, headers, body: { error: 'User not found or not updated' } };
                    return;
                }

                if (privateStore) await savePrivateInfo(() => new sql.Request(transaction), id, privateInput, actor && actor.id, false);

                if (shouldUpdateClinics) {
                    await new sql.Request(transaction)
                        .input('userId', sql.Int, id)
                        .query('DELETE FROM UserClinics WHERE UserId = @userId');

                    for (const clinicId of clinicIds) {
                        await new sql.Request(transaction)
                            .input('userId', sql.Int, id)
                            .input('clinicId', sql.Int, clinicId)
                            .query('INSERT INTO UserClinics (UserId, ClinicId) VALUES (@userId, @clinicId)');
                    }
                }

                await upsertNormalizedHrInfoAndBenefits(transaction, id, hrInfoValue);

                if (lifecycleState) {
                    await syncUserSchedulesLifecycle(transaction, id, lifecycleState);
                }

                if (permissionsValue != null) {
                    await replaceUserPermissionRows(transaction, id, permissionsValue);
                }

                await transaction.commit();

                const selectColumns = ['Id'];
                if (hasColumn(userColumns, 'Username')) selectColumns.push('Username');
                if (hasColumn(userColumns, 'HRInfo')) selectColumns.push('HRInfo');
                if (hasColumn(userColumns, 'ModifiedDate')) selectColumns.push('ModifiedDate');

                let updatedUser = { Id: Number(id) };
                try {
                    const refreshed = await pool.request()
                        .input('id', sql.Int, id)
                        .query(`SELECT ${selectColumns.join(', ')} FROM Users WHERE Id = @id`);
                    if (refreshed.recordset && refreshed.recordset[0]) {
                        updatedUser = refreshed.recordset[0];
                    }
                } catch (_) {
                    // Keep update successful even if refresh read fails.
                }

                try {
                    const normalizedHrCols = await getTableColumns(pool, 'UserHRInfo');
                    const normalizedHrCol = hasColumn(normalizedHrCols, 'HRDataJson')
                        ? 'HRDataJson'
                        : (hasColumn(normalizedHrCols, 'HRData')
                            ? 'HRData'
                            : (hasColumn(normalizedHrCols, 'HRInfo') ? 'HRInfo' : null));
                    if (normalizedHrCol) {
                        const normalizedHr = await pool.request()
                            .input('id', sql.Int, id)
                            .query(`SELECT TOP 1 ${normalizedHrCol} AS HRInfo FROM UserHRInfo WHERE UserId = @id`);
                        const normalizedHrValue = normalizedHr.recordset?.[0]?.HRInfo;
                        if (normalizedHrValue != null) {
                            updatedUser.HRInfo = normalizedHrValue;
                        }
                        const enriched = await hydrateBenefitsForUsers(pool, [updatedUser]);
                        updatedUser = enriched[0] || updatedUser;
                    }
                } catch (_) {
                    // Keep update successful even if normalized HR read fails.
                }

                context.res = { status: 200, headers, body: { message: 'User updated', user: updatedUser } };
            } catch (e) {
                await transaction.rollback();
                throw e;
            }
        } else if (req.method === 'DELETE' && id) {
            if (!(await permissions.can(pool, req, 'users', 'delete'))) {
                context.res = { status: 403, headers, body: { error: "You don't have permission to delete users. Ask an admin to change it in Manage Permissions.", code: 'PERMISSION_DENIED' } };
                return;
            }
            const target = await loadVisibleTarget(pool, req, id);
            if (!target) {
                context.res = { status: 404, headers, body: { error: 'User not found' } };
                return;
            }
            if (isPlatformAdminName(target.Username)) {
                context.res = { status: 403, headers, body: { error: 'The admin account can\'t be removed.', code: 'PERMISSION_DENIED' } };
                return;
            }
            const userColumns = await getTableColumns(pool, 'Users');
            const hasUserIsActive = hasColumn(userColumns, 'IsActive');

            if (hasUserIsActive) {
                const softDeleteSets = ['IsActive = 0'];
                if (hasColumn(userColumns, 'IsOnline')) {
                    softDeleteSets.push('IsOnline = 0');
                }
                if (hasColumn(userColumns, 'ModifiedDate')) {
                    softDeleteSets.push('ModifiedDate = GETUTCDATE()');
                }

                const softDeleteResult = await pool.request()
                    .input('id', sql.Int, id)
                    .query(`UPDATE Users SET ${softDeleteSets.join(', ')} WHERE Id = @id`);

                const affectedRows = Array.isArray(softDeleteResult.rowsAffected)
                    ? softDeleteResult.rowsAffected.reduce((sum, n) => sum + Number(n || 0), 0)
                    : 0;

                if (affectedRows === 0) {
                    context.res = { status: 404, headers, body: { error: 'User not found' } };
                } else {
                    await syncUserSchedulesLifecycle(pool, id, { isActive: false, includeAssistantAssignments: true });
                    context.res = { status: 200, headers, body: { message: 'User deactivated' } };
                }
            } else {
                try {
                    const hardDeleteResult = await pool.request()
                        .input('id', sql.Int, id)
                        .query('DELETE FROM Users WHERE Id = @id');

                    const affectedRows = Array.isArray(hardDeleteResult.rowsAffected)
                        ? hardDeleteResult.rowsAffected.reduce((sum, n) => sum + Number(n || 0), 0)
                        : 0;

                    if (affectedRows === 0) {
                        context.res = { status: 404, headers, body: { error: 'User not found' } };
                    } else {
                        context.res = { status: 200, headers, body: { message: 'User deleted' } };
                    }
                } catch (deleteErr) {
                    if (Number(deleteErr?.number || 0) === 547) {
                        context.res = {
                            status: 409,
                            headers,
                            body: { error: 'Cannot delete user because related records exist. Use deactivation instead.' }
                        };
                    } else {
                        throw deleteErr;
                    }
                }
            }
        }
    } catch (err) {
        context.log.error('Database error:', err);
        await resetPool();
        context.res = { 
            status: 500, 
            headers, 
            body: { error: 'Database error', details: err.message } 
        };
    }
};

module.exports = withAuth(module.exports);
