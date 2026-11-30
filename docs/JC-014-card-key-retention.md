# JC-014 Card key retention

The saved PostgreSQL card row is the authority for `issueKey`. Recovery keeps an issued key and ignores client snapshot keys. A retained legacy row without a key receives its first one through the normal ordered backfill. The existing `card_keys_backfilling` retry applies while an outstanding backfill owns the sequence.

The card purge cutoff is `deletedAt <= now - retentionDays`. The window comes from saved Ops settings, then `PURGE_AFTER_DAYS` (30 days by default). An owner-triggered purge can supply a 1–3,650 day override for that sweep. Scheduled maintenance runs every 60 minutes by default and can be rescheduled or disabled. A row can therefore remain past the cutoff until a sweep actually deletes it. Archiving alone leaves `deletedAt` null and starts no purge clock.

Demo cleanup can remove recorded demo rows immediately under the board lock when a demo stops or provisioning rolls back. That purge has no time window and the same missing-target rule applies.

| Entry point | Saved row still exists | Row physically purged |
| --- | --- | --- |
| `RESTORE_CARD` via command, batch or plan, including undo of `DELETE_CARD` | Uses the stored key. A live destination is required when the snapshot names a column. | `404 restore_target_missing` |
| `RESTORE_COLUMN`, including undo of `DELETE_COLUMN` | Restores the retained column and the cards carried in its snapshot with their stored keys. Previously archived cards remain in the archive. | A missing column or any missing snapshot card aborts the whole write with `404 restore_target_missing`. |
| `RESTORE_COLUMN_CARDS`, including undo of `ARCHIVE_COLUMN_CARDS` | Rewinds the archive state of cards still on the board, preserving keys. Existing reducer guards apply to cards subsequently deleted or moved. | A missing column or any missing snapshot card aborts with `404 restore_target_missing`. Order-only IDs remain ordering hints. |
| `UNARCHIVE_CARD`, including admin card unarchive and Undo | Updates the archived row in place and keeps its key. | `404 restore_target_missing` for a missing card. |
| Browser Redo of `ADD_CARD`, `DUPLICATE_CARD`, `ADD_COLUMN`, or `DUPLICATE_COLUMN` | Sends the original action with a fresh `commandId` and `redo: true`, requiring every row that the original action created. | `404 restore_target_missing`. A retry with a retained committed `commandId` returns the historical result without executing the action. |
| Run rollback, including preview | Retained run commands and pre-images produce the same inverse actions. The normal version, parent and conflict guards still apply. | With retained history, preview reports reason `missing` and apply returns `409 run_conflict`. Trimmed commands or pre-images yield `409 run_expired`. A purged run itself returns `404`. |
| Recently deleted card or column | Uses a database snapshot and the corresponding restore command. It hides rows older than the configured cutoff and returns `410 retention_expired` for such a retained row. | `404 restore_target_missing` for a missing requested row. A fresh column snapshot can only include surviving cards. |
| Admin single or bulk card/column restore | Uses database snapshots and the corresponding restore commands. An older row remains eligible until the sweep. | `404 restore_target_missing` for a missing requested row, or its ID in bulk `failed`. A fresh column snapshot can only include surviving cards. |
| Admin whole-board restore | Updates rows sharing the board's deletion timestamp in place. Earlier individual deletions stay deleted. The board purge uses the same retention window and removes its whole subtree under the board lock. | A missing board returns `404 restore_target_missing`. A board restore has no saved snapshot to recreate a missing child. |

Log and pre-image cleanup uses the same configured window, measured against `createdAt`. It operates separately from entity purge, so retained history can outlive a card row. The lock shared by normal card purge and recovery serializes the two operations. The board-wide purge and board restore also share that lock. An empty column can be purged separately, so its recovery uses an update that refuses a missing row.

The namespace counter only advances. Its prefix stays reserved after board purge, including when a new board uses the same title. A retired issue key cannot be assigned to a different card through normal allocation. The API treats an unmarked create or copy with a fresh command ID as creation. An older client can therefore recreate a purged UUID under a new key by resending such an action. The retired key remains reserved.

No schema change is needed for this contract. If the product requires post-purge recovery or permanent rejection of all UUID reuse, decide how long the UUID-to-key association may be retained. One design is a table keyed by card UUID with a globally unique issue key and namespace reference, written in the same transaction as allocation and retained independently of the card and board rows. The product decision must also cover access, erasure and retention of any content needed to reconstruct a card. The registry alone contains no recoverable card content.

## Transfer to the main automatic card key task

> Preserve a card's original issueKey from its saved PostgreSQL row on restore, undo, redo, and run rollback. Assign the first key through the normal allocator for a retained legacy row with no key. After physical purge, reject recovery and never allocate a replacement key for it. Never reissue a retired key or accept issueKey from a client snapshot or replay. Restore after purge requires a separate product decision on a durable UUID-to-key mapping and its retention.
