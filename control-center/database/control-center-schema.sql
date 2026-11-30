-- ReformDental Control Center database
-- Run once on the Control Center's own database (not on an office database).
-- Safe to run again: it only creates what is missing.

IF OBJECT_ID('dbo.Plans', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.Plans (
        Id            INT IDENTITY(1,1) PRIMARY KEY,
        Name          NVARCHAR(100)  NOT NULL,
        Description   NVARCHAR(500)  NULL,
        MonthlyPrice  DECIMAL(10,2)  NOT NULL CONSTRAINT DF_Plans_Price DEFAULT (0),
        TrialDays     INT            NOT NULL CONSTRAINT DF_Plans_Trial DEFAULT (0),
        StripePriceId NVARCHAR(100)  NULL,      -- filled in step 3 (card payments)
        IsActive      BIT            NOT NULL CONSTRAINT DF_Plans_Active DEFAULT (1),
        SortOrder     INT            NOT NULL CONSTRAINT DF_Plans_Sort DEFAULT (0),
        CreatedAt     DATETIME2(0)   NOT NULL CONSTRAINT DF_Plans_Created DEFAULT (SYSUTCDATETIME()),
        UpdatedAt     DATETIME2(0)   NULL
    );
    CREATE UNIQUE INDEX UX_Plans_Name ON dbo.Plans (Name);
END
GO

IF OBJECT_ID('dbo.Offices', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.Offices (
        Id                   INT IDENTITY(1,1) PRIMARY KEY,
        Name                 NVARCHAR(150)  NOT NULL,
        Slug                 NVARCHAR(30)   NOT NULL,   -- short name; becomes the website and database name
        OwnerFirstName       NVARCHAR(80)   NOT NULL,
        OwnerLastName        NVARCHAR(80)   NOT NULL,
        OwnerEmail           NVARCHAR(254)  NOT NULL,
        OwnerPhone           NVARCHAR(40)   NULL,
        City                 NVARCHAR(80)   NULL,
        State                NVARCHAR(40)   NULL,
        PlanId               INT            NOT NULL CONSTRAINT FK_Offices_Plan REFERENCES dbo.Plans (Id),
        TrialDays            INT            NOT NULL CONSTRAINT DF_Offices_Trial DEFAULT (0),
        Status               NVARCHAR(20)   NOT NULL CONSTRAINT DF_Offices_Status DEFAULT ('draft'),
        Notes                NVARCHAR(2000) NULL,
        SiteUrl              NVARCHAR(300)  NULL,       -- filled when the website is created (step 2)
        SiteName             NVARCHAR(100)  NULL,
        DatabaseName         NVARCHAR(128)  NULL,
        StripeCustomerId     NVARCHAR(100)  NULL,       -- step 3
        StripeSubscriptionId NVARCHAR(100)  NULL,       -- step 3
        TrialEndsAt          DATETIME2(0)   NULL,
        CreatedAt            DATETIME2(0)   NOT NULL CONSTRAINT DF_Offices_Created DEFAULT (SYSUTCDATETIME()),
        CreatedBy            NVARCHAR(254)  NULL,
        UpdatedAt            DATETIME2(0)   NULL,
        CONSTRAINT CK_Offices_Status CHECK (Status IN ('draft', 'setting_up', 'setup_failed', 'trial', 'active', 'past_due', 'suspended', 'cancelled'))
    );
    CREATE UNIQUE INDEX UX_Offices_Slug ON dbo.Offices (Slug);
END
GO

IF OBJECT_ID('dbo.OfficeEvents', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.OfficeEvents (
        Id        INT IDENTITY(1,1) PRIMARY KEY,
        OfficeId  INT            NOT NULL CONSTRAINT FK_OfficeEvents_Office REFERENCES dbo.Offices (Id) ON DELETE CASCADE,
        At        DATETIME2(0)   NOT NULL CONSTRAINT DF_OfficeEvents_At DEFAULT (SYSUTCDATETIME()),
        Actor     NVARCHAR(254)  NULL,
        Type      NVARCHAR(40)   NOT NULL,
        Message   NVARCHAR(1000) NOT NULL
    );
    CREATE INDEX IX_OfficeEvents_Office ON dbo.OfficeEvents (OfficeId, At DESC);
END
GO

-- Check
SELECT 'Plans' AS TableName, COUNT(*) AS [RowCount] FROM dbo.Plans
UNION ALL SELECT 'Offices', COUNT(*) FROM dbo.Offices
UNION ALL SELECT 'OfficeEvents', COUNT(*) FROM dbo.OfficeEvents;
