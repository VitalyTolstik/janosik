//! Windows-only, opt-in measurement. The short CI check never sleeps here.
mod metrics;

use crate::{shutdown, tray};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::{sleep, timeout},
};

type Check = Result<(), Box<dyn std::error::Error + Send + Sync>>;

pub(super) struct Probe {
    seconds: u64,
    next: AtomicU8,
    warm: OnceLock<u64>,
    growth: OnceLock<f64>,
    cpu: OnceLock<f64>,
}

impl Probe {
    pub(super) fn new(seconds: u64) -> Self {
        Self {
            seconds,
            next: AtomicU8::new(0),
            warm: OnceLock::new(),
            growth: OnceLock::new(),
            cpu: OnceLock::new(),
        }
    }

    pub(super) fn report(&self) {
        let growth = self.growth.get().expect("completed ten cycles");
        let cpu = self.cpu.get().expect("completed idle sample");
        println!(
            "JD-lifecycle cycles=10 idle_seconds={} private_growth_pct={growth:.3} cpu_one_core_pct={cpu:.3} restart=ok",
            self.seconds
        );
        if self.seconds == 300 {
            assert!(*cpu < 1.0, "tray CPU exceeded budget");
            assert!(*growth <= 10.0, "private memory exceeded budget");
        }
    }

    async fn idle(&self) -> Check {
        let duration = Duration::from_secs(self.seconds);
        println!("JD-lifecycle measuring hidden idle for {} s", self.seconds);
        let mut cpu = metrics::Cpu::default();
        let [initial_native, initial_webview] = cpu.seconds()?;
        let mut sampling = Duration::ZERO;
        let start = Instant::now();
        loop {
            let left = duration.saturating_sub(start.elapsed());
            sleep(left.min(Duration::from_secs(30))).await;
            let sample = Instant::now();
            let [native, webview] = cpu.seconds()?;
            sampling += sample.elapsed();
            let elapsed = start.elapsed();
            if elapsed >= duration {
                let native = native - initial_native;
                let webview = webview - initial_webview;
                let used = native + webview;
                let percent = 100.0 * used / elapsed.as_secs_f64();
                println!("JD-lifecycle native_cpu_seconds={native:.4} webview_cpu_seconds={webview:.4} sampler_wall_ms={:.2}", sampling.as_secs_f64() * 1000.0);
                println!("JD-lifecycle idle_cpu_seconds={used:.4} elapsed={elapsed:?} one_core_pct={percent:.3}");
                self.cpu.set(percent).map_err(|_| "duplicate idle sample")?;
                break;
            }
        }
        metrics::private_bytes("idle")?;
        Ok(())
    }
}

async fn renderer(window: &WebviewWindow) -> Check {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows_core::{Interface, BOOL};

    let (send, receive) = tokio::sync::oneshot::channel();
    window.with_webview(move |platform| {
        // SAFETY: this callback runs on the controller's STA and both
        // outputs are local to the synchronous COM calls.
        let query = || unsafe {
            let controller = platform.controller();
            let view = controller.CoreWebView2()?.cast::<ICoreWebView2_3>()?;
            let mut visible = BOOL::default();
            let mut suspended = BOOL::default();
            controller.IsVisible(&mut visible)?;
            view.IsSuspended(&mut suspended)?;
            Ok::<_, windows_core::Error>((visible.as_bool(), suspended.as_bool()))
        };
        let _ = send.send(query());
    })?;
    let (visible, suspended) = timeout(Duration::from_secs(3), receive).await???;
    println!("JD-lifecycle webview_visible={visible} suspended={suspended}");
    if visible {
        return Err("WebView still visible while in tray".into());
    }
    Ok(())
}

