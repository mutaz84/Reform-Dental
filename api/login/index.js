const sql = require('mssql');
const { issueToken, verifyPassword, hashPassword, withAuth } = require('../shared/auth');
const { officeContextForUser } = require('../shared/office');
const { officeAccessForUser } = require('../shared/access');

function getConfig() {
    const connStr = process.env.SQL_CONNECTION_STRING;
    if (connStr) {
        const serverMatch = connStr.match(/Server=(?:tcp:)?([^,;]+)/i);
        const dbMatch = connStr.match(/Initial Catalog=([^;]+)/i) || connStr.match(/Database=([^;]+)/i);
        const userMatch = connStr.match(/User ID=([^;]+)/i);
        const passMatch = connStr.match(/Password=([^;]+)/i);
        
        return {
            server: serverMatch ? serverMatch[1] : '',
            database: dbMatch ? dbMatch[1] : '',
            user: userMatch ? userMatch[1] : '',
            password: passMatch ? passMatch[1] : '',
            options: { encrypt: true, trustServerCertificate: false }
        };
    }
    return {};
}

async function ensureUserPermissionsColumn(pool, context) {
    let hasPermissionsColumn = false;
    let hasPermissionsTable = false;

    try {
        await pool.request().query(`
            IF COL_LENGTH('dbo.Users', 'Permissions') IS NULL
            BEGIN
                ALTER TABLE dbo.Users ADD Permissions NVARCHAR(MAX) NULL
            END
        `);
        hasPermissionsColumn = true;
    } catch (error) {
        context.log.warn('Unable to verify/create Users.Permissions column:', error.message);
    }

    try {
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
        hasPermissionsTable = true;
    } catch (error) {
        context.log.warn('Unable to verify/create dbo.UserPermissions table:', error.message);
    }

    return { hasPermissionsColumn, hasPermissionsTable };
}

function normalizePermissionAccessLevel(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized === 'full' || normalized === 'readonly' || normalized === 'hidden' ? normalized : null;
}

async function readUserPermissionsFromTable(pool, userId) {
    const targetUserId = Number(userId || 0);
    if (!(targetUserId > 0)) return null;

    const result = await pool.request()
        .input('userId', sql.Int, targetUserId)
        .query(`
            SELECT CategoryKey, PermissionKey, AccessLevel
            FROM dbo.UserPermissions
            WHERE UserId = @userId
            ORDER BY CategoryKey, PermissionKey
        `);

    const permissions = {};
    (result.recordset || []).forEach((row) => {
        const categoryKey = String(row.CategoryKey || '').trim();
        const permissionKey = String(row.PermissionKey || '').trim();
        const accessLevel = normalizePermissionAccessLevel(row.AccessLevel);
        if (!categoryKey || !permissionKey || !accessLevel) return;
        if (!permissions[categoryKey]) permissions[categoryKey] = {};
        permissions[categoryKey][permissionKey] = accessLevel;
    });

    return Object.keys(permissions).length ? JSON.stringify(permissions) : null;
}

