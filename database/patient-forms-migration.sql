-- Patient Forms: form designs made in the Patient Forms page, and forms sent to patients
-- (a private one-time link per patient, plus the answers the patient sends back).
-- Each office sees only its own rows (SubscriptionId), like the other lists.
-- Only new tables are added; nothing that exists is changed.
-- Safe to run more than once. Run on black-sky's database (ReformDental_BlackSky).

IF OBJECT_ID('dbo.PatientForms', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.PatientForms (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_PatientForms PRIMARY KEY,
        SubscriptionId  INT           NULL,
        FormKey         NVARCHAR(80)  NOT NULL,
        Name            NVARCHAR(200) NOT NULL,
        Design          NVARCHAR(MAX) NOT NULL,           -- the form as JSON (pages, items, fonts, colors)
        IsDeleted       BIT           NOT NULL CONSTRAINT DF_PatientForms_IsDeleted DEFAULT 0,
        CreatedDate     DATETIME2     NOT NULL CONSTRAINT DF_PatientForms_CreatedDate DEFAULT SYSUTCDATETIME(),
        ModifiedDate    DATETIME2     NOT NULL CONSTRAINT DF_PatientForms_ModifiedDate DEFAULT SYSUTCDATETIME(),
        CreatedBy       INT           NULL,
        ModifiedBy      INT           NULL
    );
    PRINT 'Created dbo.PatientForms';
END
ELSE PRINT 'OK: dbo.PatientForms already exists';
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_PatientForms_Office_Key' AND object_id = OBJECT_ID('dbo.PatientForms'))
BEGIN
    -- One row per form per office.
    CREATE UNIQUE INDEX UX_PatientForms_Office_Key ON dbo.PatientForms (SubscriptionId, FormKey);
    PRINT 'Created UX_PatientForms_Office_Key';
END
GO

IF OBJECT_ID('dbo.PatientFormRequests', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.PatientFormRequests (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_PatientFormRequests PRIMARY KEY,
        SubscriptionId  INT           NULL,
        RequestKey      NVARCHAR(40)  NOT NULL,
        FormKey         NVARCHAR(80)  NOT NULL,
        FormName        NVARCHAR(200) NOT NULL,
        Design          NVARCHAR(MAX) NOT NULL,           -- a copy of the form as it was sent
        PatientName     NVARCHAR(200) NOT NULL,
        Note            NVARCHAR(500) NULL,
        TokenHash       CHAR(64)      NOT NULL,           -- SHA-256 of the link's secret; the link itself is never stored
        Status          NVARCHAR(20)  NOT NULL CONSTRAINT DF_PatientFormRequests_Status DEFAULT 'sent',  -- sent, opened, submitted, cancelled
        ExpiresAt       DATETIME2     NOT NULL,
        OpenedAt        DATETIME2     NULL,
        SubmittedAt     DATETIME2     NULL,
        Answers         NVARCHAR(MAX) NULL,               -- the patient's answers as JSON
        ReviewedAt      DATETIME2     NULL,
        ReviewedBy      INT           NULL,
        CreatedBy       INT           NULL,
        CreatedDate     DATETIME2     NOT NULL CONSTRAINT DF_PatientFormRequests_CreatedDate DEFAULT SYSUTCDATETIME(),
        ModifiedDate    DATETIME2     NOT NULL CONSTRAINT DF_PatientFormRequests_ModifiedDate DEFAULT SYSUTCDATETIME()
    );
    PRINT 'Created dbo.PatientFormRequests';
END
ELSE PRINT 'OK: dbo.PatientFormRequests already exists';
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_PatientFormRequests_Key' AND object_id = OBJECT_ID('dbo.PatientFormRequests'))
BEGIN
    CREATE UNIQUE INDEX UX_PatientFormRequests_Key ON dbo.PatientFormRequests (RequestKey);
    PRINT 'Created UX_PatientFormRequests_Key';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_PatientFormRequests_TokenHash' AND object_id = OBJECT_ID('dbo.PatientFormRequests'))
BEGIN
    -- The patient's page finds its form by this.
    CREATE UNIQUE INDEX UX_PatientFormRequests_TokenHash ON dbo.PatientFormRequests (TokenHash);
    PRINT 'Created UX_PatientFormRequests_TokenHash';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_PatientFormRequests_Office' AND object_id = OBJECT_ID('dbo.PatientFormRequests'))
BEGIN
    -- The "Sent to patients" list.
    CREATE INDEX IX_PatientFormRequests_Office ON dbo.PatientFormRequests (SubscriptionId, CreatedDate DESC)
        INCLUDE (RequestKey, FormName, PatientName, Status, ExpiresAt, OpenedAt, SubmittedAt, ReviewedAt);
    PRINT 'Created IX_PatientFormRequests_Office';
END
GO

-- Check: both tables should be listed with 0 rows the first time.
SELECT 'PatientForms' AS TableName, COUNT(*) AS Rows FROM dbo.PatientForms
UNION ALL
SELECT 'PatientFormRequests', COUNT(*) FROM dbo.PatientFormRequests;
