-- Library: folders, meetings and their files, notes and recordings.
--
-- The files themselves are kept in Azure Blob Storage (container "library"); these tables keep
-- what each file is, where it is filed, and who can see it.
--   dbo.LibraryFolders  folders (and folders inside folders); Restricted = only people allowed to see restricted items,
--                       Locked = only people who manage the Library can add or change things inside
--   dbo.Meetings        a meeting: when, who attended, agenda, notes, decisions, action items;
--                       EventId links it to its calendar event (part 2, at the end)
--   dbo.LibraryItems    a file, a note or a recording, in a folder or attached to a meeting
-- Everything deleted goes to the trash first (IsDeleted), and can be put back.
--
-- Only adds things. Safe to run more than once. Run on black-sky's database (ReformDental_BlackSky).

SET NOCOUNT ON;

IF OBJECT_ID('dbo.LibraryFolders', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.LibraryFolders (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_LibraryFolders PRIMARY KEY,
        SubscriptionId  INT            NULL,
        ParentId        INT            NULL,
        Name            NVARCHAR(200)  NOT NULL,
        Restricted      BIT            NOT NULL CONSTRAINT DF_LibraryFolders_Restricted DEFAULT 0,
        Locked          BIT            NOT NULL CONSTRAINT DF_LibraryFolders_Locked DEFAULT 0,   -- only managers add or change things inside
        CreatedBy       INT            NULL,
        CreatedDate     DATETIME2      NOT NULL CONSTRAINT DF_LibraryFolders_Created DEFAULT SYSUTCDATETIME(),
        ModifiedDate    DATETIME2      NOT NULL CONSTRAINT DF_LibraryFolders_Modified DEFAULT SYSUTCDATETIME(),
        ModifiedBy      INT            NULL,
        IsDeleted       BIT            NOT NULL CONSTRAINT DF_LibraryFolders_Deleted DEFAULT 0,
        DeletedAt       DATETIME2      NULL,
        DeletedBy       INT            NULL,
        CONSTRAINT FK_LibraryFolders_Parent FOREIGN KEY (ParentId) REFERENCES dbo.LibraryFolders(Id)
    );
    CREATE INDEX IX_LibraryFolders_Office ON dbo.LibraryFolders (SubscriptionId, ParentId, IsDeleted);
    PRINT 'Created dbo.LibraryFolders';
END
ELSE PRINT 'OK: dbo.LibraryFolders already exists';
GO

IF OBJECT_ID('dbo.Meetings', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meetings (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Meetings PRIMARY KEY,
        SubscriptionId  INT            NULL,
        Title           NVARCHAR(200)  NOT NULL,
        StartsAt        DATETIME2      NULL,       -- office local time as entered
        Location        NVARCHAR(200)  NULL,
        Attendees       NVARCHAR(MAX)  NULL,       -- JSON: [{ "id": 12, "name": "Dana" }, { "name": "Lab rep" }]
        Agenda          NVARCHAR(MAX)  NULL,
        Notes           NVARCHAR(MAX)  NULL,
        Decisions       NVARCHAR(MAX)  NULL,
        ActionItems     NVARCHAR(MAX)  NULL,       -- JSON: [{ "id", "text", "who", "due", "done" }]
        Restricted      BIT            NOT NULL CONSTRAINT DF_Meetings_Restricted DEFAULT 0,
        CreatedBy       INT            NULL,
        CreatedDate     DATETIME2      NOT NULL CONSTRAINT DF_Meetings_Created DEFAULT SYSUTCDATETIME(),
        ModifiedDate    DATETIME2      NOT NULL CONSTRAINT DF_Meetings_Modified DEFAULT SYSUTCDATETIME(),
        ModifiedBy      INT            NULL,
        IsDeleted       BIT            NOT NULL CONSTRAINT DF_Meetings_Deleted DEFAULT 0,
        DeletedAt       DATETIME2      NULL,
        DeletedBy       INT            NULL
    );
    CREATE INDEX IX_Meetings_Office ON dbo.Meetings (SubscriptionId, IsDeleted, StartsAt);
    PRINT 'Created dbo.Meetings';
END
ELSE PRINT 'OK: dbo.Meetings already exists';
GO

IF OBJECT_ID('dbo.LibraryItems', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.LibraryItems (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_LibraryItems PRIMARY KEY,
        SubscriptionId  INT            NULL,
        FolderId        INT            NULL,
        MeetingId       INT            NULL,
        Kind            NVARCHAR(20)   NOT NULL,   -- file | note | recording
        Title           NVARCHAR(300)  NOT NULL,
        Body            NVARCHAR(MAX)  NULL,       -- the text of a note
        FileName        NVARCHAR(300)  NULL,
        ContentType     NVARCHAR(150)  NULL,
        SizeBytes       BIGINT         NULL,
        BlobName        NVARCHAR(400)  NULL,       -- where the file is in the "library" container
        Status          NVARCHAR(20)   NOT NULL CONSTRAINT DF_LibraryItems_Status DEFAULT N'ready',  -- uploading | ready
        DurationSec     INT            NULL,       -- recordings
        TextStatus      NVARCHAR(20)   NULL,       -- for the AI search (next part)
        CreatedBy       INT            NULL,
        CreatedDate     DATETIME2      NOT NULL CONSTRAINT DF_LibraryItems_Created DEFAULT SYSUTCDATETIME(),
        ModifiedDate    DATETIME2      NOT NULL CONSTRAINT DF_LibraryItems_Modified DEFAULT SYSUTCDATETIME(),
        ModifiedBy      INT            NULL,
        IsDeleted       BIT            NOT NULL CONSTRAINT DF_LibraryItems_Deleted DEFAULT 0,
        DeletedAt       DATETIME2      NULL,
        DeletedBy       INT            NULL,
        CONSTRAINT FK_LibraryItems_Folder FOREIGN KEY (FolderId) REFERENCES dbo.LibraryFolders(Id),
        CONSTRAINT FK_LibraryItems_Meeting FOREIGN KEY (MeetingId) REFERENCES dbo.Meetings(Id),
        CONSTRAINT CK_LibraryItems_Kind CHECK (Kind IN (N'file', N'note', N'recording'))
    );
    CREATE INDEX IX_LibraryItems_Folder ON dbo.LibraryItems (SubscriptionId, FolderId, IsDeleted);
    CREATE INDEX IX_LibraryItems_Meeting ON dbo.LibraryItems (MeetingId, IsDeleted);
    CREATE UNIQUE INDEX UX_LibraryItems_Blob ON dbo.LibraryItems (BlobName) WHERE BlobName IS NOT NULL;
    PRINT 'Created dbo.LibraryItems';
END
ELSE PRINT 'OK: dbo.LibraryItems already exists';
GO

-- Check
SELECT
    (SELECT COUNT(*) FROM dbo.LibraryFolders) AS Folders,
    (SELECT COUNT(*) FROM dbo.Meetings) AS Meetings,
    (SELECT COUNT(*) FROM dbo.LibraryItems) AS Items;

-- ---------------------------------------------------------------------------
-- Part 2 (added later): link Library meetings to calendar events.
-- The calendar says when and where; the Library keeps the notes. Safe to run again.
-- ---------------------------------------------------------------------------
IF COL_LENGTH('dbo.Meetings', 'EventId') IS NULL
BEGIN
    ALTER TABLE dbo.Meetings ADD EventId INT NULL;
    PRINT 'Added dbo.Meetings.EventId';
END
ELSE PRINT 'OK: dbo.Meetings.EventId already exists';
GO

-- One set of notes per calendar event in each office (meetings in the trash don't count).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_Meetings_Event' AND object_id = OBJECT_ID('dbo.Meetings'))
BEGIN
    CREATE UNIQUE INDEX UX_Meetings_Event ON dbo.Meetings (SubscriptionId, EventId) WHERE EventId IS NOT NULL AND IsDeleted = 0;
    PRINT 'Created UX_Meetings_Event';
END
ELSE PRINT 'OK: UX_Meetings_Event already exists';
GO

-- Check: how many meetings are linked to the calendar
SELECT COUNT(*) AS Meetings, SUM(CASE WHEN EventId IS NOT NULL THEN 1 ELSE 0 END) AS OnTheCalendar FROM dbo.Meetings;
