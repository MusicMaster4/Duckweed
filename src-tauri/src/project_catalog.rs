//! Read-only observations for the project library. The CLI gets just a bounded
//! digest. Source files contribute extensions and module names, never contents.
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use ignore::WalkBuilder;
use regex::Regex;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDigest {
    digest: String,
    file_count: usize,
    truncated: bool,
    languages: Vec<Language>,
    #[serde(skip_serializing_if = "Option::is_none")]
    readme: Option<String>,
}

#[derive(Serialize)]
struct Language {
    name: &'static str,
    count: usize,
}

fn availability(path: &Path) -> &'static str {
    match fs::metadata(path) {
        Ok(meta) if meta.is_dir() => "available",
        Ok(_) => "missing",
        // An unplugged drive or offline share is not a deleted folder.
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            match path.ancestors().last() {
                Some(root) if path.is_absolute() && !root.exists() => "unavailable",
                _ => "missing",
            }
        }
        Err(_) => "unavailable",
    }
}

#[tauri::command]
pub async fn project_availability(paths: Vec<String>) -> Result<Vec<String>, String> {
    crate::blocking(move || {
        Ok(paths
            .iter()
            .map(|p| availability(Path::new(p)).to_owned())
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn project_digest(path: String) -> Result<ProjectDigest, String> {
    crate::blocking(move || {
        let root = project_root(Path::new(&path))?;
        Ok(scan(&root))
    })
    .await
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

fn project_root(path: &Path) -> Result<PathBuf, String> {
    let unavailable = "This folder is unavailable for indexing.";
    if !path.is_absolute() || linked(&fs::symlink_metadata(path).map_err(|_| unavailable)?) {
        return Err(unavailable.into());
    }
    let root = path.canonicalize().map_err(|_| unavailable)?;
    let home = crate::home_path()
        .canonicalize()
        .unwrap_or_else(|_| crate::home_path());
    if !root.is_dir()
        || root.parent().is_none()
        || home.starts_with(&root)
        || root.components().any(|part| {
            matches!(
                part.as_os_str()
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .as_str(),
                ".git"
                    | ".ssh"
                    | ".aws"
                    | ".gnupg"
                    | ".kube"
                    | ".azure"
                    | ".codex"
                    | ".claude"
                    | ".config"
                    | "appdata"
                    | "keychains"
                    | "system32"
                    | "node_modules"
                    | "credentials"
                    | "secrets"
            )
        })
    {
        return Err(unavailable.into());
    }
    fs::read_dir(&root).map_err(|_| unavailable)?;
    Ok(root)
}

fn language(path: &Path) -> Option<&'static str> {
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "ts" | "tsx" | "mts" | "cts" => "TypeScript",
            "js" | "jsx" | "mjs" | "cjs" => "JavaScript",
            "py" | "pyw" | "ipynb" => "Python",
            "rs" => "Rust",
            "go" => "Go",
            "c" | "h" => "C",
            "cpp" | "hpp" | "cc" | "cxx" => "C++",
            "cs" => "C#",
            "swift" => "Swift",
            "dart" => "Dart",
            "java" => "Java",
            "kt" | "kts" => "Kotlin",
            "php" => "PHP",
            "rb" => "Ruby",
            "lua" | "luau" => "Lua",
            "gd" => "GDScript",
            "zig" => "Zig",
            "vue" => "Vue",
            "svelte" => "Svelte",
            "html" | "htm" => "HTML",
            "css" | "scss" | "sass" | "less" => "CSS",
            "sh" | "bash" | "zsh" => "Shell",
            "ps1" | "psm1" => "PowerShell",
            "sql" => "SQL",
            "r" => "R",
            "jl" => "Julia",
            "ex" | "exs" => "Elixir",
            "scala" => "Scala",
            _ => return None,
        },
    )
}

static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)password|passwd|credential|secret|private[-_\x20]?key|api[-_\x20]?key|access[-_\x20]?key|
      token|authorization|bearer|\.env\b|-----BEGIN|\b(?:sk|pk)[-_]|gh[pousr]_|AKIA[A-Z0-9]{16}|
      [a-z0-9_+=/-]{32,}|://|[a-z]:\\|/(?:home|Users|etc|private|var)/|[^\s@]+@[^\s@]+\.[^\s@]+|\b(?:\d{1,3}\.){3}\d{1,3}\b"
).unwrap()
});

