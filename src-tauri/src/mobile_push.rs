//! End-to-end encrypted delivery of agent completions to Duckweed Companion.
//!
//! Firebase and the relay only receive opaque AES-GCM envelopes. Pairing puts
//! the encryption secret on the phone through the QR code and keeps desktop
//! credentials in the operating-system credential store.

use std::collections::{HashMap, HashSet};
use std::error::Error as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use flate2::write::GzEncoder;
use flate2::Compression;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

const DEFAULT_RELAY_URL: &str = "https://duckweed-notification-relay.idealmusic18.workers.dev";
const KEYRING_SERVICE: &str = "dev.slop.duckweed.mobile";
const PAIRING_LIFETIME_MS: i64 = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES: usize = 180_000;
const MAX_PREVIEW_CIPHERTEXT: usize = 3_000;
// Keep the plaintext below the relay's 320,000-character base64url ciphertext
// limit, with room for AES-GCM overhead and the JSON request envelope.
const MAX_WORKSPACE_PLAINTEXT_BYTES: usize = 225_000;
const MAX_EXPERIENCE_HISTORY_CHUNK_BYTES: usize = 190_000;
// Same limit as the desktop composer (MAX_PROMPT_IMAGES in agentComposer.ts).
const MAX_PROMPT_IMAGES: usize = 10;
const IMAGE_PARTS_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_IMAGE_PART_GROUPS: usize = 16;
const PRESENCE_INTERVAL: Duration = Duration::from_secs(30);
const ACTIVE_SYNC_TICK_MS: u64 = 300;
const IDLE_SYNC_TICK_MS: u64 = 1_200;
const ACTIVE_MOBILE_WINDOW_MS: i64 = 90_000;

