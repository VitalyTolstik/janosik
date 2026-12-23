-- Find old upload fragments in small batches without walking all media rows.
-- Match case-insensitively on every platform to preserve Windows backups.
CREATE INDEX "Attachment_original_lookup" ON "Attachment"("storedName" COLLATE NOCASE);
CREATE INDEX "Attachment_thumbnail_lookup" ON "Attachment"("thumbnailName" COLLATE NOCASE)
  WHERE "thumbnailName" IS NOT NULL;
CREATE INDEX "Attachment_embedded_by_board" ON "Attachment"("boardId", "id")
  WHERE "deletedAt" IS NULL AND ("descriptionEmbed"=1 OR "isInline"=1);
