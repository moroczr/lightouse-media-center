use super::*;
use crate::presentation::Presentation;

pub(super) const EMPTY_PROJECT: &str = r#"{"version":1,"displayId":null,"sources":[],"playlists":[],"textLibrary":[],"slideLibraries":[]}"#;

pub(super) fn initialize(db: &mut Connection) -> rusqlite::Result<()> {
    db.pragma_update(None, "foreign_keys", true)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS workspace_import_media (
            path TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, bytes INTEGER NOT NULL,
            modified TEXT NOT NULL
        );",
    )?;
    let migrated: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'workspace_selection')",
        [],
        |row| row.get(0),
    )?;
    if migrated {
        return initialize_background_thumbnails(db);
    }

    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY, project TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS playback_preferences (id INTEGER PRIMARY KEY, fade INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS kiosk_background
            (id INTEGER PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL);",
    )?;
    bible_settings::initialize(&tx)?;
    slide_settings::initialize(&tx)?;
    tx.execute_batch(
        "ALTER TABLE workspace RENAME TO old_workspace;
         ALTER TABLE playback_preferences RENAME TO old_playback_preferences;
         ALTER TABLE kiosk_background RENAME TO old_kiosk_background;
         ALTER TABLE bible_preferences RENAME TO old_bible_preferences;
         ALTER TABLE slide_theme_defaults RENAME TO old_slide_theme_defaults;
         ALTER TABLE slide_backgrounds RENAME TO old_slide_backgrounds;
         CREATE TABLE workspace (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT CHECK (name IS NULL OR length(trim(name)) BETWEEN 1 AND 120),
            project TEXT NOT NULL
         );
         CREATE TABLE workspace_selection (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            workspace_id INTEGER REFERENCES workspace(id) ON DELETE SET NULL
         );
         CREATE TABLE playback_preferences (
            id INTEGER PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
            fade INTEGER NOT NULL
         );
         CREATE TABLE kiosk_background (
            id INTEGER PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
            name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL
         );
         CREATE TABLE bible_preferences (
            id INTEGER PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
            preferences TEXT NOT NULL
         );
         CREATE TABLE slide_backgrounds (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL,
            workspace_id INTEGER NOT NULL REFERENCES workspace(id) ON DELETE CASCADE
         );
         CREATE TABLE slide_theme_defaults (
            workspace_id INTEGER NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('text', 'scripture')),
            theme TEXT, PRIMARY KEY (workspace_id, kind)
         );",
    )?;
    // The setup screen names this record while preserving a previous installation's data.
    tx.execute(
        "INSERT INTO workspace (id, project) VALUES (1, COALESCE((SELECT project FROM old_workspace WHERE id = 1), ?1))",
        [EMPTY_PROJECT],
    )?;
    tx.execute_batch(
        "INSERT INTO workspace_selection VALUES (1, 1);
         INSERT INTO playback_preferences SELECT * FROM old_playback_preferences;
         INSERT INTO kiosk_background SELECT * FROM old_kiosk_background;
         INSERT INTO bible_preferences SELECT * FROM old_bible_preferences;
         INSERT INTO slide_backgrounds SELECT *, 1 FROM old_slide_backgrounds;
         INSERT INTO slide_theme_defaults SELECT 1, kind, theme FROM old_slide_theme_defaults;
         DROP TABLE old_workspace;
         DROP TABLE old_playback_preferences;
         DROP TABLE old_kiosk_background;
         DROP TABLE old_bible_preferences;
         DROP TABLE old_slide_backgrounds;
         DROP TABLE old_slide_theme_defaults;
         DROP TABLE slide_preferences;",
    )?;
    tx.commit()?;
    initialize_background_thumbnails(db)
}

fn initialize_background_thumbnails(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS slide_background_thumbnails (
            id INTEGER PRIMARY KEY REFERENCES slide_backgrounds(id) ON DELETE CASCADE,
            mime TEXT NOT NULL, data BLOB NOT NULL
        );",
    )
}

#[derive(Serialize)]
pub struct Workspace {
    id: i64,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceList {
    current_id: Option<i64>,
    workspaces: Vec<Workspace>,
}

pub(super) fn name(value: &str) -> CommandResult<&str> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 120 || value.chars().any(char::is_control) {
        return Err("Enter a workspace name of up to 120 characters.".into());
    }
    Ok(value)
}

pub(super) fn current_id(db: &Connection) -> CommandResult<Option<i64>> {
    db.query_row(
        "SELECT workspace_id FROM workspace_selection WHERE singleton = 1",
        [],
        |row| row.get(0),
    )
    .map_err(message)
}

