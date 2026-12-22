use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[path = "bible_downloads.rs"]
pub(crate) mod bible_downloads;
#[path = "bible_settings.rs"]
pub(crate) mod bible_settings;
#[path = "slide_settings.rs"]
pub(crate) mod slide_settings;
#[path = "transfer/mod.rs"]
pub(crate) mod transfer;

#[path = "workspaces.rs"]
pub(crate) mod workspaces;

const VIDEO: &[&str] = &["mp4", "m4v", "mov", "webm", "ogv"];
const AUDIO: &[&str] = &["mp3", "m4a", "aac", "wav", "ogg", "oga", "flac", "opus"];
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp"];
const MAX_BACKGROUND_SIZE: usize = 10 * 1024 * 1024;
const BIBLE_SCHEMA: &str = include_str!("../bible/schema.sql");
type CommandResult<T> = Result<T, String>;

pub struct Library {
    db: Mutex<Connection>,
    bible_directory: PathBuf,
    directory: PathBuf,
    picks: Mutex<Picks>,
    saved_paths: Mutex<Option<(i64, Arc<Picks>)>>,
}

#[derive(Default)]
struct Picks {
    folders: HashSet<PathBuf>,
    files: HashSet<PathBuf>,
    retained: HashMap<String, BTreeMap<String, String>>,
}

#[derive(Deserialize, Serialize)]
pub struct BibleData {
    books: Vec<Book>,
    verses: Vec<(String, u32, u32, String)>,
}

#[derive(Serialize, Deserialize)]
pub struct Book {
    id: String,
    name: String,
    chapters: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    abbreviation: Option<String>,
    #[serde(
        default,
        rename = "alternateName",
        skip_serializing_if = "Option::is_none"
    )]
    alternate_name: Option<String>,
}

#[derive(Serialize)]
pub struct Translation {
    id: String,
    name: String,
}

#[derive(Serialize)]
pub struct Verse {
    verse: u32,
    text: String,
}

#[derive(Serialize)]
pub struct Source {
    id: String,
    name: String,
    path: String,
}

