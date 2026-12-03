use super::*;
use std::collections::{BTreeMap, HashSet};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use tauri_plugin_dialog::DialogExt;

mod archive;
mod catalog;
mod files;
mod manifest;
mod portable;

use catalog::*;
use files::*;
use manifest::*;

type Result<T> = CommandResult<T>;

#[derive(Default)]
pub struct Transfer {
    sequence: AtomicU64,
    current: Mutex<Option<(u64, archive::Archive, portable::Import)>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: u64,
    name: String,
    packed_media: bool,
}

mod import_session {
    use super::*;

    pub(super) fn take(
        transfer: &Transfer,
        token: u64,
    ) -> Result<(archive::Archive, portable::Import)> {
        let mut current = transfer.current.lock().map_err(message)?;
        if current.as_ref().is_some_and(|(id, _, _)| *id == token) {
            let (_, zip, index) = current.take().unwrap();
            Ok((zip, index))
        } else {
            Err("Reopen the import preview.".into())
        }
    }
}

#[tauri::command]
pub fn close_workspace_preview(
    window: WebviewWindow,
    transfer: State<'_, Transfer>,
    token: u64,
) -> Result<()> {
    studio_only(&window)?;
    let _ = import_session::take(&transfer, token);
    Ok(())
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
    transfer: State<'_, Transfer>,
    title: String,
) -> Result<Option<Preview>> {
    studio_only(&window)?;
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
    let path = picked.into_path().map_err(message)?;
    let (zip, index) = portable::open(&path)?;
    let (name, packed_media) = match &index {
        portable::Import::Complete(index) => (index.name.clone(), index.packed_media),
        portable::Import::Legacy(index) => (
            path.file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("Imported Workspace")
                .chars()
                .take(120)
                .collect(),
            !index.sources.is_empty(),
        ),
    };
    let token = transfer.sequence.fetch_add(1, Ordering::Relaxed);
    *transfer.current.lock().map_err(message)? = Some((token, zip, index));
    Ok(Some(Preview {
        token,
        name,
        packed_media,
    }))
}

#[tauri::command]
pub async fn workspace_export(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    workspace_id: i64,
    pack_media: bool,
    project: Value,
    title: String,
) -> Result<bool> {
    studio_only(&window)?;
    let name: String = library
        .db()?
        .query_row(
            "SELECT name FROM workspace WHERE id = ?1",
            [workspace_id],
            |row| row.get(0),
        )
        .map_err(message)?;
    let file_name = folder_alias(&name, &mut HashSet::new());
    let Some(picked) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title)
        .set_file_name(format!("{file_name}.lhworkspace"))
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
    tauri::async_runtime::spawn_blocking(move || {
        portable::write(
            &app.state::<Library>(),
            project,
            workspace_id,
            pack_media,
            &path,
        )
    })
    .await
    .map_err(message)??;
    Ok(true)
}

#[tauri::command]
pub async fn workspace_import(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    transfer: State<'_, Transfer>,
    token: u64,
    name: String,
) -> Result<()> {
    studio_only(&window)?;
    let name = workspaces::name(&name)?.to_owned();
    let (mut zip, index) = import_session::take(&transfer, token)?;
    if let portable::Import::Complete(index) = &index {
        let (preferred, required) = index.network_editions(&library, &zip)?;
        bible_downloads::download_missing(&library, &required, true).await?;
        // Use the archive copy if the catalog is unavailable or the edition is a local import.
        let _ = bible_downloads::download_missing(&library, &preferred, false).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let library = app.state::<Library>();
        match index {
            portable::Import::Complete(index) => {
                portable::restore(&library, &mut zip, index, &name)
            }
            portable::Import::Legacy(index) => {
                archive::restore_legacy(&library, &mut zip, index, &name)
            }
        }
    })
    .await
    .map_err(message)?
}

#[cfg(test)]
mod tests;
