"""Janosik Desktop migration and restore contract. Run on a disposable DB only."""

import pathlib
import sqlite3
import sys
import tempfile

base = pathlib.Path(__file__).resolve().parents[2] / "src-tauri"
migrations = (
    [pathlib.Path(sys.argv[1])]
    if len(sys.argv) > 1
    else sorted((base / "migrations").glob("*.sql"))
)
reset = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else base / "restore_access.sql"
db = sqlite3.connect(":memory:", isolation_level=None)
run = db.execute
run("PRAGMA foreign_keys=ON")
for migration in migrations:
    db.executescript("BEGIN IMMEDIATE;\n" + migration.read_text("utf-8-sig") + "\nCOMMIT;")


def require(test, label):
    if not test:
        raise AssertionError(label)


def expect_failure(q):
    run("SAVEPOINT test")
    try:
        run(q)
    except sqlite3.IntegrityError:
        pass
    else:
        raise AssertionError(q)
    finally:
        run("ROLLBACK TO test")
        run("RELEASE test")


run("INSERT INTO User(id,email) VALUES('u','owner@janosik.invalid')")
run("INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'u')")
run("INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1)")
run(
    "INSERT INTO BoardCardKeyNamespace(id,prefix,boardId,backfillCompletedAt,updatedAt) VALUES('n','JAN','b',1,1)"
)
run(
    "INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('c','b','To do',0,1)"
)
run(
    "INSERT INTO Card(id,columnId,title,description,acceptanceCriteria,definitionOfDone,position,updatedAt) VALUES('k','c','Task','test','[]','[]',0,1)"
)
run("BEGIN IMMEDIATE")
seq = run(
    "UPDATE DesktopProfile SET commandSeq=commandSeq+1 WHERE id=1 RETURNING commandSeq"
).fetchone()[0]
run(
    "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt) VALUES('q','b','u',?,'TEST','{}','{}','[]',100)",
    (seq,),
)
for tbl in ["CommandDetail", "CommandPreimage"]:
    run(
        "INSERT INTO "
        + tbl
        + "(commandId,boardId,data,createdAt) VALUES('q','b','{}',100)"
    )
run("COMMIT")
invalid = [
    "INSERT INTO User(id,email) VALUES('u2','u2@example.invalid')",
    "UPDATE Card SET acceptanceCriteria='[1]'",
    "UPDATE Card SET columnId='no'",
    "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches) VALUES('r','b','u',1,'TEST','{}','{}','[]')",
    "INSERT INTO Epic(id,boardId,title,updatedAt) VALUES('e','b','E',1)",
    "UPDATE BoardCardKeyNamespace SET lastNumber=-1",
    "INSERT INTO DataExport(id,userId,userEmail,filename,createdBy,requestedByUserId,expiresAt) VALUES('export','u','owner@janosik.invalid','file','user','unknown',2)",
    "UPDATE Command SET createdAt=101",
    "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches) VALUES('r','b','u',9007199254740992,'TEST','{}','{}','[]')",
    "UPDATE DesktopProfile SET commandSeq=9007199254740992",
    "UPDATE Command SET actorType='agent'",
    "INSERT INTO Epic(id,boardId,title,updatedAt,issueNumber) VALUES('e','b','E',1,0)",
]
for bad in invalid:
    expect_failure(bad)
run("UPDATE Command SET touches=json_array('card:k','card:k','column:c')")
require(
    run("SELECT touch FROM CommandCardTouch").fetchall() == [("card:k",)],
    "touch deduplication",
)
run("BEGIN IMMEDIATE")
run("UPDATE DesktopProfile SET commandSeq=commandSeq+1")
run("UPDATE Command SET touches=json_array('card:k2')")
run("ROLLBACK")
require(
    run("SELECT touch FROM CommandCardTouch").fetchall() == [("card:k",)],
    "touch rollback",
)
require(run("SELECT commandSeq FROM DesktopProfile").fetchone() == (1,), "seq rollback")
run(
    "INSERT INTO ApiToken(id,userId,name,tokenHash) VALUES('t','u','test','placeholder')"
)
run("INSERT INTO AgentSession(id,userId,apiTokenId,boardId) VALUES('s','u','t','b')")
run(
    "INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,kind,actionType,summary,plan,planHash,expiresAt,status) VALUES('a','b','u','t','test','test','test','{}','x',1,'approved')"
)
run("UPDATE Card SET claimedByTokenId='t',claimedBySessionId='s',leaseUntil=123")
with tempfile.TemporaryDirectory() as folder:
    backup = str(pathlib.Path(folder) / "copy.db")
    run("VACUUM INTO ?", (backup,))
    run("UPDATE ApiToken SET revokedAt=1")
    copy = sqlite3.connect(backup, isolation_level=None)
    try:
        copy.execute("PRAGMA foreign_keys=ON")
        require(
            copy.execute("SELECT revokedAt FROM ApiToken").fetchone() == (None,),
            "snapshot",
        )
        copy.executescript(
            "BEGIN IMMEDIATE;\n" + reset.read_text("utf-8-sig") + "\nCOMMIT;"
        )
        for q in [
            "SELECT 1 FROM ApiToken WHERE revokedAt IS NULL",
            "SELECT 1 FROM AgentSession WHERE endedAt IS NULL",
            "SELECT 1 FROM Card WHERE leaseUntil IS NOT NULL",
            "SELECT 1 FROM ApprovalRequest WHERE status!='cancelled'",
            "PRAGMA foreign_key_check",
        ]:
            require(not copy.execute(q).fetchall(), q)
        require(
            copy.execute("SELECT count(*) FROM Command").fetchone() == (1,),
            "history preserved",
        )
        require(
            copy.execute("PRAGMA integrity_check").fetchone() == ("ok",),
            "snapshot integrity",
        )
    finally:
        copy.close()
run("DELETE FROM Command")
for t in ("CommandKey", "CommandDetail", "CommandPreimage", "CommandCardTouch"):
    require(not run("SELECT 1 FROM " + t).fetchall(), t)
require(not run("PRAGMA foreign_key_check").fetchall(), "FK")
require(run("PRAGMA integrity_check").fetchone() == ("ok",), "integrity")
print(
    "OK",
    sqlite3.sqlite_version,
    len(invalid),
    "rejections + rollback, restore, purge, FK, integrity",
    dict(run("SELECT type,count(*) FROM sqlite_schema GROUP BY type")),
)
db.close()
