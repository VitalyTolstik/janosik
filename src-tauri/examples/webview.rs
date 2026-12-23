//! The parent owns the temporary directory until the child WebView and
//! server exit. Windows keeps SQLite file handles open during shutdown.
fn main() {
    let mode = std::env::args_os().nth(1);
    if mode.as_deref() == Some(std::ffi::OsStr::new("--measure-delivery")) {
        let tmp = tempfile::tempdir().expect("private render benchmark directory");
        let profile = tmp.path().join("bench");
        janosik_desktop::webview_smoke::prepare(&profile);
        janosik_desktop::webview_smoke::delivery(profile);
        remove_benchmark(tmp);
        return;
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--measure-startup")) {
        measure();
        return;
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--measure-child")) {
        let path = std::env::args_os().nth(2).expect("benchmark profile");
        let started = std::env::args()
            .nth(3)
            .expect("process start")
            .parse()
            .expect("epoch ms");
        janosik_desktop::webview_smoke::startup(path.into(), started);
        return;
    }
    match mode.as_deref().and_then(std::ffi::OsStr::to_str) {
        Some(flag @ ("--measure-lifecycle" | "--check-lifecycle")) => {
            #[cfg(not(windows))]
            panic!("{flag} requires Windows and WebView2");
            #[cfg(windows)]
            {
                let dir = tempfile::tempdir().expect("private lifecycle directory");
                let status = std::process::Command::new(std::env::current_exe().unwrap())
                    .arg("--lifecycle-child")
                    .arg(dir.path().join("profile"))
                    .arg(flag)
                    .status()
                    .expect("start lifecycle check");
                remove_benchmark(dir);
                assert!(status.success(), "Lifecycle child failed: {status}");
                return;
            }
        }
        #[cfg(windows)]
        Some("--lifecycle-child") => {
            let path = std::env::args_os().nth(2).expect("lifecycle profile");
            let measure = std::env::args().nth(3).as_deref() == Some("--measure-lifecycle");
            janosik_desktop::webview_smoke::run_lifecycle(path.into(), measure);
            return;
        }
        _ => {}
    }
    if let Some(path) = std::env::args_os().nth(1) {
        janosik_desktop::webview_smoke::run(path.into());
        return;
    }
    let dir = tempfile::tempdir().expect("private smoke directory");
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .arg(dir.path().join("profile"))
        .status()
        .expect("start WebView check");
    remove_benchmark(dir);
    assert!(status.success(), "WebView child failed: {status}");
}

fn measure() {
    let tmp = tempfile::tempdir().expect("isolated benchmark directory");
    let profile = tmp.path().join("bench");
    janosik_desktop::webview_smoke::prepare(&profile);
    let exe = std::env::current_exe().expect("benchmark executable");
    let mut samples = Vec::with_capacity(21);
    for _ in 0..21 {
        let before = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let result = std::process::Command::new(&exe)
            .arg("--measure-child")
            .arg(&profile)
            .arg(before.to_string())
            .output()
            .expect("launch isolated WebView");
        assert!(
            result.status.success(),
            "WebView measurement failed: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        let stdout = String::from_utf8_lossy(&result.stdout);
        let sample: u128 = stdout
            .lines()
            .find_map(|line| line.strip_prefix("JD-startup-ms "))
            .expect("ready marker")
            .parse()
            .expect("elapsed ms");
        println!("JD-startup sample {} {sample} ms", samples.len() + 1);
        samples.push(sample);
    }
    let first = samples.remove(0);
    samples.sort_unstable();
    println!(
        "JD-startup first_ms={first} p50_ms={} p95_ms={} max_ms={} warm_count=20",
        samples[9], samples[18], samples[19]
    );
    remove_benchmark(tmp);
}

fn remove_benchmark(tmp: tempfile::TempDir) {
    // On Windows the WebView2 subprocess can close cached files just after
    // its window host exits. Retain the owning guard during this brief wait.
    if cfg!(windows) {
        std::thread::sleep(std::time::Duration::from_secs(2));
    }
    tmp.close().expect("remove benchmark profile");
}
