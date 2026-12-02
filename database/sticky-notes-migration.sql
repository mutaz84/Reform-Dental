-- Sticky notes, rebuilt: private notes for each person plus one shared board for the office.
--
-- dbo.StickyNotes (each person's notes so far) keeps every note and gets:
--   SubscriptionId  the office the note belongs to
--   Scope           'personal' (only the person who wrote it) or 'office' (the shared board)
--   Title, Checklist (JSON list of items), IsPinned, SortOrder (the order on the wall)
--   DueDate, DueTime  for the reminder
--   AssignedTo      who an office note is for
--   DoneAt/DoneBy, DeletedAt, ModifiedBy
-- New table dbo.StickyNoteFiles: photos added to notes (up to 5 MB each), removed with their note.
--
-- Only adds things; existing notes stay as each person's own notes. Safe to run more than once.
-- Run on black-sky's database (ReformDental_BlackSky).

SET NOCOUNT ON;

IF OBJECT_ID('dbo.StickyNotes', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.StickyNotes (
        Id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        Content NVARCHAR(MAX) NOT NULL,
        Color NVARCHAR(20) NULL CONSTRAINT DF_StickyNotes_Color DEFAULT N'yellow',
        UserId INT NULL,
        PositionX INT NULL,
        PositionY INT NULL,
        IsDeleted BIT NOT NULL CONSTRAINT DF_StickyNotes_IsDeleted DEFAULT 0,
        CreatedDate DATETIME2 NOT NULL CONSTRAINT DF_StickyNotes_Created DEFAULT SYSUTCDATETIME(),
        ModifiedDate DATETIME2 NOT NULL CONSTRAINT DF_StickyNotes_Modified DEFAULT SYSUTCDATETIME()
    );
    PRINT 'Created dbo.StickyNotes';
END
GO

IF COL_LENGTH('dbo.StickyNotes', 'SubscriptionId') IS NULL
BEGIN
    ALTER TABLE dbo.StickyNotes ADD SubscriptionId INT NULL;
    PRINT 'Added SubscriptionId';
END
GO
IF COL_LENGTH('dbo.StickyNotes', 'Scope') IS NULL
BEGIN
    ALTER TABLE dbo.StickyNotes ADD Scope NVARCHAR(10) NOT NULL CONSTRAINT DF_StickyNotes_Scope DEFAULT N'personal';
    PRINT 'Added Scope';
END
GO
IF COL_LENGTH('dbo.StickyNotes', 'Title') IS NULL
BEGIN
    ALTER TABLE dbo.StickyNotes ADD Title NVARCHAR(200) NULL, Checklist NVARCHAR(MAX) NULL,
        IsPinned BIT NOT NULL CONSTRAINT DF_StickyNotes_Pinned DEFAULT 0, SortOrder INT NULL;
    PRINT 'Added Title, Checklist, IsPinned, SortOrder';
END
GO
IF COL_LENGTH('dbo.StickyNotes', 'DueDate') IS NULL
BEGIN
    ALTER TABLE dbo.StickyNotes ADD DueDate DATE NULL, DueTime TIME(0) NULL, AssignedTo INT NULL,
        DoneAt DATETIME2 NULL, DoneBy INT NULL, DeletedAt DATETIME2 NULL, ModifiedBy INT NULL;
    PRINT 'Added DueDate, DueTime, AssignedTo, DoneAt, DoneBy, DeletedAt, ModifiedBy';
END
GO

-- Existing notes belong to their writer's office.
UPDATE n SET n.SubscriptionId = u.SubscriptionId
  FROM dbo.StickyNotes n JOIN dbo.Users u ON u.Id = n.UserId
 WHERE n.SubscriptionId IS NULL AND u.SubscriptionId IS NOT NULL;
PRINT CONCAT('Linked ', @@ROWCOUNT, ' existing notes to their office');
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_StickyNotes_Owner' AND object_id = OBJECT_ID('dbo.StickyNotes'))
BEGIN
    CREATE INDEX IX_StickyNotes_Owner ON dbo.StickyNotes (UserId, Scope, IsDeleted) INCLUDE (DoneAt, IsPinned, SortOrder);
    PRINT 'Created IX_StickyNotes_Owner';
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_StickyNotes_Office' AND object_id = OBJECT_ID('dbo.StickyNotes'))
BEGIN
    CREATE INDEX IX_StickyNotes_Office ON dbo.StickyNotes (SubscriptionId, Scope, IsDeleted) INCLUDE (DoneAt, IsPinned, SortOrder, AssignedTo);
    PRINT 'Created IX_StickyNotes_Office';
END
GO

IF OBJECT_ID('dbo.StickyNoteFiles', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.StickyNoteFiles (
        Id              INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_StickyNoteFiles PRIMARY KEY,
        FileKey         NVARCHAR(40)   NOT NULL,
        NoteId          INT            NOT NULL,
        SubscriptionId  INT            NULL,
        FileName        NVARCHAR(200)  NOT NULL,
        ContentType     NVARCHAR(100)  NOT NULL,
        SizeBytes       INT            NOT NULL,
        Content         VARBINARY(MAX) NOT NULL,
        CreatedBy       INT            NULL,
        CreatedDate     DATETIME2      NOT NULL CONSTRAINT DF_StickyNoteFiles_Created DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UX_StickyNoteFiles_Key UNIQUE (FileKey),
        CONSTRAINT FK_StickyNoteFiles_Note FOREIGN KEY (NoteId) REFERENCES dbo.StickyNotes(Id) ON DELETE CASCADE,
        CONSTRAINT CK_StickyNoteFiles_Size CHECK (SizeBytes > 0 AND SizeBytes <= 5242880)
    );
    CREATE INDEX IX_StickyNoteFiles_Note ON dbo.StickyNoteFiles (NoteId) INCLUDE (FileKey, FileName, ContentType, SizeBytes);
    PRINT 'Created dbo.StickyNoteFiles';
END
ELSE PRINT 'OK: dbo.StickyNoteFiles already exists';
GO

-- Check: your existing notes are counted as personal; the office board starts empty.
SELECT
    (SELECT COUNT(*) FROM dbo.StickyNotes WHERE Scope = 'personal' AND ISNULL(IsDeleted, 0) = 0) AS PersonalNotes,
    (SELECT COUNT(*) FROM dbo.StickyNotes WHERE Scope = 'office' AND ISNULL(IsDeleted, 0) = 0) AS OfficeNotes,
    (SELECT COUNT(*) FROM dbo.StickyNoteFiles) AS Photos;
