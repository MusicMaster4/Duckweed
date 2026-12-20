//! The workspace recovery snapshot, stored as one file per pane.
//!
//! The snapshot holds every thread's transcript and is checkpointed while
//! agents stream. As a single file it crossed IPC and was rewritten in full on
//! every checkpoint: over 100 MB every ten seconds on a busy workspace, which
//! cost the renderer and this process around a gigabyte each per save and made
//! Duckweed the first casualty whenever the machine ran short of memory. Only
//! the panes that changed are sent and written now.
//!
//! Callers hold the settings lock.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::de::{IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;
use serde_json::Value;

/// A save named a pane this store holds no copy of. The renderer answers by
/// sending every pane once, after which the store is whole again.
pub const NEEDS_FULL: &str = "duckweed_recovery_needs_full";

/// How long the single-file snapshot of earlier versions is kept after the
/// move, so a build from before this layout still finds its threads.
const LEGACY_KEEP: Duration = Duration::from_secs(7 * 24 * 60 * 60);

const INDEX: &str = "index.json";

#[derive(Serialize, Deserialize)]
struct Index {
    version: u32,
    #[serde(rename = "savedAt")]
    saved_at: u64,
    panes: Vec<String>,
}

/// A live agent's frame cursor: pane id, renderer instance and sequence.
pub type Cursor = (String, String, u64);

fn store_dir(settings: &Path) -> PathBuf {
    settings.with_file_name("workspace-recovery")
}

fn legacy_path(settings: &Path) -> PathBuf {
    settings.with_file_name("workspace-recovery.json")
}

/// Pane ids are short lowercase tokens. Anything else is hex encoded, so an
/// id can never escape the directory, collide on a case-insensitive disk or
/// spell a reserved device name.
fn pane_file(id: &str) -> Option<String> {
    if id.is_empty() || id.len() > 96 {
        return None;
    }
    let plain = id
        .bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-');
    Some(if plain {
        format!("p-{id}.json")
    } else {
        let hex: String = id.bytes().map(|byte| format!("{byte:02x}")).collect();
        format!("x-{hex}.json")
    })
}

fn write_atomic(path: &Path, raw: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension("json.tmp");
    {
        let mut file = std::fs::File::create(&temporary).map_err(|error| error.to_string())?;
        file.write_all(raw).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
    }
    // Rename replaces the previous copy atomically, including on Windows.
    std::fs::rename(&temporary, path).map_err(|error| error.to_string())
}

fn valid_json(raw: &str) -> bool {
    serde_json::from_str::<IgnoredAny>(raw).is_ok()
}

fn read_index(dir: &Path) -> Option<Index> {
    let raw = std::fs::read_to_string(dir.join(INDEX)).ok()?;
    serde_json::from_str::<Index>(&raw).ok().filter(|index| index.version == 1)
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|metadata| metadata.modified()).ok()
}

/// The single-file snapshot written by earlier versions, or its backup.
fn read_legacy(settings: &Path) -> Option<String> {
    let path = legacy_path(settings);
    let read = |candidate: &Path| std::fs::read_to_string(candidate).ok().filter(|raw| valid_json(raw));
    read(&path).or_else(|| read(&path.with_extension("json.bak")))
}

