use super::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use serde_json::{json, Value};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn command(key: &str, mut action: Value) -> Value {
    action["at"] = json!(10);
    json!({"commandId":key,"action":action})
}

async fn send(s: &Site, body: &Value, status: u16) -> Value {
    let res = s.send(with(s.owner(), body)).await;
    let code = res.status();
    let data = value(res).await;
    assert_eq!(code, status, "{body} -> {data}");
    data
}

async fn fixture(s: &Site) -> Test {
    send(s, &add(s, 0, "a").await, 200).await;
    send(s, &add(s, 0, "b").await, 200).await;
    sqlx::raw_sql(
        "UPDATE Card SET updatedAt=52,lastActorId=NULL,description='Saved',attachmentCount=1 WHERE id='a';
         INSERT INTO Checklist(id,cardId,title,position) VALUES('list','a','Tasks',0);
         INSERT INTO ChecklistItem(id,checklistId,text,position,deletedAt)
           VALUES('live','list','Check',0,NULL),('old','list','Gone',1,1);
         INSERT INTO Comment(id,cardId,authorId,text,updatedAt) SELECT 'note','a',ownerId,'Note',52 FROM DesktopProfile;
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type) SELECT 'link',id,'a','b','blocks' FROM Board;
         INSERT INTO Label(id,boardId,name,color) SELECT 'label',id,'Saved','red' FROM Board;
         INSERT INTO CardLabel(cardId,labelId) VALUES('a','label');
         INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById)
           SELECT 'file','a',b.id,'a.txt','blob','text/plain',1,p.ownerId FROM Board b,DesktopProfile p;"
    ).execute(&s.profile.pool).await?;
    Ok(())
}

