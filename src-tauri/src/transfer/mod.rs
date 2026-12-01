use super::*;
use std::collections::{BTreeMap, HashSet};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use tauri_plugin_dialog::DialogExt;
mod manifest;
use manifest::*;
mod catalog;
use catalog::*;
mod files;
use files::*;
mod archive;

type Result<T> = CommandResult<T>;

enum Session {
    Export(Catalog),
    Import {
        zip: archive::Archive,
        manifest: Manifest,
        snapshot: Option<Value>,
    },
}
#[derive(Default)]
pub struct Transfer {
    sequence: AtomicU64,
    current: Mutex<Option<(u64, Session)>>,
}
#[tauri::command]
pub fn close_workspace_preview(
    window: WebviewWindow,
    transfer: State<'_, Transfer>,
    token: u64,
) -> Result<()> {
    studio_only(&window)?;
    let mut current = transfer.current.lock().map_err(message)?;
    if current.as_ref().is_some_and(|(id, _)| *id == token) {
        *current = None;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: u64,
    manifest: Manifest,
    destination: String,
    warnings: Vec<String>,
}
fn default_folder(app: &AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(message)?
        .join("Imported Media"))
}
pub(super) fn retained_media(source: &Value) -> Result<BTreeMap<String, String>> {
    source
        .get("retainedMedia")
        .map(|v| serde_json::from_value(v.clone()).map_err(message))
        .transpose()
        .map(Option::unwrap_or_default)
}
fn relative_path(path: &Path, root: &Path) -> Result<String> {
    path.strip_prefix(root)
        .map_err(message)?
        .iter()
        .map(|p| p.to_str().ok_or_else(|| "Invalid media name.".into()))
        .collect::<Result<Vec<_>>>()
        .map(|parts| parts.join("/"))
}
#[tauri::command]
pub async fn workspace_preview(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    transfer: State<'_, Transfer>,
    mode: String,
    project: Value,
    title: String,
) -> Result<Option<Preview>> {
    studio_only(&window)?;
    let session = match mode.as_str() {
        "export" => Session::Export(Catalog::load(&library, &project)?),
        "import" => {
            let Some(picked) = app
                .dialog()
                .file()
                .set_parent(&window)
                .set_title(title)
                .add_filter("Lighthouse Workspace", &["lhworkspace"])
                .blocking_pick_file()
            else {
                return Ok(None);
            };
            let (zip, manifest) = archive::open(&picked.into_path().map_err(message)?)?;
            Session::Import {
                zip,
                manifest,
                snapshot: library.project()?,
            }
        }
        _ => return Err("Invalid workspace action.".into()),
    };
    let (index, warnings) = match &session {
        Session::Export(c) => (&c.manifest, c.warnings.clone()),
        Session::Import { manifest, .. } => (manifest, vec![]),
    };
    let mut manifest = index.clone();
    manifest.backgrounds.clear();
    let token = transfer.sequence.fetch_add(1, Ordering::Relaxed);
    let preview = Preview {
        token,
        manifest,
        warnings,
        destination: path_string(&default_folder(&app)?)?,
    };
    *transfer.current.lock().map_err(message)? = Some((token, session));
    Ok(Some(preview))
}
#[tauri::command]
pub async fn workspace_export(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    transfer: State<'_, Transfer>,
    token: u64,
    selected: HashSet<String>,
    title: String,
) -> Result<bool> {
    studio_only(&window)?;
    let Some(picked) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title)
        .set_file_name("Workspace.lhworkspace")
        .add_filter("Lighthouse Workspace", &["lhworkspace"])
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let mut path = picked.into_path().map_err(message)?;
    if path.extension().is_none() {
        path.set_extension("lhworkspace");
    }
    if !archive::has_extension(&path) {
        return Err("Choose a .lhworkspace file.".into());
    }
    let state = transfer.current.lock().map_err(message)?;
    let Some((_, Session::Export(catalog))) = state.as_ref().filter(|(id, _)| *id == token) else {
        return Err("Reopen the export preview.".into());
    };
    archive::write(
        &library,
        catalog,
        catalog.manifest.selected(&selected)?,
        &path,
    )?;
    Ok(true)
}
#[tauri::command]
pub async fn workspace_import(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    transfer: State<'_, Transfer>,
    token: u64,
    selected: HashSet<String>,
    destination: String,
    project: Value,
) -> Result<Value> {
    studio_only(&window)?;
    let mut state = transfer.current.lock().map_err(message)?;
    let Some((
        _,
        Session::Import {
            zip,
            manifest,
            snapshot,
        },
    )) = state.as_mut().filter(|(id, _)| *id == token)
    else {
        return Err("Reopen the import preview.".into());
    };
    let dest = PathBuf::from(destination);
    if dest != default_folder(&app)? && !library.picks()?.folders.contains(&dest) {
        return Err("Choose an import folder.".into());
    }
    if *snapshot != library.project()? {
        return Err("The workspace changed. Reopen the import preview.".into());
    }
    let result = archive::restore(&library, zip, manifest.selected(&selected)?, project, &dest)?;
    *state = None;
    Ok(result)
}

#[cfg(test)]
mod tests;