fn keep(entry: &ignore::DirEntry) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
    if entry.path_is_symlink()
        || name.starts_with('.')
        || PRIVATE.is_match(&name)
        || matches!(
            name.as_str(),
            "node_modules"
                | "vendor"
                | "target"
                | "dist"
                | "build"
                | "out"
                | "venv"
                | "__pycache__"
                | "coverage"
                | "generated"
                | "packages-cache"
                | "appdata"
                | "keychains"
                | "logs"
                | "backups"
                | "tmp"
        )
        || name.ends_with(".min.js")
        || name.ends_with(".min.css")
    {
        return false;
    }
    #[cfg(windows)]
    if !entry.metadata().is_ok_and(|meta| !linked(&meta)) {
        return false;
    }
    true
}

// Only explicitly selected, non-ignored regular files can supply prose.
fn sample(root: &Path, path: &Path, limit: u64) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || linked(&meta) || !path.canonicalize().ok()?.starts_with(root) {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.contains(&0) {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn excerpt(text: &str, max_bytes: usize) -> String {
    let mut prose = String::new();
    let mut fenced = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("\x60\x60\x60") || trimmed.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced
            || trimmed.chars().any(|c| c.is_control() && c != '\t')
            || trimmed.is_empty()
            || line.starts_with("    ")
            || line.starts_with('\t')
            || trimmed.starts_with(['<', '$', '!', '|'])
            || PRIVATE.is_match(trimmed)
        {
            continue;
        }
        for word in trimmed.split_whitespace() {
            if prose.len() + word.len() + 1 > max_bytes {
                return prose;
            }
            if !prose.is_empty() {
                prose.push(' ');
            }
            prose.push_str(word);
        }
    }
    prose
}

fn label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 56
        && !PRIVATE.is_match(value)
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || " ._-@/".contains(c))
}

#[derive(Default, Serialize)]
struct Metadata {
    descriptions: BTreeSet<String>,
    dependencies: BTreeSet<String>,
}

impl Metadata {
    fn description(&mut self, value: &str) {
        let text = excerpt(value, 360);
        if !text.is_empty() && self.descriptions.len() < 3 {
            self.descriptions.insert(text);
        }
    }

    fn dependency(&mut self, value: &str) {
        if self.dependencies.len() < 32 && label(value) {
            self.dependencies.insert(value.to_owned());
        }
    }

    fn add_manifest(&mut self, file: &str, text: &str) {
        match file {
            "package.json" | "composer.json" => {
                let Ok(json) = serde_json::from_str::<serde_json::Value>(text) else {
                    return;
                };
                if let Some(value) = json["description"].as_str() {
                    self.description(value);
                }
                for key in [
                    "dependencies",
                    "require",
                    "peerDependencies",
                    "devDependencies",
                ] {
                    if let Some(deps) = json[key].as_object() {
                        for name in deps.keys() {
                            self.dependency(name);
                        }
                    }
                }
            }
            "cargo.toml" | "pyproject.toml" => {
                // Accept only simple literal descriptions and table keys. Version
                // strings, scripts, registry URLs and repository paths are private.
                let mut section = "";
                for line in text.lines().map(str::trim) {
                    if line.starts_with('[') {
                        section = line;
                        continue;
                    }
                    let Some((key, value)) = line.split_once('=') else {
                        continue;
                    };
                    match section {
                        "[project]" | "[package]" | "[tool.poetry]"
                            if key.trim() == "description" =>
                        {
                            let value = value.trim();
                            if value.starts_with('"') && value.ends_with('"') {
                                self.description(value.trim_matches('"'));
                            }
                        }
                        "[dependencies]"
                        | "[workspace.dependencies]"
                        | "[tool.poetry.dependencies]" => {
                            self.dependency(key.trim().trim_matches('"'))
                        }
                        _ => {}
                    }
                }
            }
            "requirements.txt" => {
                for line in text.lines().map(str::trim) {
                    if line.starts_with('-') || line.contains('/') {
                        continue;
                    }
                    let name = line
                        .split(['=', '<', '>', '[', '~', ' ', ';'])
                        .next()
                        .unwrap_or("");
                    self.dependency(name);
                }
            }
            _ => {}
        }
    }
}

