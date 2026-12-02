-- Employee onboarding: send a new hire a packet of forms by private link, keep the files they
-- upload, and record when someone approved the answers into their profile.
--
-- 1) dbo.PatientFormRequests (the table behind sent forms) gets:
--      Kind       'patient' (as before) or 'onboarding'
--      UserId     the team member an onboarding packet is for
--      AppliedAt / AppliedBy   when their answers were approved into the profile, and by whom
-- 2) A new table, dbo.FormFiles, for files sent with a form (photo ID, licenses, signed tax
--    forms): photos or PDFs, up to 5 MB each. A file is removed with its form.
--
-- Only adds things; nothing that exists is changed. Safe to run more than once.
-- Needs patient-forms-migration.sql (already run) and works best after employee-hr-migration.sql.
-- Run on black-sky's database (ReformDental_BlackSky).

SET NOCOUNT ON;

IF OBJECT_ID('dbo.PatientFormRequests', 'U') IS NULL
    THROW 50000, 'dbo.PatientFormRequests not found. Run database/patient-forms-migration.sql first.', 1;
GO

IF COL_LENGTH('dbo.PatientFormRequests', 'Kind') IS NULL
BEGIN
    ALTER TABLE dbo.PatientFormRequests ADD Kind NVARCHAR(20) NOT NULL CONSTRAINT DF_PatientFormRequests_Kind DEFAULT 'patient';
    PRINT 'Added dbo.PatientFormRequests.Kind';
END
ELSE PRINT 'OK: Kind already exists';
GO

IF COL_LENGTH('dbo.PatientFormRequests', 'UserId') IS NULL
BEGIN
    ALTER TABLE dbo.PatientFormRequests ADD UserId INT NULL;
    PRINT 'Added dbo.PatientFormRequests.UserId';
END
ELSE PRINT 'OK: UserId already exists';
GO

IF COL_LENGTH('dbo.PatientFormRequests', 'AppliedAt') IS NULL
BEGIN
    ALTER TABLE dbo.PatientFormRequests ADD AppliedAt DATETIME2 NULL, AppliedBy INT NULL;
    PRINT 'Added dbo.PatientFormRequests.AppliedAt and AppliedBy';
END
ELSE PRINT 'OK: AppliedAt already exists';
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_PatientFormRequests_Office_Kind' AND object_id = OBJECT_ID('dbo.PatientFormRequests'))
BEGIN
    -- The "Sent to patients" list and the Team page's onboarding list.
    CREATE INDEX IX_PatientFormRequests_Office_Kind ON dbo.PatientFormRequests (SubscriptionId, Kind, CreatedDate DESC)
        INCLUDE (RequestKey, FormName, PatientName, Status, ExpiresAt, OpenedAt, SubmittedAt, ReviewedAt, UserId, AppliedAt);
    PRINT 'Created IX_PatientFormRequests_Office_Kind';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_PatientFormRequests_User' AND object_id = OBJECT_ID('dbo.PatientFormRequests'))
BEGIN
    CREATE INDEX IX_PatientFormRequests_User ON dbo.PatientFormRequests (UserId) WHERE UserId IS NOT NULL;
    PRINT 'Created IX_PatientFormRequests_User';
END
GO

IF OBJECT_ID('dbo.FormFiles', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.FormFiles (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_FormFiles PRIMARY KEY,
        FileKey         NVARCHAR(40)   NOT NULL,
        SubscriptionId  INT            NULL,
        RequestId       INT            NOT NULL,
        FieldKey        NVARCHAR(80)   NOT NULL,
        FileName        NVARCHAR(200)  NOT NULL,
        ContentType     NVARCHAR(100)  NOT NULL,
        SizeBytes       INT            NOT NULL,
        Content         VARBINARY(MAX) NOT NULL,
        CreatedDate     DATETIME2      NOT NULL CONSTRAINT DF_FormFiles_CreatedDate DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UX_FormFiles_Key UNIQUE (FileKey),
        CONSTRAINT FK_FormFiles_Request FOREIGN KEY (RequestId) REFERENCES dbo.PatientFormRequests(Id) ON DELETE CASCADE,
        CONSTRAINT CK_FormFiles_Size CHECK (SizeBytes > 0 AND SizeBytes <= 5242880)
    );
    CREATE INDEX IX_FormFiles_Request ON dbo.FormFiles (RequestId) INCLUDE (FileKey, FieldKey, FileName, ContentType, SizeBytes);
    PRINT 'Created dbo.FormFiles';
END
ELSE PRINT 'OK: dbo.FormFiles already exists';
GO

-- Check: Kind should be listed, and FormFiles should exist with 0 rows the first time.
SELECT
    (SELECT COUNT(*) FROM dbo.PatientFormRequests WHERE Kind = 'patient') AS PatientForms,
    (SELECT COUNT(*) FROM dbo.PatientFormRequests WHERE Kind = 'onboarding') AS OnboardingPackets,
    (SELECT COUNT(*) FROM dbo.FormFiles) AS Files;