#[derive(Serialize)]
pub struct MediaFile {
    #[serde(rename = "relativePath", skip_serializing_if = "Option::is_none")]
    relative_path: Option<String>,
    kind: &'static str,
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum MediaEntry {
    File(MediaFile),
    Folder {
        kind: &'static str,
        #[serde(rename = "relativePath")]
        relative_path: String,
    },
}

#[derive(Clone, Deserialize, Serialize)]
pub struct BackgroundImage {
    name: String,
    url: String,
}

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl Library {
    pub fn open(
        directory: &Path,
        bible_directory: PathBuf,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        fs::create_dir_all(directory)?;
        let mut db = Connection::open(directory.join("lighthouse.sqlite3"))?;
        workspaces::initialize(&mut db)?;
        fs::create_dir_all(&bible_directory)?;
        bible_settings::migrate_legacy(&mut db, &directory.join("bibles"), &bible_directory)?;
        Ok(Self {
            db: Mutex::new(db),
            bible_directory,
            directory: directory.to_owned(),
            picks: Mutex::new(Picks::default()),
            saved_paths: Mutex::new(None),
        })
    }

    fn store_bible(db: &Connection, id: &str, name: &str, data: BibleData) -> rusqlite::Result<()> {
        db.execute(
            "INSERT INTO translations VALUES (?1, ?2)",
            params![id, name],
        )?;
        let mut add_book = db.prepare("INSERT INTO books VALUES (?1, ?2, ?3, ?4, ?5)")?;
        let mut add_alias = db.prepare("INSERT INTO book_aliases VALUES (?1, ?2, ?3, ?4)")?;
        for (position, book) in data.books.into_iter().enumerate() {
            add_book.execute(params![id, book.id, book.name, book.chapters, position])?;
            if book.alternate_name.is_some() || book.abbreviation.is_some() {
                add_alias.execute(params![
                    id,
                    book.id,
                    book.alternate_name.as_deref().unwrap_or(&book.name),
                    book.abbreviation.unwrap_or_default(),
                ])?;
            }
        }
        let mut add_verse = db.prepare("INSERT INTO verses VALUES (?1, ?2, ?3, ?4, ?5)")?;
        for (book, chapter, verse, text) in data.verses {
            add_verse.execute(params![id, book, chapter, verse, text])?;
        }
        Ok(())
    }

    fn db(&self) -> CommandResult<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| "The local library is unavailable.".into())
    }

    pub fn selected_workspace(&self) -> CommandResult<Option<i64>> {
        workspaces::current_id(&*self.db()?)
    }

    pub fn load_fade(&self) -> CommandResult<bool> {
        let fade = self
            .db()?
            .query_row(
                "SELECT fade FROM playback_preferences WHERE id = (SELECT workspace_id FROM workspace_selection WHERE singleton = 1)",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(message)?;
        Ok(fade.unwrap_or(false))
    }

    pub fn save_fade(&self, enabled: bool) -> CommandResult<()> {
        self.db()?.execute(
            "INSERT INTO playback_preferences (id, fade) VALUES ((SELECT workspace_id FROM workspace_selection WHERE singleton = 1), ?1) ON CONFLICT(id) DO UPDATE SET fade = excluded.fade",
            [enabled],
        ).map_err(message)?;
        Ok(())
    }

    fn open_bible(&self, translation: &str) -> CommandResult<Connection> {
        if !valid_translation_id(translation) {
            return Err("Invalid Bible translation ID.".into());
        }
        let path = match bible_settings::direct_bible_path(&self.bible_directory, translation)? {
            Some(path) => Some(path),
            None => {
                let db = self.db()?;
                bible_settings::imported_path(self, &db, translation)?
            }
        }
        .ok_or_else(|| format!("Bible edition {translation} is not installed."))?;
        open_bible_file(&path).map_err(|_| "Could not read the Bible translation.".into())
    }

    fn picks(&self) -> CommandResult<MutexGuard<'_, Picks>> {
        self.picks
            .lock()
            .map_err(|_| "File selections are unavailable.".into())
    }

    fn project(&self) -> CommandResult<Option<Value>> {
        let project: Option<String> = self
            .db()?
            .query_row("SELECT project FROM workspace WHERE id = (SELECT workspace_id FROM workspace_selection WHERE singleton = 1)", [], |row| {
                row.get(0)
            })
            .optional()
            .map_err(message)?;
        project
            .map(|json| serde_json::from_str(&json).map_err(message))
            .transpose()
    }

    fn kiosk_background(&self) -> CommandResult<Option<BackgroundImage>> {
        self.db()?
            .query_row(
                "SELECT name, mime, data FROM kiosk_background WHERE id = (SELECT workspace_id FROM workspace_selection WHERE singleton = 1)",
                [],
                |row| {
                    let name: String = row.get(0)?;
                    let mime: String = row.get(1)?;
                    let data: Vec<u8> = row.get(2)?;
                    Ok(BackgroundImage {
                        name,
                        url: image_url(&mime, &data),
                    })
                },
            )
            .optional()
            .map_err(message)
    }

    fn save_kiosk_background(&self, background: Option<&BackgroundImage>) -> CommandResult<()> {
        if let Some(background) = background {
            let (mime, data) = decode_background(&background.url)?;
            self.db()?.execute(
                "INSERT INTO kiosk_background VALUES ((SELECT workspace_id FROM workspace_selection WHERE singleton = 1), ?1, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET name = excluded.name, mime = excluded.mime, data = excluded.data",
                params![background.name, mime, data],
            ).map_err(message)?;
        } else {
            self.db()?
                .execute("DELETE FROM kiosk_background WHERE id = (SELECT workspace_id FROM workspace_selection WHERE singleton = 1)", [])
                .map_err(message)?;
        }
        Ok(())
    }

    fn save_workspace_project(&self, workspace_id: i64, project: &Value) -> CommandResult<()> {
        let json = serde_json::to_string(project).map_err(message)?;
        let db = self.db()?;
        let updated = db.execute(
                "UPDATE workspace SET project = ?1 WHERE id = ?2 AND name IS NOT NULL
                 AND id = (SELECT workspace_id FROM workspace_selection)",
                params![json, workspace_id],
            )
            .map_err(message)?;
        if updated == 0 {
            return Err("Workspace is unavailable.".into());
        }
        *self.saved_paths.lock().map_err(message)? = None;
        Ok(())
    }

    fn saved_paths(&self) -> CommandResult<Arc<Picks>> {
        let db = self.db()?;
        let Some(id) = workspaces::current_id(&db)? else {
            return Ok(Arc::new(Picks::default()));
        };
        let mut cache = self.saved_paths.lock().map_err(message)?;
        if let Some((cached_id, paths)) = cache.as_ref() {
            if *cached_id == id {
                return Ok(Arc::clone(paths));
            }
        }
        let json: String = db.query_row("SELECT project FROM workspace WHERE id = ?1", [id], |row| row.get(0)).map_err(message)?;
        let paths = Arc::new(Self::project_paths(&serde_json::from_str(&json).map_err(message)?)?);
        *cache = Some((id, Arc::clone(&paths)));
        Ok(paths)
    }

    fn project_paths(project: &Value) -> CommandResult<Picks> {
        let mut paths = Picks::default();
        if let Some(sources) = project["sources"].as_array() {
            paths.folders.extend(
                sources
                    .iter()
                    .filter_map(|source| source["path"].as_str())
                    .map(PathBuf::from),
            );
        }
        for source in project["sources"].as_array().into_iter().flatten() {
            let retained = transfer::retained_media(source)?;
            if let Some(root) = source["path"].as_str().filter(|_| !retained.is_empty()) {
                paths.files.extend(retained.values().map(PathBuf::from));
                paths.retained.insert(root.to_owned(), retained);
            }
        }
        if let Some(playlists) = project["playlists"].as_array() {
            collect_media(playlists, &mut paths.files);
        }
        Ok(paths)
    }
}

