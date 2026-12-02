-- Separate logins from employees.
--
-- 1) Two switches on dbo.Users:
--      CanSignIn  1 = this person has a working login; 0 = on the team but can't sign in
--      OnStaff    1 = shows on the Team page, schedules and attendance; 0 = a login only
--                 (an owner who doesn't work shifts, an accountant, IT)
--    Everyone starts as 1 (can sign in, on staff), which is how things work today.
-- 2) A new table, dbo.EmployeePrivateInfo, for each person's private details: SSN (last 4
--    digits only), date of birth, gender, home address, personal email and phone, emergency
--    contact, pay rate, review and separation dates, and documents.
-- 3) Copies those details from dbo.Users into the new table. SSNs keep only the last 4 digits.
--
-- The old columns in dbo.Users are not changed. Once the Team page shows everyone's details,
-- run employee-hr-cleanup.sql to blank them (that step removes the full SSNs).
--
-- Run this AFTER the app update is live. Safe to run more than once: people who already
-- have a row in the new table are skipped.
-- Run on black-sky's database (ReformDental_BlackSky).

SET NOCOUNT ON;

IF OBJECT_ID('dbo.Users', 'U') IS NULL
    THROW 50000, 'dbo.Users table not found. Are you connected to the right database?', 1;
GO

IF COL_LENGTH('dbo.Users', 'CanSignIn') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD CanSignIn BIT NOT NULL CONSTRAINT DF_Users_CanSignIn DEFAULT 1;
    PRINT 'Added dbo.Users.CanSignIn (everyone can sign in, as before)';
END
ELSE PRINT 'OK: dbo.Users.CanSignIn already exists';
GO

IF COL_LENGTH('dbo.Users', 'OnStaff') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD OnStaff BIT NOT NULL CONSTRAINT DF_Users_OnStaff DEFAULT 1;
    PRINT 'Added dbo.Users.OnStaff (everyone is on staff, as before)';
END
ELSE PRINT 'OK: dbo.Users.OnStaff already exists';
GO

