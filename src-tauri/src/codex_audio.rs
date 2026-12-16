//! Recovery is copy-only. Codex owns the source rollout and both SQLite indexes.
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, BufWriter, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredThread {
    pub thread_id: String,
    pub path: PathBuf,
    pub removed: usize,
}

fn failed_audio_turn(payload: &Value, turn: &str) -> bool {
    let error = &payload["error"];
    payload["type"] == "task_complete"
        && payload["turn_id"] == turn
        && (error["code"] == "audio_too_large"
            || (error["codex_error_info"] == "bad_request"
                && error["message"].as_str().is_some_and(|message| {
                    message.starts_with("The combined audio input is too large.")
                })))
}

// The live error notification can precede the rollout writer's flush. Do not
// publish a copy until the exact terminal event is durable.
fn wait_for_failure(file: &mut File, turn: &str) -> io::Result<()> {
    for attempt in 0..=20 {
        let len = file.metadata()?.len();
        file.seek(SeekFrom::Start(len.saturating_sub(65536)))?;
        for line in BufReader::new(&mut *file).split(b'\n') {
            let line = line?;
            if let Ok(row) = serde_json::from_slice::<Value>(&line) {
                if row["type"] == "event_msg" && failed_audio_turn(&row["payload"], turn) {
                    return file.rewind();
                }
            }
        }
        if attempt < 20 {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    Err(io::Error::other(
        "Codex did not save the failed audio turn.",
    ))
}

// Only touch typed content parts. Tool arguments, transcripts and text that
// happens to mention input_audio must remain byte-for-byte equivalent as strings.
fn omit_audio(item: &mut Value) -> usize {
    let field = match item["type"].as_str() {
        Some("function_call_output" | "custom_tool_call_output") => "output",
        Some("message") => "content",
        _ => return 0,
    };
    let Some(parts) = item.get_mut(field).and_then(Value::as_array_mut) else {
        return 0;
    };
    let mut count = 0;
    for part in parts {
        if part["type"] == "input_audio" {
            *part = json!({"type":"input_text","text":"[Audio omitted during recovery. Use the transcript or source file if needed.]"});
            count += 1;
        }
    }
    count
}

fn rewrite(
    reader: impl BufRead,
    mut writer: impl Write,
    source: &str,
    copy: &str,
    turn: &str,
) -> io::Result<usize> {
    let mut removed = 0;
    let mut failed = false;
    for (i, line) in reader.lines().enumerate() {
        let mut row: Value = serde_json::from_str(&line?)?;
        let kind = row["type"].as_str().unwrap_or_default().to_owned();
        let payload = &mut row["payload"];
        if i == 0 && (kind != "session_meta" || payload["id"] != source) {
            return Err(io::Error::other(
                "The Codex rollout belongs to a different thread.",
            ));
        }
        match kind.as_str() {
            "session_meta" => {
                payload["id"] = json!(copy);
                payload["session_id"] = json!(copy);
                payload["forked_from_id"] = json!(source);
            }
            "response_item" => removed += omit_audio(payload),
            "compacted" => {
                if let Some(history) = payload["replacement_history"].as_array_mut() {
                    removed += history.iter_mut().map(omit_audio).sum::<usize>();
                }
            }
            "event_msg" | "token_usage_record" => {
                for key in ["thread_id", "session_id"] {
                    if payload[key] == source {
                        payload[key] = json!(copy);
                    }
                }
                if matches!(
                    payload["type"].as_str(),
                    Some("task_started" | "task_complete" | "turn_aborted" | "thread_rolled_back")
                ) {
                    failed = failed_audio_turn(payload, turn);
                }
            }
            _ => {}
        }
        serde_json::to_writer(&mut writer, &row)?;
        writer.write_all(b"\n")?;
    }
    if !failed || removed == 0 {
        return Err(io::Error::other(
            "The latest turn no longer has a recoverable audio failure.",
        ));
    }
    writer.flush()?;
    Ok(removed)
}

pub fn recover(home: &Path, path: &Path, thread: &str, turn: &str) -> io::Result<RecoveredThread> {
    let path = path.canonicalize()?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let suffix = format!("-{thread}.jsonl");
    if !path.starts_with(home.join("sessions").canonicalize()?)
        || !name.starts_with("rollout-")
        || !name.ends_with(&suffix)
        || Uuid::parse_str(thread).is_err()
        || Uuid::parse_str(turn).is_err()
    {
        return Err(io::Error::other("Invalid Codex recovery source."));
    }
    let mut file = File::open(&path)?;
    wait_for_failure(&mut file, turn)?;
    let size = file.metadata()?.len();
    let id = Uuid::new_v4().to_string();
    let target = path.with_file_name(format!("{}-{id}.jsonl", name.trim_end_matches(&suffix)));
    let temp = target.with_extension("partial");
    let output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)?;
    let result = (|| {
        let removed = rewrite(
            BufReader::new(file),
            BufWriter::new(output),
            thread,
            &id,
            turn,
        )?;
        if fs::metadata(&path)?.len() != size {
            return Err(io::Error::other(
                "The source conversation changed during recovery.",
            ));
        }
        fs::rename(&temp, &target)?;
        Ok(RecoveredThread {
            thread_id: id,
            path: target,
            removed,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> String {
        [
            json!({"type":"session_meta","payload":{"id":"source","session_id":"source","cwd":"example"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"input_audio"}]}}),
            json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":[{"type":"input_text","text":"output"},{"type":"input_audio","audio_url":"data:audio/mpeg;base64,xyz"},{"type":"input_image","image_url":"image"}]}}),
            json!({"type":"compacted","payload":{"replacement_history":[{"type":"function_call_output","output":[{"type":"input_audio","file_id":"file"}]}]}}),
            json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":"failed","error":{"codex_error_info":"bad_request","message":"The combined audio input is too large. Please shorten the recordings or send fewer recordings together."}}}),
        ].map(|row| row.to_string()).join("\n")
    }

    #[test]
    fn preserves_messages_tools_images_and_original_rollout() {
        let home = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let sessions = home.join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        let source = Uuid::new_v4().to_string();
        let turn = Uuid::new_v4().to_string();
        let path = sessions.join(format!("rollout-date-{source}.jsonl"));
        let input = sample().replace("source", &source).replace("failed", &turn);
        fs::write(&path, &input).unwrap();
        let copy = recover(&home, &path, &source, &turn).unwrap();
        assert_eq!(copy.removed, 2);
        assert_ne!(copy.thread_id, source);
        assert_eq!(fs::read_to_string(&path).unwrap(), input);
        let rows: Vec<Value> = fs::read_to_string(&copy.path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(rows[0]["payload"]["session_id"], copy.thread_id);
        assert_eq!(rows[0]["payload"]["id"], copy.thread_id);
        assert_eq!(rows[0]["payload"]["forked_from_id"], source);
        assert_eq!(rows[1]["payload"]["content"][0]["text"], "input_audio");
        assert_eq!(rows[2]["payload"]["call_id"], "c1");
        let output = &rows[2]["payload"]["output"];
        assert_eq!(output[0]["text"], "output");
        assert_eq!(output[1]["type"], "input_text");
        assert!(output[1].get("audio_url").is_none());
        assert_eq!(output[2]["image_url"], "image");
        assert_eq!(
            rows[3]["payload"]["replacement_history"][0]["output"][0]["type"],
            "input_text"
        );
        fs::remove_file(copy.path).unwrap();
        fs::remove_file(path).unwrap();
        fs::remove_dir(sessions).unwrap();
        fs::remove_dir(home).unwrap();
    }

    #[test]
    fn rejects_wrong_missing_or_superseded_audio_failure() {
        for invalid in [
            sample().replace("input_audio", "input_text"),
            sample().replace("bad_request", "rate_limit"),
            sample().replace("The combined audio input is too large.", "Other error."),
            sample().replace("failed", "unrelated"),
            sample().replace("source", "different"),
            format!(
                "{}\n{}",
                sample(),
                json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"new"}})
            ),
            format!("{}\nnot-json", sample()),
        ] {
            assert!(rewrite(invalid.as_bytes(), io::sink(), "source", "copy", "failed").is_err());
        }
    }
}