fn collect_media(items: &[Value], files: &mut HashSet<PathBuf>) {
    for item in items {
        match item["kind"].as_str() {
            Some("playlist") => {
                if let Some(children) = item["children"].as_array() {
                    collect_media(children, files);
                }
            }
            Some("audio" | "video" | "image") => {
                if let Some(path) = item["path"].as_str() {
                    files.insert(PathBuf::from(path));
                }
            }
            _ => {}
        }
    }
}

pub(crate) fn studio_only(window: &WebviewWindow) -> CommandResult<()> {
    if window.label() == "studio" {
        Ok(())
    } else {
        Err("This control is available in Studio.".into())
    }
}

#[tauri::command]
pub fn load_project(
    window: WebviewWindow,
    library: State<'_, Library>,
) -> CommandResult<Option<Value>> {
    studio_only(&window)?;
    library.project()
}

#[tauri::command]
pub fn save_project(
    window: WebviewWindow,
    library: State<'_, Library>,
    project: Value,
    workspace_id: i64,
) -> CommandResult<()> {
    studio_only(&window)?;
    if project["version"] != 1 || !project["playlists"].is_array() {
        return Err("Invalid workspace format.".into());
    }
    library.save_workspace_project(workspace_id, &project)
}

fn valid_translation_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn open_bible_file(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.pragma_update(None, "trusted_schema", false)?;
    Ok(db)
}

fn read_books(db: &Connection, translation: &str) -> CommandResult<Vec<Book>> {
    let sql = "SELECT b.id, b.name, b.chapters, NULLIF(a.hungarian_abbreviation, ''),
                      NULLIF(a.source_book_name, b.name)
               FROM books b LEFT JOIN book_aliases a ON a.translation = b.translation AND a.book = b.id
               WHERE b.translation = ?1 ORDER BY b.position";
    let mut statement = db.prepare(sql).map_err(message)?;
    let rows = statement
        .query_map([translation], |row| {
            Ok(Book {
                id: row.get(0)?,
                name: row.get(1)?,
                chapters: row.get(2)?,
                abbreviation: row.get(3)?,
                alternate_name: row.get(4)?,
            })
        })
        .map_err(message)?;
    rows.collect::<Result<_, _>>().map_err(message)
}

fn verse_text(text: String) -> String {
    if !text.contains('<') {
        return text;
    }

    // The source places section headings inside some verse records.
    let mut remaining = text.as_str();
    let mut plain = String::with_capacity(text.len());
    while let Some((before, after)) = remaining.split_once("<TS>") {
        plain.push_str(before);
        match after.split_once("<Ts>") {
            Some((_, verse)) => remaining = verse,
            None => {
                remaining = after;
                break;
            }
        }
    }
    plain.push_str(remaining);
    plain
        .replace("<CL>", "\n")
        .replace("<CM>", "\n")
        .replace("<FI>", "")
        .replace("<Fi>", "")
        .replace("<Ts>", "")
        .trim()
        .to_owned()
}

