use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};
use uuid::Uuid;

// The AGY SQLite store uses CortexStep/StepMetadata protobufs. Read only the
// fields that associate an ACP tool call with a child and its visible output.
const PLANNER_RESPONSE: i64 = 15;
const SYSTEM_MESSAGE: i64 = 101;
const GENERIC_TOOL: i64 = 132;
const MAX_OUTPUT_CHARS: usize = 32_000;
const MAX_CACHED_PARENTS: usize = 64;
const MAX_CACHED_CHILDREN: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn sqlite_stamp(path: &Path) -> (Option<FileStamp>, Option<FileStamp>) {
    let mut wal = path.as_os_str().to_os_string();
    wal.push("-wal");
    (file_stamp(path), file_stamp(Path::new(&wal)))
}

#[derive(Default)]
struct ParentScanCache {
    /// Immutable once resolved: `call_id -> (invoke_idx, child_id)`.
    calls: HashMap<String, (i64, String)>,
    /// Highest `steps.idx` scanned for `SYSTEM_MESSAGE` outputs.
    last_msg_idx: i64,
    /// Latest `(msg_idx, output)` received in `parent.db` for each `child_id`.
    parent_outputs: HashMap<String, (i64, String)>,
}

struct ChildActivityCache {
    status: &'static str,
    steps: i64,
    stamp: (Option<FileStamp>, Option<FileStamp>),
    tool_name: Option<String>,
    output: Option<String>,
}

#[derive(Default)]
struct SubagentCache {
    parents: HashMap<(PathBuf, String), ParentScanCache>,
    children: HashMap<PathBuf, ChildActivityCache>,
}

fn subagent_cache() -> &'static Mutex<SubagentCache> {
    static CACHE: OnceLock<Mutex<SubagentCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(SubagentCache::default()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentUpdate {
    call_id: String,
    thread_id: String,
    status: &'static str,
    tool_name: Option<String>,
    output: Option<String>,
}

fn read_varint(bytes: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..=63).step_by(7) {
        let (&byte, rest) = bytes.split_first()?;
        *bytes = rest;
        if shift == 63 && byte > 1 {
            return None;
        }
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(value);
        }
    }
    None
}

fn read_bytes<'a>(mut bytes: &'a [u8], field: u64) -> Option<&'a [u8]> {
    while !bytes.is_empty() {
        let tag = read_varint(&mut bytes)?;
        let length = match tag & 7 {
            0 => {
                read_varint(&mut bytes)?;
                continue;
            }
            1 => 8,
            2 => usize::try_from(read_varint(&mut bytes)?).ok()?,
            5 => 4,
            _ => return None,
        };
        let value = bytes.get(..length)?;
        if tag & 7 == 2 && tag >> 3 == field {
            return Some(value);
        }
        bytes = &bytes[length..];
    }
    None
}

fn proto_path<'a>(bytes: &'a [u8], fields: &[u64]) -> Option<&'a [u8]> {
    fields
        .iter()
        .try_fold(bytes, |value, &field| read_bytes(value, field))
}

fn proto_text<'a>(bytes: &'a [u8], fields: &[u64]) -> Option<&'a str> {
    let text = std::str::from_utf8(proto_path(bytes, fields)?).ok()?.trim();
    (!text.is_empty()).then_some(text)
}

fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(path, flags)?;
    db.busy_timeout(std::time::Duration::from_millis(250))?;
    Ok(db)
}

enum RunStatus {
    Active,
    Idle,
    Error,
    Unknown,
}

fn run_status(raw_status: &str, not_fully_idle: bool, killed: bool) -> RunStatus {
    match (raw_status, not_fully_idle, killed) {
        (_, _, true)
        | (
            "CASCADE_RUN_STATUS_ERROR"
            | "CASCADE_RUN_STATUS_FAILED"
            | "CASCADE_RUN_STATUS_CANCELED"
            | "CASCADE_RUN_STATUS_CANCELLED",
            _,
            _,
        ) => RunStatus::Error,
        (_, true, _)
        | (
            "CASCADE_RUN_STATUS_RUNNING"
            | "CASCADE_RUN_STATUS_BUSY"
            | "CASCADE_RUN_STATUS_CANCELING"
            | "CASCADE_RUN_STATUS_WAITING_FOR_USER",
            _,
            _,
        ) => RunStatus::Active,
        ("CASCADE_RUN_STATUS_IDLE", _, _) => RunStatus::Idle,
        _ => RunStatus::Unknown,
    }
}