#[tokio::test]
async fn undo_delete_preserves_relations_and_ignores_client_snapshots_across_restart() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    fixture(&s).await?;
    let removed = send(
        &s,
        &command("delete", json!({"type":"DELETE_CARD","cardId":"a"})),
        200,
    )
    .await;
    s.close().await;
    let s = Site::reopen(dir.path()).await;
    let db = &s.profile.pool;
    let mut undo = command(
        "undo",
        json!({"type":"RESTORE_CARD","inverse":true,
        "card":{"id":"a","title":"Fake","issueKey":"FAKE-444","description":"Fake","labels":[]},
        "columnId":"unsupported","index":444}),
    );
    undo["ifMatchVersions"] = removed["versions"].clone();
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1")
        .execute(db)
        .await?;
    assert_eq!(s.send(with(s.agent(), &undo)).await.status(), 403);
    let restored = send(&s, &undo, 200).await;
    assert_eq!(restored["issueKeys"]["a"], "JAN-001");
    assert_eq!(restored["versions"]["checklistItem:live"], 2);
    assert_eq!(restored["versions"]["card:a"], 3);
    assert_eq!(send(&s, &undo, 200).await, restored);
    let correct:bool=sqlx::query_scalar(
        "SELECT k.deletedAt IS NULL AND k.position=0 AND k.description='Saved' AND k.issueKey='JAN-001'
          AND k.updatedAt=52 AND k.lastActorId IS NULL AND k.title<>'Fake'
          AND EXISTS(SELECT 1 FROM CardLink WHERE id='link' AND deletedAt IS NULL)
          AND EXISTS(SELECT 1 FROM CardLabel WHERE cardId='a' AND labelId='label')
          AND EXISTS(SELECT 1 FROM Comment WHERE cardId='a' AND text='Note' AND deletedAt IS NULL)
          AND EXISTS(SELECT 1 FROM Attachment WHERE cardId='a' AND storedName='blob' AND deletedAt IS NULL)
          AND EXISTS(SELECT 1 FROM Checklist WHERE id='list' AND deletedAt IS NULL)
          AND EXISTS(SELECT 1 FROM ChecklistItem WHERE id='live' AND deletedAt IS NULL)
          AND EXISTS(SELECT 1 FROM ChecklistItem WHERE id='old' AND deletedAt=1)
          AND (SELECT commandSeq FROM DesktopProfile)=4
          AND (SELECT lastNumber FROM BoardCardKeyNamespace)=2
          AND (SELECT count(*) FROM CommandCardTouch WHERE touch='card:a')=3
         FROM Card k WHERE k.id='a'"
    ).fetch_one(db).await?;
    assert!(correct);
    let missing = send(
        &s,
        &command(
            "wrong",
            json!({"type":"RESTORE_CARD","card":{"id":"unknown"}}),
        ),
        404,
    )
    .await;
    assert_eq!(missing["code"], "restore_target_missing");
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn stale_undo_and_redo_preserve_agent_text_without_a_new_sequence() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(db)
        .await?;
    send(&s, &add(&s, 0, "a").await, 200).await;
    let edit = |id: &str, description: &str| {
        command(
            id,
            json!({"type":"UPDATE_CARD","cardId":"a","description":description}),
        )
    };
    let original = "✓".repeat(12_000);
    let response = send(&s, &edit("edit", &original), 200).await;
    let mut undo = edit("undo", "");
    undo["ifMatchVersions"] = response["versions"].clone();
    let undone = send(&s, &undo, 200).await;
    assert_eq!(send(&s, &undo, 200).await, undone);
    let before: String = sqlx::query_scalar(
        "SELECT data->>'description' FROM CommandPreimage WHERE commandId='undo'",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(before, original);
    let mut redo = edit("redo", &original);
    redo["ifMatchVersions"] = undone["versions"].clone();
    let other = edit("agent", "Somebody else's change");
    assert_eq!(s.send(with(s.agent(), &other)).await.status(), 200);
    assert_eq!(send(&s, &redo, 409).await["code"], "version_conflict");
    undo["commandId"] = json!("stale-undo");
    assert_eq!(send(&s, &undo, 409).await["code"], "version_conflict");
    let state: (String, i64, i64, i64) = sqlx::query_as(
        "SELECT description,commandSeq,(SELECT count(*) FROM CommandPreimage),
         (SELECT count(*) FROM CommandKey) FROM Card,DesktopProfile",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(state, ("Somebody else's change".into(), 4, 3, 4));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn redo_reuses_issued_keys_and_requires_the_same_original_creation() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let mut create = add(&s, 0, "a").await;
    send(&s, &create, 200).await;
    let undo = command("undo", json!({"type":"DELETE_CARD","cardId":"a"}));
    let removed = send(&s, &undo, 200).await;
    create["commandId"] = json!("redo");
    create["ifMatchVersions"] = removed["versions"].clone();
    create["action"]["redo"] = json!(true);
    let mut forged = create.clone();
    forged["action"]["title"] = json!("Different title");
    assert_eq!(send(&s, &forged, 409).await["code"], "id_conflict");
    assert_eq!(s.send(with(s.agent(), &create)).await.status(), 403);
    let redone = send(&s, &create, 200).await;
    assert_eq!(redone["seq"], 3);
    assert_eq!(redone["issueKeys"]["a"], "JAN-001");
    assert_eq!(send(&s, &create, 200).await, redone);
    let next = send(&s, &add(&s, 0, "b").await, 200).await;
    assert_eq!(next["issueKeys"]["b"], "JAN-002");
    let removed = send(
        &s,
        &command("again", json!({"type":"DELETE_CARD","cardId":"a"})),
        200,
    )
    .await;
    sqlx::query("DELETE FROM Card WHERE id='a'")
        .execute(&s.profile.pool)
        .await?;
    create["commandId"] = json!("purged");
    create["ifMatchVersions"] = removed["versions"].clone();
    assert_eq!(
        send(&s, &create, 404).await["code"],
        "restore_target_missing"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT commandSeq FROM DesktopProfile")
            .fetch_one(&s.profile.pool)
            .await?,
        5
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn column_and_bulk_archive_undo_preserve_order_and_refuse_missing_children() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    fixture(&s).await?;
    let db = &s.profile.pool;
    let col: String = sqlx::query_scalar("SELECT columnId FROM Card WHERE id='a'")
        .fetch_one(db)
        .await?;
    let archive = command(
        "archive",
        json!({"type":"ARCHIVE_COLUMN_CARDS","columnId":col}),
    );
    let archived = send(&s, &archive, 200).await;
    let mut revive = command(
        "revive",
        json!({"type":"RESTORE_COLUMN_CARDS","columnId":col}),
    );
    revive["ifMatchVersions"] = archived["versions"].clone();
    let shown = send(&s, &revive, 200).await;
    assert_eq!(shown["issueKeys"], json!({"a":"JAN-001","b":"JAN-002"}));
    assert_eq!(send(&s, &revive, 200).await, shown);
    let delete = |id: &str| command(id, json!({"type":"DELETE_COLUMN","columnId":col}));
    let deleted = send(&s, &delete("remove-all"), 200).await;
    let mut restore = command(
        "back",
        json!({"type":"RESTORE_COLUMN","column":{"id":col},"index":99}),
    );
    restore["ifMatchVersions"] = deleted["versions"].clone();
    let saved = send(&s, &restore, 200).await;
    assert_eq!(saved["seq"], 6);
    assert_eq!(saved["issueKeys"], shown["issueKeys"]);
    assert_eq!(send(&s, &restore, 200).await, saved);
    let order: Vec<String> = sqlx::query_scalar(
        "SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId WHERE k.deletedAt IS NULL AND
            c.deletedAt IS NULL AND c.position=0 AND k.archivedAt IS NULL ORDER BY k.position,k.id",
    )
    .fetch_all(db)
    .await?;
    assert_eq!(order, vec!["a", "b"]);
    send(&s, &delete("again"), 200).await;
    sqlx::query("DELETE FROM ChecklistItem WHERE id='live'")
        .execute(db)
        .await?;
    let failed = command(
        "purged",
        json!({"type":"RESTORE_COLUMN","column":{"id":col}}),
    );
    assert_eq!(
        send(&s, &failed, 404).await["code"],
        "restore_target_missing"
    );
    let state: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT commandSeq,(SELECT count(*) FROM Card WHERE deletedAt IS NULL),
            (SELECT count(*) FROM [Column] WHERE deletedAt IS NULL),
            (SELECT count(*) FROM Checklist WHERE deletedAt IS NULL)
         FROM DesktopProfile",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(state, (7, 0, 2, 0));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn separate_archive_groups_in_one_column_are_independently_undoable() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let col = add(&s, 0, "a").await["action"]["columnId"].clone();
    for key in ["a", "b"] {
        send(&s, &add(&s, 0, key).await, 200).await;
        send(
            &s,
            &command(
                &format!("archive-{key}"),
                json!({"type":"ARCHIVE_COLUMN_CARDS","columnId":col}),
            ),
            200,
        )
        .await;
    }
    for key in ["b", "a"] {
        let restore = command(
            &format!("undo-{key}"),
            json!({"type":"RESTORE_COLUMN_CARDS","columnId":col,"cardIds":[key]}),
        );
        assert_eq!(
            send(&s, &restore, 200).await["issueKeys"][key],
            if key == "b" { "JAN-002" } else { "JAN-001" }
        );
        if key == "b" {
            send(
                &s,
                &command("undo-add-b", json!({"type":"DELETE_CARD","cardId":"b"})),
                200,
            )
            .await;
        }
    }
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM Card WHERE archivedAt IS NULL AND deletedAt IS NULL")
            .fetch_all(&s.profile.pool)
            .await?;
    assert_eq!(ids, vec!["a"]);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn undo_on_archived_labels_does_not_block_the_earlier_archive_undo() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    fixture(&s).await?;
    let col = add(&s, 0, "unused").await["action"]["columnId"].clone();
    send(
        &s,
        &command(
            "archive",
            json!({"type":"ARCHIVE_COLUMN_CARDS","columnId":col}),
        ),
        200,
    )
    .await;
    let removed = send(
        &s,
        &command("del", json!({"type":"DELETE_LABEL","labelId":"label"})),
        200,
    )
    .await;
    let mut undo = command(
        "undo-label",
        json!({"type":"RESTORE_LABEL","index":0,
        "label":{"id":"label","name":"Saved","color":"red"}}),
    );
    undo["ifMatchVersions"] = removed["versions"].clone();
    let restored = send(&s, &undo, 200).await;
    let mut unarchive = command(
        "undo-archive",
        json!({"type":"RESTORE_COLUMN_CARDS","columnId":col,"cardIds":["a","b"]}),
    );
    // A changed archive with no fresh board guard must still fail closed.
    send(&s, &unarchive, 409).await;
    unarchive["ifMatchVersions"] = restored["versions"].clone();
    let outcome = send(&s, &unarchive, 200).await;
    assert_eq!(outcome["seq"], 6);
    let ok: bool = sqlx::query_scalar(
        "SELECT k.archivedAt IS NULL AND k.updatedAt=52 AND k.lastActorId IS NULL
           AND EXISTS(SELECT 1 FROM CardLabel WHERE cardId='a' AND labelId='label')
         FROM Card k WHERE k.id='a'",
    )
    .fetch_one(&s.profile.pool)
    .await?;
    assert!(ok);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn redo_column_and_duplicate_families_revive_retained_objects_without_issuing_keys() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    fixture(&s).await?;
    let col = add(&s, 0, "unused").await["action"]["columnId"].clone();
    let cases = [
        (
            json!({"type":"ADD_COLUMN","newColumnId":"more","title":"More"}),
            json!({"type":"DELETE_COLUMN","columnId":"more"}),
        ),
        (
            json!({"type":"DUPLICATE_COLUMN","columnId":col,"newColumnId":"copy","newCardIds":["c","d"]}),
            json!({"type":"DELETE_COLUMN","columnId":"copy"}),
        ),
        (
            json!({"type":"DUPLICATE_CARD","cardId":"a","newCardId":"e"}),
            json!({"type":"DELETE_CARD","cardId":"e"}),
        ),
    ];
    for (n, (mut action, inverse)) in cases.into_iter().enumerate() {
        let original = send(&s, &command(&format!("create-{n}"), action.clone()), 200).await;
        let removed = send(&s, &command(&format!("undo-{n}"), inverse), 200).await;
        action["redo"] = json!(true);
        let mut redo = command(&format!("redo-{n}"), action);
        redo["ifMatchVersions"] = removed["versions"].clone();
        let reply = send(&s, &redo, 200).await;
        assert_eq!(reply["issueKeys"], original["issueKeys"]);
        assert_eq!(reply, send(&s, &redo, 200).await);
    }
    let counts:(i64,i64,i64,i64)=sqlx::query_as(
        "SELECT commandSeq,lastNumber,(SELECT count(*) FROM Card WHERE deletedAt IS NULL),
            (SELECT count(*) FROM [Column] WHERE deletedAt IS NULL) FROM DesktopProfile,BoardCardKeyNamespace"
    ).fetch_one(&s.profile.pool).await?;
    assert_eq!(counts, (11, 5, 5, 5));
    s.close().await;
    Ok(())
}