#[tauri::command]
pub fn books(library: State<'_, Library>, translation: String) -> CommandResult<Vec<Book>> {
    read_books(&library.open_bible(&translation)?, &translation)
}

#[tauri::command]
pub fn verses(
    library: State<'_, Library>,
    translation: String,
    book: String,
    chapter: u32,
) -> CommandResult<Vec<Verse>> {
    let db = library.open_bible(&translation)?;
    let mut statement = db.prepare(
        "SELECT verse, text FROM verses WHERE translation = ?1 AND book = ?2 AND chapter = ?3 ORDER BY verse"
    ).map_err(message)?;
    let rows = statement
        .query_map(params![translation, book, chapter], |row| {
            Ok(Verse {
                verse: row.get(0)?,
                text: verse_text(row.get(1)?),
            })
        })
        .map_err(message)?;
    rows.collect::<Result<_, _>>().map_err(message)
}

#[tauri::command]
pub async fn bible_search_data(
    library: State<'_, Library>,
    translation: String,
) -> CommandResult<BibleData> {
    let db = library.open_bible(&translation)?;
    let books = read_books(&db, &translation)?;
    let mut statement = db
        .prepare(
            "SELECT v.book, v.chapter, v.verse, v.text
             FROM verses v JOIN books b ON b.translation = v.translation AND b.id = v.book
             WHERE v.translation = ?1 ORDER BY b.position, v.chapter, v.verse",
        )
        .map_err(message)?;
    let rows = statement
        .query_map([&translation], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                verse_text(row.get(3)?),
            ))
        })
        .map_err(message)?;
    let verses = rows.collect::<Result<_, _>>().map_err(message)?;
    Ok(BibleData { books, verses })
}

fn path_string(path: &Path) -> CommandResult<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "This file name cannot be represented as text.".into())
}

fn background_mime(data: &[u8]) -> CommandResult<&'static str> {
    if data.len() > MAX_BACKGROUND_SIZE {
        return Err("Choose an image smaller than 10 MB.".into());
    }
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("image/png")
    } else if data.starts_with(b"\xff\xd8\xff") {
        Ok("image/jpeg")
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        Ok("image/webp")
    } else {
        Err("Choose a PNG, JPEG, or WebP image.".into())
    }
}

fn decode_background(url: &str) -> CommandResult<(&'static str, Vec<u8>)> {
    let (header, encoded) = url.split_once(',').ok_or("Invalid background image.")?;
    if encoded.len() > MAX_BACKGROUND_SIZE.div_ceil(3) * 4 {
        return Err("Choose an image smaller than 10 MB.".into());
    }
    let data = BASE64
        .decode(encoded)
        .map_err(|_| "Invalid background image.")?;
    let mime = background_mime(&data)?;
    if header != format!("data:{mime};base64") {
        return Err("Invalid background image.".into());
    }
    Ok((mime, data))
}

fn image_url(mime: &str, data: &[u8]) -> String {
    format!("data:{mime};base64,{}", BASE64.encode(data))
}

#[tauri::command]
pub fn load_kiosk_background(
    window: WebviewWindow,
    library: State<'_, Library>,
) -> CommandResult<Option<BackgroundImage>> {
    if window.label() != "kiosk" {
        studio_only(&window)?;
    }
    library.kiosk_background()
}

#[tauri::command]
pub async fn pick_kiosk_background(
    window: WebviewWindow,
    app: AppHandle,
    title: Option<String>,
    filter_name: Option<String>,
) -> CommandResult<Option<BackgroundImage>> {
    studio_only(&window)?;
    let Some(picked) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title.as_deref().unwrap_or("Choose the Kiosk background"))
        .add_filter(filter_name.as_deref().unwrap_or("Images"), IMAGE_EXTENSIONS)
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(message)?;
    if !path.metadata().map_err(message)?.is_file() {
        return Err("Choose an image file.".into());
    }
    let mut data = Vec::new();
    fs::File::open(&path)
        .map_err(message)?
        .take((MAX_BACKGROUND_SIZE + 1) as u64)
        .read_to_end(&mut data)
        .map_err(message)?;
    let mime = background_mime(&data)?;
    let name = path
        .file_name()
        .and_then(|file| file.to_str())
        .unwrap_or("Kiosk background")
        .to_owned();
    Ok(Some(BackgroundImage {
        name,
        url: image_url(mime, &data),
    }))
}

