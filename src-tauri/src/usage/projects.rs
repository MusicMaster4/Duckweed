//! Local, all-time usage grouped by working directory. Only the aggregate rows
//! cross the IPC boundary. Session ids are used solely to deduplicate mirrors.
use super::{now_ms, persist, scan_local, sources, LocalScan, UsageState, DAY_MS, RECENT_DAYS};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Origin {
    pub(super) path: String,
    // Child agents contribute token usage but do not add top-level threads.
    session: Option<String>,
}

#[derive(Serialize)]
pub struct ProjectRow {
    path: String,
    agent: &'static str,
    tokens: u64,
    threads: u64,
}

#[derive(Default)]
struct Totals {
    rows: HashMap<(String, &'static str), ProjectRow>,
    sessions: HashSet<(&'static str, String)>,
}

impl Totals {
    fn add(&mut self, path: &str, agent: &'static str, tokens: u64, threads: u64) {
        if path.trim().is_empty() || (tokens == 0 && threads == 0) {
            return;
        }
        let row = self
            .rows
            .entry((path.to_owned(), agent))
            .or_insert_with(|| ProjectRow {
                path: path.to_owned(),
                agent,
                tokens: 0,
                threads: 0,
            });
        row.tokens += tokens;
        row.threads += threads;
    }

    fn transcript(&mut self, source: &'static str, origin: &Origin, rows: &[super::Row]) {
        if origin.path.is_empty() {
            return;
        }
        // Claude and Claudex may share a thread. Attribute each token to its
        // actual provider and count the session once under the larger share.
        let mut direct = 0;
        let mut proxy = 0;
        for row in rows {
            if sources::route(source, &row.model) == "claudex" {
                proxy += row.tokens.total();
            } else {
                direct += row.tokens.total();
            }
        }
        let thread = origin
            .session
            .as_ref()
            .is_some_and(|id| self.sessions.insert((source, id.clone())));
        self.add(
            &origin.path,
            source,
            direct,
            u64::from(thread && direct >= proxy),
        );
        self.add(
            &origin.path,
            "claudex",
            proxy,
            u64::from(thread && direct < proxy),
        );
    }
}

pub(super) fn scan(
    home: &Path,
    index_path: &Path,
    state: &UsageState,
) -> Result<Vec<ProjectRow>, String> {
    let now = now_ms();
    let cutoff = now - RECENT_DAYS * DAY_MS;
    let LocalScan {
        mut guard,
        jobs,
        mut index_dirty,
        ..
    } = scan_local(home, index_path, state, false, cutoff, &|_, _| {})?;
    let index = guard.as_mut().expect("index just populated");
    let mut totals = Totals::default();
    let mut databases = Vec::new();
    for job in jobs {
        if job.agent == "opencode" && job.path.extension().is_some_and(|ext| ext == "db") {
            databases.push(job.path);
            continue;
        }
        if !matches!(job.agent, "claude" | "codex" | "pi" | "grok" | "opencode") {
            continue;
        }
        let Some(file) = index.files.get_mut(&job.key) else {
            continue;
        };
        let origin = file.origin.get_or_insert_with(|| {
            index_dirty = true;
            read_origin(job.agent, &job.path).unwrap_or_default()
        });
        totals.transcript(job.agent, origin, &file.rows);
    }
    persist(index_path, index, index_dirty, cutoff, now);
    drop(guard);

    // Shared databases cannot be assigned to any single folder.
    for path in databases {
        let _ = opencode(&path, &mut totals);
    }
    let _ = antigravity(home, &mut totals);
    Ok(totals.rows.into_values().collect())
}

// Only inspect a bounded header, once per transcript. Most sessions declare
// cwd in the first line. Ignore turns that later change directory.
const HEADER_BYTES: u64 = 512 * 1024;

fn read_origin(agent: &str, path: &Path) -> Option<Origin> {
    let document = match agent {
        "grok" => path.with_file_name("summary.json"),
        _ => path.to_owned(),
    };
    let file = BufReader::new(File::open(document).ok()?.take(HEADER_BYTES));
    if matches!(agent, "grok" | "opencode") {
        let value: Value = serde_json::from_reader(file).ok()?;
        let (cwd, id) = if agent == "grok" {
            (&value["info"]["cwd"], &value["info"]["id"])
        } else {
            (&value["path"]["cwd"], &value["sessionID"])
        };
        return Some(Origin {
            path: cwd.as_str()?.to_owned(),
            session: id.as_str().map(str::to_owned),
        });
    }

    let stem = path.file_stem()?.to_str()?;
    for raw in file.split(b'\n').map_while(Result::ok) {
        let Ok(line) = std::str::from_utf8(&raw) else {
            continue;
        };
        if !line.contains("\"cwd\"") {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let (meta, id, child) = match agent {
            "codex" if value["type"] == "session_meta" => {
                let meta = &value["payload"];
                let child = matches!(
                    meta["thread_source"].as_str(),
                    Some("subagent" | "agent_created_thread")
                ) || meta["source"].get("subagent").is_some();
                (
                    meta,
                    meta.get("id").or_else(|| meta.get("session_id")),
                    child,
                )
            }
            "claude" => {
                let child = value["isSidechain"] == true
                    || stem.starts_with("agent-")
                    || path.parent().is_some_and(|p| p.ends_with("subagents"));
                (&value, value.get("sessionId"), child)
            }
            "pi" if value["type"] == "session" => (&value, value.get("id"), false),
            _ => continue,
        };
        let Some(cwd) = meta["cwd"].as_str().filter(|cwd| !cwd.trim().is_empty()) else {
            continue;
        };
        let id = id
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .unwrap_or(stem);
        return Some(Origin {
            path: cwd.to_owned(),
            session: (!child).then(|| id.to_owned()),
        });
    }
    None
}

fn read_only(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
}

// Antigravity records workspace membership and conversation counts, but no
// token meter. Match the same top-level conversations as the resume picker.
fn antigravity(home: &Path, totals: &mut Totals) -> rusqlite::Result<()> {
    let db = read_only(&home.join(".gemini/antigravity-cli/conversation_summaries.db"))?;
    let mut query = db.prepare(
        "SELECT workspace_uris, COUNT(DISTINCT conversation_id)
         FROM conversation_summaries
         WHERE COALESCE(parent_conversation_id, '') = ''
           AND COALESCE(nesting_depth, 0) = 0 AND step_count > 0
         GROUP BY workspace_uris",
    )?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let Ok(raw) = row.get::<_, String>(0) else {
            continue;
        };
        let uris = serde_json::from_str::<Vec<String>>(&raw).unwrap_or_else(|_| vec![raw]);
        let paths: HashSet<_> = uris
            .into_iter()
            .map(|uri| {
                if uri
                    .trim()
                    .get(..7)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
                {
                    crate::agent_sessions::file_uri_to_path(&uri)
                } else {
                    uri
                }
            })
            .collect();
        for path in paths {
            totals.add(&path, "antigravity", 0, row.get(1)?);
        }
    }
    Ok(())
}

fn opencode(path: &Path, totals: &mut Totals) -> rusqlite::Result<()> {
    let db = read_only(path)?;
    let mut query = db.prepare(
        "SELECT s.directory, s.id, COALESCE(s.parent_id, ''),
                SUM(COALESCE(json_extract(m.data, '$.tokens.input'), 0)
                  + COALESCE(json_extract(m.data, '$.tokens.output'), 0)
                  + COALESCE(json_extract(m.data, '$.tokens.reasoning'), 0)
                  + COALESCE(json_extract(m.data, '$.tokens.cache.read'), 0)
                  + COALESCE(json_extract(m.data, '$.tokens.cache.write'), 0))
         FROM session s JOIN message m ON m.session_id = s.id
         WHERE json_valid(m.data) AND json_extract(m.data, '$.role') = 'assistant'
         GROUP BY s.id",
    )?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(1)?;
        if !totals.sessions.insert(("opencode", id)) {
            continue;
        }
        let top_level = row.get::<_, String>(2)?.is_empty();
        totals.add(
            &row.get::<_, String>(0)?,
            "opencode",
            row.get(3)?,
            u64::from(top_level),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn headers_follow_the_session_and_ignore_working_directory_changes() {
        let path =
            std::env::temp_dir().join(format!("duckweed-usage-{}.jsonl", uuid::Uuid::new_v4()));
        fs::write(
            &path,
            concat!(
                "{\"type\":\"file-history-snapshot\"}\n",
                "{\"cwd\":\"/alpha\",\"sessionId\":\"c\"}\n",
                "{\"cwd\":\"/beta\",\"sessionId\":\"c\"}\n",
            ),
        )
        .unwrap();
        let main = read_origin("claude", &path).unwrap();
        assert_eq!(main.path, "/alpha");
        assert_eq!(main.session.as_deref(), Some("c"));

        fs::write(&path, r#"{"type":"session_meta","payload":{"id":"a","cwd":"/alpha","source":{"subagent":{}}}}"#).unwrap();
        let child = read_origin("codex", &path).unwrap();
        assert_eq!(child.path, "/alpha");
        assert!(child.session.is_none());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn mirrors_and_subagents_do_not_inflate_threads() {
        let mut totals = Totals::default();
        let root = Origin {
            path: "/work".to_owned(),
            session: Some("same".to_owned()),
        };
        let child = Origin {
            path: "/work".to_owned(),
            session: None,
        };
        let row = |model: &str, input| super::super::Row {
            model: model.into(),
            tokens: super::super::Tokens {
                input,
                ..Default::default()
            },
            pricing: Default::default(),
            at: 10,
            reported_cost: None,
            requests: 1,
        };
        totals.transcript(
            "claude",
            &root,
            &[row("claude-sonnet-5", 2), row("gpt-6", 8)],
        );
        totals.transcript("claude", &root, &[]);
        totals.transcript("claude", &child, &[row("claude-sonnet-5", 3)]);
        let claude = &totals.rows[&("/work".to_owned(), "claude")];
        let proxy = &totals.rows[&("/work".to_owned(), "claudex")];
        assert_eq!((claude.threads, claude.tokens), (0, 5));
        assert_eq!((proxy.threads, proxy.tokens), (1, 8));
    }

    #[test]
    fn antigravity_keeps_only_top_level_sessions_with_steps() {
        let home = std::env::temp_dir().join(format!("duckweed-agy-{}", uuid::Uuid::new_v4()));
        let base = home.join(".gemini/antigravity-cli");
        fs::create_dir_all(&base).unwrap();
        let db = Connection::open(base.join("conversation_summaries.db")).unwrap();
        db.execute_batch(
            r#"CREATE TABLE conversation_summaries (
                workspace_uris, conversation_id, parent_conversation_id, nesting_depth, step_count
            );
            INSERT INTO conversation_summaries VALUES
                ('["file:///D%3A/work%20space"]', 'one', '', 0, 3),
                ('["file:///D%3A/work%20space"]', 'two', 'one', 1, 3),
                ('["file:///D%3A/work%20space"]', 'three', '', 0, 0);
        "#,
        )
        .unwrap();
        drop(db);
        let mut totals = Totals::default();
        antigravity(&home, &mut totals).unwrap();
        let agy = &totals.rows[&("D:/work space".to_owned(), "antigravity")];
        assert_eq!((agy.threads, agy.tokens), (1, 0));
        fs::remove_dir_all(home).unwrap();
    }
}
