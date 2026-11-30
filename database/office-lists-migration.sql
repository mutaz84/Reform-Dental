-- ============================================================================
-- Office lists: give every new office its own empty lists
-- ============================================================================
-- Run this once on the black-sky database (safe to run again; it skips what's done).
--
-- What it does:
--   1. Adds a SubscriptionId column (empty for now) to Categories, VendorTypes,
--      ComplianceTypes, Roles and Users, so each office's rows can be told apart.
--   2. If ComplianceTypes only allows each name once across the whole database,
--      changes that to "once per office", so a new office can add a name the house
--      already uses.
--
-- What it does NOT do:
--   - It doesn't change or move any existing rows. The house office keeps everything it
--     has today (rows with an empty SubscriptionId stay with the house).
--   - New offices start with every list empty and add their own.
--
-- The check queries at the bottom show the result.
-- ============================================================================

SET NOCOUNT ON;

-- ---------------------------------------------------------------------------
-- 1) SubscriptionId column + index on each list table
-- ---------------------------------------------------------------------------
DECLARE @tables TABLE (Name SYSNAME);
INSERT INTO @tables (Name) VALUES (N'Categories'), (N'VendorTypes'), (N'ComplianceTypes'), (N'Roles'), (N'Users');

DECLARE @t SYSNAME, @sqlText NVARCHAR(MAX);
DECLARE table_cursor CURSOR LOCAL FAST_FORWARD FOR SELECT Name FROM @tables;
OPEN table_cursor;
FETCH NEXT FROM table_cursor INTO @t;
WHILE @@FETCH_STATUS = 0
BEGIN
    IF OBJECT_ID(N'dbo.' + @t, N'U') IS NULL
        PRINT 'Skipped ' + @t + ' (table not found)';
    ELSE
    BEGIN
        IF COL_LENGTH(N'dbo.' + @t, N'SubscriptionId') IS NULL
        BEGIN
            SET @sqlText = N'ALTER TABLE dbo.' + QUOTENAME(@t) + N' ADD SubscriptionId INT NULL;';
            EXEC sp_executesql @sqlText;
            PRINT 'Added SubscriptionId to ' + @t;
        END
        ELSE
            PRINT @t + ' already has SubscriptionId';

        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.' + @t) AND name = N'IX_' + @t + N'_SubscriptionId')
        BEGIN
            SET @sqlText = N'CREATE INDEX ' + QUOTENAME(N'IX_' + @t + N'_SubscriptionId') + N' ON dbo.' + QUOTENAME(@t) + N' (SubscriptionId);';
            EXEC sp_executesql @sqlText;
            PRINT 'Added index IX_' + @t + '_SubscriptionId';
        END
    END
    FETCH NEXT FROM table_cursor INTO @t;
END
CLOSE table_cursor;
DEALLOCATE table_cursor;

-- ---------------------------------------------------------------------------
-- 2) ComplianceTypes: "name must be unique" becomes "unique within each office"
-- ---------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.ComplianceTypes', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ComplianceTypes', N'SubscriptionId') IS NOT NULL
BEGIN
    DECLARE @indexName SYSNAME, @isConstraint BIT, @droppedAny BIT = 0;
    DECLARE unique_cursor CURSOR LOCAL FAST_FORWARD FOR
        SELECT i.name, i.is_unique_constraint
          FROM sys.indexes i
         WHERE i.object_id = OBJECT_ID(N'dbo.ComplianceTypes')
           AND i.is_unique = 1
           AND i.is_primary_key = 0
           -- exactly one key column, and it is Name
           AND (SELECT COUNT(*) FROM sys.index_columns ic
                 WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0) = 1
           AND EXISTS (SELECT 1 FROM sys.index_columns ic
                         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                        WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id
                          AND ic.is_included_column = 0 AND c.name = N'Name');
    OPEN unique_cursor;
    FETCH NEXT FROM unique_cursor INTO @indexName, @isConstraint;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        IF @isConstraint = 1
            SET @sqlText = N'ALTER TABLE dbo.ComplianceTypes DROP CONSTRAINT ' + QUOTENAME(@indexName) + N';';
        ELSE
            SET @sqlText = N'DROP INDEX ' + QUOTENAME(@indexName) + N' ON dbo.ComplianceTypes;';
        EXEC sp_executesql @sqlText;
        PRINT 'Removed whole-database unique rule ' + @indexName + ' on ComplianceTypes.Name';
        SET @droppedAny = 1;
        FETCH NEXT FROM unique_cursor INTO @indexName, @isConstraint;
    END
    CLOSE unique_cursor;
    DEALLOCATE unique_cursor;

    IF @droppedAny = 1
       AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.ComplianceTypes') AND name = N'UX_ComplianceTypes_Office_Name')
    BEGIN
        EXEC sp_executesql N'CREATE UNIQUE INDEX UX_ComplianceTypes_Office_Name ON dbo.ComplianceTypes (SubscriptionId, Name);';
        PRINT 'Added unique rule per office: UX_ComplianceTypes_Office_Name';
    END
END

PRINT 'Done.';

-- ============================================================================
-- CHECKS (read-only)
-- ============================================================================

-- A) Every list table should say HasColumn = 1.
SELECT t.Name AS TableName,
       CASE WHEN OBJECT_ID(N'dbo.' + t.Name, N'U') IS NULL THEN 'table not found'
            WHEN COL_LENGTH(N'dbo.' + t.Name, N'SubscriptionId') IS NULL THEN '0'
            ELSE '1' END AS HasColumn
  FROM (VALUES (N'Categories'), (N'VendorTypes'), (N'ComplianceTypes'), (N'Roles'), (N'Users')) AS t(Name);

-- B) Which office owns the list rows. Empty (NULL) and the house id belong to the house.
--    A brand-new office has no rows here until it adds its own.
DECLARE @checkSql NVARCHAR(MAX) = N'';
SELECT @checkSql = @checkSql
       + CASE WHEN @checkSql = N'' THEN N'' ELSE N' UNION ALL ' END
       + N'SELECT N''' + t.Name + N''' AS ListName, SubscriptionId, COUNT(*) AS [RowCount] FROM dbo.'
       + QUOTENAME(t.Name) + N' GROUP BY SubscriptionId'
  FROM (VALUES (N'Categories'), (N'VendorTypes'), (N'ComplianceTypes'), (N'Roles')) AS t(Name)
 WHERE OBJECT_ID(N'dbo.' + t.Name, N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.' + t.Name, N'SubscriptionId') IS NOT NULL;
IF @checkSql <> N''
BEGIN
    SET @checkSql = @checkSql + N' ORDER BY ListName, SubscriptionId;';
    EXEC sp_executesql @checkSql;
END

-- C) Active people who aren't linked to any office (no SubscriptionId and no clinic covered
--    by a subscription). They would see empty lists. Expect no rows.
IF COL_LENGTH(N'dbo.Users', N'SubscriptionId') IS NOT NULL
   AND OBJECT_ID(N'dbo.UserClinics', N'U') IS NOT NULL
   AND OBJECT_ID(N'dbo.SubscriptionClinics', N'U') IS NOT NULL
    EXEC sp_executesql N'
    SELECT u.Id, u.Username, u.FirstName, u.LastName
      FROM dbo.Users u
     WHERE ISNULL(u.IsActive, 1) = 1
       AND LOWER(u.Username) <> ''admin''
       AND u.SubscriptionId IS NULL
       AND NOT EXISTS (SELECT 1
                         FROM dbo.UserClinics uc
                         JOIN dbo.SubscriptionClinics sc ON sc.ClinicId = uc.ClinicId
                        WHERE uc.UserId = u.Id);';