async fn ready(port: u16) -> Check {
    let mut socket = tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let request = format!(
        "GET /api/v1/health/ready HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    socket.write_all(request.as_bytes()).await?;
    let mut response = [0; 12];
    socket.read_exact(&mut response).await?;
    if &response != b"HTTP/1.1 200" {
        return Err("server not ready in tray".into());
    }
    Ok(())
}

async fn retained(host: &shutdown::Host) -> Check {
    let profile = host.profile().ok_or("profile closed early")?;
    let title: String = sqlx::query_scalar("SELECT title FROM Card WHERE id='probe'")
        .fetch_one(&profile.pool)
        .await?;
    if title != "Lifecycle retained" {
        return Err("expected the first edit and no later save".into());
    }
    Ok(())
}

async fn cycle(window: &WebviewWindow, n: u8) -> Check {
    let probe = window.state::<Probe>();
    if n > 11 || probe.next.fetch_add(1, Ordering::SeqCst) != n || !window.is_visible()? {
        return Err("invalid hide sequence".into());
    }
    if n > 0 {
        println!("JD-lifecycle resumed cycle={}", n - 1);
    }
    // Cycle zero warms up all resume paths. Capture both samples with the
    // same editor open and the same subscriptions, before the next hide.
    if n == 1 {
        probe
            .warm
            .set(metrics::private_bytes("warm")?)
            .map_err(|_| "duplicate warm sample")?;
    } else if n == 11 {
        let after = metrics::private_bytes("after_10")?;
        let before = *probe.warm.get().ok_or("missing warm sample")?;
        let growth = 100.0 * (after as f64 / before as f64 - 1.0);
        probe
            .growth
            .set(growth)
            .map_err(|_| "duplicate memory sample")?;
    }
    window.close()?;
    timeout(Duration::from_secs(15), async {
        while window.is_visible()? {
            sleep(Duration::from_millis(20)).await;
        }
        Ok::<(), tauri::Error>(())
    })
    .await??;
    let host = window.state::<shutdown::Host>();
    retained(&host).await?;
    sleep(Duration::from_millis(250)).await;
    if n == 11 {
        let port = host
            .api(|server| server.session.port)
            .ok_or("API stopped early")?;
        timeout(Duration::from_secs(4), ready(port)).await??;
        renderer(window).await?;
        probe.idle().await?;
        renderer(window).await?;
        timeout(Duration::from_secs(4), ready(port)).await??;
    }
    if window.is_visible()? {
        return Err("window reappeared during idle".into());
    }
    // The test window is offscreen. Avoid stealing keyboard focus.
    tray::reveal(window.app_handle(), false);
    window.eval(format!("window.__jdResume({n}, {})", probe.seconds))?;
    Ok(())
}

async fn quit(window: &WebviewWindow, edited_ms: u64) -> Check {
    let edited = UNIX_EPOCH
        .checked_add(Duration::from_millis(edited_ms))
        .ok_or("invalid timestamp")?;
    // A millisecond timestamp from JS can be just ahead of SystemTime.
    let target = edited
        .checked_add(Duration::from_millis(100))
        .ok_or("invalid deadline")?;
    sleep(target.duration_since(SystemTime::now()).unwrap_or_default()).await;
    retained(&window.state::<shutdown::Host>()).await?;
    let elapsed = SystemTime::now().duration_since(edited)?;
    if elapsed >= Duration::from_millis(400) {
        return Err("missed the edit debounce window".into());
    }
    println!("JD-lifecycle quit_after_edit_ms={}", elapsed.as_millis());
    window.state::<AtomicBool>().store(true, Ordering::SeqCst);
    shutdown::request(window.app_handle(), shutdown::Goal::Quit);
    Ok(())
}

pub(super) fn step(window: WebviewWindow, title: String) {
    if title.starts_with("JD-probe-") {
        return super::result(window, title);
    }
    tauri::async_runtime::spawn(async move {
        let result = if let Some(n) = title.strip_prefix("JD-hide-").and_then(|v| v.parse().ok()) {
            cycle(&window, n).await
        } else if let Some(ms) = title.strip_prefix("JD-quit-").and_then(|v| v.parse().ok()) {
            quit(&window, ms).await
        } else if let Some(stage) = title
            .strip_prefix("JD-failed-")
            .and_then(|v| v.parse::<u8>().ok())
        {
            eprintln!("Lifecycle WebView stage {stage} failed");
            Err("WebView assertion failed".into())
        } else {
            return;
        };
        if let Err(error) = result {
            eprintln!("Lifecycle probe failed: {error}");
            window.app_handle().exit(1);
        }
    });
}
