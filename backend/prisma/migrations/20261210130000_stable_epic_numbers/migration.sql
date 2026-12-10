BEGIN;

ALTER TABLE "Board" ADD COLUMN "lastEpicNumber" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Epic" ADD COLUMN "issueNumber" BIGINT NOT NULL DEFAULT 0;

-- Freeze the numbers people can see today. The UI's legacy rule was
-- max(previous + 1, position + 1), with ties ordered by time and id.
WITH ordered AS (
  SELECT "id", "boardId", "position",
    row_number() OVER (
      PARTITION BY "boardId"
      ORDER BY "position", "createdAt", "id" COLLATE "C"
    ) AS ordinal
  FROM "Epic"
  WHERE "deletedAt" IS NULL
), numbered AS (
  SELECT "id", ordinal + GREATEST(
    0, MAX("position"::bigint + 1 - ordinal) OVER (
      PARTITION BY "boardId" ORDER BY ordinal ROWS UNBOUNDED PRECEDING
    )
  ) AS number
  FROM ordered
)
UPDATE "Epic" AS epic
SET "issueNumber" = numbered.number
FROM numbered
WHERE epic."id" = numbered."id";

-- A restorable historical epic gets a new number outside the visible range.
-- Old numbers derived from historic positions cannot act as aliases.
WITH live_max AS (
  SELECT "boardId", MAX("issueNumber") AS number
  FROM "Epic"
  WHERE "deletedAt" IS NULL
  GROUP BY "boardId"
), tombstones AS (
  SELECT epic."id", COALESCE(live_max.number, 0) + row_number() OVER (
    PARTITION BY epic."boardId"
    ORDER BY epic."deletedAt", epic."createdAt", epic."id" COLLATE "C"
  ) AS number
  FROM "Epic" AS epic
  LEFT JOIN live_max ON live_max."boardId" = epic."boardId"
  WHERE epic."deletedAt" IS NOT NULL
)
UPDATE "Epic" AS epic
SET "issueNumber" = tombstones.number
FROM tombstones
WHERE epic."id" = tombstones."id";

UPDATE "Board" AS board
SET "lastEpicNumber" = counters.number
FROM (
  SELECT "boardId", MAX("issueNumber") AS number FROM "Epic" GROUP BY "boardId"
) AS counters
WHERE board."id" = counters."boardId";

ALTER TABLE "Epic" ADD CONSTRAINT "Epic_issueNumber_positive" CHECK ("issueNumber" BETWEEN 1 AND 9007199254740991);
CREATE UNIQUE INDEX "Epic_boardId_issueNumber_key" ON "Epic"("boardId", "issueNumber");

-- Allocate on the database boundary so older replicas and bulk imports use
-- the same transactional board counter during a rolling upgrade.
CREATE FUNCTION "allocate_epic_issue_number"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "Board"
  SET "lastEpicNumber" = "lastEpicNumber" + 1
  WHERE "id" = NEW."boardId"
  RETURNING "lastEpicNumber" INTO NEW."issueNumber";
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Epic_allocate_issue_number"
BEFORE INSERT ON "Epic"
FOR EACH ROW EXECUTE FUNCTION "allocate_epic_issue_number"();

COMMIT;
