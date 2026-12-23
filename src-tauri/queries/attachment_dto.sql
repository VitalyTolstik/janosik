SELECT json_patch(json_object(
  'id',a.id,'cardId',a.cardId,'fileName',a.fileName,
  'mimeType',a.mimeType,'sizeBytes',a.sizeBytes,'uploadedById',a.uploadedById,
  'uploadedByTokenId',a.uploadedByTokenId,'uploadedBySessionId',a.uploadedBySessionId,
  'transcodeStatus','none','hasPoster',json('false'),
  'hasThumbnail',json(iif(a.thumbnailName IS NOT NULL AND a.mimeType LIKE 'image/%','true','false')),
  'createdAt',a.createdAt
),iif(a.isInline,'{"isInline":true}','{}'))
FROM Attachment a
