use tauri::WebviewWindowBuilder;

fn profile_identifier(identifier: &str, development: bool) -> String {
    if development {
        format!("{identifier}-dev")
    } else {
        identifier.to_owned()
    }
}

pub fn run() {
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = profile_identifier(
        &config.identifier,
        cfg!(debug_assertions) || tauri::is_dev(),
    );

    tauri::Builder::default()
        .setup(|app| {
            let main = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or("Missing main window configuration")?;
            WebviewWindowBuilder::from_config(app, main)?.build()?;
            Ok(())
        })
        .run(context)
        .expect("Failed to start Janosik Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_development_and_release_profiles() {
        let id = "io.github.vitalytolstik.janosik";
        assert_eq!(profile_identifier(id, false), id);
        assert_eq!(profile_identifier(id, true), format!("{id}-dev"));
    }
}
