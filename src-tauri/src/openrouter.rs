//! OpenRouter access shared by every optional AI feature. The key stays in the
//! system keyring and never comes back through IPC. The WebView can only ask
//! whether a key is saved, replace or remove it, and run a small bounded chat
//! completion with it. Errors are short fixed messages: neither the key nor a
//! raw provider body ever reaches the WebView.

use reqwest::blocking::Client;
use serde::Deserialize;
use std::io::Read;
use std::sync::OnceLock;
use std::time::Duration;

const COMPLETIONS_URL: &str = "https://openrouter.ai/api/v1/chat/completions";
const MAX_KEY_BYTES: usize = 1024;
const MAX_MODEL_BYTES: usize = 100;
const MAX_SYSTEM_BYTES: usize = 8 * 1024;
const MAX_USER_BYTES: usize = 16 * 1024;
const MAX_TOKENS: u32 = 1024;
const MAX_RESPONSE_BYTES: u64 = 256 * 1024;
const EFFORTS: [&str; 5] = ["none", "minimal", "low", "medium", "high"];
const INVALID_RESPONSE: &str = "OpenRouter returned an invalid response.";

// The key was first saved for semantic project search under this service and
// account. Every OpenRouter feature keeps using the same entry so keys people
// already saved keep working, with no migration and no second copy to remove.
fn credential() -> Result<keyring::Entry, String> {
    keyring::Entry::new("dev.slop.duckweed.projects", "openrouter")
        .map_err(|_| "The system credential store is unavailable.".into())
}

/// The saved key, or None when none is saved. Never send this to the WebView.
pub(crate) fn read_key() -> Result<Option<String>, String> {
    match credential()?.get_password() {
        Ok(value) => Ok((!value.is_empty()).then_some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Could not read the OpenRouter key from the system credential store.".into()),
    }
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= MAX_KEY_BYTES && key.bytes().all(|b| b.is_ascii_graphic())
}

#[tauri::command]
pub async fn openrouter_key_present() -> Result<bool, String> {
    crate::blocking(|| Ok(read_key()?.is_some())).await
}

/// Save the key, or remove it when `key` is empty.
#[tauri::command]
pub async fn openrouter_key_set(key: String) -> Result<(), String> {
    crate::blocking(move || {
        let entry = credential()?;
        if key.is_empty() {
            return match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err("Could not remove the OpenRouter key.".into()),
            };
        }
        let key = key.trim();
        if !valid_key(key) {
            return Err("Enter a valid OpenRouter API key.".into());
        }
        entry
            .set_password(key)
            .map_err(|_| "Could not save the OpenRouter key in the system credential store.".into())
    })
    .await
}

/// One HTTPS client for every OpenRouter call: no redirects, bounded time.
pub(crate) fn client() -> Result<&'static Client, String> {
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
                .map_err(|_| "Could not initialize the OpenRouter client.".into())
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletionRequest {
    model: String,
    system: String,
    user: String,
    effort: String,
    max_tokens: u32,
}

fn valid_model(model: &str) -> bool {
    (1..=MAX_MODEL_BYTES).contains(&model.len())
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b':'))
        && model.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && !model.contains("..")
        && !model.contains("//")
}

/// Checked before the keyring or the network is touched.
fn validate(request: &CompletionRequest) -> Result<(), &'static str> {
    if !valid_model(&request.model) {
        return Err("Choose a valid OpenRouter model.");
    }
    if !EFFORTS.contains(&request.effort.as_str()) {
        return Err("Choose a reasoning effort of none, minimal, low, medium or high.");
    }
    if request.system.len() > MAX_SYSTEM_BYTES {
        return Err("The instructions are too long.");
    }
    if request.user.trim().is_empty() || request.user.len() > MAX_USER_BYTES {
        return Err("Send a message of at most 16 KiB.");
    }
    if !(1..=MAX_TOKENS).contains(&request.max_tokens) {
        return Err("Request between 1 and 1024 tokens.");
    }
    Ok(())
}

fn request_body(request: &CompletionRequest) -> serde_json::Value {
    let mut messages = Vec::with_capacity(2);
    if !request.system.trim().is_empty() {
        messages.push(serde_json::json!({ "role": "system", "content": request.system }));
    }
    messages.push(serde_json::json!({ "role": "user", "content": request.user }));
    serde_json::json!({
        "model": request.model,
        "messages": messages,
        "max_tokens": request.max_tokens,
        "reasoning": { "effort": request.effort },
        "stream": false,
    })
}

#[derive(Deserialize)]
struct Message {
    content: Option<String>,
}

#[derive(Deserialize)]
struct Choice {
    message: Option<Message>,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct Completion {
    choices: Vec<Choice>,
}

/// The assistant text of the first choice. A missing answer is an error, never
/// an empty string, so callers cannot mistake it for a real reply.
fn answer(body: &[u8]) -> Result<String, String> {
    let completion: Completion = serde_json::from_slice(body).map_err(|_| INVALID_RESPONSE)?;
    let choice = completion.choices.into_iter().next().ok_or(INVALID_RESPONSE)?;
    let text = choice.message.and_then(|message| message.content).unwrap_or_default();
    let text = text.trim();
    if !text.is_empty() {
        return Ok(text.to_owned());
    }
    // Reasoning can use the whole token budget before any answer is written.
    Err(if choice.finish_reason.as_deref() == Some("length") {
        "OpenRouter ran out of tokens before answering."
    } else {
        "OpenRouter returned an empty answer."
    }
    .into())
}

fn status_error(status: u16) -> &'static str {
    match status {
        401 | 403 => "OpenRouter rejected the API key.",
        402 => "OpenRouter credits are exhausted.",
        408 | 504 => "OpenRouter did not answer in time.",
        429 => "OpenRouter is rate limiting requests. Try again later.",
        400 | 404 | 422 => "OpenRouter rejected the request.",
        500..=599 => "OpenRouter is unavailable. Try again later.",
        _ => "OpenRouter could not complete the request.",
    }
}

