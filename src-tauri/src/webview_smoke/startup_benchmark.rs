//! Use the same binary configuration and renderer as the smoke application.
use super::{api, window, Arc, AtomicBool, Manager, Ordering, PageLoadEvent, Profile};

pub fn prepare(path: &std::path::Path) {
    std::fs::create_dir(path).expect("new isolated benchmark directory");
    tauri::async_runtime::block_on(async {
        let profile = Profile::open(path).await.expect("fresh benchmark profile");
        let mut tx = profile.pool.begin().await.expect("fixture transaction");
        let board: String = sqlx::query_scalar("SELECT id FROM Board LIMIT 1")
            .fetch_one(&mut *tx)
            .await
            .expect("seed board");
        sqlx::query("UPDATE [Column] SET position=position+12 WHERE boardId=?")
            .bind(&board)
            .execute(&mut *tx)
            .await
            .expect("place starter columns after the fixture");
        sqlx::query(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<11)
             INSERT INTO [Column](id,boardId,title,position,updatedAt)
             SELECT printf('timing-col-%d',i),?,'Fixture '||i,i,1 FROM n",
        )
        .bind(&board)
        .execute(&mut *tx)
        .await
        .expect("benchmark columns");
        sqlx::query(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<9999)
             INSERT INTO Card(id,issueKey,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
             SELECT printf('timing-card-%d',i),printf('JAN-%04d',i+1),
                printf('timing-col-%d',i%12),'Sample card '||i,cast(i/12 AS INTEGER),1,'[]','[]' FROM n",
        ).execute(&mut *tx).await.expect("benchmark cards");
        tx.commit().await.expect("fixture commit");
        profile.close().await;
    });
}

pub fn startup(path: std::path::PathBuf, started: u128) {
    run(path, started, false);
}

pub fn delivery(path: std::path::PathBuf) {
    run(path, 0, true);
}

fn run(path: std::path::PathBuf, started: u128, delivery: bool) {
    let data = path.with_file_name("startup-webview");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier.push_str(".startup-test");
    let app = tauri::Builder::default()
        .manage(AtomicBool::new(false))
        .invoke_handler(tauri::generate_handler![window::desktop_bootstrap])
        .on_page_load(move |view,payload| {
            if view.label()=="main" && payload.event()==PageLoadEvent::Finished {
                let _ = view.eval(include_str!("startup-benchmark.js"));
                if delivery {
                    let _ = view.eval(include_str!("delivery-benchmark.js"));
                }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(if delivery { 100 } else { 30 })).await;
                handle.exit(2);
            });
            let server = tauri::async_runtime::block_on(async {
                let profile = Profile::open(&path).await.expect("benchmark profile");
                let listener = tokio::net::TcpListener::bind(
                    window::API_PORTS.map(|port|std::net::SocketAddr::from(([127,0,0,1],port))).as_slice()
                ).await.expect("benchmark loopback");
                api::serve(listener,Arc::new(profile)).expect("benchmark API")
            });
            app.manage(server);
            window::main_builder(app.handle())?
                .data_directory(data)
                .focused(false)
                .position(-20_000.0,-20_000.0)
                .on_document_title_changed(move |window,title| {
                    let handle = window.app_handle();
                    if delivery {
                        let Some(timing) = title.strip_prefix("JD-delivery:") else { return; };
                        let nums: Vec<f64> = timing.split(':').filter_map(|value|value.parse().ok()).collect();
                        if let [count,p50,p95,max]=nums.as_slice() {
                            if *count==200.0 && *p50>0.0 && p95>=p50 && max>=p95 && max.is_finite() {
                                handle.state::<AtomicBool>().store(true, Ordering::SeqCst);
                                println!("JD-delivery count={count} p50_ms={p50} p95_ms={p95} max_ms={max}");
                                let _ = window.destroy();
                                handle.exit(0);
                                return;
                            }
                        }
                        eprintln!("Delivery measurement failed: {timing}");
                        handle.exit(3);
                        return;
                    }
                    if title!="JD-startup-ready" { return; }
                    if !handle.state::<AtomicBool>().swap(true,Ordering::SeqCst) {
                        let time = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                            .expect("epoch clock").as_millis().saturating_sub(started);
                        println!("JD-startup-ms {time}");
                        let _ = window.destroy();
                        handle.exit(0);
                    }
                })
                .build()?;
            Ok(())
        })
        .build(context).expect("benchmark window");
    let handle = app.handle().clone();
    let code = app.run_return(|_, _| {});
    handle.state::<api::Server>().task.abort();
    assert!(
        handle.state::<AtomicBool>().load(Ordering::SeqCst) && code == 0,
        "window never became ready"
    );
}
