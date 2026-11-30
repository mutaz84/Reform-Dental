-- ============================================================================
-- Copy saved dashboards from gray-forest's database into black-sky's
-- ============================================================================
-- Until now black-sky sent saved dashboards to the gray-forest site, so they were
-- kept in gray-forest's database. From now on black-sky keeps them in its own
-- database. This copies the existing ones over once. Nothing in gray-forest's
-- database is changed. Safe to run again: dashboards already copied are skipped.
--
-- The two databases can't read each other, so it takes three steps:
--   STEP 1  on GRAY-FOREST's database: makes one ready-made statement per dashboard.
--   STEP 2  on BLACK-SKY's database (ReformDental_BlackSky): makes sure the table is
--           there, then you paste and run the statements from step 1.
--   STEP 3  on BLACK-SKY's database: shows what was copied.
--
-- People are matched by username, because their ID numbers can differ between the
-- two databases. A dashboard whose owner has no account on black-sky is skipped, and
-- the Messages tab says so.
-- ============================================================================


-- ============================================================================
-- STEP 1. Run on GRAY-FOREST's database (pick it in the database list first).
-- ============================================================================
-- Result 1: how many dashboards there are.
-- Result 2: one row per dashboard. Click the "Statement" column header to select the
--           whole column, copy (Ctrl+C), and paste it into STEP 2 below.
--           If any row says "too long" in CopyCheck, stop and tell Claude: the results
--           grid can't copy a statement that long in one piece.

SET NOCOUNT ON;

SELECT COUNT(*) AS Dashboards,
       MAX(LEN(SnapshotJson)) AS LargestDashboardChars
  FROM dbo.DashboardConfigs;

;WITH src AS (
    SELECT d.Id, d.Name, d.Description, d.SnapshotJson, d.CreatedAt, d.UpdatedAt,
           u.Username AS OwnerUsername,
           REPLACE(d.Id, '''', '''''') AS IdQ,
           REPLACE(REPLACE(REPLACE(ISNULL(d.Name, 'Untitled Dashboard'), '''', ''''''), CHAR(13), ' '), CHAR(10), ' ') AS NameQ,
           CASE WHEN d.Description IS NULL THEN N'NULL'
                ELSE N'N''' + REPLACE(REPLACE(REPLACE(d.Description, '''', ''''''), CHAR(13), ' '), CHAR(10), ' ') + N'''' END AS DescQ,
           REPLACE(REPLACE(REPLACE(ISNULL(d.SnapshotJson, '{}'), '''', ''''''), CHAR(13), ''), CHAR(10), '') AS JsonQ,
           REPLACE(ISNULL(u.Username, ''), '''', '''''') AS UserQ,
           CONVERT(NVARCHAR(33), d.CreatedAt, 126) AS CreatedQ,
           CONVERT(NVARCHAR(33), d.UpdatedAt, 126) AS UpdatedQ
      FROM dbo.DashboardConfigs d
      LEFT JOIN dbo.Users u ON u.Id = d.OwnerUserId
),
stmt AS (
    SELECT src.*,
           CAST(N'' AS NVARCHAR(MAX)) +
           N'IF EXISTS (SELECT 1 FROM dbo.DashboardConfigs WHERE Id = N''' + IdQ + N''') PRINT N''Already on black-sky: ' + NameQ + N''' ' +
           CASE WHEN OwnerUsername IS NULL THEN
                -- No owner: an office-wide dashboard, so it goes to your office (the admin's subscription).
                N'ELSE INSERT INTO dbo.DashboardConfigs (Id, SubscriptionId, OwnerUserId, Name, Description, SnapshotJson, CreatedAt, UpdatedAt) ' +
                N'SELECT N''' + IdQ + N''', (SELECT TOP 1 s.Id FROM dbo.Subscriptions s JOIN dbo.Users a ON a.Id = s.OwnerUserId WHERE LOWER(a.Username) = ''admin'' ORDER BY s.Id), NULL, ' +
                N'N''' + NameQ + N''', ' + DescQ + N', N''' + JsonQ + N''', ''' + CreatedQ + N''', ''' + UpdatedQ + N''';'
           ELSE
                N'ELSE IF NOT EXISTS (SELECT 1 FROM dbo.Users WHERE LOWER(Username) = LOWER(N''' + UserQ + N''')) PRINT N''Skipped (no account on black-sky for ' + UserQ + N'): ' + NameQ + N''' ' +
                N'ELSE INSERT INTO dbo.DashboardConfigs (Id, SubscriptionId, OwnerUserId, Name, Description, SnapshotJson, CreatedAt, UpdatedAt) ' +
                N'SELECT N''' + IdQ + N''', CASE WHEN LOWER(u.Username) = ''admin'' THEN NULL ELSE u.SubscriptionId END, u.Id, ' +
                N'N''' + NameQ + N''', ' + DescQ + N', N''' + JsonQ + N''', ''' + CreatedQ + N''', ''' + UpdatedQ + N''' ' +
                N'FROM dbo.Users u WHERE LOWER(u.Username) = LOWER(N''' + UserQ + N''');'
           END AS Statement
      FROM src
)
SELECT Statement,
       CASE WHEN LEN(Statement) <= 65000 THEN 'ok' ELSE 'too long - tell Claude' END AS CopyCheck,
       ISNULL(OwnerUsername, '(office-wide)') AS Owner,
       Name AS Dashboard,
       UpdatedAt
  FROM stmt
 ORDER BY UpdatedAt;


-- ============================================================================
-- STEP 2. Run on BLACK-SKY's database (ReformDental_BlackSky).
-- ============================================================================
-- 2a. Makes sure the table is there (black-sky creates it by itself on first use, but
--     it has never been used there yet). Safe to run more than once.

IF OBJECT_ID('dbo.DashboardConfigs', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.DashboardConfigs (
        Id NVARCHAR(80) NOT NULL PRIMARY KEY,
        SubscriptionId INT NULL,
        OwnerUserId INT NULL,
        Name NVARCHAR(200) NOT NULL,
        Description NVARCHAR(1000) NULL,
        SnapshotJson NVARCHAR(MAX) NOT NULL,
        CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
        UpdatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
    );
    PRINT 'Created DashboardConfigs';
END;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_DashboardConfigs_Subscription_UpdatedAt' AND object_id = OBJECT_ID('dbo.DashboardConfigs'))
    CREATE INDEX IX_DashboardConfigs_Subscription_UpdatedAt ON dbo.DashboardConfigs (SubscriptionId, UpdatedAt DESC);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_DashboardConfigs_Owner_UpdatedAt' AND object_id = OBJECT_ID('dbo.DashboardConfigs'))
    CREATE INDEX IX_DashboardConfigs_Owner_UpdatedAt ON dbo.DashboardConfigs (OwnerUserId, UpdatedAt DESC);

-- 2b. Paste the Statement column from STEP 1 below this line, then run (select from
--     here to the end of your paste, or run the whole STEP 2). The Messages tab lists
--     anything skipped.




-- ============================================================================
-- STEP 3. Run on BLACK-SKY's database: what is there now.
-- ============================================================================
-- Owner "(office-wide)" means everyone in that office sees it. SubscriptionId empty
-- with an owner means only that person sees it (the admin's own dashboards).

SELECT d.Name AS Dashboard,
       ISNULL(u.Username, '(office-wide)') AS Owner,
       d.SubscriptionId,
       d.UpdatedAt
  FROM dbo.DashboardConfigs d
  LEFT JOIN dbo.Users u ON u.Id = d.OwnerUserId
 ORDER BY d.UpdatedAt DESC;