pub(super) fn select(db: &Connection, id: i64) -> CommandResult<()> {
    db.execute(
        "UPDATE workspace_selection SET workspace_id = ?1 WHERE singleton = 1",
        [id],
    )
    .map_err(message)?;
    Ok(())
}

pub(super) fn create(db: &Connection, name: &str) -> CommandResult<i64> {
    db.execute(
        "INSERT INTO workspace (name, project) VALUES (?1, ?2)",
        params![name, EMPTY_PROJECT],
    )
    .map_err(message)?;
    let id = db.last_insert_rowid();
    bible_settings::BiblePreferences::write(db, id, vec![], None)?;
    Ok(id)
}

fn list(db: &Connection) -> CommandResult<WorkspaceList> {
    let mut statement = db.prepare("SELECT id, name FROM workspace WHERE name IS NOT NULL ORDER BY name COLLATE NOCASE, id")
        .map_err(message)?;
    let workspaces = statement
        .query_map([], |row| {
            Ok(Workspace {
                id: row.get(0)?,
                name: row.get(1)?,
            })
        })
        .map_err(message)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(message)?;
    let current_id =
        current_id(db)?.filter(|id| workspaces.iter().any(|workspace| workspace.id == *id));
    Ok(WorkspaceList {
        current_id,
        workspaces,
    })
}

#[derive(Default, Serialize)]
pub struct WorkspaceChange {
    warnings: Vec<String>,
}

impl WorkspaceChange {
    fn record(&mut self, result: CommandResult<()>) {
        if let Err(error) = result {
            self.warnings.push(error);
        }
    }
}

fn refresh(app: &AppHandle, library: &Library, presentation: &Presentation) -> WorkspaceChange {
    let mut result = WorkspaceChange::default();
    result.record(library.picks().map(|mut picks| *picks = Picks::default()));
    let fade = library.load_fade().unwrap_or_else(|error| {
        result.warnings.push(error);
        false
    });
    result.record(presentation.reset(app, fade));
    if let Some(kiosk) = app.get_webview_window("kiosk") {
        result.record(kiosk.destroy().map_err(message));
    }
    result.record(app.emit("slide-settings-updated", ()).map_err(message));
    result.record(library.kiosk_background().and_then(|background| {
        app.emit("kiosk-background-updated", background).map_err(message)
    }));
    result
}

#[tauri::command]
pub fn list_workspaces(
    window: WebviewWindow,
    library: State<'_, Library>,
) -> CommandResult<WorkspaceList> {
    studio_only(&window)?;
    let db = library.db()?;
    list(&db)
}

#[tauri::command]
pub fn create_workspace(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    presentation: State<'_, Presentation>,
    name: String,
) -> CommandResult<WorkspaceChange> {
    studio_only(&window)?;
    let name = self::name(&name)?;
    {
        let mut db = library.db()?;
        let tx = db.transaction().map_err(message)?;
        let pending = tx
            .query_row("SELECT id FROM workspace WHERE name IS NULL", [], |row| {
                row.get::<_, i64>(0)
            })
            .optional()
            .map_err(message)?;
        let id = if let Some(id) = pending {
            tx.execute(
                "UPDATE workspace SET name = ?1 WHERE id = ?2",
                params![name, id],
            )
            .map_err(message)?;
            id
        } else {
            create(&tx, name)?
        };
        select(&tx, id)?;
        if pending.is_some() {
            let prefs = bible_settings::read_preferences(&tx)?;
            bible_settings::persist_preferences(
                &tx,
                bible_settings::settings(bible_settings::catalog(&library, &tx)?, &prefs),
            )?;
        }
        tx.commit().map_err(message)?;
    }
    Ok(refresh(&app, &library, &presentation))
}

#[tauri::command]
pub fn rename_workspace(
    window: WebviewWindow,
    library: State<'_, Library>,
    id: i64,
    name: String,
) -> CommandResult<()> {
    studio_only(&window)?;
    if library
        .db()?
        .execute(
            "UPDATE workspace SET name = ?1 WHERE id = ?2 AND name IS NOT NULL",
            params![self::name(&name)?, id],
        )
        .map_err(message)?
        == 0
    {
        return Err("Workspace is unavailable.".into());
    }
    Ok(())
}

