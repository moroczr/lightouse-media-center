use super::*;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Write};
use tempfile::{NamedTempFile, TempPath};
use zip::ZipArchive;
#[cfg(test)]
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

pub(super) type Archive = ZipArchive<File>;
const MAX_INDEX: u64 = 128 * 1024 * 1024;

pub(super) fn open(path: &Path) -> Result<(Archive, Manifest)> {
    if !has_extension(path) {
        return Err("Choose a .lhworkspace file.".into());
    }
    let mut zip = ZipArchive::new(File::open(path).map_err(message)?).map_err(message)?;
    let mut manifest: Manifest = {
        let entry = zip
            .by_name(INDEX)
            .map_err(|_| "Invalid Lighthouse workspace archive.")?;
        if entry.size() > MAX_INDEX {
            return Err("Workspace index is too large.".into());
        }
        serde_json::from_reader(entry.take(MAX_INDEX + 1)).map_err(message)?
    };
    manifest.validate()?;
    for s in &manifest.sources {
        for f in &s.files {
            if zip
                .index_for_name(&format!("media/{}/{f}", s.folder))
                .is_none()
            {
                return Err(format!("Missing media: {f}"));
            }
        }
    }
    for b in &manifest.bibles {
        if zip
            .index_for_name(&format!("bibles/{}.sqlite3", b.id))
            .is_none()
        {
            return Err(format!("Missing Bible: {}", b.name));
        }
    }
    Ok((zip, manifest))
}
pub(super) fn has_extension(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("lhworkspace"))
}

#[cfg(test)]
pub(super) fn write(
    library: &Library,
    catalog: &Catalog,
    mut manifest: Manifest,
    path: &Path,
) -> Result<()> {
    manifest.validate()?;
    let mut pending =
        NamedTempFile::new_in(path.parent().ok_or("Invalid export folder.")?).map_err(message)?;
    let mut zip = ZipWriter::new(pending.as_file_mut());
    let compressed = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(true);
    zip.start_file(INDEX, compressed).map_err(message)?;
    serde_json::to_writer(&mut zip, &manifest).map_err(message)?;
    let stored = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .large_file(true);
    let approved = library.saved_paths()?;
    for s in manifest.sources {
        for f in s.files {
            let key = format!("{}/{f}", s.folder);
            let mut input = media_input(library, &catalog.files[&key], &approved)?;
            zip.start_file(format!("media/{key}"), stored)
                .map_err(message)?;
            io::copy(&mut input, &mut zip).map_err(message)?;
        }
    }
    for b in manifest.bibles {
        let db = library.db()?;
        let src =
            bible_path(library, &db, &b.id)?.ok_or("Bible translation is no longer installed.")?;
        let mut file = NamedTempFile::new().map_err(message)?;
        copy_edition(&src, file.path(), &b.id)?;
        drop(db);
        zip.start_file(format!("bibles/{}.sqlite3", b.id), compressed)
            .map_err(message)?;
        io::copy(&mut file, &mut zip).map_err(message)?;
    }
    zip.finish().map_err(message)?;
    pending.persist(path).map_err(message)?;
    Ok(())
}

pub(super) fn extract(zip: &mut Archive, key: &str, file: &mut impl Write) -> Result<()> {
    let mut entry = zip.by_name(key).map_err(message)?;
    io::copy(&mut entry, file).map_err(message)?;
    file.flush().map_err(message)
}
pub(super) fn stage_entry(zip: &mut Archive, key: &str, directory: &Path) -> Result<TempPath> {
    let mut staged = NamedTempFile::new_in(directory).map_err(message)?;
    extract(zip, key, &mut staged)?;
    Ok(staged.into_temp_path())
}

pub(super) fn installed_edition_id<'a>(installed: &'a [bible_settings::BibleDatabase], id: &'a str) -> &'a str {
    installed.iter().find(|item| item.translation.id.eq_ignore_ascii_case(id))
        .map_or(id, |item| item.translation.id.as_str())
}