module.exports = async function (context, req) {
    const headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Id'
    };

    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers };
        return;
    }

    try {
        const { username, password } = req.body;
        
        if (!username || !password) {
            context.res = { status: 400, headers, body: { error: 'Username and password required' } };
            return;
        }

        const pool = await sql.connect(getConfig());
        const permissionStorage = await ensureUserPermissionsColumn(pool, context);
        const hasPermissionsColumn = !!permissionStorage?.hasPermissionsColumn;
        const hasPermissionsTable = !!permissionStorage?.hasPermissionsTable;
        const permissionsSelect = hasPermissionsColumn ? ', Permissions' : '';
        const signInColumn = await pool.request().query("SELECT COL_LENGTH('dbo.Users', 'CanSignIn') AS Has");
        const hasCanSignIn = !!(signInColumn.recordset && signInColumn.recordset[0] && signInColumn.recordset[0].Has);
        const result = await pool.request()
            .input('username', sql.NVarChar, username)
            .query(`SELECT Id, Username, FirstName, LastName, Role, PasswordHash${permissionsSelect}${hasCanSignIn ? ', CanSignIn' : ''} FROM Users WHERE Username = @username AND IsActive = 1`);

        if (result.recordset.length === 0) {
            context.res = { status: 401, headers, body: { error: 'Invalid credentials' } };
            return;
        }

        const user = result.recordset[0];
    const permissionsFromTable = hasPermissionsTable ? await readUserPermissionsFromTable(pool, user.Id) : null;
        const permissionsPayload = permissionsFromTable || (hasPermissionsColumn ? user.Permissions : null);
        const passwordCheck = verifyPassword(password, user.PasswordHash);
        if (!passwordCheck.ok) {
            context.res = { status: 401, headers, body: { error: 'Invalid credentials' } };
            return;
        }

        // On the team but without a login (Logins & Access > "Can sign in" is off).
        if (hasCanSignIn && (user.CanSignIn === false || user.CanSignIn === 0)) {
            context.res = { status: 403, headers, body: { error: 'Sign-in is turned off for this account. Ask your office admin.', code: 'SIGN_IN_OFF' } };
            return;
        }
        delete user.CanSignIn;

        // Older rows store the password in plain text (or bcrypt). Replace it with a scrypt
        // hash now that we know the password is correct, so no one has to reset.
        if (passwordCheck.needsUpgrade) {
            try {
                await pool.request()
                    .input('id', sql.Int, user.Id)
                    .input('passwordHash', sql.NVarChar, hashPassword(password))
                    .query('UPDATE Users SET PasswordHash = @passwordHash WHERE Id = @id');
            } catch (upgradeError) {
                context.log.warn('Password hash upgrade failed:', upgradeError.message);
            }
        }
        delete user.PasswordHash;

        // Load assigned clinics (many-to-many)
        let clinics = [];
        try {
            const clinicsResult = await pool.request()
                .input('userId', sql.Int, user.Id)
                .query(`SELECT c.Id, c.Name
                        FROM UserClinics uc
                        JOIN Clinics c ON c.Id = uc.ClinicId
                        WHERE uc.UserId = @userId AND c.IsActive = 1
                        ORDER BY c.Name`);
            clinics = clinicsResult.recordset || [];
        } catch (e) {
            // If the join table doesn't exist yet, keep response backwards compatible.
            context.log.warn('UserClinics lookup failed (table may be missing):', e.message);
            clinics = [];
        }

        const clinicIds = clinics.map((c) => c.Id).filter((n) => Number.isInteger(n));
        const clinicNames = clinics.map((c) => c.Name).filter(Boolean);
        const officeLocation = clinicNames.length === 1 ? clinicNames[0] : '';

        // Register login session in SQL so Admin Manage Logins reflects cross-device activity.
        try {
            const incomingSessionId = String(req.body?.sessionId || '').trim();
            const sessionId = incomingSessionId || `api-${user.Id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            const displayName = `${String(user.FirstName || '').trim()} ${String(user.LastName || '').trim()}`.trim() || String(user.Username || '').trim();
            const normalizedUsername = String(user.Username || username || '').trim().toLowerCase();
            const source = String(req.body?.source || 'login-api').trim().slice(0, 60) || 'login-api';

            await pool.request()
                .input('sessionId', sql.NVarChar(120), sessionId)
                .input('userId', sql.Int, user.Id)
                .input('username', sql.NVarChar(120), normalizedUsername)
                .input('displayName', sql.NVarChar(200), displayName)
                .input('userRole', sql.NVarChar(60), String(user.Role || '').trim().toLowerCase())
                .input('source', sql.NVarChar(60), source)
                .query(`
                    IF OBJECT_ID('dbo.UserLoginSessions', 'U') IS NOT NULL
                    BEGIN
                        IF EXISTS (SELECT 1 FROM dbo.UserLoginSessions WHERE SessionId = @sessionId)
                        BEGIN
                            UPDATE dbo.UserLoginSessions
                            SET UserId = @userId,
                                Username = @username,
                                DisplayName = @displayName,
                                UserRole = @userRole,
                                Source = @source,
                                LastSeenAt = SYSUTCDATETIME(),
                                IsActive = 1,
                                LogoutAt = NULL,
                                LogoutReason = NULL,
                                ForcedLogoutAt = NULL,
                                ForcedBy = NULL,
                                ModifiedDate = SYSUTCDATETIME()
                            WHERE SessionId = @sessionId;
                        END
                        ELSE
                        BEGIN
                            INSERT INTO dbo.UserLoginSessions (
                                SessionId, UserId, Username, DisplayName, UserRole, Source,
                                LoginAt, LastSeenAt, IsActive, CreatedDate, ModifiedDate
                            )
                            VALUES (
                                @sessionId, @userId, @username, @displayName, @userRole, @source,
                                SYSUTCDATETIME(), SYSUTCDATETIME(), 1, SYSUTCDATETIME(), SYSUTCDATETIME()
                            );
                        END
                    END

                    IF OBJECT_ID('dbo.UserLoginAudit', 'U') IS NOT NULL
                    BEGIN
                        INSERT INTO dbo.UserLoginAudit (
                            SessionId, UserId, Username, DisplayName, UserRole,
                            EventType, EventSource, EventAt
                        )
                        VALUES (
                            @sessionId, @userId, @username, @displayName, @userRole,
                            'login', @source, SYSUTCDATETIME()
                        );
                    END
                `);
        } catch (sessionError) {
            context.log.warn('Login session tracking write failed:', sessionError.message);
        }

        // Which office this person belongs to. The app clears data saved in the browser
        // when a different office signs in on the same computer.
        let office = { key: 'house', isHouse: true };
        let officeAccess = { state: 'full' };
        try {
            office = await officeContextForUser(pool, user.Id);
            // Free trial / read-only / locked (see shared/access.js); the app shows a note.
            officeAccess = await officeAccessForUser(pool, user.Id);
        } catch (officeError) {
            context.log.warn('Office lookup failed:', officeError.message);
        }

        const session = issueToken(user);
        context.res = {
            status: 200,
            headers,
            body: {
                success: true,
                token: session.token,
                tokenExpiresAt: session.expiresAt,
                user: {
                    id: user.Id,
                    username: user.Username,
                    firstName: user.FirstName,
                    lastName: user.LastName,
                    role: user.Role,
                    permissions: permissionsPayload,
                    Permissions: permissionsPayload,
                    clinicIds,
                    clinics,
                    officeLocation,
                    officeKey: office.key,
                    officeIsHouse: office.isHouse,
                    officeAccess
                }
            }
        };
    } catch (err) {
        context.log.error('Login error:', err);
        context.res = { status: 500, headers, body: { error: 'Server error' } };
    }
};

module.exports = withAuth(module.exports, { public: true });
