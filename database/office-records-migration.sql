-- Office records: things an office keeps that used to live only in one browser
-- (procedures, instrument service tickets, the assignment archive log, the task activity log).
-- One row per record; each office sees only its own rows (SubscriptionId), like the other lists.
-- Safe to run more than once. Run on black-sky's database (ReformDental_BlackSky).

IF OBJECT_ID('dbo.OfficeRecords', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.OfficeRecords (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OfficeRecords PRIMARY KEY,
        SubscriptionId  INT           NULL,
        Kind            NVARCHAR(50)  NOT NULL,
        RecordKey       NVARCHAR(120) NOT NULL,
        Data            NVARCHAR(MAX) NOT NULL,
        IsDeleted       BIT           NOT NULL CONSTRAINT DF_OfficeRecords_IsDeleted DEFAULT 0,
        CreatedDate     DATETIME2     NOT NULL CONSTRAINT DF_OfficeRecords_CreatedDate DEFAULT SYSUTCDATETIME(),
        ModifiedDate    DATETIME2     NOT NULL CONSTRAINT DF_OfficeRecords_ModifiedDate DEFAULT SYSUTCDATETIME(),
        ModifiedBy      INT           NULL
    );
    PRINT 'Created dbo.OfficeRecords';
END
ELSE PRINT 'OK: dbo.OfficeRecords already exists';
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_OfficeRecords_Office_Kind_Key' AND object_id = OBJECT_ID('dbo.OfficeRecords'))
BEGIN
    -- One row per record per office.
    CREATE UNIQUE INDEX UX_OfficeRecords_Office_Kind_Key ON dbo.OfficeRecords (SubscriptionId, Kind, RecordKey);
    PRINT 'Created UX_OfficeRecords_Office_Kind_Key';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_OfficeRecords_Kind' AND object_id = OBJECT_ID('dbo.OfficeRecords'))
BEGIN
    CREATE INDEX IX_OfficeRecords_Kind ON dbo.OfficeRecords (Kind, SubscriptionId, IsDeleted) INCLUDE (RecordKey, ModifiedDate);
    PRINT 'Created IX_OfficeRecords_Kind';
END
GO

-- Check: should list the table with 0 rows the first time.
SELECT COUNT(*) AS Rows, MIN(CreatedDate) AS FirstRecord FROM dbo.OfficeRecords;
