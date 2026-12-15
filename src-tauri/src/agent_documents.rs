use std::path::{Path, PathBuf};

/// Where a clicked local link from an agent response should open.
#[derive(Debug, PartialEq, Eq)]
pub enum Opening {
    /// Documents, media and folders go to the OS default application.
    External(PathBuf),
    /// Anything else (source code, scripts, unknown types) opens in the
    /// built-in editor, so a click never executes a program.
    Editor { path: PathBuf, line: Option<u32> },
}

/// Resolve a local link before deciding how to open it.
/// Never hand executable files or arbitrary URI schemes to the shell handler.
pub fn resolve(path: &str) -> Result<Opening, String> {
    if path.chars().any(char::is_control) || path.starts_with("\\\\") || path.starts_with("//") {
        return Err("only local paths can be opened".into());
    }
    if !Path::new(path).is_absolute() {
        return Err("an absolute path is required".into());
    }
    let mut last_error = None;
    for (candidate, line) in candidates(path) {
        match Path::new(&candidate).canonicalize() {
            Ok(resolved) if resolved.is_dir() => return Ok(Opening::External(resolved)),
            Ok(resolved) if is_document(&resolved) => return Ok(Opening::External(resolved)),
            Ok(resolved) if resolved.is_file() => return Ok(Opening::Editor { path: resolved, line }),
            Ok(_) => last_error = Some("only files and folders can be opened".to_string()),
            Err(error) => {
                last_error.get_or_insert(format!("could not open file: {error}"));
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "could not open file".into()))
}

/// Spellings an agent may have used for the same file: the literal path,
/// a percent-encoded one, and either with a `:12` or `#L12` line suffix.
fn candidates(path: &str) -> Vec<(String, Option<u32>)> {
    let mut spellings = vec![path.to_string()];
    if let Some(decoded) = percent_decode(path).filter(|decoded| decoded != path) {
        spellings.push(decoded);
    }
    let mut out: Vec<(String, Option<u32>)> = spellings.iter().map(|path| (path.clone(), None)).collect();
    for spelling in &spellings {
        if let Some((stripped, line)) = strip_line_suffix(spelling) {
            out.push((stripped, Some(line)));
        }
    }
    out
}

fn percent_decode(path: &str) -> Option<String> {
    if !path.contains('%') {
        return None;
    }
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            // A `%` that is not a full escape means the name is literal.
            let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    let decoded = String::from_utf8(out).ok()?;
    (!decoded.chars().any(char::is_control)).then_some(decoded)
}

/// Split `file.py:12`, `file.py:12:4`, `file.py#L12` or `file.py#L12C4-L20`.
fn strip_line_suffix(path: &str) -> Option<(String, u32)> {
    if let Some(hash) = path.rfind("#L") {
        let digits: String = path[hash + 2..].chars().take_while(char::is_ascii_digit).collect();
        let line = digits.parse().ok()?;
        return Some((path[..hash].to_string(), line));
    }
    let mut rest = path;
    let mut numbers = Vec::new();
    while numbers.len() < 2 {
        let Some(colon) = rest.rfind(':') else { break };
        let tail = &rest[colon + 1..];
        if tail.is_empty() || !tail.bytes().all(|byte| byte.is_ascii_digit()) {
            break;
        }
        numbers.push(tail.parse::<u32>().ok()?);
        rest = &rest[..colon];
    }
    let line = *numbers.last()?;
    (line > 0 && !rest.is_empty()).then(|| (rest.to_string(), line))
}

fn is_document(path: &Path) -> bool {
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    matches!(extension.as_str(),
        "html" | "htm" | "pdf" | "txt" | "md" | "csv" | "tsv" | "json" | "log"
        | "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "ico" | "tif" | "tiff" | "avif"
        | "doc" | "docx" | "odt" | "rtf" | "xls" | "xlsx" | "ods" | "ppt" | "pptx" | "odp"
        | "mp3" | "wav" | "ogg" | "oga" | "flac" | "m4a" | "aac" | "opus" | "wma" | "mid" | "midi"
        | "mp4" | "m4v" | "webm" | "mov" | "mkv" | "avi" | "wmv"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_documents_media_and_images_externally_but_not_programs() {
        for path in ["report.HTML", "preview.jpg", "notes.md", "budget.xlsx", "song.mp3", "take.WAV", "clip.mp4"] {
            assert!(is_document(Path::new(path)));
        }
        for path in ["run.exe", "run.cmd", "run.ps1", "run.js", "run.py", "run.lnk", "no-extension"] {
            assert!(!is_document(Path::new(path)));
        }
    }

    #[test]
    fn reads_line_suffixes_and_percent_encoding() {
        assert_eq!(strip_line_suffix("C:/a/b.py:12"), Some(("C:/a/b.py".into(), 12)));
        assert_eq!(strip_line_suffix("C:/a/b.py:12:4"), Some(("C:/a/b.py".into(), 12)));
        assert_eq!(strip_line_suffix("/a/b.py#L7C2-L9"), Some(("/a/b.py".into(), 7)));
        assert_eq!(strip_line_suffix("C:/a/b.py"), None);
        assert_eq!(strip_line_suffix("C:"), None);
        assert_eq!(percent_decode("/a/My%20Song.mp3").as_deref(), Some("/a/My Song.mp3"));
        assert_eq!(percent_decode("/a/100%"), None);
        assert_eq!(percent_decode("/a/b%00.html"), None);
    }

    #[test]
    fn routes_existing_local_files_by_type() {
        assert!(resolve("https://example.com/report.html").is_err());
        assert!(resolve("relative.html").is_err());
        assert!(resolve("\\server\report.html").is_err());
        assert!(resolve("/tmp/report.html\0.exe").is_err());
        let directory = std::env::temp_dir().join(format!("duckweed-agent-document-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let document = directory.join("summary with spaces.html");
        let song = directory.join("Song.mp3");
        let program = directory.join("program.py");
        std::fs::write(&document, "<html></html>").unwrap();
        std::fs::write(&song, "id3").unwrap();
        std::fs::write(&program, "print(1)").unwrap();
        let at = |path: &Path| path.to_str().unwrap().to_string();
        assert_eq!(resolve(&at(&document)).unwrap(), Opening::External(document.canonicalize().unwrap()));
        let encoded = at(&document).replace(' ', "%20");
        assert_eq!(resolve(&encoded).unwrap(), Opening::External(document.canonicalize().unwrap()));
        assert_eq!(resolve(&at(&song)).unwrap(), Opening::External(song.canonicalize().unwrap()));
        assert_eq!(resolve(&at(&directory)).unwrap(), Opening::External(directory.canonicalize().unwrap()));
        assert_eq!(resolve(&at(&program)).unwrap(), Opening::Editor { path: program.canonicalize().unwrap(), line: None });
        assert_eq!(resolve(&format!("{}:3", at(&program))).unwrap(),
            Opening::Editor { path: program.canonicalize().unwrap(), line: Some(3) });
        assert!(resolve(&at(&directory.join("missing.mp3"))).is_err());
        for file in [document, song, program] {
            std::fs::remove_file(file).unwrap();
        }
        std::fs::remove_dir(directory).unwrap();
    }
}
