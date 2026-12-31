//! CLIProxy can lag behind the installed Codex catalog. Keep its full model
//! metadata, adding only Persistent levels confirmed by that CLI for the same
//! slug. The app-server validates turns against the thread's catalog.
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, time::Duration};

#[derive(Serialize)]
pub struct PersistentCatalog {
    path: std::path::PathBuf,
    models: Vec<String>,
}

fn supplement(models: &mut [Value], bundled: &Value) -> Vec<String> {
    let mut changed = Vec::new();
    for model in models {
        let Some(slug) = model["slug"].as_str().map(str::to_owned) else {
            continue;
        };
        if model["visibility"] != "list" || !slug.starts_with("gpt-") {
            continue;
        }
        let Some(levels) = model["supported_reasoning_levels"].as_array_mut() else {
            continue;
        };
        if !levels.iter().any(|level| level["effort"] == "ultra")
            || levels.iter().any(|level| level["effort"] == "persistent")
        {
            continue;
        }
        let persistent = bundled["models"]
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|row| row["slug"] == slug && row["visibility"] == "list")
            })
            .and_then(|row| row["supported_reasoning_levels"].as_array())
            .and_then(|levels| levels.iter().find(|level| level["effort"] == "persistent"));
        if let Some(level) = persistent {
            levels.push(level.clone());
            changed.push(slug);
        }
    }
    changed
}

pub fn prepare(home: &Path, cache: &Path) -> Option<PersistentCatalog> {
    let mut source: Value =
        serde_json::from_slice(&fs::read(home.join("models_cache.json")).ok()?).ok()?;
    let models = source.get_mut("models")?.as_array_mut()?;
    let executable = crate::agent_proc::resolve_program("codex")?;
    let mut command = crate::agent_proc::build_command(&executable);
    command
        .args(["debug", "models", "--bundled"])
        .env("CODEX_HOME", home);
    let output =
        crate::codex_transport::command_output(command, Duration::from_secs(3), "bundled models")
            .ok()?;
    if !output.status.success() {
        return None;
    }
    let changed = supplement(models, &serde_json::from_slice(&output.stdout).ok()?);
    if changed.is_empty() {
        return None;
    }

    // Never edit Codex's shared cache. Publish complete files atomically so
    // simultaneous thread starts cannot observe a partial catalog.
    let bytes = serde_json::to_vec(&json!({"models": models})).ok()?;
    let dir = cache.join("codex-models");
    fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{:x}.json", Sha256::digest(&bytes)));
    if !path.exists() {
        let temp = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        if fs::write(&temp, bytes)
            .and_then(|_| fs::rename(&temp, &path))
            .is_err()
        {
            let _ = fs::remove_file(temp);
            if !path.exists() {
                return None;
            }
        }
    }
    Some(PersistentCatalog {
        path,
        models: changed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_supplements_matching_visible_models_and_retains_provider_metadata() {
        let row = |slug: &str| {
            json!({
                "slug": slug, "visibility": "list", "default_reasoning_level": "low",
                "supported_reasoning_levels": [{"effort": "low"}, {"effort": "ultra"}]
            })
        };
        let mut models = vec![
            row("gpt-6.3-astra"),
            row("gpt-6.2-astra"),
            row("gpt-other"),
            row("gpt-hidden"),
        ];
        models[2]["supported_reasoning_levels"] = json!([{"effort":"low"}]);
        models[3]["visibility"] = json!("hide");
        let before = models.clone();
        let persistent = json!({"effort":"persistent", "description":"Keep working"});
        let rows = ["gpt-6.3-astra", "gpt-other", "gpt-hidden"].map(|slug| {
            json!({
                "slug": slug, "visibility": "list", "supported_reasoning_levels": [persistent]
            })
        });
        let bundled = json!({"models":rows});
        assert_eq!(supplement(&mut models, &bundled), ["gpt-6.3-astra"]);
        assert!(supplement(&mut models, &bundled).is_empty());
        assert_eq!(
            models[0]["supported_reasoning_levels"]
                .as_array_mut()
                .unwrap()
                .pop(),
            Some(persistent)
        );
        assert_eq!(models, before);
    }
}
