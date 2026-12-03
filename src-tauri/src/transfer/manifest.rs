use super::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

pub(super) const FORMAT: &str = "lighthouse-workspace";
pub(super) const INDEX: &str = "workspace.json";

#[derive(Clone, Serialize, Deserialize)]
pub struct Cue {
    pub id: String,
    pub title: String,
    #[serde(flatten)]
    pub body: Body,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Body {
    Playlist {
        children: Vec<Cue>,
    },
    Text {
        entries: Vec<Entry>,
        #[serde(rename = "showCaption", skip_serializing_if = "Option::is_none")]
        show_caption: Option<bool>,
        #[serde(
            rename = "captionFromFirstEntry",
            skip_serializing_if = "Option::is_none"
        )]
        caption_from_first_entry: Option<bool>,
    },
    Audio {
        path: String,
    },
    Video {
        path: String,
    },
    Image {
        path: String,
    },
    Scripture {
        reference: Reference,
        theme: String,
    },
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub text: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Reference {
    pub translation: String,
    book: String,
    chapter: u32,
    verse: u32,
}

impl Cue {
    pub(super) fn walk(&mut self, f: &mut impl FnMut(&mut Body) -> Result<()>) -> Result<()> {
        f(&mut self.body)?;
        if let Body::Playlist { children } = &mut self.body {
            for child in children {
                child.walk(f)?;
            }
        }
        Ok(())
    }
}
impl Body {
    pub(super) fn path(&mut self) -> Option<&mut String> {
        match self {
            Self::Audio { path } | Self::Video { path } | Self::Image { path } => Some(path),
            _ => None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Slide {
    pub folder: String,
    pub slide: Cue,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Folder {
    pub id: String,
    pub folder: String,
    pub files: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Edition {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub format: String,
    pub version: u32,
    pub playlists: Vec<Cue>,
    pub sources: Vec<Folder>,
    pub libraries: Vec<String>,
    pub slides: Vec<Slide>,
    pub bibles: Vec<Edition>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub backgrounds: BTreeMap<String, BackgroundImage>,
}

// Validate segments on every platform, including Windows device names and alternate data streams.
pub(super) fn safe_segment(s: &str) -> bool {
    let stem = s.split('.').next().unwrap_or("").to_uppercase();
    !s.is_empty()
        && !s.ends_with(['.', ' '])
        && !s
            .chars()
            .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !["COM", "LPT"].iter().any(|p| {
            stem.strip_prefix(p).is_some_and(|n| {
                n.len() == 1 && n.as_bytes()[0].is_ascii_digit() || ["¹", "²", "³"].contains(&n)
            })
        })
}
fn unique<'a>(ids: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = HashSet::new();
    ids.into_iter()
        .all(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
}

impl Manifest {
    pub(super) fn validate(&mut self) -> Result<()> {
        let invalid = "Invalid Lighthouse workspace archive.";
        if self.format != FORMAT
            || self.version != 1
            || !unique(self.playlists.iter().map(|p| p.id.as_str()))
            || !unique(self.sources.iter().map(|s| s.id.as_str()))
            || !unique(self.sources.iter().map(|s| s.folder.as_str()))
            || !unique(self.slides.iter().map(|s| s.slide.id.as_str()))
            || !unique(self.bibles.iter().map(|b| b.id.as_str()))
            || !unique(self.libraries.iter().map(String::as_str))
        {
            return Err(invalid.into());
        }
        let mut files = HashSet::new();
        for source in &self.sources {
            if !safe_segment(&source.folder)
                || !unique(source.files.iter().map(String::as_str))
                || source.id.len() != 64
                || !source.id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(invalid.into());
            }
            for name in &source.files {
                if !name.split('/').all(safe_segment) || media_kind(Path::new(name)).is_none() {
                    return Err(invalid.into());
                }
                files.insert(format!("{}/{name}", source.folder));
            }
        }
        for p in &mut self.playlists {
            if !matches!(p.body, Body::Playlist { .. }) {
                return Err(invalid.into());
            }
            p.walk(&mut |body| {
                if let Some(path) = body.path() {
                    if !files.contains(path) {
                        return Err("Playlist media is missing from the workspace archive.".into());
                    }
                }
                Ok(())
            })?;
        }
        if self.slides.iter().any(|s| {
            !matches!(s.slide.body, Body::Text { .. }) || !self.libraries.contains(&s.folder)
        }) || self
            .bibles
            .iter()
            .any(|b| !valid_translation_id(&b.id) || !safe_segment(&b.id))
            || self
                .libraries
                .iter()
                .any(|s| s.split('/').any(|v| v.trim().is_empty()))
        {
            return Err(invalid.into());
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn selected(&self, keys: &HashSet<String>) -> Result<Self> {
        let mut m = self.clone();
        let has = |kind: &str, id: &str| keys.contains(&format!("{kind}:{id}"));
        m.playlists.retain(|p| has("playlist", &p.id));
        m.slides.retain_mut(|s| {
            if has("slide", &s.slide.id) {
                return true;
            }
            let Body::Text {
                entries,
                caption_from_first_entry,
                ..
            } = &mut s.slide.body
            else {
                return false;
            };
            let caption = if *caption_from_first_entry == Some(true) && entries.len() > 1 {
                Some(entries[0].id.clone())
            } else {
                None
            };
            let selected = |e: &Entry| has("entry", &format!("{}:{}", s.slide.id, e.id));
            if !entries.iter().any(selected) {
                return false;
            }
            let before = entries.len();
            entries.retain(|e| selected(e) || caption.as_ref() == Some(&e.id));
            s.partial |= before != entries.len();
            true
        });
        m.libraries
            .retain(|l| has("library", l) || m.slides.iter().any(|s| &s.folder == l));
        let mut media = HashSet::new();
        let mut bibles = HashSet::new();
        let mut themes = HashSet::new();
        for p in &mut m.playlists {
            p.walk(&mut |body| {
                if let Some(path) = body.path() {
                    media.insert(path.clone());
                }
                if let Body::Scripture { reference, theme } = body {
                    bibles.insert(reference.translation.clone());
                    themes.insert(theme.clone());
                }
                Ok(())
            })?;
        }
        m.backgrounds.retain(|key, _| themes.contains(key));
        m.bibles
            .retain(|b| has("bible", &b.id) || bibles.contains(&b.id));
        for source in &mut m.sources {
            source.files.retain(|f| {
                let path = format!("{}/{f}", source.folder);
                media.contains(&path) || has("media", &path)
            });
        }
        m.sources
            .retain(|s| !s.files.is_empty() || has("folder", &s.id));
        if m.playlists.is_empty()
            && m.slides.is_empty()
            && m.libraries.is_empty()
            && m.bibles.is_empty()
            && m.sources.is_empty()
        {
            return Err("Select at least one item.".into());
        }
        Ok(m)
    }
}
