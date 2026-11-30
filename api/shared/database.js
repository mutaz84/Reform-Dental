const sql = require('mssql');

let poolPromise = null;
let tenantSchemaEnsured = false;

function isPoolUsable(pool) {
    return Boolean(pool) && (pool.connected === true || pool.connecting === true);
}

// Phase 7 tenant migration. Runs once per cold-start. Idempotent (NULL-only updates).
// Adds Users.SubscriptionId, Clinics.SubscriptionId, Vendors.SubscriptionId and
// backfills via existing relations. See tenant.js for filter semantics.
async function ensureTenantSchema(pool) {
    if (tenantSchemaEnsured) return;
    try {
        await pool.request().batch(`
            -- Users.SubscriptionId column
            IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Users'))
                ALTER TABLE Users ADD SubscriptionId INT NULL;
        `);
        await pool.request().batch(`
            -- Clinics.SubscriptionId column
            IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Clinics'))
                ALTER TABLE Clinics ADD SubscriptionId INT NULL;
        `);
        await pool.request().batch(`
            -- Vendors.SubscriptionId column
            IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Vendors'))
                ALTER TABLE Vendors ADD SubscriptionId INT NULL;
        `);
        await pool.request().batch(`
            -- Tasks.SubscriptionId column
            IF EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'Tasks') AND type = 'U')
            AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Tasks'))
                ALTER TABLE Tasks ADD SubscriptionId INT NULL;
        `);
        await pool.request().batch(`
            -- Teams.SubscriptionId column
            IF EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'Teams') AND type = 'U')
            AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Teams'))
                ALTER TABLE Teams ADD SubscriptionId INT NULL;
        `);
        await pool.request().batch(`
            -- TeamEvents.SubscriptionId column
            IF EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'TeamEvents') AND type = 'U')
            AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'TeamEvents'))
                ALTER TABLE TeamEvents ADD SubscriptionId INT NULL;
        `);

        const subscriptionTables = await pool.request().query(`
            SELECT CASE
                WHEN OBJECT_ID(N'dbo.Subscriptions', N'U') IS NOT NULL
                 AND OBJECT_ID(N'dbo.SubscriptionClinics', N'U') IS NOT NULL
                THEN 1 ELSE 0 END AS HasSubscriptionTables
        `);
        const hasSubscriptionTables = subscriptionTables.recordset?.[0]?.HasSubscriptionTables === 1;
        if (!hasSubscriptionTables) {
            tenantSchemaEnsured = true;
            return;
        }

        // Owners: each Subscriptions.OwnerUserId gets that subscription's Id.
        await pool.request().query(`
            UPDATE u SET u.SubscriptionId = s.Id
            FROM Users u
            INNER JOIN Subscriptions s ON s.OwnerUserId = u.Id AND s.IsActive = 1
            WHERE u.SubscriptionId IS NULL;
        `);

        // Sub-users: derive via UserClinics -> SubscriptionClinics, prefer non-admin sub.
        await pool.request().query(`
            ;WITH AdminUser AS (
                SELECT TOP 1 Id FROM Users WHERE LOWER(Username) = 'admin'
            ),
            NonAdminMap AS (
                SELECT uc.UserId, MIN(sc.SubscriptionId) AS SubId
                FROM UserClinics uc
                INNER JOIN SubscriptionClinics sc ON sc.ClinicId = uc.ClinicId
                INNER JOIN Subscriptions sub ON sub.Id = sc.SubscriptionId
                CROSS JOIN AdminUser a
                WHERE sub.OwnerUserId <> a.Id
                GROUP BY uc.UserId
            ),
            AnyMap AS (
                SELECT uc.UserId, MIN(sc.SubscriptionId) AS SubId
                FROM UserClinics uc
                INNER JOIN SubscriptionClinics sc ON sc.ClinicId = uc.ClinicId
                GROUP BY uc.UserId
            )
            UPDATE u SET u.SubscriptionId = COALESCE(n.SubId, a.SubId)
            FROM Users u
            LEFT JOIN NonAdminMap n ON n.UserId = u.Id
            LEFT JOIN AnyMap a ON a.UserId = u.Id
            WHERE u.SubscriptionId IS NULL
              AND COALESCE(n.SubId, a.SubId) IS NOT NULL;
        `);

        // Clinics: prefer non-admin subscription owner over admin's house sub.
        await pool.request().query(`
            ;WITH AdminUser AS (
                SELECT TOP 1 Id FROM Users WHERE LOWER(Username) = 'admin'
            ),
            NonAdminClinic AS (
                SELECT sc.ClinicId, MIN(sc.SubscriptionId) AS SubId
                FROM SubscriptionClinics sc
                INNER JOIN Subscriptions sub ON sub.Id = sc.SubscriptionId
                CROSS JOIN AdminUser a
                WHERE sub.OwnerUserId <> a.Id
                GROUP BY sc.ClinicId
            ),
            AnyClinic AS (
                SELECT sc.ClinicId, MIN(sc.SubscriptionId) AS SubId
                FROM SubscriptionClinics sc
                GROUP BY sc.ClinicId
            )
            UPDATE c SET c.SubscriptionId = COALESCE(n.SubId, a.SubId)
            FROM Clinics c
            LEFT JOIN NonAdminClinic n ON n.ClinicId = c.Id
            LEFT JOIN AnyClinic a ON a.ClinicId = c.Id
            WHERE c.SubscriptionId IS NULL
              AND COALESCE(n.SubId, a.SubId) IS NOT NULL;
        `);

        // Vendors: existing rows -> admin's house subscription.
        await pool.request().query(`
            ;WITH AdminSub AS (
                SELECT TOP 1 s.Id AS Id FROM Subscriptions s
                INNER JOIN Users u ON u.Id = s.OwnerUserId
                WHERE LOWER(u.Username) = 'admin'
                ORDER BY s.Id ASC
            )
            UPDATE Vendors SET SubscriptionId = (SELECT Id FROM AdminSub)
            WHERE SubscriptionId IS NULL
              AND EXISTS (SELECT 1 FROM AdminSub);
        `);

        // Tasks: backfill via Clinics.SubscriptionId chain when ClinicId exists,
        // otherwise to admin's house subscription.
        await pool.request().query(`
            IF EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Tasks'))
            BEGIN
                UPDATE t SET t.SubscriptionId = c.SubscriptionId
                FROM Tasks t
                INNER JOIN Clinics c ON c.Id = t.ClinicId
                WHERE t.SubscriptionId IS NULL AND c.SubscriptionId IS NOT NULL;

                ;WITH AdminSub AS (
                    SELECT TOP 1 s.Id AS Id FROM Subscriptions s
                    INNER JOIN Users u ON u.Id = s.OwnerUserId
                    WHERE LOWER(u.Username) = 'admin'
                    ORDER BY s.Id ASC
                )
                UPDATE Tasks SET SubscriptionId = (SELECT Id FROM AdminSub)
                WHERE SubscriptionId IS NULL AND EXISTS (SELECT 1 FROM AdminSub);
            END
        `);

        // Teams: existing rows -> admin's house subscription (no clinic linkage).
        await pool.request().query(`
            IF EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Teams'))
            BEGIN
                ;WITH AdminSub AS (
                    SELECT TOP 1 s.Id AS Id FROM Subscriptions s
                    INNER JOIN Users u ON u.Id = s.OwnerUserId
                    WHERE LOWER(u.Username) = 'admin'
                    ORDER BY s.Id ASC
                )
                UPDATE Teams SET SubscriptionId = (SELECT Id FROM AdminSub)
                WHERE SubscriptionId IS NULL AND EXISTS (SELECT 1 FROM AdminSub);
            END
        `);

        // TeamEvents: derive from parent Teams.SubscriptionId, fallback admin sub.
        await pool.request().query(`
            IF EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'TeamEvents'))
            BEGIN
                IF EXISTS (SELECT 1 FROM sys.columns WHERE Name = N'SubscriptionId' AND Object_ID = Object_ID(N'Teams'))
                BEGIN
                    UPDATE te SET te.SubscriptionId = t.SubscriptionId
                    FROM TeamEvents te
                    INNER JOIN Teams t ON t.Id = te.TeamId
                    WHERE te.SubscriptionId IS NULL AND t.SubscriptionId IS NOT NULL;
                END

                ;WITH AdminSub AS (
                    SELECT TOP 1 s.Id AS Id FROM Subscriptions s
                    INNER JOIN Users u ON u.Id = s.OwnerUserId
                    WHERE LOWER(u.Username) = 'admin'
                    ORDER BY s.Id ASC
                )
                UPDATE TeamEvents SET SubscriptionId = (SELECT Id FROM AdminSub)
                WHERE SubscriptionId IS NULL AND EXISTS (SELECT 1 FROM AdminSub);
            END
        `);

        await pool.request().batch(`
            IF OBJECT_ID('dbo.Subscriptions', 'U') IS NOT NULL
            AND OBJECT_ID('dbo.SubscriptionRequests', 'U') IS NULL
            BEGIN
                CREATE TABLE dbo.SubscriptionRequests (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    SubscriptionId INT NOT NULL,
                    RequestedByUserId INT NOT NULL,
                    RequestType NVARCHAR(40) NOT NULL,
                    CurrentPlanId INT NULL,
                    TargetPlanId INT NULL,
                    Status NVARCHAR(30) NOT NULL DEFAULT 'open',
                    Reason NVARCHAR(MAX) NULL,
                    Notes NVARCHAR(MAX) NULL,
                    AdminResponse NVARCHAR(MAX) NULL,
                    CreatedAt DATETIME NOT NULL DEFAULT GETUTCDATE(),
                    UpdatedAt DATETIME NOT NULL DEFAULT GETUTCDATE(),
                    ResolvedAt DATETIME NULL,
                    ResolvedByUserId INT NULL
                );
                CREATE INDEX IX_SubscriptionRequests_SubscriptionId ON dbo.SubscriptionRequests (SubscriptionId, CreatedAt DESC);
                CREATE INDEX IX_SubscriptionRequests_Status ON dbo.SubscriptionRequests (Status, CreatedAt DESC);
            END
        `);

        tenantSchemaEnsured = true;
    } catch (err) {
        // Don't crash the app if migration fails (e.g. permission issues);
        // surface in logs but allow handlers to continue with old behaviour.
        try { console.error('ensureTenantSchema failed:', err && err.message); } catch (_) {}
    }
}