fn read_activity(root: &Path, id: &str) -> rusqlite::Result<Option<bool>> {
    let db = open_db(&root.join("conversation_summaries.db"))?;
    let status = db
        .query_row(
            "SELECT status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?1",
            [id],
            |row| Ok(run_status(&row.get::<_, String>(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    Ok(match status {
        Some(RunStatus::Active) => Some(true),
        Some(RunStatus::Idle | RunStatus::Error) => Some(false),
        _ => None,
    })
}

fn antigravity_root() -> Option<PathBuf> {
    crate::agent_sessions::home_dir().map(|home| home.join(".gemini/antigravity-cli"))
}

pub fn activity(id: &str) -> rusqlite::Result<Option<bool>> {
    let (Ok(id), Some(root)) = (Uuid::parse_str(id), antigravity_root()) else {
        return Ok(None);
    };
    read_activity(&root, &id.to_string())
}

fn bounded_output(text: &str) -> String {
    text.chars().take(MAX_OUTPUT_CHARS).collect()
}

fn child_activity(
    root: &Path,
    id: &str,
    status: &'static str,
    steps: i64,
) -> (Option<String>, Option<String>) {
    let db_path = root.join("conversations").join(format!("{id}.db"));
    let stamp = sqlite_stamp(&db_path);
    if stamp.0.is_none() {
        return (None, None);
    }
    if let Ok(cache) = subagent_cache().lock() {
        if let Some(entry) = cache.children.get(&db_path) {
            if entry.status == status && entry.steps == steps && entry.stamp == stamp {
                return (entry.tool_name.clone(), entry.output.clone());
            }
        }
    }
    let read = || -> rusqlite::Result<_> {
        let db = open_db(&db_path)?;
        let mut stmt = db.prepare(
            "SELECT step_type, metadata, step_payload FROM steps
             WHERE step_type IN (?1, ?2) ORDER BY idx DESC LIMIT 12",
        )?;
        let mut rows = stmt.query([PLANNER_RESPONSE, GENERIC_TOOL])?;
        let mut tool_name = None;
        let mut output = None;
        while let Some(row) = rows.next()? {
            let kind = row.get::<_, i64>(0)?;
            if status == "running" {
                // New planner work supersedes the last tool call.
                if kind == GENERIC_TOOL {
                    let metadata: Option<Vec<u8>> = row.get(1)?;
                    tool_name = metadata
                        .as_deref()
                        .and_then(|data| proto_text(data, &[4, 2]))
                        .map(str::to_owned);
                }
                break;
            }
            if kind == PLANNER_RESPONSE {
                let payload: Option<Vec<u8>> = row.get(2)?;
                if let Some(text) = payload
                    .as_deref()
                    .and_then(|data| proto_text(data, &[20, 1]))
                {
                    output = Some(bounded_output(text));
                    break;
                }
            }
        }
        Ok((tool_name, output))
    };
    let result = read().unwrap_or_default();
    if let Ok(mut cache) = subagent_cache().lock() {
        if cache.children.len() >= MAX_CACHED_CHILDREN && !cache.children.contains_key(&db_path) {
            cache.children.clear();
        }
        cache.children.insert(
            db_path,
            ChildActivityCache {
                status,
                steps,
                stamp,
                tool_name: result.0.clone(),
                output: result.1.clone(),
            },
        );
    }
    result
}

fn read_updates(
    root: &Path,
    parent_id: &str,
    call_ids: &[String],
) -> rusqlite::Result<Vec<SubagentUpdate>> {
    if call_ids.is_empty() {
        return Ok(Vec::new());
    }
    let requested: HashSet<&str> = call_ids.iter().map(String::as_str).collect();
    let parent = open_db(&root.join("conversations").join(format!("{parent_id}.db")))?;
    let index = open_db(&root.join("conversation_summaries.db"))?;
    let current_max_idx: i64 = parent
        .query_row("SELECT COALESCE(MAX(idx), -1) FROM steps", [], |row| row.get(0))?;

    let cache_key = (root.to_path_buf(), parent_id.to_owned());
    let (mut missing_calls, mut last_msg_idx) = {
        let mut cache = subagent_cache().lock().unwrap();
        let entry = cache.parents.get_mut(&cache_key);
        if let Some(entry) = entry {
            if current_max_idx < entry.last_msg_idx {
                *entry = ParentScanCache {
                    last_msg_idx: -1,
                    ..ParentScanCache::default()
                };
            }
            let missing = requested
                .iter()
                .any(|call_id| !entry.calls.contains_key(*call_id));
            (missing, entry.last_msg_idx)
        } else {
            (true, -1)
        }
    };

    let mut newly_resolved_calls: Vec<(String, i64, String)> = Vec::new();
    if missing_calls {
        let mut calls = parent.prepare(
            "SELECT idx, metadata, step_payload FROM steps
             WHERE step_type = ?1 AND instr(metadata, 'invoke_subagent') > 0 ORDER BY idx",
        )?;
        let mut calls = calls.query([GENERIC_TOOL])?;
        while let Some(row) = calls.next()? {
            let metadata: Vec<u8> = row.get(1)?;
            let Some(call_id) = proto_text(&metadata, &[4, 1]) else {
                continue;
            };
            if proto_text(&metadata, &[4, 2]) != Some("invoke_subagent") {
                continue;
            }
            let payload: Option<Vec<u8>> = row.get(2)?;
            // Generic tool response > Any > InvokeSubagent response > conversation ID.
            let Some(result) = payload
                .as_deref()
                .and_then(|data| proto_path(data, &[140, 2, 6]))
            else {
                continue;
            };
            if proto_text(result, &[1])
                != Some("type.googleapis.com/exa.cortex.core.tools.InvokeSubagent")
            {
                continue;
            }
            let Some(id) = proto_text(result, &[2, 2, 1]).and_then(|id| Uuid::parse_str(id).ok())
            else {
                continue;
            };
            newly_resolved_calls.push((call_id.to_owned(), row.get::<_, i64>(0)?, id.to_string()));
        }
        missing_calls = false;
    }
    let _ = missing_calls;

    // Scan only new SYSTEM_MESSAGE steps once per poll instead of once per subagent.
    let mut new_outputs: Vec<(String, i64, String)> = Vec::new();
    if current_max_idx > last_msg_idx {
        let mut messages = parent.prepare(
            "SELECT idx, step_payload FROM steps
             WHERE idx > ?1 AND step_type = ?2 ORDER BY idx ASC",
        )?;
        let mut rows = messages.query(rusqlite::params![last_msg_idx, SYSTEM_MESSAGE])?;
        while let Some(row) = rows.next()? {
            let msg_idx: i64 = row.get(0)?;
            let data: Option<Vec<u8>> = row.get(1)?;
            let Some(message) = data.as_deref().and_then(|data| proto_path(data, &[114, 4])) else {
                continue;
            };
            if proto_text(message, &[2]) != Some(parent_id) {
                continue;
            }
            let Some(child_id) = proto_text(message, &[3]) else {
                continue;
            };
            if let Some(text) = proto_text(message, &[4]) {
                new_outputs.push((child_id.to_owned(), msg_idx, bounded_output(text)));
            }
        }
        last_msg_idx = current_max_idx;
    }

    let mut matched: Vec<(i64, String, String, Option<String>)> = {
        let mut cache = subagent_cache().lock().unwrap();
        if cache.parents.len() >= MAX_CACHED_PARENTS && !cache.parents.contains_key(&cache_key) {
            cache.parents.clear();
        }
        let entry = cache
            .parents
            .entry(cache_key)
            .or_insert_with(|| ParentScanCache {
                last_msg_idx: -1,
                ..ParentScanCache::default()
            });
        for (call_id, invoke_idx, child_id) in newly_resolved_calls {
            entry.calls.insert(call_id, (invoke_idx, child_id));
        }
        for (child_id, msg_idx, text) in new_outputs {
            entry.parent_outputs.insert(child_id, (msg_idx, text));
        }
        entry.last_msg_idx = last_msg_idx;
        requested
            .iter()
            .filter_map(|&call_id| {
                let (invoke_idx, child_id) = entry.calls.get(call_id)?;
                let output = entry
                    .parent_outputs
                    .get(child_id)
                    .filter(|(msg_idx, _)| msg_idx > invoke_idx)
                    .map(|(_, text)| text.clone());
                Some((*invoke_idx, call_id.to_owned(), child_id.clone(), output))
            })
            .collect()
    };
    matched.sort_by_key(|(invoke_idx, _, _, _)| *invoke_idx);

    let mut child_state = index.prepare(
        "SELECT status, not_fully_idle, killed, step_count FROM conversation_summaries
         WHERE conversation_id = ?1 AND parent_conversation_id = ?2",
    )?;
    let mut updates = Vec::with_capacity(matched.len());
    for (_, call_id, id, output) in matched {
        let mut states = child_state.query([&id, parent_id])?;
        let Some(state) = states.next()? else {
            continue;
        };
        let raw_status = state.get::<_, String>(0)?;
        let not_fully_idle: bool = state.get(1)?;
        let killed: bool = state.get(2)?;
        let steps: i64 = state.get(3)?;
        let status = match run_status(&raw_status, not_fully_idle, killed) {
            RunStatus::Error => "error",
            RunStatus::Active => "running",
            RunStatus::Idle if steps > 1 || output.is_some() => "done",
            RunStatus::Unknown if raw_status.is_empty() && output.is_some() => "done",
            RunStatus::Idle => "pending",
            RunStatus::Unknown if raw_status.is_empty() => "pending",
            RunStatus::Unknown => continue,
        };
        // Non-running children only read `child_activity` as a fallback when no
        // parent system message carried the output.
        let (tool_name, child_output) = if status == "running" || output.is_none() {
            child_activity(root, &id, status, steps)
        } else {
            (None, None)
        };
        updates.push(SubagentUpdate {
            call_id,
            thread_id: id,
            status,
            tool_name,
            output: output.or(child_output),
        });
    }
    Ok(updates)
}

pub fn subagents(parent_id: &str, call_ids: &[String]) -> rusqlite::Result<Vec<SubagentUpdate>> {
    let Ok(id) = Uuid::parse_str(parent_id) else {
        return Ok(Vec::new());
    };
    let Some(root) = antigravity_root() else {
        return Ok(Vec::new());
    };
    read_updates(&root, &id.to_string(), call_ids)
}
#[cfg(test)]
mod tests {
    use super::*;

    fn encode_varint(mut value: u64, bytes: &mut Vec<u8>) {
        while value >= 128 {
            bytes.push((value as u8 & 0x7f) | 0x80);
            value >>= 7;
        }
        bytes.push(value as u8);
    }

    fn field(number: u64, value: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        encode_varint(number << 3 | 2, &mut bytes);
        encode_varint(value.len() as u64, &mut bytes);
        bytes.extend(value);
        bytes
    }

    fn nested(path: &[u64], value: &[u8]) -> Vec<u8> {
        path.iter()
            .rev()
            .fold(value.to_vec(), |value, &key| field(key, &value))
    }

    #[test]
    fn antigravity_matches_parallel_calls_to_native_children_and_results() {
        let root = std::env::temp_dir().join(format!("duckweed-agy-{}", Uuid::new_v4()));
        let conversations = root.join("conversations");
        std::fs::create_dir_all(&conversations).unwrap();
        let parent = Uuid::new_v4().to_string();
        let first = Uuid::new_v4().to_string();
        let second = Uuid::new_v4().to_string();
        let parent_db = Connection::open(conversations.join(format!("{parent}.db"))).unwrap();
        parent_db.execute_batch(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);",
        ).unwrap();
        let index = Connection::open(root.join("conversation_summaries.db")).unwrap();
        index
            .execute_batch(
                "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT,
                status TEXT, not_fully_idle INTEGER, killed INTEGER, step_count INTEGER
            );",
            )
            .unwrap();

        // Same native tool arguments can launch different children in parallel.
        for (idx, call_id, child, output, running) in [
            (1, "call_1", &first, "270", true),
            (2, "call_10", &second, "843", false),
        ] {
            let metadata = field(
                4,
                &[field(1, call_id.as_bytes()), field(2, b"invoke_subagent")].concat(),
            );
            let result = [
                field(
                    1,
                    b"type.googleapis.com/exa.cortex.core.tools.InvokeSubagent",
                ),
                nested(&[2, 2, 1], child.as_bytes()),
            ]
            .concat();
            parent_db
                .execute(
                    "INSERT INTO steps VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![idx, GENERIC_TOOL, metadata, nested(&[140, 2, 6], &result)],
                )
                .unwrap();
            let message = [
                field(2, parent.as_bytes()),
                field(3, child.as_bytes()),
                field(4, output.as_bytes()),
            ]
            .concat();
            parent_db
                .execute(
                    "INSERT INTO steps VALUES (?1, ?2, NULL, ?3)",
                    rusqlite::params![idx + 10, SYSTEM_MESSAGE, nested(&[114, 4], &message)],
                )
                .unwrap();
            index.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, 'CASCADE_RUN_STATUS_IDLE', ?3, 0, 4)",
                rusqlite::params![child, parent, running],
            ).unwrap();
        }

        assert_eq!(read_activity(&root, &parent).unwrap(), None);
        assert_eq!(read_activity(&root, &first).unwrap(), Some(true));
        assert_eq!(read_activity(&root, &second).unwrap(), Some(false));

        let calls = ["call_1".to_owned(), "call_10".to_owned()];
        let updates = read_updates(&root, &parent, &calls).unwrap();
        assert_eq!(updates.len(), 2);
        assert_eq!(
            (
                &updates[0].call_id,
                &updates[0].thread_id,
                updates[0].status,
                updates[0].output.as_deref()
            ),
            (&calls[0], &first, "running", Some("270"))
        );
        assert_eq!(
            (
                &updates[1].call_id,
                &updates[1].thread_id,
                updates[1].status,
                updates[1].output.as_deref()
            ),
            (&calls[1], &second, "done", Some("843"))
        );

        index.execute(
            "UPDATE conversation_summaries SET parent_conversation_id = '' WHERE conversation_id = ?1",
            [&second],
        ).unwrap();
        let updates = read_updates(&root, &parent, &calls).unwrap();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].thread_id, first);

        // Explicit error/cancelled/killed and 1-step reply completions settle accurately.
        index
            .execute(
                "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_FAILED', not_fully_idle = 0 WHERE conversation_id = ?1",
                [&first],
            )
            .unwrap();
        let updates = read_updates(&root, &parent, &calls).unwrap();
        assert_eq!(updates[0].status, "error");

        index
            .execute(
                "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0, step_count = 1 WHERE conversation_id = ?1",
                [&first],
            )
            .unwrap();
        let updates = read_updates(&root, &parent, &calls).unwrap();
        assert_eq!(updates[0].status, "done");

        // A newer system message appended later still overrides the cached parent output.
        let newer_message = [
            field(2, parent.as_bytes()),
            field(3, first.as_bytes()),
            field(4, b"updated-result"),
        ]
        .concat();
        parent_db
            .execute(
                "INSERT INTO steps VALUES (?1, ?2, NULL, ?3)",
                rusqlite::params![99, SYSTEM_MESSAGE, nested(&[114, 4], &newer_message)],
            )
            .unwrap();
        let updates = read_updates(&root, &parent, &calls).unwrap();
        assert_eq!(updates[0].output.as_deref(), Some("updated-result"));

        drop((index, parent_db));
        std::fs::remove_file(conversations.join(format!("{parent}.db"))).unwrap();
        std::fs::remove_file(root.join("conversation_summaries.db")).unwrap();
        std::fs::remove_dir(conversations).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
