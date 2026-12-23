use super::*;
use crate::db::MIGRATIONS;
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Row};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,displayName,email) VALUES('u','Owner','test@local.invalid');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',0),('x','Other',0);",
    )
    .execute(&mut db)
    .await?;
    Ok(db)
}

#[tokio::test]
async fn both_feeds_seek_the_board_index_and_split_time_ties_without_gaps() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<600)
         INSERT INTO Command(id,seq,boardId,actorId,type,payload,result,touches,createdAt)
         SELECT 'cmd-'||i,i,CASE WHEN i%3=0 THEN 'x' ELSE 'b' END,'u','UPDATE_CARD','{}','{}',
            CASE WHEN i%7=0 THEN '[ ]' WHEN i%5=0 THEN json_array('card:k','card:other')
                 WHEN i%2=0 THEN json_array('board:b','card:k') ELSE json_array('card:other') END,
            100+i/6 FROM n;
         INSERT INTO CommandDetail(commandId,boardId,createdAt,data)
            SELECT id,boardId,createdAt,json_object('detail',id) FROM Command;
         ANALYZE;",
    )
    .execute(&mut db)
    .await?;
    for (sql, card) in PLANS.into_iter().zip([None, Some("k")]) {
        let mut explain = sqlx::query(sql)
            .bind("b")
            .bind(180)
            .bind(480)
            .bind(100)
            .bind("human")
            .bind("token")
            .bind("session")
            .bind("run")
            .bind("UPDATE_CARD")
            .bind(7);
        if card.is_some() {
            explain = explain.bind("card:k");
        }
        let plan = explain
            .fetch_all(&mut db)
            .await?
            .iter()
            .map(|r| r.get::<String, _>(3))
            .collect::<Vec<_>>()
            .join("\n")
            .replace("COVERING ", "");
        if card.is_some() {
            assert!(
                plan.contains("SEARCH t USING PRIMARY KEY (boardId=? AND touch=?"),
                "{plan}"
            );
            assert!(plan.contains("SEARCH c USING INDEX Command_seq"), "{plan}");
        } else {
            assert!(
                plan.contains("SEARCH c USING INDEX Command_boardId_createdAt_seq_idx"),
                "{plan}"
            );
        }
        assert!(
            plan.contains("SEARCH d ")
                && plan.contains("SEARCH x USING INDEX CommandCardTouch_seq"),
            "{plan}"
        );
        // ANALYZE can prefer reading the singleton User row over an index probe.
        assert!(
            !plan.contains("TEMP B-TREE")
                && plan
                    .lines()
                    .all(|l| !l.starts_with("SCAN ") || l.starts_with("SCAN u ")),
            "{plan}"
        );

        let mut cursor = None;
        let mut seen = Vec::new();
        let filters = Filters {
            from: Some(110),
            to: Some(175),
            ..Default::default()
        };
        loop {
            let rows = page(&mut db, "b", card, &filters, cursor.as_ref(), 7).await?;
            assert!(rows.len() <= 7);
            for entry in &rows {
                let seq = entry["seq"].as_i64().unwrap();
                assert!(seen.last().is_none_or(|n| seq < *n));
                seen.push(seq);
                cursor = Some(Cursor::Command(entry["at"].as_i64().unwrap(), seq));
            }
            if rows.len() < 7 {
                break;
            }
        }
        let expected: Vec<i64> = (1..=600)
            .rev()
            .filter(|i| i % 3 != 0 && i % 7 != 0 && (110..=175).contains(&(100 + i / 6)))
            .filter(|i| card.is_none() || i % 2 == 0 || i % 5 == 0)
            .collect();
        assert_eq!(seen, expected);
    }
    Ok(())
}

#[tokio::test]
async fn scoped_touches_filters_and_display_snapshots_exclude_private_data() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO Command(id,seq,boardId,actorId,actorType,apiTokenId,type,payload,result,touches,createdAt) VALUES
         ('single',1,'b','u','agent','token','UPDATE_CARD',json_object('private','body'),json_object('private','result'),json_array('board:b','card:k'),100),
         ('bulk',2,'b','u','legacy',NULL,'DELETE_COLUMN','{}','{}',json_array('card:k','card:q'),100),
         ('board',3,'b','u','admin',NULL,'ADD_COLUMN','{}','{}',json_array('board:b','column:k'),101),
         ('foreign',4,'x','u','agent',NULL,'UPDATE_CARD','{}','{}',json_array('card:k'),100);
         UPDATE Command SET agentName='Agent',runId='r',agentSessionId='s' WHERE id='single';
         INSERT INTO CommandPreimage(commandId,boardId,createdAt,data) VALUES('single','b',100,json_object('private','preimage'));
         INSERT INTO CommandDetail(commandId,boardId,createdAt,data) VALUES
           ('single','b',100,json_object('detail','New','intentFingerprint','private',
              'changes',json_array(null,42,json_object('field',7),json_object('field','title','from',json_object('private',1),'to','New','hidden',1)))),
           ('bulk','b',100,json_object('detail',42,'changes',json_array(null,0),'intentFingerprint','private')),
           ('board','x',101,json_object('detail','wrong board')),
           ('board','b',99,json_object('detail','wrong time'));
         INSERT INTO CommandCardTouch(boardId,touch,createdAt,seq) VALUES('b','card:k',100,4),('b','card:k',102,1);"
    ).execute(&mut db).await?;
    let query = Filters::default();
    let all = page(&mut db, "b", None, &query, None, 10).await?;
    assert_eq!(all.len(), 3);
    assert_eq!(all[0]["id"], "board");
    assert_eq!(all[0]["actorType"], "admin");
    assert!(all[0].get("detail").is_none() && all[0].get("cardId").is_none());
    let rows = page(&mut db, "b", Some("k"), &query, None, 10).await?;
    assert_eq!(rows, all[1..]);
    assert_eq!(
        rows[0],
        json!({
            "source":"command","id":"bulk","seq":2,"at":100,"type":"DELETE_COLUMN",
            "actorId":"u","actorType":"human","actorName":"Owner","actorEmail":"test@local.invalid"
        })
    );
    assert_eq!(
        rows[1],
        json!({
            "source":"command","id":"single","seq":1,"at":100,"type":"UPDATE_CARD",
            "actorId":"u","actorType":"agent","actorName":"Owner","actorEmail":"test@local.invalid",
            "apiTokenId":"token","agentSessionId":"s","runId":"r","agentName":"Agent","cardId":"k","detail":"New",
            "changes":[{"field":"title","from":null,"to":"New"}]
        })
    );
    for card in [None, Some("k")] {
        let filter = Filters {
            actor_type: Some("agent".into()),
            api_token_id: Some("token".into()),
            agent_session_id: Some("s".into()),
            run_id: Some("r".into()),
            kind: Some("UPDATE_CARD".into()),
            from: Some(100),
            to: Some(100),
        };
        assert_eq!(page(&mut db, "b", card, &filter, None, 1).await?, rows[1..]);
        let mismatch = Filters {
            api_token_id: Some("wrong".into()),
            ..filter
        };
        assert!(page(&mut db, "b", card, &mismatch, None, 1)
            .await?
            .is_empty());
        assert_eq!(
            page(
                &mut db,
                "b",
                card,
                &query,
                Some(&Cursor::Command(100, 2)),
                10
            )
            .await?,
            rows[1..]
        );
        assert!(page(
            &mut db,
            "b",
            card,
            &query,
            Some(&Cursor::Activity(100, "event".into())),
            10
        )
        .await?
        .is_empty());
    }
    Ok(())
}
