use super::*;
use serde_json::json;
use std::io::Read;
use tempfile::tempdir;

fn empty() -> Value {
    json!({"version":1,"displayId":null,"playlists":[],"textLibrary":[],"slideLibraries":[],"sources":[]})
}
fn select(keys: &[&str]) -> HashSet<String> {
    keys.iter().map(|s| s.to_string()).collect()
}
fn edition(library: &Library, text: &str) {
    let path = library.bible_directory.join("EN.sqlite3");
    let db = Connection::open(path).unwrap();
    db.execute_batch(BIBLE_SCHEMA).unwrap();
    db.execute_batch("INSERT INTO translations VALUES('EN','English');INSERT INTO books VALUES('EN','GEN','Genesis',1,0);").unwrap();
    db.execute("INSERT INTO verses VALUES('EN','GEN',1,1,?1)", [text])
        .unwrap();
}

#[test]
fn selective_round_trip_relinks_files_and_overwrites_on_repeat() {
    let dir = tempdir().unwrap();
    let from = Library::open(&dir.path().join("studio"), dir.path().join("bibles-a")).unwrap();
    let to = Library::open(&dir.path().join("booth"), dir.path().join("bibles-b")).unwrap();
    edition(&from, "replacement");
    edition(&to, "old verse");
    let a = dir.path().join("a/Music");
    let b = dir.path().join("b/Music");
    fs::create_dir_all(a.join("nested")).unwrap();
    fs::create_dir_all(&b).unwrap();
    let a = dunce::canonicalize(a).unwrap();
    let b = dunce::canonicalize(b).unwrap();
    let intro = a.join("nested/Intro.mp3");
    fs::write(&intro, b"new audio").unwrap();
    fs::write(a.join("unused.mp4"), b"movie").unwrap();
    fs::write(b.join("photo.png"), b"picture").unwrap();
    let mut project = empty();
    project["sources"] = json!([{"id":a,"path":a,"name":"Music"},{"id":b,"path":b,"name":"Music"}]);
    project["playlists"] = json!([{"id":"service","title":"Sunday","kind":"playlist","children":[
        {"id":"nested","title":"Opening","kind":"playlist","children":[{"id":"cue","title":"Intro","kind":"audio","path":intro}]},
        {"id":"verse","title":"Genesis","kind":"scripture","theme":"plain","reference":{"book":"GEN","translation":"EN","chapter":1,"verse":1}}
    ]}]);
    project["slideLibraries"] = json!(["Songs", "Empty"]);
    project["textLibrary"] = json!([{"folder":"Songs","slide":{"kind":"text","id":"hymn","title":"Hymn","entries":[
        {"id":"one","text":"First"},{"id":"two","text":"Second"}]}}]);
    from.db()
        .unwrap()
        .execute(
            "UPDATE workspace SET project = ?1 WHERE id = 1",
            [project.to_string()],
        )
        .unwrap();
    let c = Catalog::load(&from, &project).unwrap();
    let index = c
        .manifest
        .selected(&select(&[
            "playlist:service",
            "media:Music-2/photo.png",
            "slide:hymn",
            "library:Empty",
        ]))
        .unwrap();
    let out = dir.path().join("Sunday.lhworkspace");
    archive::write(&from, &c, index, &out).unwrap();
    let (mut zip, m) = archive::open(&out).unwrap();
    let mut text = String::new();
    zip.by_name(INDEX)
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert!(!text.contains(dir.path().to_str().unwrap()));
    assert!(zip.by_name("media/Music/unused.mp4").is_err());
    assert!(zip.by_name("bibles/EN.sqlite3").is_ok());
    let keys = select(&["playlist:service", "entry:hymn:two", "library:Empty"]);
    let dest = dir.path().join("custom");
    let restored =
        archive::restore(&to, &mut zip, m.selected(&keys).unwrap(), empty(), &dest).unwrap();
    let installed = dest.join("Music").join("nested").join("Intro.mp3");
    assert_eq!(fs::read(&installed).unwrap(), b"new audio");
    assert_eq!(
        restored["playlists"][0]["children"][0]["children"][0]["path"],
        installed.to_str().unwrap()
    );
    assert!(!dest.join("Music-2").exists());
    assert_eq!(
        restored["textLibrary"][0]["slide"]["entries"],
        json!([{"id":"two","text":"Second"}])
    );
    assert_eq!(restored["slideLibraries"], json!(["Songs", "Empty"]));
    assert_eq!(
        to.open_bible("EN")
            .unwrap()
            .query_row("SELECT text FROM verses", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "replacement"
    );
    fs::write(&installed, "old audio").unwrap();
    let complete = archive::restore(
        &to,
        &mut zip,
        m.selected(&select(&[
            "playlist:service",
            "slide:hymn",
            "media:Music-2/photo.png",
        ]))
        .unwrap(),
        restored,
        &dest,
    )
    .unwrap();
    let again = archive::restore(
        &to,
        &mut zip,
        m.selected(&keys).unwrap(),
        complete.clone(),
        &dest,
    )
    .unwrap();
    assert_eq!(again, complete);
    assert_eq!(fs::read(&installed).unwrap(), b"new audio");
    assert_eq!(again["sources"].as_array().unwrap().len(), 2);
    assert_eq!(
        again["textLibrary"][0]["slide"]["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        fs::read(dest.join("Music-2/photo.png")).unwrap(),
        b"picture"
    );
    assert_eq!(to.project().unwrap(), Some(again.clone()));
    let other = dir.path().join("another destination");
    let moved = archive::restore(
        &to,
        &mut zip,
        m.selected(&select(&["media:Music/nested/Intro.mp3"]))
            .unwrap(),
        again,
        &other,
    )
    .unwrap();
    assert!(!installed.exists());
    assert_eq!(
        fs::read(other.join("Music/nested/Intro.mp3")).unwrap(),
        b"new audio"
    );
    assert_eq!(moved["sources"].as_array().unwrap().len(), 2);
    assert_eq!(
        moved["playlists"][0]["children"][0]["children"][0]["path"],
        path_string(&other.join("Music").join("nested").join("Intro.mp3")).unwrap()
    );
    assert!(intro.exists());

    let wrong = dir.path().join("Sunday.zip");
    fs::copy(out, &wrong).unwrap();
    assert!(archive::open(&wrong).is_err());
}

#[test]
fn rejects_plain_zips_unsafe_paths_and_rolls_back_replacements() {
    let dir = tempdir().unwrap();
    let p = dir.path().join("ordinary.lhworkspace");
    zip::ZipWriter::new(fs::File::create(&p).unwrap())
        .finish()
        .unwrap();
    assert!(archive::open(&p).is_err());
    for name in [
        "..",
        "/outside",
        r"C:\file",
        "CON",
        "data:fork",
        "trailing.",
    ] {
        assert!(!safe_segment(name));
    }
    let old = dir.path().join("old.mp3");
    fs::write(&old, b"original").unwrap();
    let mut changes = Changes::new();
    fs::write(changes.file(&old).unwrap(), b"replacement").unwrap();
    changes.install().unwrap();
    drop(changes);
    assert_eq!(fs::read(old).unwrap(), b"original");
}

#[test]
fn complete_archives_isolate_workspaces_restore_media_and_only_install_enabled_bibles() {
    let dir = tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let from = Library::open(&root.join("from"), root.join("from-bibles")).unwrap();
    let to = Library::open(&root.join("to"), root.join("to-bibles")).unwrap();
    edition(&from, "Enabled verse");
    let disabled = from.bible_directory.join("OFF.sqlite3");
    let db = Connection::open(disabled).unwrap();
    db.execute_batch(BIBLE_SCHEMA).unwrap();
    db.execute("INSERT INTO translations VALUES ('OFF', 'Disabled')", [])
        .unwrap();
    drop(db);

    let media = root.join("Original");
    let loose = root.join("Loose.wav");
    fs::create_dir_all(media.join("nested")).unwrap();
    let music = media.join("nested/song.mp3");
    fs::write(&music, "Song").unwrap();
    fs::write(media.join("extra.mp4"), "Extra file").unwrap();
    fs::write(&loose, "Loose file").unwrap();
    let mut project = empty();
    project["displayId"] = json!("Audience:0:0");
    project["sources"] = json!([{"id":media,"path":media,"name":"Original"}]);
    project["playlists"] = json!([{"id":"service","title":"Sunday","kind":"playlist","children":[
        {"id":"nested","title":"Opening","kind":"playlist","children":[{"id":"cue","title":"Song","kind":"audio","path":music}]},
        {"id":"loose","title":"Loose","kind":"audio","path":loose}
    ]}]);
    {
        let db = from.db().unwrap();
        db.execute(
            "UPDATE workspace SET name = 'Sunday', project = ?1 WHERE id = 1",
            [project.to_string()],
        )
        .unwrap();
        db.execute("INSERT INTO playback_preferences VALUES (1, 1)", [])
            .unwrap();
        db.execute("INSERT INTO slide_theme_defaults VALUES (1, 'text', 'forest') ON CONFLICT DO UPDATE SET theme = 'forest'", []).unwrap();
        bible_settings::BiblePreferences::write(&db, 1, vec!["EN".into()], Some("EN".into()))
            .unwrap();
    }
    to.db()
        .unwrap()
        .execute("UPDATE workspace SET name = 'Existing' WHERE id = 1", [])
        .unwrap();

    let packed = root.join("packed.lhworkspace");
    let references = root.join("refs.lhworkspace");
    portable::write(&from, project.clone(), 1, true, &packed).unwrap();
    portable::write(&from, project, 1, false, &references).unwrap();
    let (mut zip, portable::Import::Complete(index)) = portable::open(&packed).unwrap() else {
        panic!("Expected packed workspace")
    };
    assert!(zip.index_for_name("bibles/EN.sqlite3").is_some());
    assert!(zip.index_for_name("bibles/OFF.sqlite3").is_none());
    let mut index_text = String::new();
    zip.by_name(INDEX)
        .unwrap()
        .read_to_string(&mut index_text)
        .unwrap();
    assert!(!index_text.contains(root.to_str().unwrap()));

    fs::remove_dir_all(&media).unwrap();
    portable::restore(&to, &mut zip, index, "Packed import").unwrap();
    assert_eq!(to.project().unwrap().unwrap(), empty());
    assert!(!to.load_fade().unwrap());
    assert!(to.bible_directory.join("EN.sqlite3").is_file());
    assert!(!to.bible_directory.join("OFF.sqlite3").exists());
    {
        let db = to.db().unwrap();
        workspaces::select(&db, 2).unwrap();
        let theme: String = db
            .query_row(
                "SELECT theme FROM slide_theme_defaults WHERE workspace_id=2 AND kind='text'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(theme, "forest");
    }
    let project = to.project().unwrap().unwrap();
    let dest = portable::media_directory(&to, 2).join("media");
    let imported_root = Path::new(project["sources"][0]["path"].as_str().unwrap());
    let files = scan_media_folder(&dunce::canonicalize(imported_root).unwrap()).unwrap();
    assert!(files
        .iter()
        .any(|file| file.relative_path.as_deref() == Some("nested/song.mp3")));
    assert_eq!(project["displayId"], "Audience:0:0");
    assert_eq!(
        Path::new(project["sources"][0]["path"].as_str().unwrap()),
        dest.join("Original")
    );
    assert_eq!(
        fs::read(dest.join("Original/extra.mp4")).unwrap(),
        b"Extra file"
    );
    assert_eq!(
        fs::read(
            project["playlists"][0]["children"][0]["children"][0]["path"]
                .as_str()
                .unwrap()
        )
        .unwrap(),
        b"Song"
    );
    assert_eq!(
        fs::read(
            project["playlists"][0]["children"][1]["path"]
                .as_str()
                .unwrap()
        )
        .unwrap(),
        b"Loose file"
    );
    assert!(to.load_fade().unwrap());

    let (mut zip, portable::Import::Complete(index)) = portable::open(&references).unwrap() else {
        panic!("Expected reference workspace")
    };
    portable::restore(&to, &mut zip, index, "Links import").unwrap();
    assert_eq!(workspaces::current_id(&*to.db().unwrap()).unwrap(), Some(2));
    workspaces::select(&*to.db().unwrap(), 3).unwrap();
    let project = to.project().unwrap().unwrap();
    assert_eq!(project["sources"], json!([]));
    assert_eq!(
        project["playlists"][0]["children"][0]["children"],
        json!([])
    );
    assert_eq!(project["playlists"][0]["children"][1]["path"], json!(loose));
}

#[test]
fn complete_archive_preview_rejects_non_text_library_items() {
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    let dir = tempdir().unwrap();
    let path = dir.path().join("invalid.lhworkspace");
    let mut project = empty();
    project["slideLibraries"] = json!(["Songs"]);
    project["textLibrary"] = json!([{
        "folder": "Songs", "slide": {"kind":"playlist","id":"p","title":"Playlist","children":[]}
    }]);
    let index = json!({
        "format": FORMAT, "version": 2, "name": "Invalid", "packedMedia": false, "project": project,
        "media": [], "fade": false, "slideBackgrounds": {}, "slideDefaults": {}, "bibles": []
    });
    let mut zip = zip::ZipWriter::new(fs::File::create(&path).unwrap());
    zip.start_file(INDEX, SimpleFileOptions::default()).unwrap();
    zip.write_all(index.to_string().as_bytes()).unwrap();
    zip.finish().unwrap();
    assert!(matches!(portable::open(&path), Err(error) if error == "Invalid workspace slide library."));
}

#[test]
fn packed_export_releases_database_before_opening_media() {
    use std::{thread, time::{Duration, Instant}};

    let dir = tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let library = Library::open(&root.join("app"), root.join("bibles")).unwrap();
    let media = root.join("preview.mp3");
    fs::write(&media, "Media").unwrap();
    let mut project = empty();
    project["playlists"] = json!([{
        "id":"p","kind":"playlist","title":"Service","children":[
            {"id":"m","kind":"audio","title":"Preview","path":media}
        ]
    }]);
    library.db().unwrap().execute(
        "UPDATE workspace SET name = 'Service', project = ?1 WHERE id = 1",
        [project.to_string()],
    ).unwrap();
    let export = root.join("export");
    fs::create_dir(&export).unwrap();
    let output = export.join("test.lhworkspace");
    let picks = library.picks().unwrap();
    thread::scope(|scope| {
        let writer = scope.spawn(|| portable::write(&library, project, 1, true, &output));
        let deadline = Instant::now() + Duration::from_secs(5);
        while fs::read_dir(&export).unwrap().next().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let copying = fs::read_dir(&export).unwrap().next().is_some();
        let db_available = library.db.try_lock().is_ok();
        drop(picks);
        writer.join().unwrap().unwrap();
        assert!(copying && db_available);
    });
}

#[test]
fn imports_rewrite_case_variant_scripture_references_and_defaults() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let from = Library::open(&root.join("from"), root.join("from-bibles")).unwrap();
    let to = Library::open(&root.join("to"), root.join("to-bibles")).unwrap();
    edition(&from, "Bundled verse");
    let db = Connection::open(to.bible_directory.join("en.sqlite3")).unwrap();
    db.execute_batch(BIBLE_SCHEMA).unwrap();
    db.execute_batch("INSERT INTO translations VALUES('en','English');
        INSERT INTO books VALUES('en','GEN','Genesis',1,0);
        INSERT INTO verses VALUES('en','GEN',1,1,'Local verse')").unwrap();
    drop(db);
    from.db().unwrap().execute("UPDATE workspace SET name = 'Service' WHERE id = 1", []).unwrap();
    let mut project = empty();
    project["playlists"] = json!([{"id":"p","kind":"playlist","title":"Playlist","children":[
        {"id":"s","kind":"scripture","title":"Genesis","theme":"plain","reference":{
            "book":"GEN","translation":"EN","chapter":1,"verse":1
        }}
    ]}]);
    let path = root.join("complete.lhworkspace");
    portable::write(&from, project.clone(), 1, false, &path).unwrap();
    let (mut zip, portable::Import::Complete(index)) = portable::open(&path).unwrap() else { panic!() };
    portable::restore(&to, &mut zip, index, "Complete").unwrap();

    let legacy = root.join("legacy.lhworkspace");
    let catalog = Catalog::load(&from, &project).unwrap();
    archive::write(&from, &catalog, catalog.manifest.clone(), &legacy).unwrap();
    let (mut zip, portable::Import::Legacy(manifest)) = portable::open(&legacy).unwrap() else { panic!() };
    archive::restore_legacy(&to, &mut zip, manifest, "Legacy").unwrap();

    for workspace in [2, 3] {
        let db = to.db().unwrap();
        workspaces::select(&db, workspace).unwrap();
        let settings = bible_settings::settings(bible_settings::catalog(&to, &db).unwrap(), &bible_settings::read_preferences(&db).unwrap());
        assert_eq!(settings.default_id.as_deref(), Some("en"));
        drop(db);
        let project = to.project().unwrap().unwrap();
        let id = project["playlists"][0]["children"][0]["reference"]["translation"].as_str().unwrap();
        assert_eq!(id, "en");
        assert!(to.open_bible(id).is_ok());
    }
}