#[tauri::command]
pub fn save_kiosk_background(
    window: WebviewWindow,
    app: AppHandle,
    library: State<'_, Library>,
    background: Option<BackgroundImage>,
) -> CommandResult<()> {
    studio_only(&window)?;
    library.save_kiosk_background(background.as_ref())?;
    app.emit("kiosk-background-updated", background)
        .map_err(message)
}

fn media_kind(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if VIDEO.contains(&extension.as_str()) {
        Some("video")
    } else if AUDIO.contains(&extension.as_str()) {
        Some("audio")
    } else if IMAGE_EXTENSIONS.contains(&extension.as_str()) {
        Some("image")
    } else {
        None
    }
}

fn media_file(path: &Path) -> Option<MediaFile> {
    Some(MediaFile {
        relative_path: None,
        kind: media_kind(path)?,
        name: path.file_name()?.to_str()?.to_owned(),
        path: path_string(path).ok()?,
    })
}

#[tauri::command]
pub async fn pick_folder(
    window: WebviewWindow,
    library: State<'_, Library>,
    app: AppHandle,
    title: Option<String>,
) -> CommandResult<Option<Source>> {
    studio_only(&window)?;
    let Some(picked) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title.as_deref().unwrap_or("Add a media source"))
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let path = dunce::canonicalize(picked.into_path().map_err(message)?).map_err(message)?;
    if !path.is_dir() {
        return Err("Choose a folder to add as a media source.".into());
    }
    let path_text = path_string(&path)?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&path_text)
        .to_owned();
    library.picks()?.folders.insert(path);
    Ok(Some(Source {
        id: path_text.clone(),
        name,
        path: path_text,
    }))
}

#[tauri::command]
pub async fn pick_media(
    window: WebviewWindow,
    library: State<'_, Library>,
    app: AppHandle,
    kind: Option<String>,
    title: Option<String>,
    filter_name: Option<String>,
) -> CommandResult<Option<MediaFile>> {
    studio_only(&window)?;
    let mut dialog = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title.as_deref().unwrap_or("Open a media file"));
    match kind.as_deref() {
        Some("video") => {
            dialog = dialog.add_filter(filter_name.as_deref().unwrap_or("Video"), VIDEO);
        }
        Some("audio") => {
            dialog = dialog.add_filter(filter_name.as_deref().unwrap_or("Audio"), AUDIO);
        }
        Some("image") => {
            dialog =
                dialog.add_filter(filter_name.as_deref().unwrap_or("Images"), IMAGE_EXTENSIONS);
        }
        _ => {
            let media: Vec<_> = VIDEO
                .iter()
                .chain(AUDIO)
                .chain(IMAGE_EXTENSIONS)
                .copied()
                .collect();
            dialog = dialog.add_filter(filter_name.as_deref().unwrap_or("All media"), &media);
        }
    }
    let Some(picked) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = dunce::canonicalize(picked.into_path().map_err(message)?).map_err(message)?;
    let item = media_file(&path).ok_or("Choose a supported media file.")?;
    if kind
        .as_deref()
        .is_some_and(|requested| requested != item.kind)
    {
        return Err(format!(
            "Choose a supported {} file.",
            kind.unwrap_or_default()
        ));
    }
    library.picks()?.files.insert(path);
    Ok(Some(item))
}

#[tauri::command]
pub async fn list_media(
    window: WebviewWindow,
    app: AppHandle,
    path: String,
    folder: Option<String>,
    recursive: Option<bool>,
) -> CommandResult<Vec<MediaEntry>> {
    studio_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        list_media_entries(&app.state::<Library>(), &path, folder.as_deref().unwrap_or(""), recursive.unwrap_or(true))
    }).await.map_err(message)?
}