fn read_panes(dir: &Path) -> Option<String> {
    let index = read_index(dir)?;
    let mut raw = format!(r#"{{"version":1,"savedAt":{},"panes":{{"#, index.saved_at);
    let mut first = true;
    for id in &index.panes {
        let Some(name) = pane_file(id) else { continue };
        // A pane that cannot be read is dropped. The others still restore.
        let Some(pane) = std::fs::read_to_string(dir.join(name)).ok().filter(|pane| valid_json(pane)) else {
            eprintln!("duckweed: recovery data for pane `{id}` is missing or damaged");
            continue;
        };
        if !first {
            raw.push(',');
        }
        first = false;
        raw.push_str(&serde_json::to_string(id).ok()?);
        raw.push(':');
        raw.push_str(pane.trim());
    }
    raw.push_str("}}");
    Some(raw)
}

/// The whole snapshot as one JSON document, the shape the renderer restores.
pub fn load(settings: &Path) -> Option<String> {
    let dir = store_dir(settings);
    let index = dir.join(INDEX);
    // An earlier build that ran after the move keeps writing the single file.
    // Whichever was written last holds the user's newest threads.
    let legacy_is_newer = match (modified(&index), modified(&legacy_path(settings))) {
        (Some(index), Some(legacy)) => legacy > index,
        (None, Some(_)) => true,
        _ => false,
    };
    if legacy_is_newer {
        if let Some(raw) = read_legacy(settings) {
            // The per-pane copies are stale. Ask for all of them again.
            let _ = std::fs::remove_file(&index);
            return Some(raw);
        }
    }
    read_panes(&dir).or_else(|| read_legacy(settings))
}

/// Syntax check and frame cursor from one pass. Unknown fields, which is where
/// the transcripts are, are skipped without building a tree.
fn pane_cursor(pane: &str) -> Result<Option<(String, u64)>, String> {
    #[derive(Deserialize)]
    struct Pane {
        #[serde(default)]
        agent: Option<Agent>,
    }
    #[derive(Deserialize)]
    struct Agent {
        #[serde(default)]
        runtime: Option<Runtime>,
    }
    #[derive(Deserialize)]
    struct Runtime {
        // A malformed cursor is ignored rather than failing the save.
        #[serde(default, rename = "instanceId")]
        instance_id: Value,
        #[serde(default)]
        sequence: Value,
    }
    match serde_json::from_str::<Pane>(pane) {
        Ok(parsed) => Ok(parsed.agent.and_then(|agent| agent.runtime).and_then(|runtime| {
            Some((runtime.instance_id.as_str()?.to_owned(), runtime.sequence.as_u64()?))
        })),
        // Any other valid JSON is stored as it is.
        Err(_) => serde_json::from_str::<IgnoredAny>(pane)
            .map(|_| None)
            .map_err(|error| error.to_string()),
    }
}

fn save_panes(
    settings: &Path,
    saved_at: u64,
    ids: &[&str],
    changed: &HashMap<&str, &str>,
) -> Result<Vec<Cursor>, String> {
    let dir = store_dir(settings);
    // Reject damaged data before it can replace the last good copy.
    let mut cursors = Vec::new();
    let mut files = Vec::with_capacity(ids.len());
    for id in ids {
        let name = pane_file(id).ok_or_else(|| format!("unsupported pane id `{id}`"))?;
        if let Some(pane) = changed.get(id) {
            let cursor = pane_cursor(pane).map_err(|error| format!("recovery data for pane `{id}`: {error}"))?;
            if let Some((instance, sequence)) = cursor {
                cursors.push((id.to_string(), instance, sequence));
            }
        }
        files.push(name);
    }
    let known: HashSet<String> = read_index(&dir)
        .map(|index| index.panes.into_iter().collect())
        .unwrap_or_default();
    for (id, name) in ids.iter().zip(&files) {
        if !changed.contains_key(id) && !(known.contains(*id) && dir.join(name).is_file()) {
            return Err(NEEDS_FULL.into());
        }
    }

    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    for (id, name) in ids.iter().zip(&files) {
        if let Some(pane) = changed.get(id) {
            write_atomic(&dir.join(name), pane.as_bytes())?;
        }
    }
    // The index goes last. A pane newer than its index is still a whole pane.
    let index = Index {
        version: 1,
        saved_at,
        panes: ids.iter().map(|id| id.to_string()).collect(),
    };
    let raw = serde_json::to_vec(&index).map_err(|error| error.to_string())?;
    write_atomic(&dir.join(INDEX), &raw)?;

    // Housekeeping never fails a save that is already on disk.
    let keep: HashSet<&str> = files.iter().map(String::as_str).collect();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let pane = name.starts_with("p-") || name.starts_with("x-");
            if pane && !keep.contains(name.as_ref()) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    retire_legacy(settings);
    Ok(cursors)
}

/// The backup goes at once: it only ever mirrored the single file. The file
/// itself stays for a while as the copy an earlier build would read.
fn retire_legacy(settings: &Path) {
    let path = legacy_path(settings);
    let _ = std::fs::remove_file(path.with_extension("json.bak"));
    let _ = std::fs::remove_file(path.with_extension("json.tmp"));
    let expired = modified(&path)
        .and_then(|written| written.elapsed().ok())
        .is_some_and(|age| age > LEGACY_KEEP);
    if expired {
        let _ = std::fs::remove_file(path);
    }
}

/// Store the panes that changed. `ids` lists every pane of the snapshot in
/// order, `changed` holds the JSON of those that differ from the stored copy.
pub fn save(
    settings: &Path,
    saved_at: u64,
    ids: &[String],
    changed: &HashMap<String, String>,
) -> Result<Vec<Cursor>, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let changed: HashMap<&str, &str> = changed
        .iter()
        .map(|(id, pane)| (id.as_str(), pane.as_str()))
        .collect();
    save_panes(settings, saved_at, &ids, &changed)
}

