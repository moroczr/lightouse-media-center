use super::{
    decode_background, image_url, message, studio_only, BackgroundImage, CommandResult, Library,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

#[derive(Serialize)]
struct SlideBackground {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct SlideDefaults {
    text: Option<String>,
    scripture: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SlideKind {
    Text,
    Scripture,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlideSettings {
    workspace_id: Option<i64>,
    default_themes: SlideDefaults,
    backgrounds: Vec<SlideBackground>,
}

pub(super) fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS slide_backgrounds (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            mime TEXT NOT NULL,
            data BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS slide_preferences (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            default_theme TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS slide_theme_defaults (
            kind TEXT PRIMARY KEY CHECK (kind IN ('text', 'scripture')),
            theme TEXT
        );
        INSERT OR IGNORE INTO slide_theme_defaults (kind, theme) VALUES
            ('text', (SELECT default_theme FROM slide_preferences WHERE id = 1)),
            ('scripture', (SELECT default_theme FROM slide_preferences WHERE id = 1));
        ",
    )
}

#[tauri::command]
pub fn load_slide_settings(
    window: WebviewWindow,
    library: State<'_, Library>,
) -> CommandResult<SlideSettings> {
    if window.label() != "kiosk" {
        studio_only(&window)?;
    }
    let db = library.db()?;
    let default_themes = db
        .query_row(
            "SELECT (SELECT theme FROM slide_theme_defaults WHERE kind = 'text' AND workspace_id = (SELECT workspace_id FROM workspace_selection)),
                    (SELECT theme FROM slide_theme_defaults WHERE kind = 'scripture' AND workspace_id = (SELECT workspace_id FROM workspace_selection))",
            [],
            |row| {
                Ok(SlideDefaults {
                    text: row.get(0)?,
                    scripture: row.get(1)?,
                })
            },
        )
        .map_err(message)?;
    let mut statement = db
        .prepare("SELECT id, name FROM slide_backgrounds WHERE workspace_id = (SELECT workspace_id FROM workspace_selection) ORDER BY id")
        .map_err(message)?;
    let backgrounds = statement
        .query_map([], |row| {
            let id: i64 = row.get(0)?;
            Ok(SlideBackground { id: format!("image:{id}"), name: row.get(1)? })
        })
        .map_err(message)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(message)?;
    Ok(SlideSettings {
        workspace_id: super::workspaces::current_id(&db)?,
        default_themes,
        backgrounds,
    })
}

#[tauri::command]
pub async fn load_slide_background(
    window: WebviewWindow,
    library: State<'_, Library>,
    id: String,
    workspace_id: i64,
    thumbnail: bool,
) -> CommandResult<String> {
    if window.label() != "kiosk" {
        studio_only(&window)?;
    }
    let id: i64 = id.strip_prefix("image:").and_then(|id| id.parse().ok())
        .ok_or("The selected slide theme is unavailable.")?;
    let (mime, data): (String, Vec<u8>) = {
        let db = library.db()?;
        db.query_row(
            "SELECT COALESCE(t.mime, b.mime), COALESCE(t.data, b.data)
             FROM slide_backgrounds b LEFT JOIN slide_background_thumbnails t ON t.id = b.id AND ?3
             WHERE b.id = ?1 AND b.workspace_id = ?2 AND b.workspace_id = (SELECT workspace_id FROM workspace_selection)",
            params![id, workspace_id, thumbnail],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(message)?
    };
    Ok(image_url(&mime, &data))
}

#[tauri::command]
pub fn save_default_slide_theme(
    window: WebviewWindow,
    library: State<'_, Library>,
    kind: SlideKind,
    theme: Option<String>,
) -> CommandResult<()> {
    studio_only(&window)?;
    let db = library.db()?;
    if let Some(theme) = theme.as_deref() {
        let available = matches!(
            theme,
            "plain" | "twilight" | "violet" | "midnight" | "forest" | "ember" | "slate"
        ) || db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM slide_backgrounds WHERE 'image:' || id = ?1 AND workspace_id = (SELECT workspace_id FROM workspace_selection))",
                [&theme],
                |row| row.get::<_, bool>(0),
            )
            .map_err(message)?;
        if !available {
            return Err("The selected slide theme is unavailable.".into());
        }
    }
    let key = match kind {
        SlideKind::Text => "text",
        SlideKind::Scripture => "scripture",
    };
    db.execute(
        "INSERT INTO slide_theme_defaults (workspace_id, kind, theme)
         VALUES ((SELECT workspace_id FROM workspace_selection), ?1, ?2)
         ON CONFLICT(workspace_id, kind) DO UPDATE SET theme = excluded.theme",
        params![key, theme],
    )
    .map_err(message)?;
    Ok(())
}

#[tauri::command]
pub fn add_slide_background(
    window: WebviewWindow,
    library: State<'_, Library>,
    app: AppHandle,
    background: BackgroundImage,
    thumbnail: Option<String>,
) -> CommandResult<()> {
    studio_only(&window)?;
    let (mime, data) = decode_background(&background.url)?;
    let thumbnail = thumbnail.as_deref().map(decode_background).transpose()?;
    if thumbnail.as_ref().is_some_and(|(_, data)| data.len() > 256 * 1024) {
        return Err("The background thumbnail is too large.".into());
    }
    let mut db = library.db()?;
    let tx = db.transaction().map_err(message)?;
    tx.execute(
            "INSERT INTO slide_backgrounds (name, mime, data, workspace_id)
             VALUES (?1, ?2, ?3, (SELECT workspace_id FROM workspace_selection))",
            params![background.name, mime, data],
        )
        .map_err(message)?;
    if let Some((mime, data)) = thumbnail {
        tx.execute(
            "INSERT INTO slide_background_thumbnails VALUES (?1, ?2, ?3)",
            params![tx.last_insert_rowid(), mime, data],
        ).map_err(message)?;
    }
    tx.commit().map_err(message)?;
    drop(db);
    let _ = app.emit_to("kiosk", "slide-settings-updated", ());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_the_shared_default_once_and_keeps_independent_resets() -> rusqlite::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE slide_preferences (id INTEGER PRIMARY KEY, default_theme TEXT NOT NULL);
             INSERT INTO slide_preferences VALUES (1, 'image:5');",
        )?;
        let read = |kind: &str| {
            db.query_row(
                "SELECT theme FROM slide_theme_defaults WHERE kind = ?1",
                [kind],
                |row| row.get::<_, Option<String>>(0),
            )
        };

        initialize(&db)?;
        assert_eq!(read("text")?.as_deref(), Some("image:5"));
        assert_eq!(read("scripture")?.as_deref(), Some("image:5"));

        db.execute(
            "UPDATE slide_theme_defaults SET theme = NULL WHERE kind = 'text'",
            [],
        )?;
        db.execute(
            "UPDATE slide_theme_defaults SET theme = 'forest' WHERE kind = 'scripture'",
            [],
        )?;
        initialize(&db)?;
        assert_eq!(read("text")?, None);
        assert_eq!(read("scripture")?.as_deref(), Some("forest"));
        Ok(())
    }
}