fn list_media_entries(library: &Library, path: &str, folder: &str, recursive: bool) -> CommandResult<Vec<MediaEntry>> {
    let source = dunce::canonicalize(path).map_err(|_| "The media source is unavailable.")?;
    let saved = library.saved_paths()?;
    if !saved.folders.contains(&source) && !library.picks()?.folders.contains(&source) {
        return Err("Add this folder as a media source first.".into());
    }
    let mut directory = source.clone();
    if !folder.is_empty() {
        for component in folder.split('/') {
            let mut parts = Path::new(component).components();
            match (parts.next(), parts.next()) {
                (Some(std::path::Component::Normal(name)), None) if name == component => directory.push(name),
                _ => return Err("Invalid media folder.".into()),
            }
        }
    }

    let mut entries = Vec::new();
    let mut retained_files = Vec::new();
    if let Some(retained) = saved.retained.get(path) {
        for (relative, original) in retained {
            let scoped = if folder.is_empty() { Some(relative.as_str()) }
                else { relative.strip_prefix(folder).and_then(|path| path.strip_prefix('/')) };
            let Some(scoped) = scoped else { continue };
            if !recursive {
                if let Some((child, _)) = scoped.split_once('/') {
                    let relative_path = if folder.is_empty() { child.to_owned() } else { format!("{folder}/{child}") };
                    entries.push(MediaEntry::Folder { kind: "folder", relative_path });
                    continue;
                }
            }
            if let Some(mut item) = media_file(Path::new(original)) {
                item.relative_path = Some(relative.clone());
                retained_files.push(item);
            }
        }
    }
    match dunce::canonicalize(&directory) {
        Ok(resolved) if resolved.starts_with(&source) => {
            let files = scan_media_directory(&source, &directory, recursive, false, |directory| {
                if let Ok(relative_path) = relative_path(directory, &source) {
                    entries.push(MediaEntry::Folder { kind: "folder", relative_path });
                }
            })?;
            entries.extend(files.into_iter().map(MediaEntry::File));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
            && (!entries.is_empty() || !retained_files.is_empty()) => {}
        _ => return Err("The media folder is unavailable.".into()),
    }
    entries.extend(retained_files.into_iter().map(MediaEntry::File));
    Ok(entries)
}

fn relative_path(path: &Path, root: &Path) -> CommandResult<String> {
    path.strip_prefix(root)
        .map_err(message)?
        .iter()
        .map(|p| p.to_str().ok_or_else(|| "Invalid media name.".into()))
        .collect::<CommandResult<Vec<_>>>()
        .map(|parts| parts.join("/"))
}

fn scan_media_folder(folder: &Path) -> CommandResult<Vec<MediaFile>> {
    scan_media_tree(folder, false, |_| {})
}

fn scan_media_for_export(folder: &Path) -> CommandResult<Vec<MediaFile>> {
    scan_media_tree(folder, true, |_| {})
}

fn scan_media_tree(
    folder: &Path,
    strict: bool,
    on_directory: impl FnMut(&Path),
) -> CommandResult<Vec<MediaFile>> {
    scan_media_directory(folder, folder, true, strict, on_directory)
}

fn scan_media_directory(
    folder: &Path,
    start: &Path,
    recursive: bool,
    strict: bool,
    mut on_directory: impl FnMut(&Path),
) -> CommandResult<Vec<MediaFile>> {
    let mut files = Vec::new();
    let mut pending = vec![start.to_owned()];
    while let Some(directory) = pending.pop() {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if strict || directory == start => {
                return Err(format!("Could not read media folder {}: {error}", directory.display()));
            }
            Err(_) => continue,
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) if strict => return Err(format!("Could not read an entry in {}: {error}", directory.display())),
                Err(_) => continue,
            };
            let kind = match entry.file_type() {
                Ok(kind) => kind,
                Err(error) if strict => return Err(format!("Could not read media entry {}: {error}", entry.path().display())),
                Err(_) => continue,
            };
            if kind.is_dir() {
                let path = entry.path();
                on_directory(&path);
                if recursive { pending.push(path); }
            } else if kind.is_file() {
                let path = entry.path();
                if let Some(mut item) = media_file(&path) {
                    item.relative_path = Some(relative_path(&path, folder)?);
                    files.push(item);
                }
            }
        }
    }
    files.sort_by_cached_key(|file| (file.name.to_lowercase(), file.path.clone()));
    Ok(files)
}

#[tauri::command]
pub async fn authorize_media(
    window: WebviewWindow,
    library: State<'_, Library>,
    app: AppHandle,
    path: String,
) -> CommandResult<String> {
    studio_only(&window)?;
    let file =
        dunce::canonicalize(&path).map_err(|_| "The media file is missing or unavailable.")?;
    let metadata = file.metadata().map_err(message)?;
    if !metadata.is_file() || media_kind(&file).is_none() {
        return Err("Choose a supported media file.".into());
    }
    if metadata.len() == 0 {
        return Err("This media file is empty.".into());
    }
    let saved = library.saved_paths()?;
    let picks = library.picks()?;
    let approved = saved.files.contains(&file)
        || picks.files.contains(&file)
        || saved
            .folders
            .iter()
            .chain(picks.folders.iter())
            .any(|folder| file.starts_with(folder));
    if !approved {
        return Err("Open this file or its source folder in Studio first.".into());
    }
    app.asset_protocol_scope()
        .allow_file(&file)
        .map_err(message)?;
    window.convert_file_src(&file, None).map_err(message)
}

