use super::*;
use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, Read};
use tempfile::NamedTempFile;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const VERSION: u32 = 2;
const MAX_INDEX: u64 = 128 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Portable {
    format: String,
    version: u32,
    pub name: String,
    pub packed_media: bool,
    project: Value,
    media: BTreeSet<String>,
    fade: bool,
    kiosk_background: Option<BackgroundImage>,
    slide_backgrounds: BTreeMap<String, BackgroundImage>,
    slide_defaults: BTreeMap<String, Option<String>>,
    bibles: Vec<String>,
    default_bible: Option<String>,
}

fn sources(project: &mut Value) -> Result<&mut Vec<Value>> {
    project["sources"]
        .as_array_mut()
        .ok_or("Invalid workspace sources.".into())
}

fn playlist_media(
    project: &mut Value,
    replace: &mut impl FnMut(&str) -> Result<Option<String>>,
) -> Result<()> {
    fn visit(
        cues: &mut Vec<Value>,
        replace: &mut impl FnMut(&str) -> Result<Option<String>>,
    ) -> Result<()> {
        let mut i = 0;
        while i < cues.len() {
            match cues[i]["kind"].as_str() {
                Some("playlist") => {
                    let children = cues[i]["children"]
                        .as_array_mut()
                        .ok_or("Invalid playlist.")?;
                    visit(children, replace)?;
                }
                Some("audio" | "video" | "image") => {
                    let path = cues[i]["path"]
                        .as_str()
                        .ok_or("Invalid playlist media path.")?;
                    if let Some(path) = replace(path)? {
                        cues[i]["path"] = path.into();
                    } else {
                        cues.remove(i);
                        continue;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        Ok(())
    }
    visit(
        project["playlists"]
            .as_array_mut()
            .ok_or("Invalid workspace playlists.")?,
        replace,
    )
}

fn set_source(source: &mut Value, path: String, keep_retained: bool) -> Result<()> {
    let source = source.as_object_mut().ok_or("Invalid media source.")?;
    source.insert("id".into(), path.clone().into());
    source.insert("path".into(), path.into());
    source.remove("archiveId");
    source.remove("managedMedia");
    if !keep_retained {
        source.remove("retainedMedia");
    }
    Ok(())
}

#[derive(Default)]
struct MediaPack {
    files: BTreeMap<String, PathBuf>,
    paths: HashMap<String, String>,
    folders: HashMap<(String, String), String>,
    used: HashMap<String, HashSet<String>>,
}

impl MediaPack {
    fn folder(&mut self, parent: &str, name: &str) -> String {
        self.folders
            .entry((parent.into(), name.into()))
            .or_insert_with(|| {
                format!(
                    "{parent}/{}",
                    folder_alias(name, self.used.entry(parent.into()).or_default())
                )
            })
            .clone()
    }

    fn file(&mut self, root: &str, relative: &str, path: &str) -> Result<String> {
        let mut parts = relative.rsplitn(2, '/');
        let file_name = parts.next().ok_or("Invalid media filename.")?;
        let mut directory = root.to_owned();
        if let Some(parents) = parts.next() {
            for part in parents.split('/') {
                directory = self.folder(&directory, part);
            }
        }
        let path = PathBuf::from(path);
        if media_kind(&path).is_none() {
            return Err("Invalid media filename.".into());
        }
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .ok_or("Invalid media filename.")?;
        let stem = Path::new(file_name)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("Media");
        let base = folder_alias(stem, &mut HashSet::new());
        let used = self.used.entry(directory.clone()).or_default();
        let mut name = format!("{base}.{extension}");
        let mut duplicate = 2;
        while !used.insert(name.to_lowercase()) {
            name = format!("{base}-{duplicate}.{extension}");
            duplicate += 1;
        }
        let key = format!("{directory}/{name}");
        self.paths
            .entry(path_string(&path)?)
            .or_insert_with(|| key.clone());
        self.files.insert(key.clone(), path);
        Ok(key)
    }
}

fn pack_media(project: &mut Value) -> Result<BTreeMap<String, PathBuf>> {
    let mut pack = MediaPack::default();
    for source in sources(project)? {
        let original = source["path"].as_str().ok_or("Invalid media source.")?;
        let name = source["name"].as_str().unwrap_or("Media");
        let alias = folder_alias(name, pack.used.entry("media".into()).or_default());
        let root = format!("media/{alias}");
        let path = Path::new(original);
        let files = scan_media_for_export(path).map_err(|error| format!("{name}: {error}"))?;
        for file in files {
            pack.file(
                &root,
                &relative_path(Path::new(&file.path), path)?,
                &file.path,
            )?;
        }
        for (relative, original) in retained_media(source)? {
            pack.file(&root, &relative, &original)?;
        }
        set_source(source, root, false)?;
    }
    let loose = folder_alias(
        "Playlist Media",
        pack.used.entry("media".into()).or_default(),
    );
    playlist_media(project, &mut |path| {
        if let Some(key) = pack.paths.get(path) {
            return Ok(Some(key.clone()));
        }
        let name = Path::new(path)
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or("Invalid media filename.")?;
        pack.file(&format!("media/{loose}"), name, path).map(Some)
    })?;
    Ok(pack.files)
}

pub(super) fn write(
    library: &Library,
    mut project: Value,
    id: i64,
    pack: bool,
    path: &Path,
) -> Result<()> {
    let approved = library.saved_paths()?;
    let (name, fade, kiosk_background, slide_backgrounds, slide_defaults, editions, default_bible) = {
        let db = library.db()?;
        if workspaces::current_id(&db)? != Some(id) {
            return Err("Workspace is unavailable.".into());
        }
        let name: String = db
            .query_row("SELECT name FROM workspace WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .map_err(message)?;
        let fade = db
            .query_row(
                "SELECT fade FROM playback_preferences WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(message)?
            .unwrap_or(false);
        let kiosk_background = db
            .query_row(
                "SELECT name, mime, data FROM kiosk_background WHERE id = ?1",
                [id],
                |row| {
                    Ok(BackgroundImage {
                        name: row.get(0)?,
                        url: image_url(&row.get::<_, String>(1)?, &row.get::<_, Vec<u8>>(2)?),
                    })
                },
            )
            .optional()
            .map_err(message)?;
        let mut statement = db
            .prepare("SELECT id, name, mime, data FROM slide_backgrounds WHERE workspace_id = ?1")
            .map_err(message)?;
        let slide_backgrounds = statement
            .query_map([id], |row| {
                Ok((
                    format!("image:{}", row.get::<_, i64>(0)?),
                    BackgroundImage {
                        name: row.get(1)?,
                        url: image_url(&row.get::<_, String>(2)?, &row.get::<_, Vec<u8>>(3)?),
                    },
                ))
            })
            .map_err(message)?
            .collect::<rusqlite::Result<_>>()
            .map_err(message)?;
        let mut statement = db
            .prepare("SELECT kind, theme FROM slide_theme_defaults WHERE workspace_id = ?1")
            .map_err(message)?;
        let slide_defaults = statement
            .query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(message)?
            .collect::<rusqlite::Result<_>>()
            .map_err(message)?;
        let bible_settings = bible_settings::settings(
            bible_settings::catalog(library, &db)?,
            &bible_settings::read_preferences(&db)?,
        );
        let editions = bible_settings
            .databases
            .into_iter()
            .filter(|item| item.enabled)
            .map(|item| {
                let id = item.translation.id;
                let path = bible_path(library, &db, &id)?
                    .ok_or("Bible translation is no longer installed.")?;
                Ok((id, path))
            })
            .collect::<Result<Vec<_>>>()?;
        (name, fade, kiosk_background, slide_backgrounds, slide_defaults, editions, bible_settings.default_id)
    };
    let files = if pack {
        pack_media(&mut project)?
    } else {
        BTreeMap::new()
    };
    let index = Portable {
        format: FORMAT.into(),
        version: VERSION,
        name,
        packed_media: pack,
        project,
        media: files.keys().cloned().collect(),
        fade,
        kiosk_background,
        slide_backgrounds,
        slide_defaults,
        bibles: editions.iter().map(|(id, _)| id.clone()).collect(),
        default_bible,
    };
    index.validate()?;
    let mut pending =
        NamedTempFile::new_in(path.parent().ok_or("Invalid export folder.")?).map_err(message)?;
    let mut zip = ZipWriter::new(pending.as_file_mut());
    let compressed = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(true);
    let stored = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .large_file(true);
    zip.start_file(INDEX, compressed).map_err(message)?;
    let data = serde_json::to_vec(&index).map_err(message)?;
    if data.len() as u64 > MAX_INDEX {
        return Err("Workspace index is too large.".into());
    }
    io::Write::write_all(&mut zip, &data).map_err(message)?;
    for (key, path) in files {
        let mut input = media_input(library, &path, &approved)?;
        zip.start_file(key, stored).map_err(message)?;
        io::copy(&mut input, &mut zip).map_err(message)?;
    }
    for (id, path) in editions {
        let mut file = NamedTempFile::new().map_err(message)?;
        copy_edition(&path, file.path(), &id)?;
        zip.start_file(format!("bibles/{id}.sqlite3"), compressed)
            .map_err(message)?;
        io::copy(&mut file, &mut zip).map_err(message)?;
    }
    zip.finish().map_err(message)?;
    pending.persist(path).map_err(message)?;
    Ok(())
}

fn media_key(key: &str) -> bool {
    key.starts_with("media/") && key.split('/').all(safe_segment)
}

impl Portable {
    fn validate(&self) -> Result<()> {
        workspaces::name(&self.name)?;
        if self.format != FORMAT
            || self.version != VERSION
            || self.project["version"] != 1
            || !self.project["sources"].is_array()
            || !self.project["slideLibraries"].is_array()
            || !self.project["textLibrary"].is_array()
            || !self.project["playlists"].is_array()
            || self
                .bibles
                .iter()
                .any(|id| !valid_translation_id(id) || !safe_segment(id))
            || self
                .bibles
                .iter()
                .map(|id| id.to_ascii_lowercase())
                .collect::<HashSet<_>>()
                .len()
                != self.bibles.len()
            || self
                .default_bible
                .as_ref()
                .is_some_and(|id| !self.bibles.contains(id))
            || self
                .slide_defaults
                .keys()
                .any(|kind| !matches!(kind.as_str(), "text" | "scripture"))
            || (!self.packed_media && !self.media.is_empty())
            || self.media.iter().any(|key| {
                !media_key(key)
                    || key.split('/').count() < 3
                    || media_kind(Path::new(key)).is_none()
            })
            || self
                .media
                .iter()
                .map(|key| key.to_lowercase())
                .collect::<HashSet<_>>()
                .len()
                != self.media.len()
        {
            return Err("Invalid Lighthouse workspace archive.".into());
        }
        let playlists: Vec<Cue> =
            serde_json::from_value(self.project["playlists"].clone()).map_err(message)?;
        if playlists
            .iter()
            .any(|cue| !matches!(cue.body, Body::Playlist { .. }))
        {
            return Err("Invalid workspace playlists.".into());
        }
        let slides: Vec<Slide> =
            serde_json::from_value(self.project["textLibrary"].clone()).map_err(message)?;
        let libraries: HashSet<String> =
            serde_json::from_value(self.project["slideLibraries"].clone()).map_err(message)?;
        let mut slide_ids = HashSet::new();
        for slide in &slides {
            let Body::Text { entries, .. } = &slide.slide.body else {
                return Err("Invalid workspace slide library.".into());
            };
            let mut entry_ids = HashSet::new();
            if !libraries.contains(&slide.folder)
                || slide.folder.split('/').any(|part| part.trim().is_empty())
                || slide.slide.id.is_empty()
                || !slide_ids.insert(&slide.slide.id)
                || entries.is_empty()
                || entries.iter().any(|entry| entry.id.is_empty() || !entry_ids.insert(&entry.id))
            {
                return Err("Invalid workspace slide library.".into());
            }
        }
        let mut roots = HashSet::new();
        for source in self.project["sources"].as_array().unwrap() {
            let path = source["path"].as_str().ok_or("Invalid media source.")?;
            if !source["name"].is_string()
                || (self.packed_media
                    && (!media_key(path)
                        || path.split('/').count() != 2
                        || !roots.insert(path.to_lowercase())))
            {
                return Err("Invalid media source.".into());
            }
        }
        Ok(())
    }

    pub(super) fn network_editions(
        &self,
        library: &Library,
        zip: &archive::Archive,
    ) -> Result<(Vec<String>, Vec<String>)> {
        let db = library.db()?;
        let installed = bible_settings::catalog(library, &db)?;
        Ok(self
            .bibles
            .iter()
            .filter(|id| {
                !installed
                    .iter()
                    .any(|item| item.translation.id.eq_ignore_ascii_case(id))
            })
            .cloned()
            .partition(|id| {
                zip.index_for_name(&format!("bibles/{id}.sqlite3"))
                    .is_some()
            }))
    }
}

pub(super) enum Import {
    Complete(Portable),
    Legacy(Manifest),
}

pub(super) fn open(path: &Path) -> Result<(archive::Archive, Import)> {
    if !archive::has_extension(path) {
        return Err("Choose a .lhworkspace file.".into());
    }
    let mut zip = archive::Archive::new(File::open(path).map_err(message)?).map_err(message)?;
    let index: Value = {
        let entry = zip
            .by_name(INDEX)
            .map_err(|_| "Invalid Lighthouse workspace archive.")?;
        if entry.size() > MAX_INDEX {
            return Err("Workspace index is too large.".into());
        }
        serde_json::from_reader(entry.take(MAX_INDEX + 1)).map_err(message)?
    };
    if index["version"] == 1 {
        return archive::open(path).map(|(zip, manifest)| (zip, Import::Legacy(manifest)));
    }
    let index: Portable = serde_json::from_value(index).map_err(message)?;
    index.validate()?;
    Ok((zip, Import::Complete(index)))
}

fn existing_file(path: &str) -> Option<String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    let file = dunce::canonicalize(path).ok()?;
    if !file.is_file() || media_kind(&file).is_none() {
        return None;
    }
    path_string(&file).ok()
}

fn restore_links(project: &mut Value) -> Result<()> {
    sources(project)?.retain_mut(|source| {
        let Some(path) = source["path"]
            .as_str()
            .map(Path::new)
            .filter(|path| path.is_absolute())
            .and_then(|path| dunce::canonicalize(path).ok())
            .filter(|path| path.is_dir())
            .and_then(|path| path_string(&path).ok())
        else {
            return false;
        };
        if let Some(retained) = source
            .get_mut("retainedMedia")
            .and_then(Value::as_object_mut)
        {
            retained.retain(|_, value| {
                let Some(path) = value.as_str().and_then(existing_file) else {
                    return false;
                };
                *value = path.into();
                true
            });
        }
        set_source(source, path, true).is_ok()
    });
    playlist_media(project, &mut |path| Ok(existing_file(path)))
}

pub(super) fn media_directory(library: &Library, id: i64) -> PathBuf {
    library.directory.join("workspaces").join(id.to_string())
}

pub(super) fn restore(
    library: &Library,
    zip: &mut archive::Archive,
    mut index: Portable,
    name: &str,
) -> Result<()> {
    let mut media = Vec::new();
    if index.packed_media {
        for key in &index.media {
            let staged = archive::stage_entry(zip, key, &library.directory)?;
            media.push((key, staged));
        }
    } else {
        restore_links(&mut index.project)?;
    }
    let mut editions = archive::stage_missing_editions(library, zip, index.bibles.iter().map(String::as_str))?;
    let mut changes = Changes::new();
    let mut db = library.db()?;
    let tx = db.transaction().map_err(message)?;
    let id = workspaces::create(&tx, name)?;
    if index.packed_media {
        let dest = media_directory(library, id);
        for (key, staged) in media {
            changes.adopt(&dest.join(key), staged)?;
        }
        for source in sources(&mut index.project)? {
            let folder = dest.join(source["path"].as_str().ok_or("Invalid media source.")?);
            changes.directory(&folder)?;
            set_source(source, path_string(&folder)?, false)?;
        }
        playlist_media(&mut index.project, &mut |key| {
            if !index.media.contains(key) {
                return Err("Playlist media is missing from the workspace archive.".into());
            }
            path_string(&dest.join(key)).map(Some)
        })?;
    }
    let mut themes = HashMap::new();
    for (key, image) in index.slide_backgrounds {
        themes.insert(key, archive::restore_theme(&tx, &image, id)?);
    }
    let installed = bible_settings::catalog(library, &tx)?;
    let mut playlists: Vec<Cue> =
        serde_json::from_value(index.project["playlists"].clone()).map_err(message)?;
    for playlist in &mut playlists {
        playlist.walk(&mut |body| {
            if let Body::Scripture { theme, reference } = body {
                reference.translation = archive::installed_edition_id(&installed, &reference.translation).to_owned();
                if let Some(value) = themes.get(theme) {
                    *theme = value.clone();
                }
            }
            Ok(())
        })?;
    }
    index.project["playlists"] = serde_json::to_value(playlists).map_err(message)?;
    for (kind, theme) in index.slide_defaults {
        let theme = theme.map(|value| themes.get(&value).cloned().unwrap_or(value));
        tx.execute(
            "INSERT INTO slide_theme_defaults VALUES (?1, ?2, ?3)",
            params![id, kind, theme],
        )
        .map_err(message)?;
    }
    if let Some(background) = index.kiosk_background {
        let (mime, data) = decode_background(&background.url)?;
        tx.execute(
            "INSERT INTO kiosk_background VALUES (?1, ?2, ?3, ?4)",
            params![id, background.name, mime, data],
        )
        .map_err(message)?;
    }
    tx.execute(
        "INSERT INTO playback_preferences VALUES (?1, ?2)",
        params![id, index.fade],
    )
    .map_err(message)?;
    for bible in &index.bibles {
        if installed
            .iter()
            .any(|item| item.translation.id.eq_ignore_ascii_case(bible))
        {
            continue;
        }
        let staged = editions.remove(bible).ok_or("Bible library changed during import. Reopen the import preview.")?;
        let dest = library.bible_directory.join(format!("{bible}.sqlite3"));
        changes.adopt(&dest, staged)?;
    }
    let canonical_id = |id: &str| archive::installed_edition_id(&installed, id).to_owned();
    let enabled = index.bibles.iter().map(|bible| canonical_id(bible)).collect();
    let default = index.default_bible.as_deref().map(canonical_id);
    bible_settings::BiblePreferences::write(&tx, id, enabled, default)?;
    tx.execute(
        "UPDATE workspace SET project = ?1 WHERE id = ?2",
        params![index.project.to_string(), id],
    )
    .map_err(message)?;
    changes.install()?;
    let media_root = media_directory(library, id);
    workspaces::track_imported_media(&tx, id, changes.installed_paths().filter(|path| path.starts_with(&media_root)))?;
    tx.commit().map_err(message)?;
    changes.finish();
    Ok(())
}
