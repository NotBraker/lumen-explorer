//! IPC contract shared with the frontend (`src/api.ts`). Field names are
//! serialized in camelCase. Keep both files in sync.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    /// Absolute path, Windows separators, no `\\?\` prefix.
    pub path: String,
    pub is_dir: bool,
    /// Bytes; 0 for directories.
    pub size: u64,
    /// Last modified, milliseconds since Unix epoch (0 if unknown).
    pub modified: i64,
    /// Lowercase extension without the dot; "" for none / directories.
    pub ext: String,
    pub hidden: bool,
    pub created: i64,
    pub accessed: i64,
    /// Raw Windows file attributes.
    pub attrs: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    /// Normalized absolute path of the listed directory.
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub name: String,
    pub path: String,
    /// "drive" | "home" | "desktop" | "documents" | "downloads" | "pictures" | "music" | "videos"
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderTree {
    pub root: String,
    /// Subfolder paths relative to `root`, forward slashes, sorted. Excludes root itself.
    pub folders: Vec<String>,
    /// True if depth/count caps cut the walk short.
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedMove {
    /// Name of the selected item (direct child of root).
    pub file: String,
    /// Destination folder relative to root, forward slashes, "" = root itself.
    pub to: String,
    /// Optional reason the AI gave.
    pub reason: Option<String>,
    /// True if the destination folder doesn't exist yet and will be created.
    pub new_folder: bool,
    /// Final file name after collision handling (differs from `file` if renamed).
    pub final_name: String,
    /// New name the AI proposed (extension preserved), before collision handling.
    pub rename: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedMove {
    pub file: String,
    pub to: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPreview {
    pub moves: Vec<PlannedMove>,
    pub rejected: Vec<RejectedMove>,
    /// Selected items the AI left out of the plan.
    pub unassigned: Vec<String>,
    /// Plan items whose destination equals their current location (no-ops).
    pub unchanged: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveRequest {
    pub file: String,
    pub to: String,
    #[serde(default)]
    pub rename: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpFailure {
    pub item: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpResult {
    pub done: u32,
    pub failed: Vec<OpFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreview {
    pub text: String,
    pub truncated: bool,
    /// True if the file looks binary; `text` is then empty.
    pub binary: bool,
}

// ---- v2 ----

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DirSize {
    pub bytes: u64,
    pub files: u64,
    pub dirs: u64,
    /// True if the walk hit the entry cap or unreadable folders (size is a lower bound).
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Properties {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub created: i64,
    pub modified: i64,
    pub accessed: i64,
    pub readonly: bool,
    pub hidden: bool,
    pub system: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub size: u64,
    /// Hex content hash (xxh3-128) shared by every entry.
    pub hash: String,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateReport {
    pub groups: Vec<DuplicateGroup>,
    pub scanned: u64,
    pub wasted: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageNode {
    pub name: String,
    /// "" for the merged "(n smaller items)" node.
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    /// Largest first; always present (empty below max depth and for files).
    pub children: Vec<UsageNode>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameRequest {
    pub path: String,
    pub new_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipEntry {
    pub name: String,
    pub size: u64,
    pub compressed_size: u64,
    pub is_dir: bool,
    pub modified: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipListing {
    pub entries: Vec<ZipEntry>,
    pub total_size: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirChangedEvent {
    pub path: String,
}
