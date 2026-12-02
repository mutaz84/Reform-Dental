-- Step 2 of separating logins from employees: blank the old private columns in dbo.Users.
--
-- Run this ONLY after employee-hr-migration.sql has run and you've opened a few people on the
-- Team page and checked their details (date of birth, address, emergency contact, SSN last 4,
-- pay) are all still there. From then on those details live only in dbo.EmployeePrivateInfo.
--
-- This removes the full SSNs from dbo.Users. It can't be undone except by restoring a backup,
-- so the script first checks that everyone has a row in the new table and stops if not.
-- Safe to run more than once.
-- Run on black-sky's database (ReformDental_BlackSky).

SET NOCOUNT ON;
SET XACT_ABORT ON;

IF OBJECT_ID('dbo.EmployeePrivateInfo', 'U') IS NULL
    THROW 50000, 'dbo.EmployeePrivateInfo not found. Run employee-hr-migration.sql first.', 1;

IF EXISTS (SELECT 1 FROM dbo.Users u WHERE NOT EXISTS (SELECT 1 FROM dbo.EmployeePrivateInfo p WHERE p.UserId = u.Id))
    THROW 50001, 'Some people have no row in dbo.EmployeePrivateInfo yet. Run employee-hr-migration.sql again, then this script.', 1;

BEGIN TRANSACTION;

UPDATE dbo.Users
SET SSN = NULL,
    DateOfBirth = NULL,
    Gender = NULL,
    Address = NULL,
    City = NULL,
    State = NULL,
    ZipCode = NULL,
    HomePhone = NULL,
    PersonalEmail = NULL,
    EmergencyContactName = NULL,
    EmergencyContactRelationship = NULL,
    EmergencyContactPhone = NULL,
    EmergencyContactEmail = NULL,
    HourlyRate = NULL,
    Salary = NULL,
    NextReviewDate = NULL,
    SeparationDate = NULL,
    SeparationReason = NULL,
    Documents = NULL
WHERE SSN IS NOT NULL OR DateOfBirth IS NOT NULL OR Gender IS NOT NULL OR Address IS NOT NULL OR City IS NOT NULL
   OR State IS NOT NULL OR ZipCode IS NOT NULL OR HomePhone IS NOT NULL OR PersonalEmail IS NOT NULL
   OR EmergencyContactName IS NOT NULL OR EmergencyContactRelationship IS NOT NULL OR EmergencyContactPhone IS NOT NULL
   OR EmergencyContactEmail IS NOT NULL OR HourlyRate IS NOT NULL OR Salary IS NOT NULL OR NextReviewDate IS NOT NULL
   OR SeparationDate IS NOT NULL OR SeparationReason IS NOT NULL OR Documents IS NOT NULL;

PRINT CONCAT('Cleared private details from ', @@ROWCOUNT, ' rows in dbo.Users');

COMMIT TRANSACTION;

-- Check: should be 0.
SELECT COUNT(*) AS FullSSNsLeftInUsers FROM dbo.Users WHERE SSN IS NOT NULL;
