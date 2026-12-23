//! The parent owns the temporary directory until the child WebView and
//! server exit. Windows keeps SQLite file handles open during shutdown.
fn main() {
    if let Some(path) = std::env::args_os().nth(1) {
        janosik_desktop::webview_smoke::run(path.into());
        return;
    }
    let dir = tempfile::tempdir().expect("private smoke directory");
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .arg(dir.path().join("profile"))
        .status()
        .expect("start WebView check");
    dir.close().expect("remove smoke profile");
    assert!(status.success(), "WebView child failed: {status}");
}