IF OBJECT_ID('dbo.EmployeePrivateInfo', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.EmployeePrivateInfo (
        UserId                       INT            NOT NULL CONSTRAINT PK_EmployeePrivateInfo PRIMARY KEY,
        SSNLast4                     CHAR(4)        NULL,
        DateOfBirth                  DATE           NULL,
        Gender                       NVARCHAR(50)   NULL,
        Address                      NVARCHAR(500)  NULL,
        City                         NVARCHAR(200)  NULL,
        State                        NVARCHAR(100)  NULL,
        ZipCode                      NVARCHAR(50)   NULL,
        HomePhone                    NVARCHAR(100)  NULL,
        PersonalEmail                NVARCHAR(500)  NULL,
        EmergencyContactName         NVARCHAR(500)  NULL,
        EmergencyContactRelationship NVARCHAR(200)  NULL,
        EmergencyContactPhone        NVARCHAR(100)  NULL,
        EmergencyContactEmail        NVARCHAR(500)  NULL,
        HourlyRate                   DECIMAL(10,2)  NULL,
        Salary                       DECIMAL(12,2)  NULL,
        NextReviewDate               DATE           NULL,
        SeparationDate               DATE           NULL,
        SeparationReason             NVARCHAR(MAX)  NULL,
        Documents                    NVARCHAR(MAX)  NULL,
        CreatedDate                  DATETIME2      NOT NULL CONSTRAINT DF_EmployeePrivateInfo_CreatedDate DEFAULT SYSUTCDATETIME(),
        ModifiedDate                 DATETIME2      NOT NULL CONSTRAINT DF_EmployeePrivateInfo_ModifiedDate DEFAULT SYSUTCDATETIME(),
        ModifiedBy                   INT            NULL,
        CONSTRAINT FK_EmployeePrivateInfo_Users FOREIGN KEY (UserId) REFERENCES dbo.Users(Id) ON DELETE CASCADE,
        CONSTRAINT CK_EmployeePrivateInfo_SSNLast4 CHECK (SSNLast4 IS NULL OR SSNLast4 LIKE '[0-9][0-9][0-9][0-9]')
    );
    PRINT 'Created dbo.EmployeePrivateInfo';
END
ELSE PRINT 'OK: dbo.EmployeePrivateInfo already exists';
GO

-- Copy everyone who doesn't have a row yet, in one go (all or nothing).
SET XACT_ABORT ON;
BEGIN TRANSACTION;

;WITH src AS (
    SELECT
        u.Id,
        -- SSN: digits only, last 4. Anything that isn't at least 4 digits is left empty.
        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LTRIM(RTRIM(ISNULL(u.SSN, ''))), '-', ''), ' ', ''), '.', ''), '/', ''), '(', ''), ')', '') AS SsnDigits,
        u.DateOfBirth, u.Gender, u.Address, u.City, u.State, u.ZipCode, u.HomePhone, u.PersonalEmail,
        u.EmergencyContactName, u.EmergencyContactRelationship, u.EmergencyContactPhone, u.EmergencyContactEmail,
        u.HourlyRate, u.Salary, u.NextReviewDate, u.SeparationDate, u.SeparationReason, u.Documents
    FROM dbo.Users u
    WHERE NOT EXISTS (SELECT 1 FROM dbo.EmployeePrivateInfo p WHERE p.UserId = u.Id)
)
INSERT INTO dbo.EmployeePrivateInfo (
    UserId, SSNLast4, DateOfBirth, Gender, Address, City, State, ZipCode, HomePhone, PersonalEmail,
    EmergencyContactName, EmergencyContactRelationship, EmergencyContactPhone, EmergencyContactEmail,
    HourlyRate, Salary, NextReviewDate, SeparationDate, SeparationReason, Documents
)
SELECT
    Id,
    CASE WHEN LEN(SsnDigits) >= 4 AND SsnDigits NOT LIKE '%[^0-9]%' THEN RIGHT(SsnDigits, 4) END,
    TRY_CONVERT(date, DateOfBirth),
    NULLIF(LTRIM(RTRIM(Gender)), ''),
    NULLIF(LTRIM(RTRIM(Address)), ''),
    NULLIF(LTRIM(RTRIM(City)), ''),
    NULLIF(LTRIM(RTRIM(State)), ''),
    NULLIF(LTRIM(RTRIM(ZipCode)), ''),
    NULLIF(LTRIM(RTRIM(HomePhone)), ''),
    NULLIF(LTRIM(RTRIM(PersonalEmail)), ''),
    NULLIF(LTRIM(RTRIM(EmergencyContactName)), ''),
    NULLIF(LTRIM(RTRIM(EmergencyContactRelationship)), ''),
    NULLIF(LTRIM(RTRIM(EmergencyContactPhone)), ''),
    NULLIF(LTRIM(RTRIM(EmergencyContactEmail)), ''),
    HourlyRate,
    Salary,
    TRY_CONVERT(date, NextReviewDate),
    TRY_CONVERT(date, SeparationDate),
    NULLIF(LTRIM(RTRIM(SeparationReason)), ''),
    NULLIF(LTRIM(RTRIM(Documents)), '')
FROM src;

PRINT CONCAT('Copied ', @@ROWCOUNT, ' people into dbo.EmployeePrivateInfo');

COMMIT TRANSACTION;
GO

-- Check: everyone should have a row, and nobody should be missing from the new table.
SELECT
    (SELECT COUNT(*) FROM dbo.Users) AS People,
    (SELECT COUNT(*) FROM dbo.EmployeePrivateInfo) AS PrivateRows,
    (SELECT COUNT(*) FROM dbo.Users u WHERE NOT EXISTS (SELECT 1 FROM dbo.EmployeePrivateInfo p WHERE p.UserId = u.Id)) AS MissingRows,
    (SELECT COUNT(*) FROM dbo.Users WHERE NULLIF(LTRIM(RTRIM(ISNULL(SSN, ''))), '') IS NOT NULL) AS SSNsInUsers,
    (SELECT COUNT(*) FROM dbo.EmployeePrivateInfo WHERE SSNLast4 IS NOT NULL) AS Last4Copied;
