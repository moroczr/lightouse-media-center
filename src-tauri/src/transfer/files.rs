use super::*;
use std::fs::File;
use tempfile::{NamedTempFile, TempPath};

// Prepare replacements beside their destinations so renames stay on one filesystem.
pub(super) struct Changes {
    pending: BTreeMap<PathBuf, TempPath>,
    installed: Vec<(PathBuf, Option<TempPath>)>,
    created: Vec<PathBuf>,
    retired: HashSet<PathBuf>,
}
impl Changes {
    pub fn new() -> Self {
        Self {
            pending: BTreeMap::new(),
            installed: vec![],
            created: vec![],
            retired: HashSet::new(),
        }
    }
    pub fn directory(&mut self, path: &Path) -> Result<()> {
        match path.symlink_metadata() {
            Ok(m) if m.is_dir() && !link(&m) => Ok(()),
            Ok(_) => Err(format!("Invalid import folder: {}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.directory(path.parent().ok_or("Invalid destination.")?)?;
                fs::create_dir(path).map_err(message)?;
                self.created.push(path.to_owned());
                Ok(())
            }
            Err(e) => Err(message(e)),
        }
    }
    fn prepare_file<'a>(&mut self, path: &'a Path) -> Result<&'a Path> {
        let dir = path.parent().ok_or("Invalid import destination.")?;
        self.directory(dir)?;
        if let Ok(m) = path.symlink_metadata() {
            if !m.is_file() || link(&m) {
                return Err(format!("Cannot overwrite {}", path.display()));
            }
        }
        Ok(dir)
    }
    pub fn adopt(&mut self, path: &Path, file: NamedTempFile) -> Result<()> {
        self.prepare_file(path)?;
        self.pending.insert(path.to_owned(), file.into_temp_path());
        Ok(())
    }
    pub fn file(&mut self, path: &Path) -> Result<&Path> {
        let dir = self.prepare_file(path)?;
        let staged = match self.pending.entry(path.to_owned()) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => e.insert(
                NamedTempFile::new_in(dir)
                    .map_err(message)?
                    .into_temp_path(),
            ),
        };
        Ok(&**staged)
    }
    pub fn retire(&mut self, path: PathBuf) {
        self.retired.insert(path);
    }
    pub fn install(&mut self) -> Result<()> {
        for path in self.retired.drain() {
            if self.pending.contains_key(&path) {
                continue;
            }
            let backup =
                NamedTempFile::new_in(path.parent().ok_or("Invalid managed media location.")?)
                    .map_err(message)?
                    .into_temp_path();
            fs::rename(&path, &backup).map_err(message)?;
            self.installed.push((path, Some(backup)));
        }
        for (path, file) in std::mem::take(&mut self.pending) {
            let backup = if path.exists() {
                let backup = NamedTempFile::new_in(path.parent().unwrap())
                    .map_err(message)?
                    .into_temp_path();
                fs::rename(&path, &backup).map_err(message)?;
                Some(backup)
            } else {
                None
            };
            self.installed.push((path.clone(), backup));
            file.persist(&path).map_err(message)?;
        }
        Ok(())
    }
    pub fn installed_paths(&self) -> impl Iterator<Item = &Path> {
        self.installed.iter().map(|(path, _)| path.as_path())
    }

    pub fn finish(mut self) {
        self.installed.clear();
        self.created.clear();
    }
}
impl Drop for Changes {
    fn drop(&mut self) {
        self.pending.clear();
        for (path, backup) in self.installed.drain(..).rev() {
            if let Some(backup) = backup {
                if fs::rename(&backup, path).is_err() {
                    let _ = backup.keep();
                }
            } else {
                let _ = fs::remove_file(path);
            }
        }
        for dir in self.created.iter().rev() {
            let _ = fs::remove_dir(dir);
        }
    }
}
fn link(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.is_symlink()
    }
}

pub(super) fn copy_edition(source: &Path, target: &Path, id: &str) -> Result<()> {
    let mut db = Connection::open(target).map_err(message)?;
    db.pragma_update(None, "trusted_schema", false)
        .map_err(message)?;
    db.execute_batch(BIBLE_SCHEMA).map_err(message)?;
    db.execute("ATTACH DATABASE ?1 AS incoming", [path_string(source)?])
        .map_err(message)?;
    let tx = db.transaction().map_err(message)?;
    for (table, column) in [
        ("verses", "translation"),
        ("book_aliases", "translation"),
        ("translation_sources", "translation"),
        ("books", "translation"),
        ("translations", "id"),
    ] {
        tx.execute(&format!("DELETE FROM main.{table} WHERE {column}=?1"), [id])
            .map_err(message)?;
    }
    for (table,column,fields) in [
        ("translations","id","id,name"),("books","translation","translation,id,name,chapters,position"),
        ("verses","translation","translation,book,chapter,verse,text"),
        ("book_aliases","translation","translation,book,source_book_name,hungarian_abbreviation"),
        ("translation_sources","translation","translation,collection,repository_url,source_commit,source_file,source_sha256,metadata_file,metadata_text")
    ] {
        let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM incoming.sqlite_master WHERE name=?1 AND type='table')",[table],|r|r.get(0)).map_err(message)?;
        if exists {
            tx.execute(&format!("INSERT INTO main.{table} ({fields}) SELECT {fields} FROM incoming.{table} WHERE {column}=?1"),[id]).map_err(message)?;
        }
    }
    tx.commit().map_err(message)?;
    let editions = bible_settings::validate_editions(&db)?;
    if !editions.iter().any(|e| e.id == id) {
        return Err("Bible edition is missing from its archive entry.".into());
    }
    Ok(())
}

pub(super) fn bible_path(library: &Library, db: &Connection, id: &str) -> Result<Option<PathBuf>> {
    match bible_settings::direct_bible_path(&library.bible_directory, id)? {
        Some(p) => Ok(Some(p)),
        None => bible_settings::imported_path(library, db, id),
    }
}
pub(super) fn media_input(library: &Library, path: &Path, approved: &Picks) -> Result<File> {
    let path = dunce::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let picks = library.picks()?;
    if media_kind(&path).is_none()
        || !(approved.files.contains(&path)
            || picks.files.contains(&path)
            || approved
                .folders
                .iter()
                .chain(&picks.folders)
                .any(|dir| path.starts_with(dir)))
    {
        return Err("Unregistered media file.".into());
    }
    File::open(path).map_err(message)
}
