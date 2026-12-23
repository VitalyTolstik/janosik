use super::*;

fn active_host() -> Host {
    Host {
        running: Mutex::new(None),
        controller: Mutex::new(Controller {
            channel: Some(Channel::new(|_| Ok(()))),
            busy: true,
            ..Controller::default()
        }),
        tray: true,
        background: AtomicBool::new(true),
        notifications: AtomicBool::new(false),
        drafts: tokio::sync::Mutex::new(()),
    }
}

#[cfg(windows)]
#[test]
fn opening_cancels_the_old_suspend_even_after_another_hide() {
    let host = active_host();
    let first_hide = host.change_visibility();
    let reveal = host.change_visibility();
    assert!(first_hide.is_cancelled());
    let second_hide = host.change_visibility();
    assert!(first_hide.is_cancelled());
    assert!(reveal.is_cancelled());
    assert!(!second_hide.is_cancelled());
}

#[test]
fn focus_cannot_resume_a_window_while_its_close_is_in_progress() {
    let host = active_host();
    assert!(host.send(Event::Prepare {
        id: "request".into(),
        goal: Goal::Hide,
    }));
    assert!(!host.send(Event::Resume));
    lock(&host.controller).busy = false;
    assert!(host.send(Event::Resume));
}

#[tokio::test]
async fn a_delayed_answer_cannot_commit_a_second_shutdown() {
    let (reply, result) = oneshot::channel();
    let mut controller = Controller {
        pending: Some(Pending {
            id: "new".into(),
            reply,
        }),
        ..Controller::default()
    };
    assert!(controller.answer("old", true).is_err());
    controller.answer("new", false).unwrap();
    assert!(!result.await.unwrap());
    assert!(controller.answer("new", true).is_err());
}

#[tokio::test]
async fn stop_releases_port_and_drains_profile_after_the_last_user(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let profile = Arc::new(Profile::open(dir.path()).await?);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let api = crate::api::serve(listener, profile.clone())?;
    api.set_quitting(true);
    let extra = profile.clone();
    let mut stop = tokio::spawn(
        Running {
            api,
            profile,
            reminders: tokio::spawn(std::future::pending()),
        }
        .stop(),
    );
    assert!(tokio::time::timeout(Duration::from_millis(25), &mut stop)
        .await
        .is_err());
    drop(extra);
    tokio::time::timeout(Duration::from_secs(6), stop).await??;
    let _free = tokio::net::TcpListener::bind(addr).await?;
    Profile::open(dir.path()).await?.close().await;
    Ok(())
}

#[tokio::test]
async fn confirmed_shutdown_stops_cleanup_before_the_next_batch(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let profile = Arc::new(Profile::open(dir.path()).await?);
    let uploads = profile.root().join("uploads");
    for i in 0..128 {
        std::fs::write(uploads.join(format!("jd-{i:024}.txt")), b"old")?;
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let api = crate::api::serve(listener, profile.clone())?;
    let signal = api.shutdown_signal();
    api.set_quitting(true);
    assert!(!signal.is_cancelled());
    api.set_quitting(false);
    let active = profile.clone();
    let cleanup =
        tokio::spawn(async move { crate::media::collect_orphans(&active, &signal).await });
    let count = || std::fs::read_dir(&uploads).unwrap().count();
    tokio::time::timeout(Duration::from_secs(5), async {
        while count() == 128 {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    api.set_quitting(true);
    Running {
        api,
        profile,
        reminders: tokio::spawn(std::future::pending()),
    }
    .stop()
    .await;
    cleanup.await??;
    assert!(count() > 0);
    Profile::open(dir.path()).await?.close().await;
    Ok(())
}