#[tauri::command]
pub fn select_workspace(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    presentation: State<'_, Presentation>,
    id: i64,
) -> CommandResult<WorkspaceChange> {
    studio_only(&window)?;
    {
        let db = library.db()?;
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM workspace WHERE id = ?1 AND name IS NOT NULL)",
                [id],
                |row| row.get(0),
            )
            .map_err(message)?;
        if !exists {
            return Err("Workspace is unavailable.".into());
        }
        if current_id(&db)? == Some(id) {
            return Ok(WorkspaceChange::default());
        }
        select(&db, id)?;
    }
    Ok(refresh(&app, &library, &presentation))
}

fn modified_marker(metadata: &fs::Metadata) -> Option<String> {
    metadata.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()
        .map(|time| time.as_nanos().to_string())
}

pub(super) fn track_imported_media<'a>(
    db: &Connection,
    id: i64,
    files: impl Iterator<Item = &'a Path>,
) -> CommandResult<()> {
    for path in files {
        let metadata = path.metadata().map_err(message)?;
        if let Some(modified) = modified_marker(&metadata) {
            db.execute(
                "INSERT INTO workspace_import_media VALUES (?1, ?2, ?3, ?4)",
                params![path_string(path)?, id, metadata.len(), modified],
            ).map_err(message)?;
        }
    }
    Ok(())
}

fn reclaimable_media(library: &Library, db: &Connection, deleting: i64) -> CommandResult<Vec<(PathBuf, u64)>> {
    let mut referenced = Picks::default();
    let mut projects = db.prepare("SELECT project FROM workspace WHERE id <> ?1").map_err(message)?;
    let rows = projects.query_map([deleting], |row| row.get::<_, String>(0)).map_err(message)?;
    for row in rows {
        let project = serde_json::from_str(&row.map_err(message)?).map_err(message)?;
        let paths = Library::project_paths(&project)?;
        referenced.files.extend(paths.files.into_iter().map(|path| dunce::canonicalize(&path).unwrap_or(path)));
        referenced.folders.extend(paths.folders.into_iter().map(|path| dunce::canonicalize(&path).unwrap_or(path)));
    }
    {
        let picks = library.picks()?;
        referenced.files.extend(picks.files.iter().cloned());
        referenced.folders.extend(picks.folders.iter().cloned());
    }

    let mut owned = db.prepare(
        "SELECT path, bytes, modified FROM workspace_import_media
         WHERE workspace_id = ?1 OR workspace_id NOT IN (SELECT id FROM workspace)",
    ).map_err(message)?;
    let rows = owned.query_map([deleting], |row| {
        Ok((PathBuf::from(row.get::<_, String>(0)?), row.get::<_, u64>(1)?, row.get::<_, String>(2)?))
    }).map_err(message)?;
    let root = library.directory.join("workspaces");
    let canonical_root = dunce::canonicalize(&library.directory).ok().map(|directory| directory.join("workspaces"));
    let mut files = Vec::new();
    for row in rows {
        let (path, size, modified) = row.map_err(message)?;
        let (Ok(relative), Ok(canonical), Ok(metadata), Some(canonical_root)) = (
            path.strip_prefix(&root), dunce::canonicalize(&path),
            path.symlink_metadata(), &canonical_root,
        ) else { continue };
        if canonical != canonical_root.join(relative)
            || !metadata.is_file()
            || metadata.len() != size
            || modified_marker(&metadata).as_deref() != Some(&modified)
            || referenced.files.contains(&canonical)
            || referenced.folders.iter().any(|folder| canonical.starts_with(folder))
        {
            continue;
        }
        files.push((path, size));
    }
    Ok(files)
}

#[tauri::command]
pub fn workspace_delete_media_bytes(
    window: WebviewWindow,
    library: State<'_, Library>,
    id: i64,
) -> CommandResult<u64> {
    studio_only(&window)?;
    Ok(reclaimable_media(&library, &*library.db()?, id)?.iter().map(|(_, size)| size).sum())
}

fn remove_import_media(library: &Library) -> CommandResult<()> {
    let db = library.db()?;
    // Only orphaned entries are eligible once the workspace deletion has committed.
    let files = reclaimable_media(library, &db, -1)?;
    let mut failure = None;
    for (path, _) in files {
        if let Err(error) = fs::remove_file(&path) {
            failure = Some(format!("Could not remove imported media: {}: {error}", path.display()));
            continue;
        }
        db.execute("DELETE FROM workspace_import_media WHERE path = ?1", [path_string(&path)?])
            .map_err(message)?;
        let root = library.directory.join("workspaces");
        let mut parent = path.parent();
        while let Some(folder) = parent.filter(|folder| *folder != root) {
            if fs::remove_dir(folder).is_err() { break }
            parent = folder.parent();
        }
    }
    failure.map_or(Ok(()), Err)
}