/// Pane ids and their JSON text, in document order, without parsing them.
#[derive(Default)]
struct Panes<'a>(Vec<(String, &'a RawValue)>);

impl<'de: 'a, 'a> Deserialize<'de> for Panes<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct PaneVisitor<'a>(std::marker::PhantomData<&'a ()>);
        impl<'de: 'a, 'a> Visitor<'de> for PaneVisitor<'a> {
            type Value = Panes<'a>;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("an object of panes")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut panes = Vec::new();
                while let Some(entry) = map.next_entry::<String, &'a RawValue>()? {
                    panes.push(entry);
                }
                Ok(Panes(panes))
            }
        }
        deserializer.deserialize_map(PaneVisitor(std::marker::PhantomData))
    }
}

/// Store a whole snapshot document, as sent by earlier renderers and by the
/// one-time seeding from WebView storage.
pub fn save_snapshot(settings: &Path, raw: &str) -> Result<(), String> {
    #[derive(Deserialize)]
    struct Snapshot<'a> {
        #[serde(default, rename = "savedAt")]
        saved_at: Value,
        #[serde(borrow, default)]
        panes: Panes<'a>,
    }
    let Ok(snapshot) = serde_json::from_str::<Snapshot>(raw) else {
        // Any other valid JSON restores as an empty workspace, as it always did.
        serde_json::from_str::<IgnoredAny>(raw).map_err(|error| error.to_string())?;
        return save_panes(settings, 0, &[], &HashMap::new()).map(|_| ());
    };
    let ids: Vec<&str> = snapshot.panes.0.iter().map(|(id, _)| id.as_str()).collect();
    let changed: HashMap<&str, &str> = snapshot
        .panes
        .0
        .iter()
        .map(|(id, pane)| (id.as_str(), pane.get()))
        .collect();
    let saved_at = snapshot
        .saved_at
        .as_u64()
        .or_else(|| snapshot.saved_at.as_f64().map(|at| at.max(0.0) as u64))
        .unwrap_or(0);
    save_panes(settings, saved_at, &ids, &changed).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("duckweed-store-{label}-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        directory.join("durable-settings.json")
    }

    fn parsed(settings: &Path) -> Value {
        serde_json::from_str(&load(settings).expect("no snapshot")).unwrap()
    }

    fn panes(entries: &[(&str, &str)]) -> HashMap<String, String> {
        entries.iter().map(|(id, pane)| (id.to_string(), pane.to_string())).collect()
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn only_changed_panes_are_written_and_closed_panes_are_removed() {
        let settings = scratch("delta");
        let dir = store_dir(&settings);
        save(&settings, 10, &ids(&["a", "b", "c"]), &panes(&[
            ("a", r#"{"draft":"one"}"#), ("b", r#"{"draft":"two"}"#), ("c", r#"{"draft":"three"}"#),
        ])).unwrap();
        assert_eq!(parsed(&settings), serde_json::json!({"version":1,"savedAt":10,"panes":{
            "a":{"draft":"one"},"b":{"draft":"two"},"c":{"draft":"three"}}}));

        // An untouched pane keeps the bytes on disk. Prove it is not rewritten.
        std::fs::write(dir.join("p-a.json"), r#"{"draft":"kept as stored"}"#).unwrap();
        let cursors = save(&settings, 11, &ids(&["a", "b"]), &panes(&[
            ("b", r#"{"agent":{"runtime":{"instanceId":"live","sequence":7},"items":[1,2]}}"#),
        ])).unwrap();
        assert_eq!(cursors, [("b".to_string(), "live".to_string(), 7)]);
        let snapshot = parsed(&settings);
        assert_eq!(snapshot["savedAt"], 11);
        assert_eq!(snapshot["panes"]["a"]["draft"], "kept as stored");
        assert_eq!(snapshot["panes"]["b"]["agent"]["runtime"]["sequence"], 7);
        assert!(snapshot["panes"].get("c").is_none());
        assert!(!dir.join("p-c.json").exists());
        // Pane order follows the renderer's list.
        let raw = load(&settings).unwrap();
        assert!(raw.find(r#""a":"#).unwrap() < raw.find(r#""b":"#).unwrap());
        std::fs::remove_dir_all(settings.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_pane_the_store_never_received_asks_for_a_full_save() {
        let settings = scratch("full");
        assert_eq!(save(&settings, 1, &ids(&["a"]), &panes(&[])).unwrap_err(), NEEDS_FULL);
        save(&settings, 1, &ids(&["a"]), &panes(&[("a", "{}")])).unwrap();
        assert_eq!(save(&settings, 2, &ids(&["a", "b"]), &panes(&[])).unwrap_err(), NEEDS_FULL);
        // A lost pane file is noticed too, and nothing was written meanwhile.
        std::fs::remove_file(store_dir(&settings).join("p-a.json")).unwrap();
        assert_eq!(save(&settings, 3, &ids(&["a"]), &panes(&[])).unwrap_err(), NEEDS_FULL);
        assert_eq!(read_index(&store_dir(&settings)).unwrap().saved_at, 1);
        std::fs::remove_dir_all(settings.parent().unwrap()).unwrap();
    }

    #[test]
    fn damaged_pane_data_is_rejected_before_anything_is_replaced() {
        let settings = scratch("damaged");
        save(&settings, 1, &ids(&["a", "b"]), &panes(&[("a", r#"{"draft":"good"}"#), ("b", "{}")])).unwrap();
        let error = save(&settings, 2, &ids(&["a", "b"]), &panes(&[("b", r#"{"draft":"fine"}"#), ("a", r#"{"draft":"#)])).unwrap_err();
        assert!(error.contains("pane `a`"), "{error}");
        assert_eq!(parsed(&settings), serde_json::json!({"version":1,"savedAt":1,"panes":{"a":{"draft":"good"},"b":{}}}));
        // Valid JSON of another shape is stored without a cursor.
        assert!(save(&settings, 3, &ids(&["a", "b"]), &panes(&[("a", r#"{"agent":"odd"}"#)])).unwrap().is_empty());
        assert!(save(&settings, 4, &ids(&["../escape"]), &panes(&[("../escape", "{}")])).is_ok());
        assert!(store_dir(&settings).join("x-2e2e2f657363617065.json").is_file());
        assert!(save(&settings, 5, &ids(&[""]), &panes(&[("", "{}")])).is_err());
        std::fs::remove_dir_all(settings.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_single_file_snapshot_moves_over_and_a_newer_one_wins_again() {
        let settings = scratch("legacy");
        let legacy = legacy_path(&settings);
        let old = r#"{"version":1,"savedAt":5,"panes":{"z":{"draft":"last"},"a":{"agent":{"items":[{"kind":"user","text":"hi \"there\""}]}}}}"#;
        std::fs::write(&legacy, old).unwrap();
        std::fs::write(legacy.with_extension("json.bak"), old).unwrap();
        assert_eq!(load(&settings).unwrap(), old);

        // The renderer's first changed pane cannot stand for the whole snapshot.
        assert_eq!(save(&settings, 6, &ids(&["z", "a"]), &panes(&[("z", r#"{"draft":"new"}"#)])).unwrap_err(), NEEDS_FULL);
        save_snapshot(&settings, old).unwrap();
        assert_eq!(parsed(&settings), serde_json::from_str::<Value>(old).unwrap());
        assert!(load(&settings).unwrap().find(r#""z":"#).unwrap() < load(&settings).unwrap().find(r#""a":"#).unwrap());
        assert!(legacy.is_file(), "an earlier build still needs this copy");
        assert!(!legacy.with_extension("json.bak").exists());
        save(&settings, 7, &ids(&["z", "a"]), &panes(&[("z", r#"{"draft":"new"}"#)])).unwrap();
        assert_eq!(parsed(&settings)["panes"]["z"]["draft"], "new");

        // An earlier build ran afterwards and wrote its own newer snapshot.
        let newer = r#"{"version":1,"savedAt":9,"panes":{"z":{"draft":"from the old build"}}}"#;
        std::thread::sleep(Duration::from_millis(30));
        std::fs::write(&legacy, newer).unwrap();
        assert_eq!(load(&settings).unwrap(), newer);
        assert_eq!(save(&settings, 10, &ids(&["z"]), &panes(&[])).unwrap_err(), NEEDS_FULL);
        save_snapshot(&settings, newer).unwrap();
        assert_eq!(parsed(&settings)["panes"]["z"]["draft"], "from the old build");
        assert!(parsed(&settings)["panes"].get("a").is_none());
        std::fs::remove_dir_all(settings.parent().unwrap()).unwrap();
    }

    #[test]
    fn unreadable_panes_and_other_documents_do_not_block_a_restore() {
        let settings = scratch("tolerant");
        save(&settings, 1, &ids(&["a", "b"]), &panes(&[("a", r#"{"draft":"good"}"#), ("b", "{}")])).unwrap();
        std::fs::write(store_dir(&settings).join("p-b.json"), "damaged").unwrap();
        assert_eq!(parsed(&settings), serde_json::json!({"version":1,"savedAt":1,"panes":{"a":{"draft":"good"}}}));
        save_snapshot(&settings, "[]").unwrap();
        assert_eq!(parsed(&settings), serde_json::json!({"version":1,"savedAt":0,"panes":{}}));
        assert!(save_snapshot(&settings, r#"{"panes":{"a":"#).is_err());
        std::fs::remove_dir_all(settings.parent().unwrap()).unwrap();
    }

    /// Run by hand against a copy of a real snapshot:
    /// `DUCKWEED_RECOVERY_SAMPLE=<file> cargo test recovery_store -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn a_real_snapshot_survives_the_move_unchanged() {
        let Some(sample) = std::env::var_os("DUCKWEED_RECOVERY_SAMPLE") else { return };
        let settings = scratch("sample");
        std::fs::copy(&sample, legacy_path(&settings)).unwrap();
        let started = std::time::Instant::now();
        let original = load(&settings).unwrap();
        let read = started.elapsed();
        save_snapshot(&settings, &original).unwrap();
        let moved = started.elapsed();
        let restored = load(&settings).unwrap();
        println!("{} MB: read {read:?}, moved {:?}, reloaded {:?}", original.len() / 1_000_000, moved - read, started.elapsed() - moved);
        assert_eq!(serde_json::from_str::<Value>(&restored).unwrap(), serde_json::from_str::<Value>(&original).unwrap());
        std::fs::remove_dir_all(settings.parent().unwrap()).unwrap();
    }
}
