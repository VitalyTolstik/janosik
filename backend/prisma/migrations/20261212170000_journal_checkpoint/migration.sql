-- Durable progress belongs to the database shared by API replicas.
ALTER TABLE "JournalRegistry"
 ADD COLUMN "checkpoint" VARCHAR(60) NOT NULL DEFAULT '0:0:0',
 ADD COLUMN "gap" BOOLEAN NOT NULL DEFAULT FALSE,
 ADD COLUMN "queued" INTEGER NOT NULL DEFAULT 0,
 ADD COLUMN "rejected" BIGINT NOT NULL DEFAULT 0;
UPDATE "JournalRegistry" SET "queued"=(SELECT count(*) FROM "JournalDelivery") WHERE id=1;

-- INSERT ... ON CONFLICT may retry. AFTER INSERT accounts only for actual
-- new work. Reserve under the same row lock on every replica. On exhaustion
-- preserve the attempt, but reject its transient detail explicitly.
CREATE FUNCTION journal_reserve() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='TRUNCATE' THEN
   UPDATE "JournalRegistry" SET queued=0 WHERE id=1;
 ELSIF TG_OP='DELETE' THEN
   UPDATE "JournalRegistry" SET queued=GREATEST(queued-1,0) WHERE id=1;
 ELSE
   UPDATE "JournalRegistry" SET queued=queued+1 WHERE id=1;
   IF (SELECT queued FROM "JournalRegistry" WHERE id=1)>65536 THEN
     UPDATE "JournalRegistry" SET rejected=rejected+1 WHERE id=1;
     DELETE FROM "JournalDelivery" WHERE id=NEW.id;
     UPDATE "JournalAttempt" SET "delivery"='failed' WHERE attempt=NEW.id;
   END IF;
 END IF;
 RETURN NULL;
END;
$$;
CREATE TRIGGER journal_slots AFTER INSERT OR DELETE ON "JournalDelivery"
 FOR EACH ROW EXECUTE FUNCTION journal_reserve();
CREATE TRIGGER journal_reset AFTER TRUNCATE ON "JournalDelivery"
 FOR EACH STATEMENT EXECUTE FUNCTION journal_reserve();
