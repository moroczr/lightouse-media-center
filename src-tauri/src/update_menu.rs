use std::time::Duration;

use tauri::{menu::MenuItem, App, Emitter, Manager, State, WebviewWindow, Wry};

const CHECK_UPDATES: &str = "check-for-updates";

pub fn setup(app: &App) -> Result<(), Box<dyn std::error::Error>> {
    let item = MenuItem::with_id(
        app,
        CHECK_UPDATES,
        "Check for Updates…",
        false,
        None::<&str>,
    )?;
    let studio = app
        .get_webview_window("studio")
        .ok_or("Missing Studio window")?;

    #[cfg(target_os = "macos")]
    {
        let menu = app.menu().ok_or("Missing application menu")?;
        let items = menu.items()?;
        let app_menu = items
            .first()
            .and_then(|item| item.as_submenu())
            .ok_or("Missing app submenu")?;
        app_menu.insert(&item, 1)?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::menu::{Menu, Submenu};
        let help = Submenu::with_items(app, "Help", true, &[&item])?;
        studio.set_menu(Menu::with_items(app, &[&help])?)?;
    }

    studio.on_menu_event(|window, event| {
        if event.id().as_ref() == CHECK_UPDATES {
            let _ = window.unminimize();
            let _ = window.set_focus();
            let _ = window.emit_to("studio", CHECK_UPDATES, ());
        }
    });
    app.manage(item);
    Ok(())
}

#[tauri::command]
pub fn enable_update_menu(
    window: WebviewWindow,
    item: State<'_, MenuItem<Wry>>,
    label: String,
) -> Result<(), String> {
    if window.label() != "studio" {
        return Err("This control is available in Studio.".into());
    }
    item.set_text(label)
        .and_then(|()| item.set_enabled(true))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn update_manifest_missing(window: WebviewWindow) -> Result<bool, String> {
    if window.label() != "studio" {
        return Err("This control is available in Studio.".into());
    }
    let endpoint = window.app_handle().config().plugins.0["updater"]["endpoints"][0]
        .as_str()
        .ok_or("Missing update manifest URL")?;
    let response = reqwest::Client::new()
        .head(endpoint)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    Ok(response.status() == reqwest::StatusCode::NOT_FOUND)
}
