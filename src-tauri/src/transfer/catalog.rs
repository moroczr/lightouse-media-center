use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};

pub(super) fn source_id(source: &Value) -> String {
    source["archiveId"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| hash_path(source["path"].as_str().unwrap_or("")))
}
fn hash_path(path: &str) -> String {
    format!("{:x}", Sha256::digest(path.as_bytes()))
}

pub(super) fn folder_alias(name: &str, used: &mut HashSet<String>) -> String {
    let mut base = name
        .replace(|c: char| c.is_control() || r#"<>:"/\|?*"#.contains(c), "_")
        .trim_end_matches([' ', '.'])
        .to_string();
    if !safe_segment(&base) {
        base = format!("_{base}");
    }
    let mut alias = base.clone();
    let mut n = 2;
    while !used.insert(alias.to_lowercase()) {
        alias = format!("{base}-{n}");
        n += 1;
    }
    alias
}

pub(super) struct Catalog {
    pub manifest: Manifest,
    pub files: HashMap<String, PathBuf>,
    pub warnings: Vec<String>,
}

impl Catalog {
    pub fn load(library: &Library, project: &Value) -> Result<Self> {
        let mut lists: Vec<Cue> =
            serde_json::from_value(project["playlists"].clone()).map_err(message)?;
        let slides = serde_json::from_value(project["textLibrary"].clone()).map_err(message)?;
        let libraries =
            serde_json::from_value(project["slideLibraries"].clone()).map_err(message)?;
        let db = library.db()?;
        let bibles = bible_settings::catalog(library, &db)?
            .into_iter()
            .map(|b| Edition {
                id: b.translation.id,
                name: b.translation.name,
            })
            .collect();
        drop(db);
        let mut roots: BTreeMap<PathBuf, String> = BTreeMap::new();
        let mut selected = HashSet::new();
        let mut retained_by_root = HashMap::new();
        let mut retained_paths = HashSet::new();
        for s in project["sources"]
            .as_array()
            .ok_or("Invalid workspace sources.")?
        {
            let path = PathBuf::from(s["path"].as_str().ok_or("Invalid media source.")?);
            roots.insert(path.clone(), source_id(s));
            let retained = retained_media(s)?;
            retained_paths.extend(retained.values().map(PathBuf::from));
            retained_by_root.insert(path.clone(), retained);
            selected.insert(path);
        }
        let mut paths = HashSet::new();
        for p in &mut lists {
            p.walk(&mut |body| {
                if let Some(path) = body.path() {
                    paths.insert(PathBuf::from(&*path));
                }
                Ok(())
            })?;
        }
        // A playlist may include a file opened directly, outside a registered media folder.
        for path in &paths {
            if !retained_paths.contains(path) && !selected.iter().any(|root| path.starts_with(root))
            {
                let root = path.parent().ok_or("Invalid playlist media path.")?;
                roots
                    .entry(root.into())
                    .or_insert_with(|| hash_path(&root.to_string_lossy()));
            }
        }
        let mut names = HashSet::new();
        let mut sources = Vec::new();
        let mut files = HashMap::new();
        let mut relative = HashMap::new();
        let mut warnings = Vec::new();
        let approved = library.saved_paths()?;
        for (root, id) in roots {
            let folder = folder_alias(
                root.file_name().and_then(|n| n.to_str()).unwrap_or("Media"),
                &mut names,
            );
            let mut items = Vec::new();
            if selected.contains(&root) {
                if !approved.folders.contains(&root) && !library.picks()?.folders.contains(&root) {
                    return Err("Unregistered media source.".into());
                }
                match scan_media_folder(&root) {
                    Ok(found) => items.extend(found.into_iter().map(|f| PathBuf::from(f.path))),
                    Err(_) => warnings.push(folder.clone()),
                }
            }
            items.extend(paths.iter().filter(|p| p.starts_with(&root)).cloned());
            items.sort();
            items.dedup();
            let mut source = Folder {
                id,
                folder: folder.clone(),
                files: Vec::new(),
            };
            for path in items {
                let rel = path
                    .strip_prefix(&root)
                    .map_err(message)?
                    .iter()
                    .map(|s| s.to_str().ok_or("Invalid media filename."))
                    .collect::<std::result::Result<Vec<_>, _>>()?
                    .join("/");
                let key = format!("{folder}/{rel}");
                relative.insert(path.clone(), key.clone());
                files.insert(key, path);
                source.files.push(rel);
            }
            for (rel, path) in retained_by_root.remove(&root).unwrap_or_default() {
                if !source.files.contains(&rel) {
                    let key = format!("{folder}/{rel}");
                    source.files.push(rel);
                    files.insert(key.clone(), PathBuf::from(&path));
                    relative.insert(PathBuf::from(path), key);
                }
            }
            sources.push(source)
        }
        let mut backgrounds = BTreeMap::new();
        for p in &mut lists {
            p.walk(&mut |body| {
                if let Some(path) = body.path() {
                    *path = relative.get(Path::new(path)).ok_or("Missing playlist media.")?.clone();
                }
                if let Body::Scripture{theme,..} = body {
                    if theme.starts_with("image:") && !backgrounds.contains_key(theme) {
                        let image = library.db()?.query_row("SELECT name,mime,data FROM slide_backgrounds WHERE 'image:'||id=?1",[&*theme],|r| {
                            Ok(BackgroundImage{name:r.get(0)?,url:image_url(&r.get::<_,String>(1)?,&r.get::<_,Vec<u8>>(2)?)})
                        }).optional().map_err(message)?;
                        if let Some(image)=image {backgrounds.insert(theme.clone(),image);}
                    }
                }
                Ok(())
            })?;
        }
        Ok(Self {
            manifest: Manifest {
                format: FORMAT.into(),
                version: 1,
                playlists: lists,
                sources,
                libraries,
                slides,
                bibles,
                backgrounds,
            },
            files,
            warnings,
        })
    }
}