pub(super) fn stage_missing_editions<'a>(
    library: &Library,
    zip: &mut Archive,
    ids: impl Iterator<Item = &'a str>,
) -> Result<HashMap<String, TempPath>> {
    let installed = bible_settings::catalog(library, &*library.db()?)?;
    let mut staged = HashMap::new();
    for id in ids {
        if installed.iter().any(|item| item.translation.id.eq_ignore_ascii_case(id)) {
            continue;
        }
        let incoming = stage_entry(zip, &format!("bibles/{id}.sqlite3"), &library.bible_directory)?;
        let output = NamedTempFile::new_in(&library.bible_directory).map_err(message)?;
        copy_edition(&incoming, output.path(), id)?;
        staged.insert(id.to_owned(), output.into_temp_path());
    }
    Ok(staged)
}

// Keep a digest only for files created by workspace import. It lets us move a previous
// import to a new destination without deleting an original file or a later user edit.
fn media_digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path).map_err(message)?, &mut hash).map_err(message)?;
    Ok(format!("{:x}", hash.finalize()))
}
fn list<'a>(project: &'a mut Value, key: &str) -> Result<&'a mut Vec<Value>> {
    project[key]
        .as_array_mut()
        .ok_or_else(|| format!("Invalid workspace {key}."))
}

