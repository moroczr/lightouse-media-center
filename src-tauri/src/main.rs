#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod library;
mod presentation;
mod update_menu;

use library::Library;
use presentation::Presentation;
use tauri::{Emitter, Manager};

#[cfg(windows)]
fn prevent_browser_reload(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use webview2_com::AcceleratorKeyPressedEventHandler;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VK_CONTROL, VK_F5, VK_MENU, VK_R,
    };

    let (sender, registration) = std::sync::mpsc::channel();
    window.with_webview(move |webview| {
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut key = 0;
                // WebView2 dispatches accelerators on the window's UI thread.
                unsafe {
                    args.VirtualKey(&mut key)?;
                    if key == u32::from(VK_F5.0)
                        || (key == u32::from(VK_R.0)
                            && GetKeyState(i32::from(VK_CONTROL.0)) < 0
                            && GetKeyState(i32::from(VK_MENU.0)) >= 0)
                    {
                        args.SetHandled(true)?;
                    }
                }
            }
            Ok(())
        }));
        // The controller owns the handler for the lifetime of this WebView.
        let mut token = 0;
        let result = unsafe {
            webview
                .controller()
                .add_AcceleratorKeyPressed(&handler, &mut token)
        };
        let _ = sender.send(result);
    })?;
    registration.recv()??;
    Ok(())
}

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

const STUDIO_CLOSE_REQUESTED: &str = "studio-close-requested";

#[derive(Default)]
struct StudioCloseGuard(std::sync::atomic::AtomicBool);

#[tauri::command]
fn enable_studio_close_guard(
    window: tauri::WebviewWindow,
    guard: tauri::State<'_, StudioCloseGuard>,
) -> Result<(), String> {
    library::studio_only(&window)?;
    guard.0.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

fn request_studio_close(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("studio").is_some()
        && app.state::<StudioCloseGuard>().0.load(std::sync::atomic::Ordering::Relaxed)
        && app.emit_to("studio", STUDIO_CLOSE_REQUESTED, ()).is_ok()
}

#[tauri::command]
fn close_studio(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<(), String> {
    library::studio_only(&window)?;
    app.exit(0);
    Ok(())
}

struct DataDirectoryLock(std::sync::Mutex<Option<std::fs::File>>);

fn lock_data_directory(directory: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::{fs, io};

    fs::create_dir_all(directory)?;
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("studio.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(fs::TryLockError::WouldBlock) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "Studio is already running for this data directory.",
        )),
        Err(fs::TryLockError::Error(error)) => Err(error),
    }
}

fn main() {
    let app = tauri::Builder::default()
        .manage(StudioCloseGuard::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let directory = app.path().app_data_dir()?;
            let lock = lock_data_directory(&directory)?;
            app.manage(DataDirectoryLock(std::sync::Mutex::new(Some(lock))));
            update_menu::setup(app)?;
            #[cfg(windows)]
            prevent_browser_reload(
                &app.get_webview_window("studio")
                    .ok_or("Missing Studio window")?,
            )?;
            #[cfg(target_os = "macos")]
            release_media_shortcut();
            let bibles = app.path().home_dir()?.join(".verse-database");
            let library = Library::open(&directory, bibles)?;
            app.manage(Presentation::new(library.load_fade()?));
            app.manage(library::transfer::Transfer::default());
            app.manage(library);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "studio" && request_studio_close(window.app_handle()) {
                    api.prevent_close();
                }
            }
            presentation::window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            close_studio,
            enable_studio_close_guard,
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
            library::workspaces::workspace_delete_media_bytes,
            library::load_project,
            library::save_project,
            library::load_kiosk_background,
            library::pick_kiosk_background,
            library::save_kiosk_background,
            library::slide_settings::load_slide_settings,
            library::slide_settings::load_slide_background,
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
            presentation::acknowledge_kiosk_stage,
            presentation::get_kiosk_history,
            presentation::record_kiosk_cue,
            presentation::present,
            presentation::set_blackout,
            presentation::update_live_theme,
            presentation::control_playback,
            presentation::report_image_error,
            presentation::report_playback,
        ])
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Lighthouse Media Center could not start: {error}");
            return;
        }
    };
    app.run(|app, event| match event {
        tauri::RunEvent::ExitRequested { code: None, api, .. } if request_studio_close(app) => {
            api.prevent_exit();
        }
        tauri::RunEvent::Exit => {
            // Tauri can launch the replacement process before this process fully exits.
            if let Some(lock) = app.try_state::<DataDirectoryLock>() {
                if let Ok(mut lock) = lock.0.lock() {
                    lock.take();
                }
            }
        }
        _ => {}
    });
}


#[cfg(test)]
mod tests {
    use super::lock_data_directory;

    #[test]
    fn only_one_studio_can_hold_the_data_directory() {
        let directory = tempfile::tempdir().unwrap();
        let lock = lock_data_directory(directory.path()).unwrap();
        let second = lock_data_directory(directory.path()).unwrap_err();
        assert_eq!(second.kind(), std::io::ErrorKind::AlreadyExists);
        drop(lock);
        assert!(lock_data_directory(directory.path()).is_ok());
    }
}
