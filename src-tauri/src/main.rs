#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod library;
mod presentation;
mod update_menu;

use library::Library;
use presentation::Presentation;
use tauri::Manager;

#[cfg(target_os = "macos")]
fn release_media_shortcut() {
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;

    // Leave Window > Minimize available, but let Studio handle Command+M.
    let main_thread = MainThreadMarker::new().expect("setup runs on the main thread");
    if let Some(menu) = NSApplication::sharedApplication(main_thread).windowsMenu() {
        for item in menu.itemArray().iter() {
            if item.action() == Some(sel!(performMiniaturize:)) {
                item.setKeyEquivalent(&NSString::from_str(""));
            }
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            update_menu::setup(app)?;
            #[cfg(target_os = "macos")]
            release_media_shortcut();
            let directory = app.path().app_data_dir()?;
            let bibles = app.path().home_dir()?.join(".verse-database");
            let library = Library::open(&directory, bibles)?;
            app.manage(Presentation::new(library.load_fade()?));
            app.manage(library::transfer::Transfer::default());
            app.manage(library);
            Ok(())
        })
        .on_window_event(presentation::window_event)
        .invoke_handler(tauri::generate_handler![
            update_menu::enable_update_menu,
            update_menu::update_manifest_missing,
            library::transfer::close_workspace_preview,
            library::transfer::workspace_preview,
            library::transfer::workspace_export,
            library::transfer::workspace_import,
            library::workspaces::list_workspaces,
            library::workspaces::create_workspace,
            library::workspaces::rename_workspace,
            library::workspaces::select_workspace,
            library::workspaces::delete_workspace,
            library::load_project,
            library::save_project,
            library::load_kiosk_background,
            library::pick_kiosk_background,
            library::save_kiosk_background,
            library::slide_settings::load_slide_settings,
            library::slide_settings::save_default_slide_theme,
            library::slide_settings::add_slide_background,
            library::bible_settings::load_bible_settings,
            library::bible_settings::save_bible_settings,
            library::bible_settings::import_bible,
            library::bible_downloads::fetch_bible_catalog,
            library::bible_downloads::download_bible,
            library::bible_settings::remove_bible,
            library::books,
            library::verses,
            library::bible_search_data,
            library::pick_folder,
            library::pick_media,
            library::list_media,
            library::authorize_media,
            presentation::list_displays,
            presentation::kiosk_open,
            presentation::open_kiosk,
            presentation::close_kiosk,
            presentation::get_stage,
            presentation::present,
            presentation::set_blackout,
            presentation::control_playback,
            presentation::report_playback,
        ])
        .run(tauri::generate_context!())
        .expect("Lighthouse Media Center could not start");
}