pub(super) fn restore_theme(
    db: &Connection,
    image: &BackgroundImage,
    workspace_id: i64,
) -> Result<String> {
    let (mime, data) = decode_background(&image.url)?;
    let id: Option<i64> = db
        .query_row(
            "SELECT id FROM slide_backgrounds WHERE mime=?1 AND data=?2 AND workspace_id=?3 LIMIT 1",
            params![mime, data, workspace_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(message)?;
    Ok(format!(
        "image:{}",
        match id {
            Some(id) => id,
            None => {
                db.execute(
                    "INSERT INTO slide_backgrounds(name,mime,data,workspace_id) VALUES(?1,?2,?3,?4)",
                    params![image.name, mime, data, workspace_id],
                )
                .map_err(message)?;
                db.last_insert_rowid()
            }
        }
    ))
}

fn restore_media(
    mut prepare: impl FnMut(&str, &Path, &mut Changes) -> Result<String>,
    project: &mut Value,
    folders: &[Folder],
    dest: &Path,
    changes: &mut Changes,
) -> Result<(HashMap<String, String>, HashMap<String, String>)> {
    let sources = list(project, "sources")?;
    let mut names = HashSet::new();
    for source in sources.iter() {
        let path = Path::new(source["path"].as_str().ok_or("Invalid source.")?);
        if path.parent() == Some(dest) {
            if let Some(n) = path.file_name() {
                names.insert(n.to_string_lossy().to_lowercase());
            }
        }
    }
    let mut portable = HashMap::new();
    let mut relocated = HashMap::new();
    for s in folders {
        let index = sources.iter().position(|v| source_id(v) == s.id);
        let old = index
            .and_then(|i| sources[i]["path"].as_str())
            .map(PathBuf::from);
        let root = match old.as_ref().filter(|p| p.parent() == Some(dest)) {
            Some(p) => p.clone(),
            None => dest.join(folder_alias(&s.folder, &mut names)),
        };
        changes.directory(dest)?;
        changes.directory(&root)?;
        let mut retained = match index {
            Some(i) => retained_media(&sources[i])?,
            None => Default::default(),
        };
        // A partial import to a new location keeps unselected media available at its previous location.
        if let Some(previous) = old.as_ref().filter(|p| *p != &root && p.is_dir()) {
            for f in scan_media_folder(previous)? {
                let key = relative_path(Path::new(&f.path), previous)?;
                retained.insert(key, f.path);
            }
        }
        let mut managed: BTreeMap<String, String> = index
            .and_then(|i| sources[i].get("managedMedia"))
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(message)?
            .unwrap_or_default();
        for f in &s.files {
            let mut target = root.clone();
            let components: Vec<_> = f.split('/').collect();
            for c in &components[..components.len() - 1] {
                target.push(c);
                changes.directory(&target)?;
            }
            target.push(components.last().unwrap());
            let key = format!("{}/{f}", s.folder);
            let previous = retained
                .get(f)
                .map(PathBuf::from)
                .or_else(|| old.as_ref().map(|p| p.join(f)));
            let owned = managed.remove(f);
            let digest = prepare(&format!("media/{key}"), &target, changes)?;
            if !target.exists() || (previous.as_ref() == Some(&target) && owned.is_some()) {
                managed.insert(f.clone(), digest);
            }
            if let (Some(prior), Some(expected)) = (previous, owned) {
                if prior != target
                    && prior.symlink_metadata().is_ok_and(|m| m.is_file())
                    && media_digest(&prior)? == expected
                {
                    changes.retire(prior);
                }
            }
            let local = path_string(&target)?;
            if let Some(prev) = retained.remove(f) {
                relocated.insert(prev, local.clone());
            }
            if let Some(old) = &old {
                relocated.insert(path_string(&old.join(f))?, local.clone());
            }
            portable.insert(key, local);
        }
        let path = path_string(&root)?;
        let mut src = serde_json::json!({"id":path,"archiveId":s.id,"path":path,"name":root.file_name().unwrap().to_string_lossy()});
        if !managed.is_empty() {
            src["managedMedia"] = serde_json::to_value(managed).map_err(message)?;
        }
        if !retained.is_empty() {
            src["retainedMedia"] = serde_json::to_value(retained).map_err(message)?;
        }
        if let Some(i) = index {
            sources[i] = src;
        } else {
            sources.push(src);
        }
    }
    Ok((portable, relocated))
}

fn restore_into(
    library: &Library,
    zip: &mut Archive,
    mut m: Manifest,
    mut project: Value,
    dest: &Path,
    name: Option<&str>,
) -> Result<Value> {
    let mut staged_media = HashMap::new();
    let mut staged_editions = HashMap::new();
    if name.is_some() {
        for source in &m.sources {
            for file in &source.files {
                let key = format!("media/{}/{file}", source.folder);
                let staged = stage_entry(zip, &key, &library.directory)?;
                let digest = media_digest(&staged)?;
                staged_media.insert(key, (staged, digest));
            }
        }
        staged_editions = stage_missing_editions(library, zip, m.bibles.iter().map(|bible| bible.id.as_str()))?;
    }
    let mut changes = Changes::new();
    let mut db = library.db()?;
    let tx = db.transaction().map_err(message)?;
    let id = match name {
        Some(name) => workspaces::create(&tx, name)?,
        None => workspaces::current_id(&tx)?.ok_or("Workspace is unavailable.")?,
    };
    let folder;
    let dest = if name.is_some() {
        folder = portable::media_directory(library, id).join("media");
        folder.as_path()
    } else {
        dest
    };
    let prepare_media = |key: &str, target: &Path, changes: &mut Changes| -> Result<String> {
        if let Some((staged, digest)) = staged_media.remove(key) {
            changes.adopt(target, staged)?;
            return Ok(digest);
        }
        let staged = changes.file(target)?;
        extract(zip, key, &mut File::create(staged).map_err(message)?)?;
        media_digest(staged)
    };
    let (portable, relocated) = restore_media(prepare_media, &mut project, &m.sources, dest, &mut changes)?;
    let mut theme_ids = HashMap::new();
    for (key, image) in &m.backgrounds {
        theme_ids.insert(key.clone(), restore_theme(&tx, image, id)?);
    }
    let installed = bible_settings::catalog(library, &tx)?;
    let lists = list(&mut project, "playlists")?;
    for existing in lists.iter_mut() {
        let mut p: Cue = serde_json::from_value(existing.clone()).map_err(message)?;
        p.walk(&mut |body| {
            if let Some(path) = body.path() {
                if let Some(new) = relocated.get(path) {
                    *path = new.clone()
                }
            }
            Ok(())
        })?;
        *existing = serde_json::to_value(p).map_err(message)?;
    }
    for p in &mut m.playlists {
        p.walk(&mut |body| {
            if let Some(path) = body.path() {
                *path = portable
                    .get(path)
                    .ok_or("Unresolved playlist media.")?
                    .clone();
            }
            if let Body::Scripture { theme, reference } = body {
                if name.is_some() {
                    reference.translation = installed_edition_id(&installed, &reference.translation).to_owned();
                }
                if let Some(local) = theme_ids.get(theme) {
                    *theme = local.clone()
                }
            }
            Ok(())
        })?;
        let value = serde_json::to_value(&p).map_err(message)?;
        if let Some(old) = lists.iter_mut().find(|v| v["id"] == p.id) {
            *old = value
        } else {
            lists.push(value)
        }
    }
    let libraries = list(&mut project, "slideLibraries")?;
    for l in &m.libraries {
        if !libraries.iter().any(|v| v == l) {
            libraries.push(l.clone().into())
        }
    }
    let slides = list(&mut project, "textLibrary")?;
    for s in m.slides {
        let mut value = serde_json::json!({"slide":s.slide,"folder":s.folder});
        if let Some(old) = slides.iter_mut().find(|v| v["slide"]["id"] == s.slide.id) {
            if s.partial {
                let mut entries = old["slide"]["entries"]
                    .as_array()
                    .cloned()
                    .ok_or("Invalid existing slide entries.")?;
                for entry in list(&mut value["slide"], "entries")?.drain(..) {
                    if let Some(existing) = entries.iter_mut().find(|v| v["id"] == entry["id"]) {
                        *existing = entry;
                    } else {
                        entries.push(entry);
                    }
                }
                // A caption derived from the first entry must remain first.
                if value["slide"]["captionFromFirstEntry"] == true {
                    if let Body::Text {
                        entries: incoming, ..
                    } = &s.slide.body
                    {
                        if let Some(index) = entries
                            .iter()
                            .position(|v| incoming.first().is_some_and(|e| v["id"] == e.id))
                        {
                            let caption = entries.remove(index);
                            entries.insert(0, caption);
                        }
                    }
                }
                value["slide"]["entries"] = entries.into();
            }
            *old = value;
        } else {
            slides.push(value)
        }
    }
    let enabled = m.bibles.iter().map(|b| installed_edition_id(&installed, &b.id).to_owned()).collect();
    for b in m.bibles {
        if name.is_some()
            && installed
                .iter()
                .any(|e| e.translation.id.eq_ignore_ascii_case(&b.id))
        {
            continue;
        }
        let id = installed
            .iter()
            .find(|e| e.translation.id.eq_ignore_ascii_case(&b.id))
            .map(|e| e.translation.id.as_str())
            .unwrap_or(&b.id);
        if id != b.id {
            return Err(format!("Bible ID differs in letter case: {id} / {}", b.id));
        }
        let target = bible_path(library, &tx, id)?
            .unwrap_or_else(|| library.bible_directory.join(format!("{id}.sqlite3")));
        if name.is_some() {
            let staged = staged_editions.remove(id).ok_or("Bible library changed during import. Reopen the import preview.")?;
            changes.adopt(&target, staged)?;
            continue;
        }
        let staged = changes.file(&target)?;
        if staged.metadata().map_err(message)?.len() == 0 && target.is_file() {
            let source = open_bible_file(&target).map_err(message)?;
            let mut copy = Connection::open(staged).map_err(message)?;
            rusqlite::backup::Backup::new(&source, &mut copy)
                .and_then(|b| b.run_to_completion(512, std::time::Duration::from_millis(1), None))
                .map_err(message)?;
        }
        let mut incoming = NamedTempFile::new().map_err(message)?;
        extract(zip, &format!("bibles/{id}.sqlite3"), &mut incoming)?;
        copy_edition(incoming.path(), staged, id)?;
        let name: String = open_bible_file(staged)
            .map_err(message)?
            .query_row("SELECT name FROM translations WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .map_err(message)?;
        tx.execute(
            "UPDATE bible_imports SET name=?1 WHERE translation=?2",
            params![name, id],
        )
        .map_err(message)?;
    }
    if name.is_some() {
        bible_settings::BiblePreferences::write(&tx, id, enabled, None)?;
    }
    tx.execute(
        "UPDATE workspace SET project = ?1 WHERE id = ?2",
        params![project.to_string(), id],
    )
    .map_err(message)?;
    changes.install()?;
    if name.is_some() {
        workspaces::track_imported_media(&tx, id, changes.installed_paths().filter(|path| path.starts_with(dest)))?;
    }
    tx.commit().map_err(message)?;
    changes.finish();
    Ok(project)
}

pub(super) fn restore_legacy(
    library: &Library,
    zip: &mut Archive,
    manifest: Manifest,
    name: &str,
) -> Result<()> {
    let empty = serde_json::from_str(workspaces::EMPTY_PROJECT).map_err(message)?;
    restore_into(library, zip, manifest, empty, Path::new(""), Some(name))?;
    Ok(())
}

#[cfg(test)]
pub(super) fn restore(
    library: &Library,
    zip: &mut Archive,
    manifest: Manifest,
    project: Value,
    dest: &Path,
) -> Result<Value> {
    restore_into(library, zip, manifest, project, dest, None)
}