#[cfg(test)]
mod media_tests {
    use super::*;

    #[test]
    fn scans_media_and_reports_empty_and_nested_folders() {
        let library = tempfile::tempdir().unwrap();
        let root = library.path();
        fs::create_dir_all(root.join("Services/Evening")).unwrap();
        fs::create_dir(root.join("Empty")).unwrap();
        fs::write(root.join("Welcome.png"), b"image").unwrap();
        fs::write(root.join("Services/Evening/Closing.mp3"), b"audio").unwrap();
        fs::write(root.join("Services/Notes.txt"), b"notes").unwrap();

        let mut directories = Vec::new();
        let files = scan_media_tree(root, false, |directory| {
            directories.push(relative_path(directory, root).unwrap());
        })
        .unwrap();
        directories.sort();
        assert_eq!(directories, ["Empty", "Services", "Services/Evening"]);
        assert_eq!(
            files
                .iter()
                .filter_map(|file| file.relative_path.as_deref())
                .collect::<Vec<_>>(),
            ["Services/Evening/Closing.mp3", "Welcome.png"]
        );
    }

    #[test]
    fn recognizes_images_and_restores_file_access_from_nested_playlists() {
        for filename in ["Welcome.PNG", "Welcome.jpg", "Welcome.jpeg", "Welcome.WebP"] {
            assert_eq!(media_kind(Path::new(filename)), Some("image"));
        }
        let group = serde_json::json!({
            "kind": "playlist",
            "children": [{ "kind": "image", "path": "Welcome.PNG" }]
        });
        let mut files = HashSet::new();
        collect_media(&[group], &mut files);
        assert!(files.contains(Path::new("Welcome.PNG")));
    }
}

#[cfg(all(test, unix))]
#[test]
fn export_reports_an_unreadable_subfolder_and_browsing_keeps_readable_files() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let child = dir.path().join("unreadable");
    fs::create_dir(&child).unwrap();
    fs::write(child.join("hidden.mp4"), "media").unwrap();
    fs::write(dir.path().join("visible.mp4"), "media").unwrap();
    fs::set_permissions(&child, fs::Permissions::from_mode(0)).unwrap();
    let strict = scan_media_for_export(dir.path());
    let browse = scan_media_folder(dir.path());
    fs::set_permissions(&child, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(strict, Err(error) if error.contains("unreadable")));
    assert_eq!(browse.unwrap().len(), 1);
    assert_eq!(scan_media_for_export(dir.path()).unwrap().len(), 2);
}

#[cfg(test)]
#[test]
fn media_browsing_scans_one_level_and_source_saves_invalidate_approved_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let app = Library::open(&root.join("app"), root.join("bibles")).unwrap();
    let source = root.join("source");
    fs::create_dir_all(source.join("child")).unwrap();
    fs::write(source.join("child/clip.mp4"), b"clip").unwrap();
    app.db().unwrap().execute("UPDATE workspace SET name = 'Test' WHERE id = 1", []).unwrap();
    let project = serde_json::json!({"sources":[{"path":source}],"playlists":[]});
    app.save_workspace_project(1, &project).unwrap();

    let paths = app.saved_paths().unwrap();
    assert!(Arc::ptr_eq(&paths, &app.saved_paths().unwrap()));
    let source = path_string(&source).unwrap();
    let direct = list_media_entries(&app, &source, "", false).unwrap();
    assert!(matches!(direct.as_slice(), [MediaEntry::Folder { relative_path, .. }] if relative_path == "child"));
    let nested = list_media_entries(&app, &source, "child", false).unwrap();
    assert!(matches!(nested.as_slice(), [MediaEntry::File(file)] if file.name == "clip.mp4"));
    app.save_workspace_project(1, &serde_json::json!({"sources":[],"playlists":[]})).unwrap();
    assert!(!Arc::ptr_eq(&paths, &app.saved_paths().unwrap()));
    assert!(list_media_entries(&app, &source, "", false).is_err());
}