#[tauri::command]
pub fn delete_workspace(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    presentation: State<'_, Presentation>,
    id: i64,
    remove_media: bool,
) -> CommandResult<WorkspaceChange> {
    studio_only(&window)?;
    let was_current = {
        let mut db = library.db()?;
        let tx = db.transaction().map_err(message)?;
        let was_current = current_id(&tx)? == Some(id);
        tx.execute(
            "DELETE FROM workspace WHERE id = ?1 AND name IS NOT NULL",
            [id],
        )
        .map_err(message)?;
        if was_current {
            let next = tx.query_row("SELECT id FROM workspace WHERE name IS NOT NULL ORDER BY name COLLATE NOCASE, id LIMIT 1", [], |row| row.get(0))
                .optional().map_err(message)?;
            if let Some(next) = next {
                select(&tx, next)?;
            }
        }
        if !remove_media {
            tx.execute("DELETE FROM workspace_import_media WHERE workspace_id = ?1", [id])
                .map_err(message)?;
        }
        tx.commit().map_err(message)?;
        was_current
    };
    let mut result = if was_current {
        refresh(&app, &library, &presentation)
    } else {
        WorkspaceChange::default()
    };
    if remove_media {
        result.record(remove_import_media(&library));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_the_unnamed_workspace_and_scopes_settings_to_its_id() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"
            CREATE TABLE workspace (id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL);
            INSERT INTO workspace VALUES (1, '{"version":1}');
            CREATE TABLE playback_preferences (id INTEGER PRIMARY KEY CHECK(id=1), fade INTEGER NOT NULL);
            INSERT INTO playback_preferences VALUES (1, 1);
            CREATE TABLE slide_preferences (id INTEGER PRIMARY KEY, default_theme TEXT NOT NULL);
            INSERT INTO slide_preferences VALUES (1, 'forest');
        "#).unwrap();

        initialize(&mut db).unwrap();
        assert!(list(&db).unwrap().workspaces.is_empty());
        assert_eq!(current_id(&db).unwrap(), Some(1));
        db.execute("UPDATE workspace SET name = 'First' WHERE id = 1", [])
            .unwrap();
        let second = create(&db, "Second").unwrap();
        select(&db, second).unwrap();

        initialize(&mut db).unwrap();
        let list = list(&db).unwrap();
        assert_eq!(list.current_id, Some(second));
        assert_eq!(list.workspaces.len(), 2);
        let counts: (i64, i64) = db
            .query_row(
                "
            SELECT (SELECT count(*) FROM slide_theme_defaults WHERE workspace_id = 1),
                   (SELECT count(*) FROM playback_preferences WHERE id = ?1)",
                [second],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(counts, (2, 0));
        assert_eq!(
            db.query_row("SELECT project FROM workspace WHERE id = 1", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            r#"{"version":1}"#
        );
        db.execute("DELETE FROM workspace WHERE id = 1", [])
            .unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM slide_theme_defaults", [], |row| row
                .get::<_, i64>(
                0
            ))
            .unwrap(),
            0
        );
    }
}

#[cfg(test)]
#[test]
fn reclaims_only_unchanged_owned_media_after_the_last_workspace_reference_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let library = Library::open(dir.path(), dir.path().join("bibles")).unwrap();
    let folder = dir.path().join("workspaces/1/media");
    fs::create_dir_all(&folder).unwrap();
    let imported = folder.join("imported.mp4");
    let edited = folder.join("edited.mp4");
    let added = folder.join("user-added.mp4");
    for path in [&imported, &edited, &added] {
        fs::write(path, "video").unwrap();
    }
    {
        let db = library.db().unwrap();
        let other = create(&db, "Other").unwrap();
        let mut project: Value = serde_json::from_str(EMPTY_PROJECT).unwrap();
        project["sources"] = serde_json::json!([{"id":"shared","name":"Shared","path":folder}]);
        db.execute("UPDATE workspace SET project=?1 WHERE id=?2", params![project.to_string(), other]).unwrap();
        track_imported_media(&db, 1, [&imported, &edited].into_iter().map(PathBuf::as_path)).unwrap();
        db.execute("DELETE FROM workspace WHERE id = 1", []).unwrap();
    }
    fs::write(&edited, "edited video").unwrap();
    remove_import_media(&library).unwrap();
    assert!(imported.exists());
    library.db().unwrap().execute("DELETE FROM workspace", []).unwrap();
    remove_import_media(&library).unwrap();
    assert!(!imported.exists());
    assert!(edited.exists() && added.exists());
}
