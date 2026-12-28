use super::*;
use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
};

fn local_url() -> Url {
    if tauri::is_dev() {
        "http://127.0.0.1:1420/"
    } else if cfg!(target_os = "windows") {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    }
    .parse()
    .unwrap()
}

fn invoke(
    window: &WebviewWindow<MockRuntime>,
    url: Url,
    cmd: &str,
) -> Result<InvokeResponseBody, Value> {
    invoke_json(window, url, cmd, json!({}))
}

fn invoke_json(
    window: &WebviewWindow<MockRuntime>,
    url: Url,
    cmd: &str,
    body: Value,
) -> Result<InvokeResponseBody, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url,
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
}

#[tokio::test]
async fn ipc_is_local_to_main_and_waits_for_a_session() {
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![
            desktop_bootstrap,
            desktop_save_board_file,
            open_video,
            crate::shutdown::desktop_action,
            crate::shutdown::drafts::desktop_drafts
        ])
        .build(tauri::generate_context!())
        .unwrap();
    // The mock has no browser data. Avoid creating a real Windows profile.
    let main = WebviewWindowBuilder::from_config(&app, &app.config().app.windows[0])
        .unwrap()
        .data_directory(std::env::temp_dir())
        .build()
        .unwrap();
    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .data_directory(std::env::temp_dir())
        .build()
        .unwrap();
    let command = "desktop_bootstrap";
    assert_eq!(
        invoke(&main, local_url(), command).err(),
        Some(json!("api_not_ready"))
    );
    app.manage(crate::api::Server::test_fixture(
        DesktopSession {
            port: 3848,
            access_token: "test-only".into(),
        },
        tokio::spawn(std::future::pending()),
    ));
    let result = invoke(&main, local_url(), command)
        .unwrap()
        .deserialize::<Value>()
        .unwrap();
    assert_eq!(
        result,
        json!({
            "port":3848, "accessToken":"test-only", "mcpEndpointChanged":false,
            "nativeExport":cfg!(target_os = "linux")
        })
    );
    // Only the local Linux main window can reach the picker. This mock has
    // no profile, so even that call returns before displaying any dialog.
    let export = "desktop_save_board_file";
    let file = json!({"boardId":"board","filename":"board.json","local":false});
    let unavailable = json!({"code":"unavailable"});
    let result = invoke_json(&main, local_url(), export, file.clone())
        .err()
        .unwrap();
    assert_eq!(result == unavailable, cfg!(target_os = "linux"));
    for (window, url) in [
        (&other, local_url()),
        (&main, "https://example.invalid/".parse().unwrap()),
    ] {
        let denied = invoke_json(window, url, export, file.clone())
            .err()
            .unwrap();
        assert_ne!(denied, unavailable);
    }
    let denied = invoke(&other, local_url(), command).err().unwrap();
    assert_ne!(
        denied,
        json!("untrusted_window"),
        "ACL must reject before the handler"
    );
    assert!(invoke(&main, "https://example.invalid/".parse().unwrap(), command).is_err());
    for (name, body) in [
        (
            "desktop_action",
            json!({"action":{"type":"request","goal":"quit"}}),
        ),
        ("desktop_drafts", json!({"update":null})),
    ] {
        assert_eq!(
            invoke_json(&main, local_url(), name, body.clone()).err(),
            Some(json!("api_not_ready"))
        );
        for (window, url) in [
            (&other, local_url()),
            (&main, "https://example.invalid/".parse().unwrap()),
        ] {
            let denial = invoke_json(window, url, name, body.clone()).err().unwrap();
            assert_ne!(denial, json!("api_not_ready"));
            assert_ne!(denial, json!("untrusted_window"));
        }
    }
    // The mock has a session but no profile, so even an accepted invocation
    // cannot launch a player. Untrusted callers must fail before the handler.
    let args = json!({"attachmentId":"clip"});
    assert_eq!(
        invoke_json(&main, local_url(), "open_video", args.clone()).err(),
        Some(json!("api_not_ready"))
    );
    for (window, url) in [
        (&other, local_url()),
        (&main, "https://example.invalid/".parse().unwrap()),
    ] {
        let denied = invoke_json(window, url, "open_video", args.clone())
            .err()
            .unwrap();
        assert_ne!(denied, json!("api_not_ready"));
        assert_ne!(denied, json!("untrusted_window"));
    }
    for body in [
        json!({"path":"clip.mp4"}),
        json!({"command":"player","args":["clip.mp4"]}),
    ] {
        let missing = invoke_json(&main, local_url(), "open_video", body)
            .err()
            .unwrap();
        assert!(
            missing
                .as_str()
                .is_some_and(|msg| msg.contains("attachmentId")),
            "{missing}"
        );
    }
    for name in [
        "plugin:shell|execute",
        "plugin:shell|open",
        "plugin:opener|open_path",
        "plugin:sql|execute",
        "plugin:fs|read_file",
        "open_path",
    ] {
        assert!(invoke(&other, local_url(), name).is_err());
        assert!(invoke(&main, local_url(), name).is_err());
    }
    let server = app.state::<crate::api::Server>();
    server.task.abort();
    while !server.task.is_finished() {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        invoke(&main, local_url(), command).err(),
        Some(json!("api_not_ready"))
    );
}

#[test]
fn rejects_other_hosts_schemes_credentials_and_ports() {
    let dev = "http://127.0.0.1:1420/".parse().unwrap();
    assert!(trusted_origin(&dev, true));
    assert!(!trusted_origin(&dev, false));
    let embedded = if cfg!(target_os = "windows") {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    let packaged = embedded.parse().unwrap();
    assert!(trusted_origin(&packaged, false));
    assert!(!trusted_origin(&packaged, true));
    for raw in [
        "https://example.invalid/",
        "http://tauri.localhost.example.invalid/",
        "http://127.0.0.1:3847/",
        "http://127.0.0.1:1421/",
        "http://localhost:1420/",
        "http://user@127.0.0.1:1420/",
        "http://tauri.localhost:3847/",
        "tauri://other/",
        "tauri://user@localhost/",
        "file:///tmp/test",
        "data:text/html,test",
    ] {
        let url = raw.parse().unwrap();
        assert!(!trusted_origin(&url, true), "{raw}");
        assert!(!trusted_origin(&url, false), "{raw}");
    }
}

#[test]
fn connect_sources_match_the_native_port_list() {
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let app = &config["app"];
    assert_eq!(app["windows"][0]["create"], false);
    assert_eq!(app["security"]["capabilities"], json!(["main"]));
    assert_eq!(API_PORTS, [3847, 3848, 3849]);
    for key in ["csp", "devCsp"] {
        let policy = app["security"][key].as_str().unwrap();
        let connections: Vec<_> = policy
            .split(';')
            .map(str::trim)
            .filter_map(|s| s.strip_prefix("connect-src "))
            .collect();
        assert_eq!(connections.len(), 1);
        let mut expected = vec![
            "'self'".to_string(),
            "ipc:".to_string(),
            "http://ipc.localhost".to_string(),
        ];
        expected.extend(API_PORTS.map(|port| format!("http://127.0.0.1:{port}")));
        if key == "devCsp" {
            expected.push("ws://127.0.0.1:1420".to_string());
        }
        assert_eq!(
            connections[0].split_whitespace().collect::<Vec<_>>(),
            expected
        );
        assert!(policy.contains("frame-src 'none'"));
    }
}
