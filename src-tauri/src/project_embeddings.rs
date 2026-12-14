//! Optional multilingual search. The WebView supplies only a query or project
//! descriptions. Credentials stay in the system keyring and never come back
//! through IPC, including in provider error responses.

use reqwest::blocking::Client;
use serde::Deserialize;
use std::io::Read;
use std::sync::OnceLock;
use std::time::Duration;

const MODEL: &str = "qwen/qwen3-embedding-8b";
const DIMENSIONS: usize = 1024;
const MAX_BATCH: usize = 8;
const MAX_TEXT_BYTES: usize = 16 * 1024;
const MAX_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;
const INVALID_RESPONSE: &str = "OpenRouter returned invalid project embeddings.";

fn credential() -> Result<keyring::Entry, String> {
    keyring::Entry::new("dev.slop.duckweed.projects", "openrouter")
        .map_err(|_| "The system credential store is unavailable.".into())
}

fn read_key() -> Result<Option<String>, String> {
    match credential()?.get_password() {
        Ok(value) => Ok((!value.is_empty()).then_some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Could not read the OpenRouter key from the system credential store.".into()),
    }
}

#[tauri::command]
pub async fn project_embedding_key_present() -> Result<bool, String> {
    crate::blocking(|| Ok(read_key()?.is_some())).await
}

#[tauri::command]
pub async fn project_embedding_key_set(key: String) -> Result<(), String> {
    crate::blocking(move || {
        let entry = credential()?;
        if key.is_empty() {
            return match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err("Could not remove the OpenRouter key.".into()),
            };
        }
        let key = key.trim();
        if key.is_empty() || key.len() > 1024 || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("Enter a valid OpenRouter API key.".into());
        }
        entry
            .set_password(key)
            .map_err(|_| "Could not save the OpenRouter key in the system credential store.".into())
    })
    .await
}

fn client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
            Client::builder()
                .user_agent(concat!("Duckweed/", env!("CARGO_PKG_VERSION")))
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(20))
                .build()
                .map_err(|_| "Could not initialize the search client.".into())
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Deserialize)]
struct Embedding {
    index: usize,
    embedding: Vec<f32>,
}

#[derive(Deserialize)]
struct Batch {
    data: Vec<Embedding>,
}

fn ordered_vectors(mut batch: Batch, count: usize) -> Result<Vec<Vec<f32>>, String> {
    if batch.data.len() != count {
        return Err(INVALID_RESPONSE.into());
    }
    batch.data.sort_unstable_by_key(|item| item.index);
    batch
        .data
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let mut vector = item.embedding;
            if index != item.index || !(DIMENSIONS..=4096).contains(&vector.len()) {
                return Err(INVALID_RESPONSE.into());
            }
            // Qwen3's Matryoshka representation supports shorter prefixes. Normalize
            // after truncation so a dot product gives cosine similarity locally.
            vector.truncate(DIMENSIONS);
            let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
            if !norm.is_finite() || norm <= f32::EPSILON {
                return Err(INVALID_RESPONSE.into());
            }
            vector.iter_mut().for_each(|v| *v /= norm);
            Ok(vector)
        })
        .collect()
}

fn valid_texts(texts: &[String]) -> bool {
    (1..=MAX_BATCH).contains(&texts.len())
        && texts
            .iter()
            .all(|text| text.len() <= MAX_TEXT_BYTES && !text.trim().is_empty())
}

#[tauri::command]
pub async fn project_embed(texts: Vec<String>) -> Result<Vec<Vec<f32>>, String> {
    if !valid_texts(&texts) {
        return Err("Send between one and eight non-empty texts of at most 16 KiB each.".into());
    }
    crate::blocking(move || {
        let key = read_key()?.ok_or("Set an OpenRouter API key to use semantic search.")?;
        let response = client()?
            .post("https://openrouter.ai/api/v1/embeddings")
            .bearer_auth(key)
            .json(&serde_json::json!({
                "model": MODEL, "input": &texts, "encoding_format": "float"
            }))
            .send()
            .map_err(|_| "Could not reach OpenRouter for semantic search.")?;
        if !response.status().is_success() {
            return Err(match response.status().as_u16() {
                401 | 403 => "OpenRouter rejected the API key.",
                402 => "OpenRouter credits are exhausted.",
                429 => "OpenRouter is rate limiting semantic search.",
                _ => "OpenRouter could not create project embeddings.",
            }
            .into());
        }
        let mut body = Vec::new();
        response
            .take(MAX_RESPONSE_BYTES + 1)
            .read_to_end(&mut body)
            .map_err(|_| "Could not read OpenRouter's response.")?;
        if body.len() as u64 > MAX_RESPONSE_BYTES {
            return Err(INVALID_RESPONSE.into());
        }
        let batch = serde_json::from_slice(&body).map_err(|_| INVALID_RESPONSE)?;
        ordered_vectors(batch, texts.len())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(index: usize, scale: f32) -> Embedding {
        let mut embedding = vec![0.0; 4096];
        embedding[0] = scale;
        embedding[DIMENSIONS] = 10.0;
        Embedding { index, embedding }
    }

    #[test]
    fn restores_input_order_and_normalizes_after_truncation() {
        let data = vec![row(1, -2.0), row(0, 3.0)];
        let vectors = ordered_vectors(Batch { data }, 2).unwrap();
        assert_eq!(vectors[0].len(), DIMENSIONS);
        assert_eq!(vectors[0][0], 1.0);
        assert_eq!(vectors[1][0], -1.0);
    }

    #[test]
    fn rejects_malformed_batches() {
        let mut short = row(0, 1.0);
        short.embedding.truncate(DIMENSIONS - 1);
        for data in [
            vec![],
            vec![short],
            vec![row(1, 1.0)],
            vec![row(0, 0.0)],
            vec![row(0, f32::NAN)],
        ] {
            assert!(ordered_vectors(Batch { data }, 1).is_err());
        }
        assert!(ordered_vectors(
            Batch {
                data: vec![row(0, 1.0), row(0, 2.0)]
            },
            2
        )
        .is_err());
    }

    #[test]
    fn bounds_requests_before_keyring_or_network_access() {
        assert!(!valid_texts(&[]));
        assert!(!valid_texts(&["  ".into()]));
        assert!(!valid_texts(&vec!["x".into(); MAX_BATCH + 1]));
        assert!(!valid_texts(&["é".repeat(MAX_TEXT_BYTES / 2 + 1)]));
        assert!(valid_texts(&["検索".into(), "busca".into()]));
    }
}