#[tauri::command]
pub async fn openrouter_complete(request: CompletionRequest) -> Result<String, String> {
    validate(&request)?;
    crate::blocking(move || {
        let key = read_key()?.ok_or("Set an OpenRouter API key in Settings > AI.")?;
        let response = client()?
            .post(COMPLETIONS_URL)
            .bearer_auth(key)
            .json(&request_body(&request))
            .send()
            .map_err(|error| {
                if error.is_timeout() {
                    "OpenRouter did not answer in time."
                } else {
                    "Could not reach OpenRouter."
                }
            })?;
        if !response.status().is_success() {
            return Err(status_error(response.status().as_u16()).into());
        }
        let mut body = Vec::new();
        response
            .take(MAX_RESPONSE_BYTES + 1)
            .read_to_end(&mut body)
            .map_err(|_| "Could not read OpenRouter's response.")?;
        if body.len() as u64 > MAX_RESPONSE_BYTES {
            return Err(INVALID_RESPONSE.into());
        }
        answer(&body)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> CompletionRequest {
        CompletionRequest {
            model: "openai/gpt-6-luna".into(),
            system: "Name the conversation.".into(),
            user: "<request>\nFix the login bug\n</request>".into(),
            effort: "none".into(),
            max_tokens: 32,
        }
    }

    #[test]
    fn accepts_a_bounded_request() {
        assert!(validate(&request()).is_ok());
        for effort in EFFORTS {
            assert!(validate(&CompletionRequest { effort: effort.into(), ..request() }).is_ok());
        }
        assert!(validate(&CompletionRequest { model: "qwen/qwen3-8b:free".into(), ..request() }).is_ok());
        assert!(validate(&CompletionRequest { system: String::new(), ..request() }).is_ok());
    }

    #[test]
    fn rejects_unbounded_requests_before_keyring_or_network_access() {
        for model in ["", "/openai", "openai/../x", "openai/gpt 6", "https://x.y/z", &"a".repeat(101)] {
            assert!(validate(&CompletionRequest { model: model.into(), ..request() }).is_err(), "{model}");
        }
        for effort in ["", "max", "xhigh", "NONE"] {
            assert!(validate(&CompletionRequest { effort: effort.into(), ..request() }).is_err());
        }
        assert!(validate(&CompletionRequest { user: "  \n".into(), ..request() }).is_err());
        assert!(validate(&CompletionRequest { user: "é".repeat(MAX_USER_BYTES / 2 + 1), ..request() }).is_err());
        assert!(validate(&CompletionRequest { system: "x".repeat(MAX_SYSTEM_BYTES + 1), ..request() }).is_err());
        for max_tokens in [0, MAX_TOKENS + 1] {
            assert!(validate(&CompletionRequest { max_tokens, ..request() }).is_err());
        }
    }

    #[test]
    fn deserializes_the_frontend_shape_only() {
        let parsed: CompletionRequest = serde_json::from_str(
            r#"{"model":"m","system":"s","user":"u","effort":"low","maxTokens":8}"#,
        )
        .unwrap();
        assert_eq!(parsed.max_tokens, 8);
        assert!(serde_json::from_str::<CompletionRequest>(
            r#"{"model":"m","system":"s","user":"u","effort":"low","maxTokens":8,"url":"x"}"#,
        )
        .is_err());
    }

    #[test]
    fn builds_the_chat_completion_body() {
        let body = request_body(&request());
        assert_eq!(body["model"], "openai/gpt-6-luna");
        assert_eq!(body["max_tokens"], 32);
        assert_eq!(body["reasoning"]["effort"], "none");
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["role"], "user");
        let bare = request_body(&CompletionRequest { system: " ".into(), ..request() });
        assert_eq!(bare["messages"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn reads_the_first_answer() {
        let body = br#"{"choices":[{"message":{"role":"assistant","content":"  Fix login bug\n"},"finish_reason":"stop"}]}"#;
        assert_eq!(answer(body).unwrap(), "Fix login bug");
    }

    #[test]
    fn treats_a_missing_answer_as_an_error() {
        let length = br#"{"choices":[{"message":{"role":"assistant","content":null},"finish_reason":"length"}]}"#;
        assert_eq!(answer(length).unwrap_err(), "OpenRouter ran out of tokens before answering.");
        for body in [
            &br#"{"choices":[{"message":{"content":"   "},"finish_reason":"stop"}]}"#[..],
            br#"{"choices":[{"finish_reason":"stop"}]}"#,
            br#"{"choices":[]}"#,
            br#"{"error":{"message":"secret detail","code":400}}"#,
            br#"not json"#,
        ] {
            let error = answer(body).unwrap_err();
            assert!(!error.contains("secret"));
        }
    }

    #[test]
    fn maps_statuses_to_short_messages() {
        assert_eq!(status_error(401), "OpenRouter rejected the API key.");
        assert_eq!(status_error(402), "OpenRouter credits are exhausted.");
        assert!(status_error(429).contains("rate limiting"));
        assert!(status_error(503).contains("unavailable"));
    }

    #[test]
    fn validates_keys() {
        assert!(valid_key("sk-or-v1-abc"));
        assert!(!valid_key(""));
        assert!(!valid_key("sk or"));
        assert!(!valid_key(&"k".repeat(MAX_KEY_BYTES + 1)));
    }
}