function parseConnectionString(connStr) {
    const serverMatch = connStr.match(/Server=(?:tcp:)?([^,;]+)/i);
    const dbMatch = connStr.match(/Initial Catalog=([^;]+)/i) || connStr.match(/Database=([^;]+)/i);
    const userMatch = connStr.match(/User ID=([^;]+)/i);
    const passMatch = connStr.match(/Password=([^;]+)/i);

    return {
        server: serverMatch ? serverMatch[1] : '',
        database: dbMatch ? dbMatch[1] : '',
        user: userMatch ? userMatch[1] : '',
        password: passMatch ? passMatch[1] : '',
        options: {
            encrypt: true,
            trustServerCertificate: false
        },
        pool: {
            max: 10,
            min: 0,
            idleTimeoutMillis: 30000
        }
    };
}

function getConfig() {
    const connStr = process.env.SQL_CONNECTION_STRING;
    if (connStr && connStr.trim()) {
        return parseConnectionString(connStr);
    }

    return {
        server: process.env.SQL_SERVER || '',
        database: process.env.SQL_DATABASE || '',
        user: process.env.SQL_USER || '',
        password: process.env.SQL_PASSWORD || '',
        options: {
            encrypt: true,
            trustServerCertificate: false
        },
        pool: {
            max: 10,
            min: 0,
            idleTimeoutMillis: 30000
        }
    };
}