static PROMPT_SYNC_LOCK: OnceLock<Mutex<i64>> = OnceLock::new();
static FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static HTTP_CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
static SCHEDULED_COMPLETIONS: OnceLock<Mutex<ScheduledCompletionRegistry>> = OnceLock::new();
static SECRET_CACHE: OnceLock<Mutex<HashMap<String, DeviceSecret>>> = OnceLock::new();
static DEVICE_GZIP_CAPS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static IMAGE_PARTS: OnceLock<Mutex<ImageParts>> = OnceLock::new();
static LAST_MOBILE_ACTIVITY_MS: AtomicI64 = AtomicI64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDevice {
    pub id: String,
    pub name: String,
    pub paired_at: i64,
    #[serde(default)]
    pub supports_gzip: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairing {
    pub id: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredState {
    #[serde(default)]
    devices: Vec<MobileDevice>,
    pending: Option<PendingPairing>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileStatus {
    pub relay_url: String,
    pub devices: Vec<MobileDevice>,
    pub pending: Option<PendingPairing>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStart {
    pub id: String,
    pub qr_payload: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceSecret {
    master_key: String,
    send_token: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QrPayload<'a> {
    version: u8,
    relay_url: &'a str,
    pair_id: &'a str,
    registration_token: &'a str,
    secret: &'a str,
    expires_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreatePairing<'a> {
    pair_id: &'a str,
    registration_token_hash: &'a str,
    send_token_hash: &'a str,
    expires_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteDevice {
    id: String,
    name: String,
    proof: String,
    paired_at: i64,
}

#[derive(Debug, Deserialize)]
struct PairingPoll {
    device: Option<RemoteDevice>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionMessage {
    pub agent: String,
    pub project: String,
    pub project_id: Option<String>,
    pub terminal_id: Option<String>,
    pub terminal_title: Option<String>,
    pub kind: String,
    pub response: Option<String>,
    pub duration_ms: Option<u64>,
    pub sound_cue: Option<u8>,
    pub unread_on_desktop: bool,
    pub completion_seq: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlainMessage<'a> {
    version: u8,
    id: &'a str,
    sent_at: i64,
    agent: &'a str,
    project: &'a str,
    project_id: Option<&'a str>,
    terminal_id: Option<&'a str>,
    terminal_title: Option<&'a str>,
    kind: &'a str,
    response: Option<&'a str>,
    duration_ms: Option<u64>,
    sound_cue: Option<u8>,
    unread_on_desktop: bool,
    completion_seq: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTerminal {
    pub id: String,
    pub title: String,
    pub shell: String,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub status: String,
    #[serde(default = "default_terminal_mode")]
    pub mode: String,
    #[serde(default)]
    pub terminal_columns: Option<u16>,
    #[serde(default)]
    pub terminal_rows: Option<u16>,
    #[serde(default)]
    pub unread_on_desktop: bool,
    /// Unread because the user marked it by hand. Replies do not advance to it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub marked_unread: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbox: Option<bool>,
    /// The reply is ready but the agent still waits on a background process.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background_wait: bool,
    /// Inbox countdown `{ until, spanMs }` in desktop ms; `until` is null while open on desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbox_review: Option<serde_json::Value>,
    #[serde(default)]
    pub completion_seq: u64,
    #[serde(default)]
    pub read_completion_seq: Option<u64>,
    #[serde(default)]
    pub commands: Vec<WorkspaceSlashCommand>,
    #[serde(default)]
    pub activity: Vec<WorkspaceAgentActivity>,
    #[serde(default)]
    pub conversation: Vec<WorkspaceConversationMessage>,
    pub permission: Option<WorkspacePermission>,
    #[serde(default)]
    pub terminal_output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub experience: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_request_id: Option<String>,
    #[serde(default)]
    pub scheduled: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSlashCommand {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<WorkspaceSlashCommandOption>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WorkspaceSlashCommandOption {
    pub value: String,
    pub label: String,
    pub description: String,
    #[serde(default)]
    pub current: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAgentActivity {
    pub id: String,
    pub at: i64,
    pub kind: String,
    pub title: String,
    pub detail: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub changes: Vec<WorkspaceFileChange>,
    #[serde(default)]
    pub plan_type: Option<String>,
    #[serde(default)]
    pub steps: Vec<WorkspacePlanStep>,
    pub status: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePlanStep {
    pub text: String,
    pub status: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileChange {
    pub path: String,
    pub insertions: u64,
    pub deletions: u64,
    pub diff: Option<String>,
}

fn default_terminal_mode() -> String {
    "terminal".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePermissionOption {
    pub id: String,
    pub label: String,
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePermission {
    pub id: String,
    #[serde(default = "default_permission_kind")]
    pub kind: String,
    pub title: String,
    pub detail: Option<String>,
    pub command: Option<String>,
    pub options: Vec<WorkspacePermissionOption>,
    #[serde(default)]
    pub questions: Vec<WorkspaceQuestion>,
}

fn default_permission_kind() -> String {
    "approval".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    pub multi_select: bool,
    pub options: Vec<WorkspaceQuestionOption>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceQuestionOption {
    pub id: String,
    pub label: String,
    pub description: String,
    pub preview: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConversationMessage {
    pub id: String,
    pub sent_at: i64,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub streaming: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProject {
    pub id: String,
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
    pub terminals: Vec<WorkspaceTerminal>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub projects: Vec<WorkspaceProject>,
    #[serde(default)]
    pub usage_limits: Vec<WorkspaceUsageQuota>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rejected_commands: Vec<WorkspaceRejection>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRejection {
    pub device_id: String,
    pub command_id: String,
    pub reason: String,
}

impl WorkspaceSnapshot {
    fn rejections_for(&self, device_id: &str) -> Vec<&WorkspaceRejection> {
        self.rejected_commands
            .iter()
            .filter(|rejection| rejection.device_id == device_id)
            .collect()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUsageQuota {
    pub agent: String,
    pub label: String,
    pub plan: Option<String>,
    pub limits: Vec<WorkspaceUsageLimit>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUsageLimit {
    pub id: String,
    pub label: String,
    pub percent: f64,
    pub resets_at: Option<i64>,
    #[serde(default)]
    pub usage_hours_left: Option<f64>,
    #[serde(default)]
    pub per_hour: Option<f64>,
    #[serde(default)]
    pub projected_percent: Option<f64>,
    #[serde(default)]
    pub runs_out_at: Option<i64>,
    #[serde(default)]
    pub basis: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlainWorkspace<'a> {
    version: u8,
    id: &'a str,
    sent_at: i64,
    kind: &'static str,
    projects: &'a [WorkspaceProject],
    usage_limits: &'a [WorkspaceUsageQuota],
    #[serde(skip_serializing_if = "Vec::is_empty")]
    rejected_commands: Vec<&'a WorkspaceRejection>,
    /// Images the phone may attach to one prompt. Older desktops omit it and
    /// only understand a single inline image.
    max_images: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlainPresence<'a> {
    version: u8,
    id: &'a str,
    sent_at: i64,
    pair_id: &'a str,
    kind: &'static str,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlainRemoteCommand {
    version: u8,
    id: String,
    kind: String,
    #[serde(default)]
    terminal_id: Option<String>,
    project_id: Option<String>,
    #[serde(default)]
    expected_mode: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    permission_id: Option<String>,
    #[serde(default)]
    option_id: Option<String>,
    #[serde(default)]
    completion_seq: Option<u64>,
    #[serde(default)]
    answers: Vec<RemoteQuestionAnswer>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    images: Vec<RemoteImageAttachment>,
    /// Images that arrived earlier in `image_part` commands, in prompt order.
    #[serde(default)]
    image_ids: Vec<String>,
    /// The prompt command an `image_part` belongs to.
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    scheduled_at: Option<i64>,
    #[serde(default)]
    target_terminal_id: Option<String>,
    #[serde(default)]
    caps: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteQuestionAnswer {
    question_id: String,
    labels: Vec<String>,
    custom: Option<String>,
}

impl RemoteQuestionAnswer {
    fn is_valid(&self) -> bool {
        !self.question_id.trim().is_empty()
            && self.question_id.len() <= 160
            && self.labels.len() <= 12
            && self
                .labels
                .iter()
                .all(|label| !label.trim().is_empty() && label.len() <= 240)
            && self
                .custom
                .as_deref()
                .map_or(true, |custom| custom.len() <= 4_000)
            && (!self.labels.is_empty()
                || self
                    .custom
                    .as_deref()
                    .is_some_and(|custom| !custom.trim().is_empty()))
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteImageAttachment {
    id: String,
    name: String,
    mime_type: String,
    data_url: String,
    size: usize,
}

impl RemoteImageAttachment {
    fn is_valid(&self) -> bool {
        matches!(
            self.mime_type.as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        ) && self
            .data_url
            .starts_with(&format!("data:{};base64,", self.mime_type))
            && self.data_url.len() <= 180_000
            && self.size <= 115 * 1024
            && !self.id.trim().is_empty()
            && !self.name.trim().is_empty()
    }
}

/// Prompt images received ahead of their prompt. One relay envelope only fits
/// a single phone image, so larger sets arrive as separate commands first.
#[derive(Default)]
struct ImageParts {
    groups: HashMap<(String, String), ImagePartGroup>,
}

struct ImagePartGroup {
    touched: Instant,
    images: HashMap<String, RemoteImageAttachment>,
}

impl ImageParts {
    fn add(&mut self, device: &str, parent: &str, images: Vec<RemoteImageAttachment>, now: Instant) {
        self.groups
            .retain(|_, group| now.saturating_duration_since(group.touched) < IMAGE_PARTS_TTL);
        let key = (device.to_string(), parent.to_string());
        if !self.groups.contains_key(&key) && self.groups.len() >= MAX_IMAGE_PART_GROUPS {
            let oldest = self
                .groups
                .iter()
                .min_by_key(|(_, group)| group.touched)
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                self.groups.remove(&oldest);
            }
        }
        let group = self.groups.entry(key).or_insert_with(|| ImagePartGroup {
            touched: now,
            images: HashMap::new(),
        });
        group.touched = now;
        for image in images {
            if group.images.len() < MAX_PROMPT_IMAGES || group.images.contains_key(&image.id) {
                group.images.insert(image.id.clone(), image);
            }
        }
    }

    /// The images in prompt order, or None when any of them is missing. They
    /// stay stored until the prompt is acknowledged, because a prompt that
    /// waits for its agent is polled again.
    fn resolve(&self, device: &str, parent: &str, ids: &[String]) -> Option<Vec<RemoteImageAttachment>> {
        let group = self.groups.get(&(device.to_string(), parent.to_string()))?;
        ids.iter().map(|id| group.images.get(id).cloned()).collect()
    }

    fn remove(&mut self, device: &str, parent: &str) {
        self.groups.remove(&(device.to_string(), parent.to_string()));
    }
}

fn image_parts() -> std::sync::MutexGuard<'static, ImageParts> {
    IMAGE_PARTS
        .get_or_init(|| Mutex::new(ImageParts::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl PlainRemoteCommand {
    fn has_images(&self) -> bool {
        !self.images.is_empty() || !self.image_ids.is_empty()
    }

    fn images_are_valid(&self) -> bool {
        self.images.len() + self.image_ids.len() <= MAX_PROMPT_IMAGES
            && self.images.iter().all(RemoteImageAttachment::is_valid)
            && self.image_ids.iter().all(|id| !id.trim().is_empty())
    }

    fn is_valid(&self) -> bool {
        match self.kind.as_str() {
            "image_part" => {
                self.parent_id
                    .as_deref()
                    .is_some_and(|id| !id.trim().is_empty())
                    && !self.images.is_empty()
                    && self.image_ids.is_empty()
                    && self.images_are_valid()
            }
            "refresh" => true,
            "agent_control" => {
                self.terminal_id
                    .as_deref()
                    .is_some_and(|id| !id.trim().is_empty())
                    && match self.action.as_deref() {
                        Some("interrupt" | "new_chat" | "history" | "cancel_schedule" | "close_side") => {
                            true
                        }
                        Some("side") => {
                            (self
                                .text
                                .as_deref()
                                .is_some_and(|text| !text.trim().is_empty() && text.len() <= 16_000)
                                || self.has_images())
                                && self.images_are_valid()
                        }
                        Some("fast") => {
                            matches!(self.value.as_deref(), Some("on" | "off"))
                        }
                        Some("model" | "effort" | "resume") => self
                            .value
                            .as_deref()
                            .is_some_and(|value| !value.trim().is_empty() && value.len() <= 1_024),
                        Some("schedule") => {
                            (self.scheduled_at.is_some() || self.target_terminal_id.is_some())
                                && (self
                                    .text
                                    .as_deref()
                                    .is_some_and(|text| !text.trim().is_empty())
                                    || self.has_images())
                                && self.images_are_valid()
                        }
                        _ => false,
                    }
            }
            "create_terminal" => self
                .project_id
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty()),
            "close_terminal" => self
                .terminal_id
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty()),
            "read" => self
                .terminal_id
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty()),
            "inbox" => {
                self.terminal_id
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
                    && matches!(self.action.as_deref(), Some("settle" | "unread"))
            }
            "input" => {
                if !matches!(
                    self.expected_mode.as_deref(),
                    None | Some("conversation" | "terminal")
                ) {
                    return false;
                }
                self.terminal_id
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
                    && (self
                        .text
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty())
                        || self.has_images())
                    && self.images_are_valid()
            }
            "approval" => {
                self.terminal_id
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
                    && self
                        .permission_id
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty())
                    && self
                        .option_id
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty())
            }
            "question" => {
                self.terminal_id
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
                    && self
                        .permission_id
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty())
                    && self.answers.len() <= 3
                    && (self.answers.is_empty()
                        || self.answers.iter().all(RemoteQuestionAnswer::is_valid))
            }
            _ => false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCommand {
    pub device_id: String,
    pub command_id: String,
    pub kind: String,
    pub terminal_id: Option<String>,
    pub project_id: Option<String>,
    pub expected_mode: Option<String>,
    pub text: Option<String>,
    pub permission_id: Option<String>,
    pub option_id: Option<String>,
    pub completion_seq: Option<u64>,
    pub answers: Vec<RemoteQuestionAnswer>,
    pub agent: Option<String>,
    pub images: Vec<RemoteImageAttachment>,
    /// Some of the prompt's images never arrived, so it must not run without them.
    pub missing_images: bool,
    pub action: Option<String>,
    pub value: Option<String>,
    pub scheduled_at: Option<i64>,
    pub target_terminal_id: Option<String>,
    pub supports_gzip: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExperienceHistoryBatch {
    pub device_id: Option<String>,
    pub terminal_id: String,
    pub session_id: Option<String>,
    pub conversation_epoch: String,
    pub items: Vec<serde_json::Value>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedEnvelope {
    nonce: String,
    ciphertext: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SendMessage<'a> {
    message_id: &'a str,
    sent_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    collapse_key: Option<&'a str>,
    preview: &'a EncryptedEnvelope,
    payload: &'a EncryptedEnvelope,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteCommandEnvelope {
    command_id: String,
    payload: EncryptedEnvelope,
}

#[derive(Debug, Deserialize)]
struct RemoteCommandList {
    commands: Vec<RemoteCommandEnvelope>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub sent: usize,
    pub failed: usize,
    pub errors: Vec<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn relay_url() -> String {
    std::env::var("DUCKWEED_RELAY_URL")
        .ok()
        .filter(|value| value.starts_with("https://") || value.starts_with("http://127.0.0.1"))
        .or_else(|| {
            option_env!("DUCKWEED_RELAY_URL")
                .filter(|value| value.starts_with("https://"))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| DEFAULT_RELAY_URL.into())
        .trim_end_matches('/')
        .to_string()
}

fn random_secret() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn sha256(input: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(input.as_bytes()))
}

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("mobile-notifications.json"))
        .map_err(|error| error.to_string())
}

fn read_state(path: &Path) -> StoredState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn stored_pairing_status(path: &Path) -> Option<bool> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<StoredState>(&bytes)
            .ok()
            .map(|state| !state.devices.is_empty()),
        // A new installation has no state file. During another process's save,
        // its temporary file means the missing final file is only transitional.
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                && !path.with_extension("json.tmp").exists() =>
        {
            Some(false)
        }
        // Preserve the last known pairing through damaged JSON or transient IO.
        Err(_) => None,
    }
}

fn save_state(path: &Path, state: &StoredState) -> Result<(), String> {
    let parent = path.parent().ok_or("mobile settings path has no parent")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    if path.exists() {
        std::fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    std::fs::rename(temporary, path).map_err(|error| error.to_string())
}

fn keyring_entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, id).map_err(|error| error.to_string())
}

fn secret_cache() -> &'static Mutex<HashMap<String, DeviceSecret>> {
    SECRET_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn device_gzip_caps() -> &'static Mutex<HashSet<String>> {
    DEVICE_GZIP_CAPS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn device_supports_gzip(device: &MobileDevice) -> bool {
    device.supports_gzip
        || device_gzip_caps()
            .lock()
            .map(|caps| caps.contains(&device.id))
            .unwrap_or(false)
}

fn mark_mobile_activity() {
    LAST_MOBILE_ACTIVITY_MS.store(now_ms(), Ordering::Relaxed);
}

fn sync_tick_interval() -> Duration {
    let last = LAST_MOBILE_ACTIVITY_MS.load(Ordering::Relaxed);
    if last > 0 && now_ms().saturating_sub(last) < ACTIVE_MOBILE_WINDOW_MS {
        Duration::from_millis(ACTIVE_SYNC_TICK_MS)
    } else {
        Duration::from_millis(IDLE_SYNC_TICK_MS)
    }
}

fn compress_if_smaller(plain: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(plain.len() / 3), Compression::fast());
    if encoder.write_all(plain).is_ok() {
        if let Ok(compressed) = encoder.finish() {
            if compressed.len() < plain.len() {
                return compressed;
            }
        }
    }
    plain.to_vec()
}

fn save_secret(id: &str, secret: &DeviceSecret) -> Result<(), String> {
    let raw = serde_json::to_string(secret).map_err(|error| error.to_string())?;
    keyring_entry(id)?
        .set_password(&raw)
        .map_err(|error| format!("could not store mobile credential: {error}"))?;
    if let Ok(mut cache) = secret_cache().lock() {
        cache.insert(id.to_string(), secret.clone());
    }
    Ok(())
}

fn load_secret(id: &str) -> Result<DeviceSecret, String> {
    if let Ok(cache) = secret_cache().lock() {
        if let Some(secret) = cache.get(id) {
            return Ok(secret.clone());
        }
    }
    let raw = keyring_entry(id)?
        .get_password()
        .map_err(|error| format!("could not read mobile credential: {error}"))?;
    let secret: DeviceSecret = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    if let Ok(mut cache) = secret_cache().lock() {
        cache.insert(id.to_string(), secret.clone());
    }
    Ok(secret)
}

fn remove_secret(id: &str) {
    if let Ok(mut cache) = secret_cache().lock() {
        cache.remove(id);
    }
    if let Ok(mut caps) = device_gzip_caps().lock() {
        caps.remove(id);
    }
    if let Ok(entry) = keyring_entry(id) {
        let _ = entry.delete_credential();
    }
}

fn client() -> Result<&'static Client, String> {
    HTTP_CLIENT
        .get_or_init(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
            Client::builder()
                .user_agent(concat!("Duckweed/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(15))
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(4)
                .build()
                .map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn send_request(request: RequestBuilder) -> Result<Response, reqwest::Error> {
    let mut attempt = request;
    for retry_delay in [Some(150), Some(500), None] {
        let retry = attempt.try_clone();
        match attempt.send() {
            Ok(response) => return Ok(response),
            Err(error) if error.is_connect() && retry_delay.is_some() && retry.is_some() => {
                std::thread::sleep(Duration::from_millis(retry_delay.unwrap_or_default()));
                attempt = retry.expect("retryable request was cloned");
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("the final request attempt always returns")
}

fn request_error(context: &str, error: &reqwest::Error) -> String {
    let mut detail = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let cause_text = cause.to_string();
        if !detail.ends_with(&cause_text) {
            detail.push_str(": ");
            detail.push_str(&cause_text);
        }
        source = cause.source();
    }
    format!("{context}: {detail}")
}

fn checked(response: Response) -> Result<Response, String> {
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status();
    let detail = response.text().unwrap_or_default();
    Err(if detail.trim().is_empty() {
        format!("notification relay returned {status}")
    } else {
        format!("notification relay returned {status}: {}", detail.trim())
    })
}

fn pairing_is_gone(status: StatusCode) -> bool {
    matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE)
}

fn secret_bytes(secret: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD
        .decode(secret)
        .map_err(|_| "mobile encryption key is invalid".to_string())
}

fn encryption_key(secret: &str, pair_id: &str) -> Result<[u8; 32], String> {
    let input = secret_bytes(secret)?;
    let hkdf = Hkdf::<Sha256>::new(Some(pair_id.as_bytes()), &input);
    let mut key = [0u8; 32];
    hkdf.expand(b"duckweed/mobile/encryption/v1", &mut key)
        .map_err(|_| "could not derive mobile encryption key".to_string())?;
    Ok(key)
}

fn pairing_proof(
    secret: &str,
    pair_id: &str,
    device_id: &str,
    name: &str,
) -> Result<String, String> {
    let key = secret_bytes(secret)?;
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&key)
        .map_err(|_| "could not verify paired device".to_string())?;
    mac.update(format!("{pair_id}\n{device_id}\n{name}").as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

fn encrypt(
    secret: &str,
    pair_id: &str,
    message_id: &str,
    kind: &str,
    plaintext: &[u8],
) -> Result<EncryptedEnvelope, String> {
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|error| error.to_string())?;
    encrypt_with_nonce(secret, pair_id, message_id, kind, plaintext, nonce)
}

fn encrypt_with_nonce(
    secret: &str,
    pair_id: &str,
    message_id: &str,
    kind: &str,
    plaintext: &[u8],
    nonce: [u8; 12],
) -> Result<EncryptedEnvelope, String> {
    let key = encryption_key(secret, pair_id)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| error.to_string())?;
    let aad = format!("v1\n{pair_id}\n{message_id}\n{kind}");
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "could not encrypt mobile notification".to_string())?;
    Ok(EncryptedEnvelope {
        nonce: URL_SAFE_NO_PAD.encode(nonce),
        ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
    })
}

fn decrypt(
    secret: &str,
    pair_id: &str,
    message_id: &str,
    kind: &str,
    envelope: &EncryptedEnvelope,
) -> Result<Vec<u8>, String> {
    let key = encryption_key(secret, pair_id)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| error.to_string())?;
    let nonce = URL_SAFE_NO_PAD
        .decode(&envelope.nonce)
        .map_err(|_| "remote command nonce is invalid".to_string())?;
    let ciphertext = URL_SAFE_NO_PAD
        .decode(&envelope.ciphertext)
        .map_err(|_| "remote command ciphertext is invalid".to_string())?;
    if nonce.len() != 12 {
        return Err("remote command nonce is invalid".into());
    }
    let aad = format!("v1\n{pair_id}\n{message_id}\n{kind}");
    cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "could not decrypt remote command".to_string())
}

fn truncate_utf8(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_owned();
    }
    let mut end = limit.saturating_sub('…'.len_utf8()).min(value.len());
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &value[..end])
}

fn encrypted_ciphertext_len(plaintext_len: usize) -> usize {
    let ciphertext_len = plaintext_len + 16;
    (ciphertext_len / 3) * 4
        + match ciphertext_len % 3 {
            0 => 0,
            1 => 2,
            _ => 3,
        }
}

fn bounded_preview_plaintext(
    message_id: &str,
    sent_at: i64,
    agent: &str,
    project: &str,
    kind: &str,
    response: Option<&str>,
    duration_ms: Option<u64>,
    sound_cue: Option<u8>,
    unread_on_desktop: bool,
    terminal_id: Option<&str>,
    completion_seq: Option<u64>,
) -> Result<Vec<u8>, String> {
    let serialize = |preview_response: Option<&str>| {
        serde_json::to_vec(&PlainMessage {
            version: 1,
            id: message_id,
            sent_at,
            agent,
            project,
            project_id: None,
            terminal_id,
            terminal_title: None,
            kind,
            response: preview_response,
            duration_ms,
            sound_cue,
            unread_on_desktop,
            completion_seq,
        })
        .map_err(|error| error.to_string())
    };
    let fits = |plain: &[u8]| encrypted_ciphertext_len(plain.len()) <= MAX_PREVIEW_CIPHERTEXT;
    let Some(response) = response else {
        let plain = serialize(None)?;
        return fits(&plain)
            .then_some(plain)
            .ok_or_else(|| "mobile notification metadata exceeds the preview limit".to_string());
    };

    let full = serialize(Some(response))?;
    if fits(&full) {
        return Ok(full);
    }

    let without_response = serialize(None)?;
    if !fits(&without_response) {
        return Err("mobile notification metadata exceeds the preview limit".into());
    }

    let mut boundaries = vec![0];
    boundaries.extend(
        response
            .char_indices()
            .map(|(index, _)| index)
            .filter(|index| *index > 0),
    );
    let mut low = 0usize;
    let mut high = boundaries.len();
    let mut best = without_response;
    while low < high {
        let middle = low + (high - low) / 2;
        let candidate = format!("{}…", &response[..boundaries[middle]]);
        let plain = serialize(Some(&candidate))?;
        if fits(&plain) {
            best = plain;
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    Ok(best)
}

fn status_blocking(app: &AppHandle) -> Result<MobileStatus, String> {
    let path = state_path(app)?;
    let state = {
        let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let mut state = read_state(&path);
        if state
            .pending
            .as_ref()
            .is_some_and(|pairing| pairing.expires_at <= now_ms())
        {
            if let Some(expired) = state.pending.take() {
                remove_secret(&expired.id);
            }
            save_state(&path, &state)?;
        }
        state
    };

    // Status is intentionally local. A background health check must never
    // destroy a pairing: credential stores, networks, and relay deployments
    // can all fail transiently. Only the explicit remove command may erase a
    // paired device and its credential.
    Ok(build_mobile_status(state))
}

fn build_mobile_status(state: StoredState) -> MobileStatus {
    let devices = state
        .devices
        .into_iter()
        .map(|mut device| {
            if device_supports_gzip(&device) {
                device.supports_gzip = true;
            }
            device
        })
        .collect();
    MobileStatus {
        relay_url: relay_url(),
        devices,
        pending: state.pending,
    }
}

fn load_state_locked(app: &AppHandle) -> Result<StoredState, String> {
    let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    Ok(read_state(&state_path(app)?))
}

#[allow(clippy::too_many_arguments)]
fn post_encrypted_message(
    secret: &DeviceSecret,
    device_id: &str,
    message_id: &str,
    sent_at: i64,
    collapse_key: Option<&str>,
    preview_plain: &[u8],
    payload_plain: &[u8],
    error_label: &str,
) -> Result<(), String> {
    let preview = encrypt(&secret.master_key, device_id, message_id, "preview", preview_plain)?;
    let payload = encrypt(&secret.master_key, device_id, message_id, "payload", payload_plain)?;
    checked(
        send_request(
            client()?
                .post(format!("{}/v1/pairings/{device_id}/messages", relay_url()))
                .bearer_auth(&secret.send_token)
                .json(&SendMessage {
                    message_id,
                    sent_at,
                    collapse_key,
                    preview: &preview,
                    payload: &payload,
                }),
        )
        .map_err(|error| request_error(error_label, &error))?,
    )?;
    Ok(())
}

fn fan_out_devices<F>(devices: &[&MobileDevice], worker_stopped: &str, send_one: F) -> SendResult
where
    F: Fn(&MobileDevice) -> Result<(), String> + Sync,
{
    let mut result = SendResult {
        sent: 0,
        failed: 0,
        errors: Vec::new(),
    };
    std::thread::scope(|scope| {
        let jobs: Vec<_> = devices
            .iter()
            .map(|device| {
                let send_one = &send_one;
                scope.spawn(move || (device.name.clone(), send_one(device)))
            })
            .collect();
        for job in jobs {
            match job.join() {
                Ok((_, Ok(()))) => result.sent += 1,
                Ok((name, Err(error))) => {
                    result.failed += 1;
                    result.errors.push(format!("{name}: {error}"));
                }
                Err(_) => {
                    result.failed += 1;
                    result.errors.push(worker_stopped.into());
                }
            }
        }
    });
    result
}

fn send_to_all_devices<F>(devices: &[MobileDevice], send_one: F) -> SendResult
where
    F: Fn(&MobileDevice) -> Result<(), String>,
{
    let mut result = SendResult {
        sent: 0,
        failed: 0,
        errors: Vec::new(),
    };
    for device in devices {
        match send_one(device) {
            Ok(()) => result.sent += 1,
            Err(error) => {
                result.failed += 1;
                result.errors.push(format!("{}: {error}", device.name));
            }
        }
    }
    result
}

fn pair_start_blocking(app: &AppHandle) -> Result<PairingStart, String> {
    let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let path = state_path(app)?;
    let mut state = read_state(&path);
    if let Some(previous) = state.pending.take() {
        remove_secret(&previous.id);
    }

    let pair_id = Uuid::new_v4().to_string();
    let registration_token = random_secret()?;
    let send_token = random_secret()?;
    let master_key = random_secret()?;
    let expires_at = now_ms() + PAIRING_LIFETIME_MS;
    let relay = relay_url();

    checked(
        send_request(
            client()?
                .post(format!("{relay}/v1/pairings"))
                .json(&CreatePairing {
                    pair_id: &pair_id,
                    registration_token_hash: &sha256(&registration_token),
                    send_token_hash: &sha256(&send_token),
                    expires_at,
                }),
        )
        .map_err(|error| request_error("could not reach notification relay", &error))?,
    )?;

    save_secret(
        &pair_id,
        &DeviceSecret {
            master_key: master_key.clone(),
            send_token,
        },
    )?;
    state.pending = Some(PendingPairing {
        id: pair_id.clone(),
        expires_at,
    });
    save_state(&path, &state)?;

    let qr_payload = serde_json::to_string(&QrPayload {
        version: 1,
        relay_url: &relay,
        pair_id: &pair_id,
        registration_token: &registration_token,
        secret: &master_key,
        expires_at,
    })
    .map_err(|error| error.to_string())?;
    Ok(PairingStart {
        id: pair_id,
        qr_payload,
        expires_at,
    })
}

fn pair_poll_blocking(app: &AppHandle) -> Result<MobileStatus, String> {
    let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let path = state_path(app)?;
    let mut state = read_state(&path);
    let Some(pending) = state.pending.clone() else {
        return Ok(MobileStatus {
            relay_url: relay_url(),
            devices: state.devices,
            pending: None,
        });
    };
    if pending.expires_at <= now_ms() {
        state.pending = None;
        remove_secret(&pending.id);
        save_state(&path, &state)?;
        return Err("pairing code expired".into());
    }
    let secret = load_secret(&pending.id)?;
    let relay = relay_url();
    let poll: PairingPoll = checked(
        send_request(
            client()?
                .get(format!("{relay}/v1/pairings/{}", pending.id))
                .bearer_auth(&secret.send_token),
        )
        .map_err(|error| request_error("could not reach notification relay", &error))?,
    )?
    .json()
    .map_err(|error| error.to_string())?;

    if let Some(remote) = poll.device {
        let expected = pairing_proof(&secret.master_key, &pending.id, &remote.id, &remote.name)?;
        if expected != remote.proof {
            return Err("the paired phone did not prove possession of the QR secret".into());
        }
        state.devices.retain(|device| device.id != pending.id);
        state.devices.push(MobileDevice {
            id: pending.id,
            name: remote.name,
            paired_at: remote.paired_at,
            supports_gzip: false,
        });
        state.pending = None;
        save_state(&path, &state)?;
    }

    Ok(MobileStatus {
        relay_url: relay,
        devices: state.devices,
        pending: state.pending,
    })
}

fn remove_device_blocking(app: &AppHandle, id: &str) -> Result<MobileStatus, String> {
    let path = state_path(app)?;
    // Local removal is authoritative and idempotent. If the phone already
    // deleted the relay row, the sender credential necessarily returns 401.
    // A missing keyring item must not leave an undeletable row in Settings.
    if let Ok(secret) = load_secret(id) {
        let _ = send_request(
            client()?
                .delete(format!("{}/v1/pairings/{id}", relay_url()))
                .bearer_auth(secret.send_token),
        );
    }
    let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let mut state = read_state(&path);
    state.devices.retain(|device| device.id != id);
    if state
        .pending
        .as_ref()
        .is_some_and(|pending| pending.id == id)
    {
        state.pending = None;
    }
    remove_secret(id);
    save_state(&path, &state)?;
    Ok(build_mobile_status(state))
}

fn send_to_device(
    device: &MobileDevice,
    message: &CompletionMessage,
    sent_at: i64,
    message_id: &str,
) -> Result<(), String> {
    let secret = load_secret(&device.id)?;
    let agent = if message.agent.trim().is_empty() {
        "Agent".to_string()
    } else {
        truncate_utf8(message.agent.trim(), 80)
    };
    let project = if message.project.trim().is_empty() {
        "Duckweed".to_string()
    } else {
        truncate_utf8(message.project.trim(), 200)
    };
    let kind = if message.kind == "attention" {
        "attention"
    } else {
        "completed"
    };
    let response = message
        .response
        .as_deref()
        .map(|value| truncate_utf8(value, MAX_RESPONSE_BYTES));
    let preview_plain = bounded_preview_plaintext(
        message_id,
        sent_at,
        &agent,
        &project,
        kind,
        response.as_deref(),
        message.duration_ms,
        message.sound_cue,
        message.unread_on_desktop,
        message.terminal_id.as_deref(),
        message.completion_seq,
    )?;
    let full_plain = serde_json::to_vec(&PlainMessage {
        version: 1,
        id: message_id,
        sent_at,
        agent: &agent,
        project: &project,
        project_id: message.project_id.as_deref(),
        terminal_id: message.terminal_id.as_deref(),
        terminal_title: message.terminal_title.as_deref(),
        kind,
        response: response.as_deref(),
        duration_ms: message.duration_ms,
        sound_cue: message.sound_cue.filter(|cue| *cue < 6),
        unread_on_desktop: message.unread_on_desktop,
        completion_seq: message.completion_seq,
    })
    .map_err(|error| error.to_string())?;
    post_encrypted_message(
        &secret,
        &device.id,
        message_id,
        sent_at,
        None,
        &preview_plain,
        &full_plain,
        "could not send mobile notification",
    )
}

fn send_workspace_to_device(
    device: &MobileDevice,
    snapshot: &WorkspaceSnapshot,
    sent_at: i64,
    message_id: &str,
) -> Result<(), String> {
    let secret = load_secret(&device.id)?;
    // Workspace snapshots replace one another. Keep the identity stable for
    // this pairing so an offline phone retains only the newest pending state.
    let collapse_key = workspace_collapse_key(&device.id);
    let preview_plain = serde_json::to_vec(&serde_json::json!({
        "version": 1,
        "id": message_id,
        "sentAt": sent_at,
        "kind": "workspace",
    }))
    .map_err(|error| error.to_string())?;
    let full_plain = serde_json::to_vec(&PlainWorkspace {
        version: 1,
        id: message_id,
        sent_at,
        kind: "workspace",
        projects: &snapshot.projects,
        usage_limits: &snapshot.usage_limits,
        rejected_commands: snapshot.rejections_for(&device.id),
        max_images: MAX_PROMPT_IMAGES,
    })
    .map_err(|error| error.to_string())?;
    let wire_plain = if device_supports_gzip(device) {
        compress_if_smaller(&full_plain)
    } else {
        full_plain
    };
    if wire_plain.len() > MAX_WORKSPACE_PLAINTEXT_BYTES {
        return Err(format!(
            "mobile workspace exceeds the encrypted payload limit ({} bytes)",
            wire_plain.len()
        ));
    }
    post_encrypted_message(
        &secret,
        &device.id,
        message_id,
        sent_at,
        Some(&collapse_key),
        &preview_plain,
        &wire_plain,
        "could not send mobile workspace",
    )
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePromptTemplate {
    id: String,
    title: String,
    content: String,
    created_at: i64,
    updated_at: i64,
}

// Whole templates fit in an encrypted envelope, including worst-case JSON
// escaping. Never trim prompt content to fit a workspace or relay limit.
fn prompt_template_chunks(
    templates: &[MobilePromptTemplate],
) -> Result<Vec<Vec<MobilePromptTemplate>>, String> {
    if templates.len() > 200 {
        return Err("Too many prompt templates".into());
    }
    let mut chunks = vec![Vec::new()];
    let mut bytes = 0;
    for template in templates {
        if template.id.is_empty()
            || template.id.len() > 160
            || template.title.trim().is_empty()
            || template.content.trim().is_empty()
            || template.title.encode_utf16().count() > 80
            || template.content.encode_utf16().count() > 20_000
        {
            return Err("Invalid prompt template".into());
        }
        let size = serde_json::to_vec(template)
            .map_err(|e| e.to_string())?
            .len()
            + 1;
        if bytes + size > 200_000 {
            chunks.push(Vec::new());
            bytes = 0;
        }
        chunks.last_mut().unwrap().push(template.clone());
        bytes += size;
    }
    Ok(chunks)
}

fn prompt_templates_blocking(
    app: &AppHandle,
    templates: Vec<MobilePromptTemplate>,
) -> Result<SendResult, String> {
    let chunks = prompt_template_chunks(&templates)?;
    // Keep complete revisions ordered across windows and effect restarts.
    let mut sync_clock = PROMPT_SYNC_LOCK.get_or_init(|| Mutex::new(0)).lock().unwrap();
    *sync_clock = now_ms().max(*sync_clock + 1);
    let sent_at = *sync_clock;
    let state = load_state_locked(app)?;
    let revision = Uuid::new_v4().to_string();
    Ok(send_to_all_devices(&state.devices, |device| {
        let secret = load_secret(&device.id)?;
        for (index, templates) in chunks.iter().enumerate() {
            let message_id = Uuid::new_v4().to_string();
            let collapse_key = format!("prompt-templates:{}:{}", device.id, index);
            let preview_plain = serde_json::to_vec(&serde_json::json!({
                "version": 1, "id": message_id, "sentAt": sent_at, "kind": "prompt_templates",
            }))
            .map_err(|e| e.to_string())?;
            let full_plain = serde_json::to_vec(&serde_json::json!({
                "version": 1, "id": message_id, "sentAt": sent_at, "kind": "prompt_templates",
                "revision": revision, "part": index, "parts": chunks.len(), "templates": templates,
            }))
            .map_err(|e| e.to_string())?;
            if full_plain.len() > MAX_WORKSPACE_PLAINTEXT_BYTES {
                return Err("Prompt payload exceeds relay limit".into());
            }
            post_encrypted_message(
                &secret,
                &device.id,
                &message_id,
                sent_at,
                Some(&collapse_key),
                &preview_plain,
                &full_plain,
                "could not sync prompt templates",
            )?;
        }
        Ok(())
    }))
}

#[tauri::command]
pub async fn mobile_send_prompt_templates(
    app: AppHandle,
    templates: Vec<MobilePromptTemplate>,
) -> Result<SendResult, String> {
    blocking(move || prompt_templates_blocking(&app, templates)).await
}

fn experience_history_chunks(
    items: &[serde_json::Value],
    supports_gzip: bool,
) -> Result<Vec<Vec<serde_json::Value>>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    // Gzip typically achieves 4x-8x compression on agent JSON transcripts.
    // Pack up to ~550KB raw JSON per chunk when compressed, then shrink if any
    // low-entropy payload still compresses above the relay limit.
    let target_raw_bytes = if supports_gzip { 550_000 } else { 170_000 };
    let mut chunks: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut current: Vec<serde_json::Value> = Vec::new();
    let mut current_bytes = 0usize;

    for item in items {
        let size = serde_json::to_vec(item)
            .map_err(|error| error.to_string())?
            .len()
            + 1;
        if !current.is_empty() && current_bytes + size > target_raw_bytes {
            chunks.push(std::mem::take(&mut current));
            current_bytes = 0;
        }
        current.push(item.clone());
        current_bytes += size;
    }
    if !current.is_empty() {
        chunks.push(current);
    }

    if !supports_gzip {
        return Ok(chunks);
    }

    // Verify compressed size of each chunk and split any incompressible chunk.
    let mut verified: Vec<Vec<serde_json::Value>> = Vec::with_capacity(chunks.len());
    let mut queue = std::collections::VecDeque::from(chunks);
    while let Some(chunk) = queue.pop_front() {
        let raw = serde_json::to_vec(&chunk).map_err(|error| error.to_string())?;
        let wire = compress_if_smaller(&raw);
        if wire.len() <= MAX_EXPERIENCE_HISTORY_CHUNK_BYTES || chunk.len() <= 1 {
            if wire.len() <= MAX_EXPERIENCE_HISTORY_CHUNK_BYTES {
                verified.push(chunk);
            }
        } else {
            let mid = chunk.len() / 2;
            let (left, right) = chunk.split_at(mid);
            queue.push_front(right.to_vec());
            queue.push_front(left.to_vec());
        }
    }
    Ok(verified)
}

fn send_experience_history_to_device(
    device: &MobileDevice,
    batch: &ExperienceHistoryBatch,
    sent_at: i64,
    revision: &str,
) -> Result<(), String> {
    let gzip = device_supports_gzip(device);
    let chunks = experience_history_chunks(&batch.items, gzip)?;
    if chunks.is_empty() {
        return Ok(());
    }
    let secret = load_secret(&device.id)?;
    let total_chunks = chunks.len().min(200);
    for (index, items) in chunks.into_iter().take(total_chunks).enumerate() {
        let message_id = Uuid::new_v4().to_string();
        let collapse_key = format!("experience-history:{}:{}", device.id, index);
        let preview_plain = serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "id": message_id,
            "sentAt": sent_at,
            "kind": "experience_history",
        }))
        .map_err(|error| error.to_string())?;
        let full_plain = serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "id": message_id,
            "sentAt": sent_at,
            "kind": "experience_history",
            "terminalId": batch.terminal_id,
            "sessionId": batch.session_id,
            "conversationEpoch": batch.conversation_epoch,
            "revision": revision,
            "part": index,
            "parts": total_chunks,
            "items": items,
        }))
        .map_err(|error| error.to_string())?;
        let wire_plain = if gzip {
            compress_if_smaller(&full_plain)
        } else {
            full_plain
        };
        if wire_plain.len() > MAX_WORKSPACE_PLAINTEXT_BYTES {
            continue;
        }
        post_encrypted_message(
            &secret,
            &device.id,
            &message_id,
            sent_at,
            Some(&collapse_key),
            &preview_plain,
            &wire_plain,
            "could not send mobile conversation history",
        )?;
    }
    Ok(())
}

fn experience_history_blocking(
    app: &AppHandle,
    batch: ExperienceHistoryBatch,
) -> Result<SendResult, String> {
    if batch.terminal_id.trim().is_empty() || batch.items.is_empty() {
        return Ok(SendResult {
            sent: 0,
            failed: 0,
            errors: Vec::new(),
        });
    }
    let state = load_state_locked(app)?;
    let targets: Vec<&MobileDevice> = state
        .devices
        .iter()
        .filter(|device| {
            batch
                .device_id
                .as_deref()
                .map_or(true, |target| device.id == target)
        })
        .collect();
    let sent_at = now_ms();
    let revision = Uuid::new_v4().to_string();
    Ok(fan_out_devices(
        &targets,
        "Mobile history worker stopped",
        |device| send_experience_history_to_device(device, &batch, sent_at, &revision),
    ))
}

#[tauri::command]
pub async fn mobile_send_experience_history(
    app: AppHandle,
    batch: ExperienceHistoryBatch,
) -> Result<SendResult, String> {
    blocking(move || experience_history_blocking(&app, batch)).await
}

fn workspace_collapse_key(device_id: &str) -> String {
    format!("workspace:{device_id}")
}

fn send_presence_to_device(device: &MobileDevice, sent_at: i64) -> Result<(), String> {
    let secret = load_secret(&device.id)?;
    // Reusing one id makes the relay replace an unacknowledged heartbeat, so
    // an offline phone keeps only the latest presence payload.
    let message_id = &device.id;
    let plain = serde_json::to_vec(&PlainPresence {
        version: 1,
        id: message_id,
        sent_at,
        pair_id: &device.id,
        kind: "presence",
    })
    .map_err(|error| error.to_string())?;
    post_encrypted_message(
        &secret,
        &device.id,
        message_id,
        sent_at,
        Some(message_id),
        &plain,
        &plain,
        "could not send mobile presence",
    )
}

fn workspace_blocking(app: &AppHandle, snapshot: WorkspaceSnapshot) -> Result<SendResult, String> {
    let state = load_state_locked(app)?;
    let targets: Vec<&MobileDevice> = state.devices.iter().collect();
    let sent_at = now_ms();
    let message_id = Uuid::new_v4().to_string();
    Ok(fan_out_devices(
        &targets,
        "Mobile workspace worker stopped",
        |device| send_workspace_to_device(device, &snapshot, sent_at, &message_id),
    ))
}

fn presence_blocking(app: &AppHandle) -> Result<SendResult, String> {
    let state = load_state_locked(app)?;
    let sent_at = now_ms();
    Ok(send_to_all_devices(&state.devices, |device| {
        send_presence_to_device(device, sent_at)
    }))
}

#[derive(Debug)]
struct ScheduledCompletion {
    terminal_id: String,
    selected: bool,
    cancelled: Arc<AtomicBool>,
    timer: Option<tokio::task::AbortHandle>,
}

impl ScheduledCompletion {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        if let Some(timer) = &self.timer {
            timer.abort();
        }
    }
}

#[derive(Default)]
struct ScheduledCompletionRegistry {
    pending: HashMap<String, ScheduledCompletion>,
}

impl ScheduledCompletionRegistry {
    fn insert(&mut self, key: String, terminal_id: String, selected: bool) -> Arc<AtomicBool> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Some(previous) = self.pending.insert(
            key,
            ScheduledCompletion {
                terminal_id,
                selected,
                cancelled: cancelled.clone(),
                timer: None,
            },
        ) {
            previous.cancel();
        }
        cancelled
    }

    fn attach_timer(
        &mut self,
        key: &str,
        cancelled: &Arc<AtomicBool>,
        timer: tokio::task::AbortHandle,
    ) {
        if let Some(completion) = self.pending.get_mut(key).filter(|completion| {
            Arc::ptr_eq(&completion.cancelled, cancelled)
                && !completion.cancelled.load(Ordering::Acquire)
        }) {
            completion.timer = Some(timer);
        } else {
            // Cancellation or replacement can win before the timer is attached.
            timer.abort();
        }
    }

    fn cancel_terminal(&mut self, terminal_id: &str) {
        self.pending.retain(|_, completion| {
            if completion.terminal_id != terminal_id {
                return true;
            }
            completion.cancel();
            false
        });
    }

    fn cancel_key(&mut self, key: &str) {
        if let Some(completion) = self.pending.remove(key) {
            completion.cancel();
        }
    }

    fn cancel_selected(&mut self) {
        self.pending.retain(|_, completion| {
            if !completion.selected {
                return true;
            }
            completion.cancel();
            false
        });
    }

    fn take_if_active(&mut self, key: &str, cancelled: &Arc<AtomicBool>) -> bool {
        let active = self.pending.get(key).is_some_and(|completion| {
            Arc::ptr_eq(&completion.cancelled, cancelled)
                && !completion.cancelled.load(Ordering::Acquire)
        });
        if active {
            self.pending.remove(key);
        }
        active
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScheduledCompletionDelivery {
    key: String,
    terminal_id: String,
    selected: bool,
    completed_at: i64,
    result: SendResult,
}

fn scheduled_completions() -> &'static Mutex<ScheduledCompletionRegistry> {
    SCHEDULED_COMPLETIONS.get_or_init(|| Mutex::new(ScheduledCompletionRegistry::default()))
}

/// Keep mobile presence independent from WebView timers. Windows can suspend
/// animation frames and JavaScript intervals while the app is minimized, but
/// the native process remains responsible for the paired desktop connection.
pub fn start_presence_monitor(app: AppHandle) -> std::io::Result<()> {
    let tick_app = app.clone();
    std::thread::Builder::new()
        .name("mobile-sync-tick".into())
        .spawn(move || {
            let mut paired = None;
            let mut last_status_check = std::time::Instant::now() - Duration::from_secs(10);
            loop {
                // Check stored pairing status periodically instead of hitting
                // disk every 300ms while actively streaming to a phone.
                if paired.is_none() || last_status_check.elapsed() >= Duration::from_millis(1_200) {
                    last_status_check = std::time::Instant::now();
                    let current = state_path(&tick_app).ok().and_then(|path| {
                        let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
                        stored_pairing_status(&path)
                    });
                    if let Some(current) = current {
                        if paired != Some(current) {
                            paired = Some(current);
                            let _ = tick_app.emit("mobile:devices-changed", current);
                        }
                    }
                }
                // Native events keep input and queued workspace updates moving
                // while Windows throttles a minimized WebView's JavaScript timers.
                if paired == Some(true) {
                    let _ = tick_app.emit("mobile:sync-tick", ());
                }
                std::thread::sleep(sync_tick_interval());
            }
        })?;
    std::thread::Builder::new()
        .name("mobile-presence".into())
        .spawn(move || loop {
            let started = std::time::Instant::now();
            if let Ok(result) = presence_blocking(&app) {
                if result.failed > 0 {
                    eprintln!("mobile presence sync: {}", result.errors.join("; "));
                }
            }
            std::thread::sleep(PRESENCE_INTERVAL.saturating_sub(started.elapsed()));
        })?;
    Ok(())
}

fn poll_commands_blocking(app: &AppHandle) -> Result<Vec<RemoteCommand>, String> {
    let path = state_path(app)?;
    let state = {
        let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        read_state(&path)
    };
    let mut commands = Vec::new();
    let mut newly_gzip_devices = Vec::new();
    std::thread::scope(|scope| {
        let jobs: Vec<_> = state
            .devices
            .iter()
            .map(|device| scope.spawn(move || (device.id.clone(), device.name.clone(), device.supports_gzip, poll_device_commands(device))))
            .collect();
        for job in jobs {
            match job.join() {
                Ok((id, _, already_gzip, Ok((found, saw_gzip)))) => {
                    if saw_gzip && !already_gzip {
                        newly_gzip_devices.push(id);
                    }
                    commands.extend(found);
                }
                Ok((_, name, _, Err(error))) => eprintln!("mobile commands for {name}: {error}"),
                Err(_) => eprintln!("mobile command worker stopped"),
            }
        }
    });
    if !commands.is_empty() {
        mark_mobile_activity();
    }
    if !newly_gzip_devices.is_empty() {
        let _guard = FILE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let mut stored = read_state(&path);
        let mut changed = false;
        for device in &mut stored.devices {
            if newly_gzip_devices.iter().any(|id| id == &device.id) && !device.supports_gzip {
                device.supports_gzip = true;
                changed = true;
            }
        }
        if changed {
            let _ = save_state(&path, &stored);
        }
    }
    Ok(commands)
}

fn poll_device_commands(device: &MobileDevice) -> Result<(Vec<RemoteCommand>, bool), String> {
    let mut commands = Vec::new();
    let mut saw_gzip = false;
    let mut stored_parts = Vec::new();
    // A temporary keyring failure must not turn into an implicit unpair.
    // Sending and polling can recover as soon as the credential store does.
    let secret = load_secret(&device.id)?;
    let response = send_request(
        client()?
            .get(format!(
                "{}/v1/pairings/{}/commands",
                relay_url(),
                device.id
            ))
            .bearer_auth(&secret.send_token),
    )
    .map_err(|error| request_error("could not poll mobile commands", &error))?;
    if pairing_is_gone(response.status()) {
        // The phone may have removed the relay row, or the relay may be
        // between deployments. Keep the local credential until the user
        // explicitly removes the device from Settings.
        return Ok((Vec::new(), false));
    }
    let list: RemoteCommandList = checked(response)?
        .json()
        .map_err(|error| error.to_string())?;
    for remote in list.commands {
        let plain = decrypt(
            &secret.master_key,
            &device.id,
            &remote.command_id,
            "command",
            &remote.payload,
        )?;
        let command: PlainRemoteCommand =
            serde_json::from_slice(&plain).map_err(|error| error.to_string())?;
        if command.version != 1 || command.id != remote.command_id {
            continue;
        }
        if !command.is_valid() {
            continue;
        }
        if command.kind == "image_part" {
            let parent = command.parent_id.unwrap_or_default();
            image_parts().add(&device.id, &parent, command.images, Instant::now());
            stored_parts.push(remote.command_id);
            continue;
        }
        let (images, missing_images) = if command.image_ids.is_empty() {
            (command.images, false)
        } else {
            match image_parts().resolve(&device.id, &remote.command_id, &command.image_ids) {
                Some(images) => (images, false),
                None => (Vec::new(), true),
            }
        };
        let supports_gzip = command.caps.iter().any(|cap| cap == "gzip");
        if supports_gzip {
            saw_gzip = true;
            if let Ok(mut caps) = device_gzip_caps().lock() {
                caps.insert(device.id.clone());
            }
        }
        commands.push(RemoteCommand {
            device_id: device.id.clone(),
            command_id: remote.command_id,
            kind: command.kind,
            terminal_id: command.terminal_id,
            project_id: command.project_id,
            expected_mode: command.expected_mode,
            text: command.text,
            permission_id: command.permission_id,
            option_id: command.option_id,
            completion_seq: command.completion_seq,
            answers: command.answers,
            agent: command.agent,
            images,
            missing_images,
            action: command.action,
            value: command.value,
            scheduled_at: command.scheduled_at,
            target_terminal_id: command.target_terminal_id,
            supports_gzip: supports_gzip || device_supports_gzip(device),
        });
    }
    if !stored_parts.is_empty() {
        // The prompt follows its images, so keep polling quickly. Clear the
        // stored parts from the relay so later polls do not download them again.
        mark_mobile_activity();
        std::thread::scope(|scope| {
            for part in &stored_parts {
                scope.spawn(move || {
                    if let Err(error) = ack_command_blocking(&device.id, part) {
                        eprintln!("mobile image part: {error}");
                    }
                });
            }
        });
    }
    Ok((commands, saw_gzip))
}

fn ack_command_blocking(device_id: &str, command_id: &str) -> Result<(), String> {
    let secret = load_secret(device_id)?;
    checked(
        send_request(
            client()?
                .delete(format!(
                    "{}/v1/pairings/{device_id}/commands/{command_id}",
                    relay_url()
                ))
                .bearer_auth(secret.send_token),
        )
        .map_err(|error| request_error("could not acknowledge mobile command", &error))?,
    )?;
    image_parts().remove(device_id, command_id);
    Ok(())
}

fn send_blocking(app: &AppHandle, message: CompletionMessage) -> Result<SendResult, String> {
    let state = load_state_locked(app)?;
    let sent_at = now_ms();
    let message_id = Uuid::new_v4().to_string();
    Ok(send_to_all_devices(&state.devices, |device| {
        send_to_device(device, &message, sent_at, &message_id)
    }))
}

fn schedule_completion(
    app: AppHandle,
    key: String,
    message: CompletionMessage,
    delay_ms: u64,
    selected: bool,
    completed_at: i64,
) -> Result<(), String> {
    if key.trim().is_empty() || key.len() > 512 {
        return Err("invalid mobile completion key".into());
    }
    if delay_ms > 5 * 60 * 1000 {
        return Err("mobile completion delay is too long".into());
    }
    let terminal_id = message
        .terminal_id
        .clone()
        .filter(|id| !id.trim().is_empty())
        .ok_or("scheduled mobile completion requires a terminal")?;
    let mut registry = scheduled_completions().lock().unwrap();
    let cancelled = registry.insert(key.clone(), terminal_id.clone(), selected);
    let timer_cancelled = cancelled.clone();
    let timer_key = key.clone();
    let timer = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        let active = scheduled_completions()
            .lock()
            .unwrap()
            .take_if_active(&timer_key, &timer_cancelled);
        if !active {
            return;
        }
        // HTTP and credential-store access stay off the shared async threads.
        // Blocking work starts only after the cancellable delay has elapsed.
        let _ = crate::memory::blocking(move || {
            let result = match send_blocking(&app, message) {
                Ok(result) => result,
                Err(error) => SendResult {
                    sent: 0,
                    failed: 1,
                    errors: vec![error],
                },
            };
            let _ = app.emit(
                "mobile:completion-delivered",
                ScheduledCompletionDelivery {
                    key: timer_key,
                    terminal_id,
                    selected,
                    completed_at,
                    result,
                },
            );
        })
        .await;
    });
    registry.attach_timer(&key, &cancelled, timer.inner().abort_handle());
    Ok(())
}

async fn blocking<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    crate::memory::blocking(job).await?
}

#[tauri::command]
pub async fn mobile_status(app: AppHandle) -> Result<MobileStatus, String> {
    blocking(move || status_blocking(&app)).await
}

#[tauri::command]
pub async fn mobile_pair_start(app: AppHandle) -> Result<PairingStart, String> {
    blocking(move || pair_start_blocking(&app)).await
}

#[tauri::command]
pub async fn mobile_pair_poll(app: AppHandle) -> Result<MobileStatus, String> {
    blocking(move || pair_poll_blocking(&app)).await
}

#[tauri::command]
pub async fn mobile_device_remove(app: AppHandle, id: String) -> Result<MobileStatus, String> {
    blocking(move || remove_device_blocking(&app, &id)).await
}

#[tauri::command]
pub fn mobile_schedule_completion(
    app: AppHandle,
    key: String,
    message: CompletionMessage,
    delay_ms: u64,
    selected: bool,
    completed_at: i64,
) -> Result<(), String> {
    schedule_completion(app, key, message, delay_ms, selected, completed_at)
}

#[tauri::command]
pub fn mobile_cancel_terminal_completions(terminal_id: String) {
    scheduled_completions()
        .lock()
        .unwrap()
        .cancel_terminal(&terminal_id);
}

#[tauri::command]
pub fn mobile_cancel_completion(key: String) {
    scheduled_completions().lock().unwrap().cancel_key(&key);
}

#[tauri::command]
pub fn mobile_cancel_selected_completions() {
    scheduled_completions().lock().unwrap().cancel_selected();
}

#[tauri::command]
pub async fn mobile_send_workspace(
    app: AppHandle,
    snapshot: WorkspaceSnapshot,
) -> Result<SendResult, String> {
    blocking(move || workspace_blocking(&app, snapshot)).await
}

#[tauri::command]
pub async fn mobile_poll_commands(app: AppHandle) -> Result<Vec<RemoteCommand>, String> {
    blocking(move || poll_commands_blocking(&app)).await
}

#[tauri::command]
pub async fn mobile_ack_command(device_id: String, command_id: String) -> Result<(), String> {
    blocking(move || ack_command_blocking(&device_id, &command_id)).await
}

#[tauri::command]
pub async fn mobile_send_test(app: AppHandle) -> Result<SendResult, String> {
    blocking(move || {
        send_blocking(
            &app,
            CompletionMessage {
                agent: "Duckweed".into(),
                project: "Mobile notifications".into(),
                project_id: None,
                terminal_id: None,
                terminal_title: None,
                kind: "completed".into(),
                response: Some(
                    "Pairing works. Future agent responses will appear here securely.".into(),
                ),
                duration_ms: None,
                sound_cue: Some(0),
                unread_on_desktop: true,
                completion_seq: None,
            },
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{
        bounded_preview_plaintext, client, decrypt, encrypt, encrypt_with_nonce,
        encrypted_ciphertext_len, pairing_is_gone, pairing_proof, stored_pairing_status,
        truncate_utf8, workspace_collapse_key, PlainRemoteCommand, ScheduledCompletionRegistry,
        ImageParts, RemoteImageAttachment, WorkspaceUsageLimit, IMAGE_PARTS_TTL, MAX_IMAGE_PART_GROUPS,
        MAX_PREVIEW_CIPHERTEXT, MAX_PROMPT_IMAGES, MAX_WORKSPACE_PLAINTEXT_BYTES,
    };
    use std::time::{Duration, Instant};

    #[test]
    fn selected_activity_cancels_only_selected_mobile_completions() {
        let mut registry = ScheduledCompletionRegistry::default();
        let background = registry.insert("background".into(), "term-1".into(), false);
        let selected = registry.insert("selected".into(), "term-2".into(), true);

        registry.cancel_selected();

        assert!(!registry.take_if_active("selected", &selected));
        assert!(registry.take_if_active("background", &background));
    }

    #[test]
    fn reviewing_a_terminal_cancels_its_native_mobile_delay() {
        let mut registry = ScheduledCompletionRegistry::default();
        let reviewed = registry.insert("reviewed".into(), "term-1".into(), false);
        let untouched = registry.insert("untouched".into(), "term-2".into(), false);

        registry.cancel_terminal("term-1");

        assert!(!registry.take_if_active("reviewed", &reviewed));
        assert!(registry.take_if_active("untouched", &untouched));
    }

    #[test]
    fn replaced_completion_cannot_take_or_cancel_the_new_generation() {
        let mut registry = ScheduledCompletionRegistry::default();
        let previous = registry.insert("same".into(), "term-1".into(), false);
        let current = registry.insert("same".into(), "term-1".into(), false);
        assert!(previous.load(std::sync::atomic::Ordering::Acquire));
        assert!(!registry.take_if_active("same", &previous));
        assert!(registry.take_if_active("same", &current));
    }

    #[test]
    fn cancelled_delay_releases_its_captured_payload_immediately() {
        struct Payload(std::sync::mpsc::Sender<()>);
        impl Drop for Payload {
            fn drop(&mut self) {
                let _ = self.0.send(());
            }
        }
        let (released, received) = std::sync::mpsc::channel();
        let payload = Payload(released);
        let timer = tauri::async_runtime::spawn(async move {
            let _payload = payload;
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
        });
        let mut registry = ScheduledCompletionRegistry::default();
        let cancelled = registry.insert("delay".into(), "term-1".into(), false);
        registry.attach_timer("delay", &cancelled, timer.inner().abort_handle());
        registry.cancel_terminal("term-1");
        received
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        assert!(!registry.take_if_active("delay", &cancelled));
    }

    #[test]
    fn stored_pairing_changes_preserve_last_known_status_on_transient_errors() {
        let directory =
            std::env::temp_dir().join(format!("duckweed-mobile-pairing-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("mobile.json");
        assert_eq!(stored_pairing_status(&path), Some(false));
        std::fs::write(path.with_extension("json.tmp"), "{}").unwrap();
        assert_eq!(stored_pairing_status(&path), None);
        std::fs::remove_file(path.with_extension("json.tmp")).unwrap();
        std::fs::write(
            &path,
            r#"{"devices":[{"id":"phone","name":"Phone","pairedAt":1}]}"#,
        )
        .unwrap();
        assert_eq!(stored_pairing_status(&path), Some(true));
        std::fs::write(&path, "damaged").unwrap();
        assert_eq!(stored_pairing_status(&path), None);
        assert_eq!(stored_pairing_status(&directory), None);
        std::fs::write(&path, r#"{"devices":[]}"#).unwrap();
        assert_eq!(stored_pairing_status(&path), Some(false));
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn workspace_usage_limits_keep_the_desktop_forecast() {
        let limit: WorkspaceUsageLimit = serde_json::from_str(
            r#"{
                "id":"weekly",
                "label":"7-day limit",
                "percent":16.0,
                "resetsAt":1800000000000,
                "usageHoursLeft":12.5,
                "perHour":0.3,
                "projectedPercent":40.0,
                "runsOutAt":1803600000000,
                "basis":"recent"
            }"#,
        )
        .unwrap();
        assert_eq!(limit.usage_hours_left, Some(12.5));
        assert_eq!(limit.per_hour, Some(0.3));
        assert_eq!(limit.projected_percent, Some(40.0));
        assert_eq!(limit.runs_out_at, Some(1_803_600_000_000));
        assert_eq!(limit.basis.as_deref(), Some("recent"));

        let encoded = serde_json::to_value(&limit).unwrap();
        assert_eq!(encoded["perHour"], 0.3);
        assert_eq!(encoded["projectedPercent"], 40.0);
        assert_eq!(encoded["runsOutAt"], 1_803_600_000_000i64);
        assert_eq!(encoded["basis"], "recent");
    }

    #[test]
    fn mobile_requests_reuse_one_connection_pool() {
        assert!(std::ptr::eq(client().unwrap(), client().unwrap()));
    }

    #[test]
    fn pairing_proof_binds_the_phone_identity() {
        let secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let proof = pairing_proof(secret, "pair", "phone", "Pixel").unwrap();
        assert_ne!(
            proof,
            pairing_proof(secret, "pair", "other", "Pixel").unwrap()
        );
    }

    #[test]
    fn encrypted_envelopes_use_fresh_nonces() {
        let secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let first = encrypt(secret, "pair", "message", "payload", b"hello").unwrap();
        let second = encrypt(secret, "pair", "message", "payload", b"hello").unwrap();
        assert_ne!(first.nonce, second.nonce);
        assert_ne!(first.ciphertext, second.ciphertext);
    }

    #[test]
    fn encrypted_remote_commands_round_trip() {
        let secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let pair = "pair";
        let id = "00000000-0000-4000-8000-000000000001";
        let plain = br#"{"version":1,"kind":"input","text":"continue"}"#;
        let envelope = encrypt(secret, pair, id, "command", plain).unwrap();
        assert_eq!(
            decrypt(secret, pair, id, "command", &envelope).unwrap(),
            plain
        );
    }

    #[test]
    fn agent_controls_require_a_target_and_valid_action_arguments() {
        let valid = |fields: serde_json::Value| {
            let command: PlainRemoteCommand = serde_json::from_value(fields).unwrap();
            command.is_valid()
        };
        let base = serde_json::json!({ "version": 1, "id": "control", "kind": "agent_control", "terminalId": "term" });
        for action in ["interrupt", "history", "new_chat", "cancel_schedule", "close_side"] {
            let mut fields = base.clone();
            fields["action"] = action.into();
            assert!(valid(fields));
        }
        {
            let mut fields = base.clone();
            fields["action"] = "fast".into();
            assert!(!valid(fields.clone()));
            for value in ["on", "off", "invalid"] {
                fields["value"] = value.into();
                assert_eq!(valid(fields.clone()), value != "invalid");
            }
        }
        let mut effort = base.clone();
        effort["action"] = "effort".into();
        effort["value"] = "persistent".into();
        assert!(valid(effort.clone()));
        effort["action"] = "persistent".into();
        effort["value"] = "on".into();
        assert!(!valid(effort));
        for action in ["model", "effort", "resume"] {
            let mut fields = base.clone();
            fields["action"] = action.into();
            assert!(!valid(fields.clone()));
            fields["value"] = "real-choice".into();
            assert!(valid(fields));
        }
        let mut fields = base.clone();
        fields["action"] = "schedule".into();
        fields["scheduledAt"] = 1234.into();
        assert!(!valid(fields.clone()));
        fields["text"] = "Follow up".into();
        assert!(valid(fields.clone()));
        fields["terminalId"] = "".into();
        assert!(!valid(fields));
        let mut fields = base.clone();
        fields["action"] = "side".into();
        assert!(!valid(fields.clone()));
        fields["text"] = "   ".into();
        assert!(!valid(fields.clone()));
        fields["text"] = "Which file was that?".into();
        assert!(valid(fields));
        let mut fields = base;
        fields["action"] = "arbitrary-action".into();
        assert!(!valid(fields));
    }

    #[test]
    fn inbox_commands_require_a_target_and_a_known_action() {
        let valid = |fields: serde_json::Value| {
            serde_json::from_value::<PlainRemoteCommand>(fields)
                .unwrap()
                .is_valid()
        };
        let base = serde_json::json!({ "version": 1, "id": "inbox", "kind": "inbox", "terminalId": "term" });
        for action in ["settle", "unread"] {
            let mut fields = base.clone();
            fields["action"] = action.into();
            assert!(valid(fields.clone()));
            fields["terminalId"] = "".into();
            assert!(!valid(fields));
        }
        assert!(!valid(base.clone()));
        let mut fields = base;
        fields["action"] = "close".into();
        assert!(!valid(fields));
    }

    #[test]
    fn remote_input_allows_legacy_or_known_target_modes() {
        let mut fields = serde_json::json!({
            "version": 1, "id": "input", "kind": "input", "terminalId": "term", "text": "continue"
        });
        let valid = |value| {
            serde_json::from_value::<PlainRemoteCommand>(value)
                .unwrap()
                .is_valid()
        };
        assert!(valid(fields.clone()));
        for mode in ["conversation", "terminal"] {
            fields["expectedMode"] = mode.into();
            assert!(valid(fields.clone()));
        }
        fields["expectedMode"] = "other".into();
        assert!(!valid(fields));
    }

    #[test]
    fn command_rejections_only_reach_the_requesting_phone() {
        let snapshot: super::WorkspaceSnapshot = serde_json::from_value(serde_json::json!({
            "projects": [],
            "rejectedCommands": [
                {"deviceId": "phone1", "commandId": "abc", "reason": "This thread closed."},
                {"deviceId": "phone2", "commandId": "def", "reason": "The folder is unavailable."}
            ]
        }))
        .unwrap();
        let rows = snapshot.rejections_for("phone2");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].command_id, "def");
        assert!(snapshot.rejections_for("phone3").is_empty());
    }

    #[test]
    fn workspace_keeps_project_appearance_and_reviewed_inbox_state() {
        let snapshot: super::WorkspaceSnapshot = serde_json::from_value(serde_json::json!({
            "projects": [{
                "id": "project:1", "name": "Alias", "path": "/example",
                "icon": "rocket", "available": true, "pinned": true,
                "terminals": [{
                    "id": "term", "title": "Thread", "shell": "sh", "status": "idle",
                    "pinned": true, "inbox": true, "unreadOnDesktop": false, "backgroundWait": true
                }, {
                    "id": "marked", "title": "Marked", "shell": "sh", "status": "idle",
                    "unreadOnDesktop": true, "markedUnread": true
                }, {
                    "id": "other", "title": "Other", "shell": "sh", "status": "idle"
                }]
            }]
        }))
        .unwrap();
        let wire = serde_json::to_value(snapshot).unwrap();
        let project = &wire["projects"][0];
        assert_eq!(project["icon"], "rocket");
        assert_eq!(project["available"], true);
        assert_eq!(project["pinned"], true);
        assert_eq!(project["terminals"][0]["inbox"], true);
        assert_eq!(project["terminals"][0]["pinned"], true);
        assert_eq!(project["terminals"][0]["unreadOnDesktop"], false);
        assert_eq!(project["terminals"][0]["backgroundWait"], true);
        assert!(project["terminals"][0].get("markedUnread").is_none());
        assert_eq!(project["terminals"][1]["markedUnread"], true);
        assert!(project["terminals"][2].get("backgroundWait").is_none());
    }

    #[test]
    fn refresh_commands_do_not_require_terminal_input() {
        let command: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"refresh"}"#,
        )
        .unwrap();
        assert_eq!(command.kind, "refresh");
        assert!(command.terminal_id.is_none());
        assert!(command.text.is_none());
        assert!(command.is_valid());
    }

    #[test]
    fn approval_commands_require_the_exact_pending_decision_identity() {
        let valid: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"approval","terminalId":"term-1","permissionId":"permission-1","optionId":"allow-once"}"#,
        )
        .unwrap();
        assert!(valid.is_valid());

        let missing_option: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"approval","terminalId":"term-1","permissionId":"permission-1"}"#,
        )
        .unwrap();
        assert!(!missing_option.is_valid());
    }

    #[test]
    fn read_commands_target_one_terminal_completion() {
        let valid: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"read","terminalId":"term-1","completionSeq":7}"#,
        )
        .unwrap();
        assert!(valid.is_valid());
        assert_eq!(valid.completion_seq, Some(7));

        let missing_terminal: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"read","completionSeq":7}"#,
        )
        .unwrap();
        assert!(!missing_terminal.is_valid());
    }

    #[test]
    fn question_commands_carry_structured_answers_or_an_explicit_skip() {
        let answered: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"question","terminalId":"term-1","permissionId":"permission-1","answers":[{"questionId":"q0","labels":["PostgreSQL"],"custom":"Use the existing cluster"}]}"#,
        )
        .unwrap();
        assert!(answered.is_valid());

        let skipped: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"question","terminalId":"term-1","permissionId":"permission-1","answers":[]}"#,
        )
        .unwrap();
        assert!(skipped.is_valid());

        let empty_answer: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"question","terminalId":"term-1","permissionId":"permission-1","answers":[{"questionId":"q0","labels":[],"custom":"  "}]}"#,
        )
        .unwrap();
        assert!(!empty_answer.is_valid());
    }

    #[test]
    fn image_commands_require_a_bounded_supported_data_url() {
        let valid: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"input","terminalId":"term-1","text":"","images":[{"id":"image-1","name":"shot.png","mimeType":"image/png","dataUrl":"data:image/png;base64,AA","size":1}]}"#,
        )
        .unwrap();
        assert!(valid.is_valid());

        let unsupported: PlainRemoteCommand = serde_json::from_str(
            r#"{"version":1,"id":"00000000-0000-4000-8000-000000000001","kind":"input","terminalId":"term-1","images":[{"id":"image-1","name":"shot.svg","mimeType":"image/svg+xml","dataUrl":"data:image/svg+xml;base64,AA","size":1}]}"#,
        )
        .unwrap();
        assert!(!unsupported.is_valid());
    }

    fn remote_image(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "name": "shot.png", "mimeType": "image/png",
            "dataUrl": "data:image/png;base64,AA", "size": 1
        })
    }

    #[test]
    fn prompts_accept_as_many_images_as_the_desktop_composer() {
        let valid = |fields: serde_json::Value| {
            serde_json::from_value::<PlainRemoteCommand>(fields)
                .unwrap()
                .is_valid()
        };
        let ids = |count: usize| (0..count).map(|index| format!("image-{index}")).collect::<Vec<_>>();
        let input = |count: usize| {
            serde_json::json!({
                "version": 1, "id": "prompt", "kind": "input", "terminalId": "term", "imageIds": ids(count)
            })
        };
        assert!(valid(input(MAX_PROMPT_IMAGES)));
        assert!(!valid(input(MAX_PROMPT_IMAGES + 1)));
        assert!(!valid(input(0)));

        let mut schedule = input(MAX_PROMPT_IMAGES);
        schedule["kind"] = "agent_control".into();
        schedule["action"] = "schedule".into();
        schedule["scheduledAt"] = 1.into();
        assert!(valid(schedule));

        let mut part = serde_json::json!({
            "version": 1, "id": "part", "kind": "image_part", "parentId": "prompt", "images": [remote_image("image-0")]
        });
        assert!(valid(part.clone()));
        part["parentId"] = "".into();
        assert!(!valid(part.clone()));
        part["parentId"] = "prompt".into();
        part["images"] = serde_json::json!([]);
        assert!(!valid(part));
    }

    #[test]
    fn image_parts_rebuild_the_prompt_in_order_or_report_a_gap() {
        let image = |id: &str| serde_json::from_value::<RemoteImageAttachment>(remote_image(id)).unwrap();
        let ids = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
        let start = Instant::now();
        let mut parts = ImageParts::default();
        parts.add("phone", "prompt", vec![image("b")], start);
        parts.add("phone", "prompt", vec![image("a"), image("c")], start);
        // A resent part replaces its earlier copy.
        parts.add("phone", "prompt", vec![image("c")], start);

        let order = ids(&["a", "b", "c"]);
        // A prompt that waits for its agent resolves again on the next poll.
        for _ in 0..2 {
            let found = parts.resolve("phone", "prompt", &order).unwrap();
            assert_eq!(found.iter().map(|image| image.id.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        }
        assert!(parts.resolve("phone", "prompt", &ids(&["a", "missing"])).is_none());
        assert!(parts.resolve("other-phone", "prompt", &order).is_none());

        parts.remove("phone", "prompt");
        assert!(parts.resolve("phone", "prompt", &order).is_none());
    }

    #[test]
    fn abandoned_image_parts_expire_and_stay_bounded() {
        let image = || serde_json::from_value::<RemoteImageAttachment>(remote_image("a")).unwrap();
        let start = Instant::now();
        let mut parts = ImageParts::default();
        for index in 0..=MAX_IMAGE_PART_GROUPS {
            let at = start + Duration::from_secs(index as u64);
            parts.add("phone", &format!("prompt-{index}"), vec![image()], at);
        }
        assert_eq!(parts.groups.len(), MAX_IMAGE_PART_GROUPS);
        assert!(parts.resolve("phone", "prompt-0", &["a".to_string()]).is_none());

        parts.add("phone", "later", vec![image()], start + IMAGE_PARTS_TTL * 2);
        assert_eq!(parts.groups.len(), 1);
    }

    #[test]
    fn only_explicit_removal_may_prune_a_local_pairing() {
        // 401 can mean a credential-store mismatch or another recoverable
        // authentication problem. Only an explicit missing/expired row is
        // authoritative enough to erase local pairing state.
        assert!(!pairing_is_gone(reqwest::StatusCode::UNAUTHORIZED));
        assert!(pairing_is_gone(reqwest::StatusCode::NOT_FOUND));
        assert!(pairing_is_gone(reqwest::StatusCode::GONE));
        assert!(!pairing_is_gone(reqwest::StatusCode::SERVICE_UNAVAILABLE));
    }

    #[test]
    fn encryption_matches_the_android_test_vector() {
        let envelope = encrypt_with_nonce(
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "pair-vector",
            "00000000-0000-4000-8000-000000000001",
            "payload",
            br#"{"version":1,"project":"Duckweed"}"#,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        )
        .unwrap();
        assert_eq!(envelope.nonce, "AAECAwQFBgcICQoL");
        assert_eq!(
            envelope.ciphertext,
            "-THbvBtozACwNq8TVDZDL57l0-PY1uxSEq8aEX34X-nJx7giYUPOy-twOsawTfB1QcQ"
        );
    }

    #[test]
    fn response_limits_are_unicode_safe() {
        assert_eq!(truncate_utf8("abcdef", 5), "ab…");
        assert_eq!(truncate_utf8("🦆ponds", 8), "🦆p…");
        assert!(truncate_utf8("🦆ponds", 8).len() <= 8);
    }

    #[test]
    fn preview_limit_includes_json_escaping_and_encryption_encoding() {
        let response = "\u{0000}".repeat(960);
        let plain = bounded_preview_plaintext(
            "00000000-0000-4000-8000-000000000001",
            1_700_000_000_000,
            "Codex",
            "Duckweed",
            "completed",
            Some(&response),
            Some(42),
            Some(3),
            true,
            Some("term-1"),
            Some(7),
        )
        .unwrap();
        let decoded: serde_json::Value = serde_json::from_slice(&plain).unwrap();
        let preview_response = decoded["response"].as_str().unwrap();
        assert_eq!(decoded["unreadOnDesktop"], true);
        assert_eq!(decoded["terminalId"], "term-1");
        assert_eq!(decoded["completionSeq"], 7);
        let envelope = encrypt(
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "pair",
            "00000000-0000-4000-8000-000000000001",
            "preview",
            &plain,
        )
        .unwrap();

        assert!(preview_response.len() < response.len());
        assert_eq!(
            envelope.ciphertext.len(),
            encrypted_ciphertext_len(plain.len())
        );
        assert!(envelope.ciphertext.len() <= MAX_PREVIEW_CIPHERTEXT);
    }

    #[test]
    fn workspace_plaintext_budget_stays_inside_the_relay_ciphertext_limit() {
        assert!(encrypted_ciphertext_len(MAX_WORKSPACE_PLAINTEXT_BYTES) <= 320_000);
    }

    #[test]
    fn workspace_snapshots_collapse_per_pairing() {
        assert_eq!(
            workspace_collapse_key("phone-one"),
            workspace_collapse_key("phone-one")
        );
        assert_ne!(
            workspace_collapse_key("phone-one"),
            workspace_collapse_key("phone-two")
        );
    }

    #[test]
    fn gzip_compression_shrinks_transcripts_and_round_trips() {
        use std::io::Read as _;
        let payload = serde_json::json!({
            "version": 1,
            "kind": "workspace",
            "text": "Repeated assistant response line for mobile sync.\n".repeat(400),
        });
        let raw = serde_json::to_vec(&payload).unwrap();
        let compressed = super::compress_if_smaller(&raw);
        assert!(compressed.len() < raw.len() / 5);
        assert_eq!(&compressed[..2], &[0x1f, 0x8b]);
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(compressed.as_slice())
            .read_to_end(&mut decoded)
            .unwrap();
        assert_eq!(decoded, raw);
    }

    #[test]
    fn experience_history_chunks_keep_every_item_under_budget() {
        let items: Vec<serde_json::Value> = (0..120)
            .map(|index| {
                serde_json::json!({
                    "kind": "assistant",
                    "id": format!("item-{index}"),
                    "at": index,
                    "text": format!("Message {index}: {}", "detailed explanation ".repeat(120)),
                })
            })
            .collect();
        let chunks = super::experience_history_chunks(&items, true).unwrap();
        assert!(!chunks.is_empty());
        assert_eq!(chunks.iter().map(Vec::len).sum::<usize>(), items.len());
        for chunk in &chunks {
            let raw = serde_json::to_vec(chunk).unwrap();
            let wire = super::compress_if_smaller(&raw);
            assert!(wire.len() <= super::MAX_EXPERIENCE_HISTORY_CHUNK_BYTES);
        }
    }
}

#[cfg(test)]
mod prompt_template_tests {
    use super::*;
    #[test]
    fn chunks_preserve_full_text_under_the_encrypted_payload_budget() {
        let templates: Vec<_> = (0..200)
            .map(|index| MobilePromptTemplate {
                id: format!("prompt-{index}"),
                title: "Review".into(),
                content: "\u{0001}".repeat(20_000),
                created_at: 1,
                updated_at: 2,
            })
            .collect();
        let chunks = prompt_template_chunks(&templates).unwrap();
        assert_eq!(chunks.len(), 200);
        for chunk in &chunks {
            assert!(serde_json::to_vec(chunk).unwrap().len() < 200_000);
        }
        let flattened: Vec<_> = chunks.into_iter().flatten().collect();
        assert_eq!(
            serde_json::to_value(flattened).unwrap(),
            serde_json::to_value(templates).unwrap()
        );
    }
    #[test]
    fn empty_library_sends_a_part_to_clear_mobile_templates() {
        let chunks = prompt_template_chunks(&[]).unwrap();
        assert_eq!(chunks.len(), 1);
        assert!(chunks[0].is_empty());
    }
    #[test]
    fn invalid_templates_are_rejected_instead_of_truncated() {
        let template = MobilePromptTemplate {
            id: "p".into(),
            title: "Test".into(),
            content: "a".repeat(20_001),
            created_at: 1,
            updated_at: 2,
        };
        assert!(prompt_template_chunks(&[template]).is_err());
    }
}