const MAX_DEPTH: usize = 14;
const MAX_ENTRIES: usize = 24_000;
const MAX_DIGEST: usize = 8_000;

fn scan(root: &Path) -> ProjectDigest {
    let started = Instant::now();
    let mut file_count = 0;
    let mut truncated = false;
    let mut counts = BTreeMap::new();
    let mut modules = BTreeSet::new();
    let mut metadata = Metadata::default();
    let mut manifests = 0;
    let mut readme = None;

    let walker = WalkBuilder::new(root)
        .follow_links(false)
        .require_git(false)
        .max_depth(Some(MAX_DEPTH))
        .filter_entry(keep)
        .build();
    for (index, entry) in walker.enumerate() {
        if index >= MAX_ENTRIES || started.elapsed() > Duration::from_secs(3) {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            truncated = true;
            continue;
        };
        let Some(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() && entry.depth() == MAX_DEPTH {
            truncated = true;
        }
        if !kind.is_file() {
            continue;
        }
        file_count += 1;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if entry.depth() == 1
            && readme.is_none()
            && matches!(
                name.as_str(),
                "readme" | "readme.md" | "readme.rst" | "readme.txt"
            )
        {
            readme = sample(root, path, 12_288)
                .map(|text| excerpt(&text, 2_400))
                .filter(|s| !s.is_empty());
        }
        if entry.depth() <= 3
            && (manifests < 8 || entry.depth() == 1)
            && matches!(
                name.as_str(),
                "package.json"
                    | "composer.json"
                    | "cargo.toml"
                    | "pyproject.toml"
                    | "requirements.txt"
            )
        {
            manifests += 1;
            if let Some(text) = sample(root, path, 65_536) {
                metadata.add_manifest(&name, &text);
            }
        }
        if let Some(lang) = language(path) {
            *counts.entry(lang).or_insert(0) += 1;
            if modules.len() < 32 {
                if let Some(stem) = path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .filter(|s| label(s))
                {
                    let parent = path
                        .parent()
                        .filter(|parent| *parent != root)
                        .and_then(Path::file_name)
                        .and_then(|name| name.to_str())
                        .filter(|s| label(s));
                    let module =
                        parent.map_or_else(|| stem.to_owned(), |dir| format!("{dir}/{stem}"));
                    modules.insert(module);
                }
            }
        }
    }
    let mut languages: Vec<_> = counts
        .into_iter()
        .map(|(name, count)| Language { name, count })
        .collect();
    languages.sort_by_key(|item| std::cmp::Reverse(item.count));
    let mut digest = String::new();
    if readme.is_some()
        || !languages.is_empty()
        || !metadata.descriptions.is_empty()
        || !metadata.dependencies.is_empty()
    {
        let mut data = serde_json::json!({
            "project": root.file_name().and_then(|name| name.to_str()).filter(|s| label(s)),
            "readme": readme,
            "metadata": metadata,
            "modules": modules,
            "languages": languages,
        });
        digest = data.to_string();
        for optional in ["modules", "metadata", "readme"] {
            if digest.len() <= MAX_DIGEST {
                break;
            }
            data[optional] = serde_json::Value::Null;
            digest = data.to_string();
        }
    }
    ProjectDigest {
        digest,
        file_count,
        truncated,
        languages,
        readme,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Sample(PathBuf);

    impl Sample {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("duckweed-catalog-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }

        fn scan(&self) -> ProjectDigest {
            // Windows temp fixtures live under AppData, which is blocked for real projects.
            scan(&self.0.canonicalize().unwrap())
        }

        fn put(&self, name: &str, contents: &str) {
            let path = self.0.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }
    }

    impl Drop for Sample {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn preserves_unavailable_distinction_and_skips_unrelated_folders() {
        let fixture = Sample::new();
        fixture.put("invoice.pdf", "private");
        assert_eq!(availability(&fixture.0), "available");
        assert_eq!(availability(&fixture.0.join("moved")), "missing");
        assert_eq!(availability(&fixture.0.join("invoice.pdf")), "missing");
        #[cfg(windows)]
        if let Some(drive) = ('D'..='Z').find(|d| !Path::new(&format!("{d}:\\")).exists()) {
            assert_eq!(
                availability(Path::new(&format!("{drive}:\\code\\lake"))),
                "unavailable"
            );
        }
        assert!(fixture.scan().digest.is_empty());
        assert!(project_root(&crate::home_path()).is_err());
    }

    #[test]
    fn indexes_readme_and_dependency_names_without_code_credentials_or_ignored_files() {
        let fixture = Sample::new();
        fixture.put(".gitignore", "ignored/\nlocal.py\n");
        fixture.put("ignored/auth.ts", "private");
        fixture.put("local.py", "private");
        fixture.put("private-key.py", "private");
        fixture.put(
            "node_modules/x/package.json",
            r#"{"description":"private"}"#,
        );
        fixture.put(".env", "private");
        fixture.put("src/editor.ts", "private");
        fixture.put("README.md", "A multilingual editor.\nAPI key: private\nhttps://private.example\n~~~\nprivate\n~~~\n");
        fixture.put("package.json", r#"{"description":"Text translation","dependencies":{"vue":"private"},"scripts":{"postinstall":"private"}}"#);
        let summary = fixture.scan();
        assert_eq!(summary.file_count, 3);
        assert_eq!(summary.languages.len(), 1);
        assert_eq!(summary.languages[0].name, "TypeScript");
        assert_eq!(summary.readme.as_deref(), Some("A multilingual editor."));
        assert!(summary.digest.contains("src/editor"));
        assert!(summary.digest.contains("Text translation"));
        assert!(summary.digest.contains("vue"));
        assert!(!summary.digest.contains("private"));
    }

    #[test]
    fn limits_prose_and_omits_dependency_urls() {
        let fixture = Sample::new();
        fixture.put("README.md", &"Éditeur multilíngue. ".repeat(2000));
        fixture.put("Cargo.toml", "[package]\ndescription = \"Audio player\"\n[dependencies]\nrodio = { path = \"private\" }");
        fixture.put(
            "requirements.txt",
            "numpy>=2\n--extra-index-url https://example.invalid\n",
        );
        let summary = fixture.scan();
        assert!(summary.readme.unwrap().len() <= 2400);
        assert!(summary.digest.len() <= MAX_DIGEST);
        assert!(summary.digest.contains("rodio"));
        assert!(summary.digest.contains("Audio player"));
        assert!(summary.digest.contains("numpy"));
        assert!(!summary.digest.contains("private"));
        assert!(!summary.digest.contains("example.invalid"));
    }

    #[cfg(unix)]
    #[test]
    fn never_follows_links_to_external_documents_or_trees() {
        use std::os::unix::fs::symlink;
        let fixture = Sample::new();
        let outside = Sample::new();
        outside.put("README.md", "unrelated");
        outside.put("src/a.ts", "unrelated");
        symlink(outside.0.join("README.md"), fixture.0.join("README.md")).unwrap();
        symlink(&outside.0, fixture.0.join("src")).unwrap();
        assert!(fixture.scan().digest.is_empty());
    }
}