function validateConfig(config) {
    if (!config.server || !config.database || !config.user || !config.password) {
        const configuredKeys = {
            hasServer: Boolean(config.server),
            hasDatabase: Boolean(config.database),
            hasUser: Boolean(config.user),
            hasPassword: Boolean(config.password),
            hasSqlConnectionString: Boolean(process.env.SQL_CONNECTION_STRING)
        };
        const err = new Error(`SQL configuration is incomplete: ${JSON.stringify(configuredKeys)}`);
        err.code = 'SQL_CONFIG_INCOMPLETE';
        throw err;
    }
}

// Azure SQL serverless databases pause when idle. The first connection after a pause fails or
// times out while the database wakes up (usually 20-60 seconds). Static Web Apps stops an API
// request after 45 seconds, so keep trying for up to WAKE_UP_BUDGET_MS, but only for
// "asleep / unreachable" errors; a wrong password or a SQL error fails straight away.
const WAKE_UP_BUDGET_MS = 38000;
const WAKE_UP_RETRY_DELAY_MS = 2000;
const WAKE_UP_ERROR_NUMBERS = new Set([40613, 40197, 40501, 49918, 49919, 49920, 4060, 10928, 10929]);

function isWakeUpError(err) {
    if (!err) return false;
    const code = String(err.code || (err.originalError && err.originalError.code) || '').toUpperCase();
    const number = Number(err.number || (err.originalError && err.originalError.number) || (err.originalError && err.originalError.info && err.originalError.info.number));
    const message = String(err.message || '').toLowerCase();
    if (code === 'ELOGIN' && !WAKE_UP_ERROR_NUMBERS.has(number) && !message.includes('not currently available')) return false;
    return ['ETIMEOUT', 'ESOCKET', 'ECONNRESET', 'ECONNCLOSED', 'ECONNREFUSED'].includes(code)
        || WAKE_UP_ERROR_NUMBERS.has(number)
        || message.includes('not currently available')
        || message.includes('failed to connect');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connectWithWakeUp(config, onPool) {
    const deadline = Date.now() + WAKE_UP_BUDGET_MS;
    let attempt = 0;
    for (;;) {
        attempt += 1;
        const remaining = deadline - Date.now();
        const pool = new sql.ConnectionPool({ ...config, connectionTimeout: Math.max(5000, remaining) });
        onPool(pool);
        try {
            await pool.connect();
            if (attempt > 1) {
                try { console.warn(`Database connected after ${attempt} attempts (it was waking up).`); } catch (_) {}
            }
            return pool;
        } catch (err) {
            try { await pool.close(); } catch (_) { /* never opened */ }
            const left = deadline - Date.now();
            if (!isWakeUpError(err) || left < WAKE_UP_RETRY_DELAY_MS + 3000) throw err;
            await sleep(WAKE_UP_RETRY_DELAY_MS);
        }
    }
}

async function getPool() {
    if (!poolPromise) {
        const config = getConfig();
        validateConfig(config);

        let connectPromise;
        const watch = (pool) => {
            pool.on('error', () => {
                if (poolPromise === connectPromise) {
                    poolPromise = null;
                }
            });
        };

        connectPromise = connectWithWakeUp(config, watch).catch((err) => {
            if (poolPromise === connectPromise) {
                poolPromise = null;
            }
            throw err;
        });

        poolPromise = connectPromise;
    }

    const pool = await poolPromise;

    if (isPoolUsable(pool)) {
        if (!tenantSchemaEnsured) {
            // Fire-and-forget: don't block first request; subsequent requests
            // will see the migrated schema once the promise resolves.
            ensureTenantSchema(pool).catch(() => {});
        }
        return pool;
    }

    await resetPool();
    return getPool();
}

function bindInput(request, key, value) {
    if (value === undefined) {
        request.input(key, null);
        return;
    }
    // For strings longer than 4000 chars, explicitly use NVarChar(MAX) to
    // prevent mssql from defaulting to nvarchar(4000) and silently truncating.
    if (typeof value === 'string' && value.length > 4000) {
        request.input(key, sql.NVarChar(sql.MAX), value);
        return;
    }
    request.input(key, value);
}

async function execute(query, params = {}) {
    const runQuery = async () => {
        const pool = await getPool();
        const request = pool.request();

        Object.entries(params || {}).forEach(([key, value]) => {
            bindInput(request, key, value);
        });

        return request.query(query);
    };

    try {
        return await runQuery();
    } catch (error) {
        const message = String(error?.message || '').toLowerCase();
        const shouldRetry = message.includes('connection is closed') || message.includes('connection not yet open');
        if (!shouldRetry) {
            throw error;
        }

        await resetPool();
        return runQuery();
    }
}

async function resetPool() {
    if (!poolPromise) return;
    const existing = poolPromise;
    // Most handlers call resetPool() in every catch block, including for validation
    // and SQL errors. Closing a healthy shared pool there made concurrent requests
    // fail with "Connection is closed." Only tear the pool down when it is broken.
    try {
        const pool = await existing;
        if (pool && pool.connected) return;
    } catch (_) {
        // The connect promise rejected: fall through and clear it.
    }
    if (poolPromise !== existing) return;
    poolPromise = null;
    try {
        const pool = await existing;
        await pool.close();
    } catch (_) {
        // Ignore errors while resetting pool
    }
}

module.exports = {
    sql,
    isWakeUpError,
    execute,
    getConfig,
    getPool,
    resetPool,
    ensureTenantSchema
};
