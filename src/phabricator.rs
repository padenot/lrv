use crate::types::{
    rfc3339_utc, Comment, CommentLine, DiffResponse, NoteOrigin, ReviewAction, ReviewNote, Side,
};
use anyhow::{Context, Result};
use reqwest::Client;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Deserialize)]
struct ConduitResponse<T> {
    error_code: Option<String>,
    error_info: Option<String>,
    result: Option<T>,
}

impl<T> ConduitResponse<T> {
    fn into_result(self) -> Result<T> {
        if let Some(error_code) = self.error_code {
            anyhow::bail!(
                "Phabricator API error {}: {}",
                error_code,
                self.error_info.unwrap_or_default()
            );
        }
        self.result
            .context("Phabricator response did not include result")
    }
}

#[derive(Debug, Deserialize)]
struct RevisionSearchData {
    data: Vec<RevisionData>,
}

#[derive(Debug, Deserialize)]
struct RevisionData {
    id: u32,
    fields: RevisionFields,
    #[serde(default)]
    attachments: RevisionAttachments,
}

#[derive(Debug, Default, Deserialize)]
struct RevisionAttachments {
    #[serde(default)]
    reviewers: ReviewersAttachment,
}

#[derive(Debug, Default, Deserialize)]
struct ReviewersAttachment {
    #[serde(default)]
    reviewers: Vec<RevisionReviewer>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevisionReviewer {
    #[serde(rename = "reviewerPHID")]
    reviewer_phid: String,
    status: String,
}

impl RevisionReviewer {
    /// Only meaningful on a `needs-review` revision. Rejects are sticky across diff
    /// updates, so a current `rejected` there means the author asked for review again.
    fn pending(&self) -> bool {
        matches!(
            self.status.as_str(),
            "added" | "blocking" | "accepted-older" | "rejected-older" | "rejected" | "commented"
        )
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MyReview {
    Waiting,
    Done,
    #[default]
    None,
}

/// A direct verdict takes precedence over responsibility inherited through projects.
/// Returns the viewer's review state and whether it comes through a project reviewer.
fn my_review(revision: &RevisionData, viewer: &str, responsible: bool) -> (MyReview, bool) {
    if revision.fields.author_phid.as_deref() == Some(viewer) {
        return (MyReview::None, false);
    }
    let reviewers = &revision.attachments.reviewers.reviewers;
    let direct = reviewers.iter().find(|r| r.reviewer_phid == viewer);
    let needs_review = revision
        .fields
        .status
        .as_ref()
        .is_some_and(|s| !s.closed && s.value.as_deref() == Some("needs-review"));
    // A reject on a revision that is back in needs-review was answered by a new
    // review request, so it falls through to `pending()` below.
    if direct.is_some_and(|r| r.status == "accepted" || (r.status == "rejected" && !needs_review)) {
        return (MyReview::Done, false);
    }
    if !needs_review {
        return (MyReview::None, false);
    }
    if let Some(direct) = direct {
        return if direct.pending() {
            (MyReview::Waiting, false)
        } else {
            (MyReview::None, false)
        };
    }
    // responsiblePHIDs resolves membership server-side. Only pending project reviewers
    // can make this an outstanding group review; accepted groups do not need another vote.
    let pending_group = reviewers
        .iter()
        .any(|r| r.reviewer_phid.starts_with("PHID-PROJ-") && r.pending());
    if responsible && pending_group {
        return (MyReview::Waiting, true);
    }
    (MyReview::None, false)
}

#[derive(Debug, Deserialize)]
struct RevisionFields {
    title: Option<String>,
    uri: Option<String>,
    #[serde(rename = "diffPHID")]
    diff_phid: Option<String>,
    #[serde(rename = "authorPHID")]
    author_phid: Option<String>,
    status: Option<RevisionStatus>,
}

#[derive(Debug, Deserialize)]
struct RevisionStatus {
    /// e.g. `needs-review`, `accepted`, `needs-revision`, `changes-planned`.
    value: Option<String>,
    name: Option<String>,
    #[serde(default)]
    closed: bool,
}

#[derive(Debug, Deserialize)]
struct TransactionSearchData {
    data: Vec<TransactionData>,
    cursor: Option<SearchCursor>,
}

#[derive(Debug, Deserialize)]
struct SearchCursor {
    after: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TransactionData {
    #[serde(rename = "type")]
    transaction_type: Option<String>,
    #[serde(rename = "authorPHID")]
    author_phid: Option<String>,
    fields: Option<serde_json::Value>,
    #[serde(rename = "dateCreated")]
    date_created: Option<u64>,
    comments: Vec<CommentData>,
}

#[derive(Debug, Deserialize)]
struct CommentData {
    id: serde_json::Value,
    phid: Option<String>,
    #[serde(rename = "authorPHID")]
    author_phid: Option<String>,
    removed: Option<bool>,
    #[serde(rename = "dateCreated")]
    date_created: Option<u64>,
    content: CommentContent,
}

impl CommentData {
    /// The comment's PHID, which a reply to it names, else its numeric id.
    fn note_id(&self) -> String {
        self.phid.clone().unwrap_or_else(|| self.id.to_string())
    }

    /// When the comment was written, falling back to its transaction's time.
    fn date(&self, transaction: &TransactionData) -> Option<String> {
        let seconds = self.date_created.or(transaction.date_created)?;
        Some(rfc3339_utc(
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds),
        ))
    }
}

#[derive(Debug, Deserialize)]
struct CommentContent {
    raw: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UserSearchData {
    data: Vec<UserData>,
}

#[derive(Debug, Deserialize)]
struct UserData {
    phid: String,
    fields: UserFields,
}

#[derive(Debug, Deserialize)]
struct UserFields {
    #[serde(rename = "realName")]
    real_name: Option<String>,
    username: Option<String>,
}

/// Result of `phid.query`: the display name of any object, e.g. the Herald application.
#[derive(Debug, Deserialize)]
struct PhidInfo {
    name: Option<String>,
}

#[derive(Clone)]
pub struct PhabricatorClient {
    base_url: String,
    token: String,
    client: Client,
}

impl PhabricatorClient {
    pub fn new(base_url: String, token: String) -> Result<Self> {
        let client = Client::builder()
            .user_agent(concat!("lrv/", env!("CARGO_PKG_VERSION")))
            .build()
            .context("Failed to create Phabricator HTTP client")?;
        Ok(Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            token,
            client,
        })
    }

    pub async fn fetch_review_notes(&self, revision: &str) -> Result<Vec<ReviewNote>> {
        let revision_id = parse_revision_id(revision).context("Invalid Phabricator revision")?;
        let monogram = format!("D{revision_id}");
        let (revision, transactions) = tokio::try_join!(
            self.fetch_revision(revision_id),
            self.fetch_transactions(&monogram),
        )?;
        let users = self.fetch_user_names(&transactions).await;

        let mut notes = Vec::new();
        // `transaction.search` lists newest first; walk it oldest first so replies follow the
        // comments they answer even when their timestamps tie.
        for transaction in transactions.iter().rev() {
            match transaction.transaction_type.as_deref() {
                Some("inline") => {
                    self.append_inline_notes(&mut notes, &revision, transaction, &users);
                }
                Some("comment") => {
                    self.append_revision_notes(&mut notes, &revision, transaction, &users);
                }
                _ => {}
            }
        }

        sort_notes(&mut notes);
        Ok(notes)
    }

    async fn fetch_revision(&self, revision_id: u32) -> Result<RevisionData> {
        let url = format!("{}/api/differential.revision.search", self.base_url);
        let params = vec![
            ("api.token".to_string(), self.token.clone()),
            ("constraints[ids][0]".to_string(), revision_id.to_string()),
        ];
        let response = self
            .client
            .post(url)
            .form(&params)
            .send()
            .await
            .context("Failed to fetch Phabricator revision")?;
        let response = response
            .json::<ConduitResponse<RevisionSearchData>>()
            .await
            .context("Failed to parse Phabricator revision response")?
            .into_result()?;
        response
            .data
            .into_iter()
            .next()
            .with_context(|| format!("No Phabricator revision found for D{}", revision_id))
    }

    async fn fetch_transactions(&self, object_identifier: &str) -> Result<Vec<TransactionData>> {
        let mut after: Option<String> = None;
        let mut all = Vec::new();

        loop {
            let url = format!("{}/api/transaction.search", self.base_url);
            let mut params = vec![
                ("api.token".to_string(), self.token.clone()),
                (
                    "objectIdentifier".to_string(),
                    object_identifier.to_string(),
                ),
            ];
            if let Some(cursor) = after.as_ref() {
                params.push(("after".to_string(), cursor.clone()));
            }
            let response = self
                .client
                .post(url)
                .form(&params)
                .send()
                .await
                .context("Failed to fetch Phabricator transactions")?;
            let response = response
                .json::<ConduitResponse<TransactionSearchData>>()
                .await
                .context("Failed to parse Phabricator transaction response")?
                .into_result()?;
            all.extend(response.data);
            after = response.cursor.and_then(|cursor| cursor.after);
            if after.is_none() {
                break;
            }
        }

        Ok(all)
    }

    async fn fetch_user_names(&self, transactions: &[TransactionData]) -> HashMap<String, String> {
        let mut phids = HashSet::new();
        for transaction in transactions {
            if let Some(phid) = transaction.author_phid.as_ref() {
                phids.insert(phid.clone());
            }
            for comment in &transaction.comments {
                if let Some(phid) = comment.author_phid.as_ref() {
                    phids.insert(phid.clone());
                }
            }
        }
        if phids.is_empty() {
            return HashMap::new();
        }

        let url = format!("{}/api/user.search", self.base_url);
        let mut params = vec![("api.token".to_string(), self.token.clone())];
        for (idx, phid) in phids.iter().enumerate() {
            params.push((format!("constraints[phids][{}]", idx), phid.clone()));
        }

        let Ok(response) = self.client.post(url).form(&params).send().await else {
            return HashMap::new();
        };
        let Ok(response) = response.json::<ConduitResponse<UserSearchData>>().await else {
            return HashMap::new();
        };
        let Ok(data) = response.into_result() else {
            return HashMap::new();
        };

        let mut users = HashMap::new();
        for user in data.data {
            let display_name = display_user_name(&user.fields).unwrap_or_else(|| user.phid.clone());
            users.insert(user.phid, display_name);
        }
        // Authors that aren't users, such as Herald rules, only resolve through `phid.query`.
        let unresolved: Vec<&String> = phids.iter().filter(|p| !users.contains_key(*p)).collect();
        users.extend(self.fetch_phid_names(&unresolved).await);
        users
    }

    async fn fetch_phid_names(&self, phids: &[&String]) -> HashMap<String, String> {
        if phids.is_empty() {
            return HashMap::new();
        }
        let url = format!("{}/api/phid.query", self.base_url);
        let mut params = vec![("api.token".to_string(), self.token.clone())];
        for (idx, phid) in phids.iter().enumerate() {
            params.push((format!("phids[{}]", idx), (*phid).clone()));
        }
        let Ok(response) = self.client.post(url).form(&params).send().await else {
            return HashMap::new();
        };
        let Ok(response) = response
            .json::<ConduitResponse<HashMap<String, PhidInfo>>>()
            .await
        else {
            return HashMap::new();
        };
        let Ok(infos) = response.into_result() else {
            return HashMap::new();
        };
        infos
            .into_iter()
            .filter_map(|(phid, info)| Some((phid, info.name.filter(|n| !n.is_empty())?)))
            .collect()
    }

    fn append_inline_notes(
        &self,
        notes: &mut Vec<ReviewNote>,
        revision: &RevisionData,
        transaction: &TransactionData,
        users: &HashMap<String, String>,
    ) {
        let fields = transaction
            .fields
            .as_ref()
            .unwrap_or(&serde_json::Value::Null);
        let is_done = fields
            .get("isDone")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        let Some(file_path) = fields.get("path").and_then(|value| value.as_str()) else {
            return;
        };
        let Some(line) = fields.get("line").and_then(|value| value.as_u64()) else {
            return;
        };
        if line == 0 {
            return;
        }
        let length = fields
            .get("length")
            .and_then(|value| value.as_u64())
            .unwrap_or(1)
            .max(1);
        let side = if fields.get("isNewFile").and_then(|v| v.as_bool()) == Some(false) {
            Side::Old
        } else {
            Side::New
        };
        let reply_to = fields
            .get("replyToCommentPHID")
            .and_then(|value| value.as_str())
            .map(str::to_string);
        let line = line as usize;
        let line = if length > 1 {
            CommentLine::Range((line, line + length as usize - 1))
        } else {
            CommentLine::Single(line)
        };

        for comment in &transaction.comments {
            if comment.removed.unwrap_or(false) {
                continue;
            }
            let body = comment.content.raw.as_deref().unwrap_or("").trim();
            if body.is_empty() {
                continue;
            }
            let author_phid = comment
                .author_phid
                .as_ref()
                .or(transaction.author_phid.as_ref());
            notes.push(ReviewNote {
                origin: NoteOrigin::Host,
                id: Some(comment.note_id()),
                file: file_path.to_string(),
                line: line.clone(),
                side,
                body: body.to_string(),
                author: author_phid.and_then(|phid| users.get(phid).cloned()),
                date: comment.date(transaction),
                source_url: revision.fields.uri.clone(),
                commit_idx: None,
                summary: false,
                discussion_id: None,
                reply_to: reply_to.clone(),
                done: is_done,
                read_only: false,
            });
        }
    }

    fn append_revision_notes(
        &self,
        notes: &mut Vec<ReviewNote>,
        revision: &RevisionData,
        transaction: &TransactionData,
        users: &HashMap<String, String>,
    ) {
        for comment in &transaction.comments {
            if comment.removed.unwrap_or(false) {
                continue;
            }
            let body = comment.content.raw.as_deref().unwrap_or("").trim();
            if body.is_empty() {
                continue;
            }
            let author_phid = comment
                .author_phid
                .as_ref()
                .or(transaction.author_phid.as_ref());
            notes.push(ReviewNote::overall(
                Some(comment.note_id()),
                body.to_string(),
                author_phid.and_then(|phid| users.get(phid).cloned()),
                comment.date(transaction),
                revision.fields.uri.clone(),
                None,
            ));
        }
    }
}

/// Orders notes by location, then chronologically so a thread reads top to bottom. The sort is
/// stable, so notes with equal timestamps keep their order.
fn sort_notes(notes: &mut [ReviewNote]) {
    notes.sort_by(|a, b| {
        let key = |note: &ReviewNote| {
            (
                note.commit_idx.unwrap_or(usize::MAX),
                note.file.clone(),
                note_line_start(&note.line),
            )
        };
        key(a).cmp(&key(b)).then_with(|| a.date.cmp(&b.date))
    });
}

/// The user the API token belongs to.
#[derive(Debug, Clone)]
pub struct Viewer {
    pub phid: String,
    pub username: String,
}

/// A revision's active diff, as far as it is needed to check that a local commit matches it.
#[derive(Debug, Clone)]
pub struct ActiveDiff {
    pub title: String,
    pub uri: String,
    pub author_phid: Option<String>,
    /// Closed or abandoned revisions can still be commented on, but rarely should be.
    pub closed: bool,
    /// The revision's status value (`accepted`, `needs-review`, ...) and display name.
    pub status: Option<String>,
    pub status_name: Option<String>,
    pub my_review: MyReview,
    pub via_group: bool,
    /// Number of pending reviewer entries, including project reviewers.
    pub reviewers_pending: usize,
    pub diff_id: u64,
    /// The Git blobs of the files the diff changes.
    pub blobs: DiffBlobs,
}

/// A file's Git blob ids before and after a change, `None` where the file doesn't exist. Local ids
/// come from the diff's `index` line and may be abbreviated.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileBlobs {
    pub old: Option<String>,
    pub new: Option<String>,
}

/// Per path, the blobs of each file whose content changes. Binary files, pure renames and mode
/// changes are left out, as no inline comment can anchor to them.
pub type DiffBlobs = HashMap<String, FileBlobs>;

/// An inline comment to publish: `length` is the number of lines it covers. A reply names the
/// PHID of the published inline it answers, and Phabricator puts it on that inline's lines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineDraft {
    pub file: String,
    pub is_new_file: bool,
    pub line: usize,
    pub length: usize,
    pub body: String,
    pub reply_to: Option<String>,
}

/// Everything to publish on one revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionPublish {
    pub inlines: Vec<InlineDraft>,
    pub comment: Option<String>,
    pub action: ReviewAction,
}

/// Build the inlines and general comment for one revision.
pub fn build_revision_publish(
    comments: &[Comment],
    overall_comment: Option<&str>,
    action: ReviewAction,
) -> RevisionPublish {
    let mut revision = RevisionPublish {
        inlines: Vec::new(),
        comment: None,
        action,
    };
    let mut general = Vec::new();
    for comment in comments {
        // A reply to a note with nothing to say only asks the agent to address the note.
        if comment.body.trim().is_empty() {
            continue;
        }
        if comment.file == "(commit)" {
            general.push(comment.body.as_str());
            continue;
        }
        let (line, length) = match comment.line {
            CommentLine::Single(line) => (line, 1),
            CommentLine::Range((start, end)) => (start, end - start + 1),
        };
        // Only inline comments imported from Phabricator have a comment PHID as their id.
        let reply_to = comment
            .in_reply_to
            .as_ref()
            .and_then(|note| note.id.as_ref())
            .filter(|id| id.starts_with("PHID-XCMT-"))
            .cloned();
        revision.inlines.push(InlineDraft {
            file: comment.file.clone(),
            is_new_file: comment.side == Side::New,
            line,
            length,
            body: comment.body.clone(),
            reply_to,
        });
    }
    if let Some(overall) = overall_comment.filter(|s| !s.trim().is_empty()) {
        general.push(overall);
    }
    if !general.is_empty() {
        revision.comment = Some(general.join("\n\n"));
    }
    revision
}

/// The blobs of a local diff's text files, from its `index` lines. A file without one gets no
/// blobs and so never matches.
pub fn diff_blobs(diff: &DiffResponse) -> DiffBlobs {
    // Git writes a missing side as zeros.
    let blob = |id: &Option<String>| id.clone().filter(|id| id.chars().any(|c| c != '0'));
    diff.files
        .iter()
        .filter(|file| !file.is_binary && !file.hunks.is_empty())
        .map(|file| {
            let blobs = FileBlobs {
                old: blob(&file.old_blob),
                new: blob(&file.new_blob),
            };
            (file.path.clone(), blobs)
        })
        .collect()
}

/// The Git blob id of `content`.
fn blob_id(content: &str) -> String {
    let mut hash = sha1_smol::Sha1::new();
    hash.update(format!("blob {}\0", content.len()).as_bytes());
    hash.update(content.as_bytes());
    hash.digest().to_string()
}

/// The blobs of a `differential.querydiffs` diff's files. moz-phab and arc upload diffs with full
/// context, so each file's hunks hold its whole old and new content.
fn remote_blobs(diff: &serde_json::Value) -> DiffBlobs {
    let field = |value: &serde_json::Value, key: &str| match value.get(key) {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let changes = diff.get("changes").and_then(|c| c.as_array());
    changes
        .into_iter()
        .flatten()
        .filter_map(|change| {
            let hunks = change.get("hunks").and_then(|h| h.as_array())?;
            if hunks.is_empty() {
                return None;
            }
            // Deleted files have no current path; lrv names them by their old one.
            let path = [field(change, "currentPath"), field(change, "oldPath")]
                .into_iter()
                .find(|p| !p.is_empty())?;
            let (mut old, mut new) = (String::new(), String::new());
            for hunk in hunks {
                for line in field(hunk, "corpus").split_inclusive('\n') {
                    let (sign, text) = line.split_at(line.len().min(1));
                    match sign {
                        " " => {
                            old += text;
                            new += text;
                        }
                        "-" => old += text,
                        "+" => new += text,
                        // `\\ No newline at end of file`, covered by the flags below.
                        _ => {}
                    }
                }
                let missing_newline =
                    |key| !matches!(field(hunk, key).as_str(), "" | "0" | "false");
                for (key, content) in [
                    ("isMissingOldNewline", &mut old),
                    ("isMissingNewNewline", &mut new),
                ] {
                    if missing_newline(key) && content.ends_with('\n') {
                        content.pop();
                    }
                }
            }
            // Phabricator change types: 1 adds the file, 3 deletes it.
            let kind = field(change, "type");
            let blobs = FileBlobs {
                old: (kind != "1").then(|| blob_id(&old)),
                new: (kind != "3").then(|| blob_id(&new)),
            };
            Some((path, blobs))
        })
        .collect()
}

/// Inline comments are anchored to lines of the revision's diff, so publishing from a commit that
/// differs from it would put them on the wrong lines. Comparing the blobs of the files the commit
/// changes, rather than whole commits or hunks, accepts a patch applied to another base (as
/// `moz-phab patch` does when the author's parent isn't public) as long as those files are the
/// same, and doesn't depend on which diff algorithm produced either side.
pub fn check_diff_matches(revision: &str, local: &DiffBlobs, active: &ActiveDiff) -> Result<()> {
    // Local ids may be abbreviated.
    let same = |ours: &Option<String>, theirs: &Option<String>| match (ours, theirs) {
        (Some(ours), Some(theirs)) => theirs.starts_with(ours.as_str()),
        (ours, theirs) => ours.is_none() && theirs.is_none(),
    };
    let mut mismatched: Vec<&str> = local
        .iter()
        .filter(|(path, ours)| {
            !active
                .blobs
                .get(*path)
                .is_some_and(|theirs| same(&ours.old, &theirs.old) && same(&ours.new, &theirs.new))
        })
        .map(|(path, _)| path.as_str())
        .chain(
            active
                .blobs
                .keys()
                .filter(|path| !local.contains_key(*path))
                .map(String::as_str),
        )
        .collect();
    if mismatched.is_empty() {
        return Ok(());
    }
    mismatched.sort_unstable();
    mismatched.dedup();
    anyhow::bail!(
        "the local commit doesn't match the latest diff (id {}) of {}; these files differ: {}",
        active.diff_id,
        revision,
        mismatched.join(", ")
    )
}

#[derive(Clone)]
struct ReviewState {
    closed: bool,
    status: Option<String>,
    status_name: Option<String>,
    my_review: MyReview,
    via_group: bool,
    reviewers_pending: usize,
}

fn review_state(revision: &RevisionData, viewer: &str, responsible: bool) -> ReviewState {
    let (my_review, via_group) = my_review(revision, viewer, responsible);
    let status = revision.fields.status.as_ref();
    let reviewers_pending =
        if status.is_some_and(|s| !s.closed && s.value.as_deref() == Some("needs-review")) {
            revision
                .attachments
                .reviewers
                .reviewers
                .iter()
                .filter(|r| r.pending())
                .count()
        } else {
            0
        };
    ReviewState {
        // Phabricator marks abandoned revisions closed too.
        closed: status.is_some_and(|s| s.closed),
        status: status.and_then(|s| s.value.clone()),
        status_name: status.and_then(|s| s.name.clone()),
        my_review,
        via_group,
        reviewers_pending,
    }
}

impl ReviewState {
    fn apply_to(&self, revision: &mut RevisionStatusInfo) {
        revision.closed = self.closed;
        revision.status = self.status.clone();
        revision.status_name = self.status_name.clone();
        revision.my_review = self.my_review;
        revision.via_group = self.via_group;
        revision.reviewers_pending = self.reviewers_pending;
    }

    fn from_status(revision: &RevisionStatusInfo) -> Self {
        Self {
            closed: revision.closed,
            status: revision.status.clone(),
            status_name: revision.status_name.clone(),
            my_review: revision.my_review,
            via_group: revision.via_group,
            reviewers_pending: revision.reviewers_pending,
        }
    }
}

impl PhabricatorClient {
    async fn conduit<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        mut params: Vec<(String, String)>,
    ) -> Result<T> {
        params.push(("api.token".to_string(), self.token.clone()));
        self.client
            .post(format!("{}/api/{}", self.base_url, method))
            .form(&params)
            .send()
            .await
            .with_context(|| format!("Phabricator {method} request failed"))?
            .json::<ConduitResponse<T>>()
            .await
            .with_context(|| format!("Failed to parse Phabricator {method} response"))?
            .into_result()
    }

    /// The user the token belongs to; also proves the token works.
    pub async fn whoami(&self) -> Result<Viewer> {
        let value: serde_json::Value = self.conduit("user.whoami", Vec::new()).await?;
        let text = |key: &str| value.get(key).and_then(|v| v.as_str()).map(str::to_string);
        Ok(Viewer {
            phid: text("phid").context("user.whoami returned no phid")?,
            username: text("userName").context("user.whoami returned no userName")?,
        })
    }

    async fn fetch_review_states(
        &self,
        ids: &[u32],
        viewer: &str,
    ) -> Result<(HashMap<u32, RevisionData>, HashSet<u32>)> {
        if ids.is_empty() {
            return Ok((HashMap::new(), HashSet::new()));
        }
        let ids_params: Vec<_> = ids
            .iter()
            .enumerate()
            .map(|(i, id)| (format!("constraints[ids][{i}]"), id.to_string()))
            .collect();
        let mut params = ids_params.clone();
        params.push(("attachments[reviewers]".into(), "1".into()));
        let mut responsible_params = ids_params;
        responsible_params.push(("constraints[responsiblePHIDs][0]".into(), viewer.into()));
        let (revisions, responsible) = tokio::try_join!(
            self.conduit::<RevisionSearchData>("differential.revision.search", params),
            self.conduit::<RevisionSearchData>("differential.revision.search", responsible_params),
        )?;
        let responsible: HashSet<_> = responsible.data.iter().map(|r| r.id).collect();
        let revisions: HashMap<_, _> = revisions
            .data
            .into_iter()
            .map(|revision| (revision.id, revision))
            .collect();
        Ok((revisions, responsible))
    }

    /// The revisions and the files of their latest diffs, with per-revision failures preserved.
    pub async fn fetch_active_diffs(
        &self,
        ids: &[u32],
        viewer: &str,
    ) -> Result<HashMap<u32, Result<ActiveDiff>>> {
        let (mut revisions, responsible) = self.fetch_review_states(ids, viewer).await?;
        let diff_phids: HashSet<_> = revisions
            .values()
            .filter_map(|revision| revision.fields.diff_phid.clone())
            .collect();
        let mut diff_ids = HashMap::new();
        let mut queried = serde_json::Value::Null;
        if !diff_phids.is_empty() {
            let search: serde_json::Value = self
                .conduit(
                    "differential.diff.search",
                    diff_phids
                        .iter()
                        .enumerate()
                        .map(|(i, phid)| (format!("constraints[phids][{i}]"), phid.clone()))
                        .collect(),
                )
                .await?;
            if let Some(data) = search.get("data").and_then(|v| v.as_array()) {
                for diff in data {
                    if let (Some(phid), Some(id)) = (
                        diff.get("phid").and_then(|v| v.as_str()),
                        diff.get("id").and_then(|v| v.as_u64()),
                    ) {
                        diff_ids.insert(phid.to_string(), id);
                    }
                }
            }
            if !diff_ids.is_empty() {
                queried = self
                    .conduit(
                        "differential.querydiffs",
                        diff_ids
                            .values()
                            .enumerate()
                            .map(|(i, id)| (format!("ids[{i}]"), id.to_string()))
                            .collect(),
                    )
                    .await?;
            }
        }
        Ok(ids
            .iter()
            .map(|&id| {
                let active = (|| {
                    let revision = revisions
                        .remove(&id)
                        .with_context(|| format!("No Phabricator revision found for D{id}"))?;
                    let diff_phid = revision
                        .fields
                        .diff_phid
                        .as_ref()
                        .context("Phabricator revision has no diff")?;
                    let diff_id = *diff_ids
                        .get(diff_phid)
                        .context("Phabricator diff not found")?;
                    Self::parse_active_diff(
                        revision,
                        diff_id,
                        &queried,
                        viewer,
                        responsible.contains(&id),
                    )
                })();
                (id, active)
            })
            .collect())
    }

    fn parse_active_diff(
        revision: RevisionData,
        diff_id: u64,
        queried: &serde_json::Value,
        viewer: &str,
        responsible: bool,
    ) -> Result<ActiveDiff> {
        let diff = queried
            .get(diff_id.to_string())
            .context("Phabricator diff missing from querydiffs")?;

        let state = review_state(&revision, viewer, responsible);
        Ok(ActiveDiff {
            title: revision.fields.title.unwrap_or_default(),
            uri: revision.fields.uri.unwrap_or_default(),
            author_phid: revision.fields.author_phid,
            closed: state.closed,
            status: state.status,
            status_name: state.status_name,
            my_review: state.my_review,
            via_group: state.via_group,
            reviewers_pending: state.reviewers_pending,
            diff_id,
            blobs: remote_blobs(diff),
        })
    }

    /// Publish a revision's review in one `differential.revision.edit`: its inline comments,
    /// general comment and verdict. Phabricator validates every transaction before applying any,
    /// so a failed publish leaves nothing behind and can simply be retried.
    pub async fn publish_revision(
        &self,
        revision: u32,
        diff_id: u64,
        publish: &RevisionPublish,
    ) -> Result<()> {
        let mut params = vec![("objectIdentifier".to_string(), format!("D{revision}"))];
        let mut count = 0;
        let mut push = |kind: &str, values: Vec<(&str, String)>| {
            let tx = format!("transactions[{count}]");
            count += 1;
            params.push((format!("{tx}[type]"), kind.to_string()));
            for (key, value) in values {
                let key = if key.is_empty() {
                    format!("{tx}[value]")
                } else {
                    format!("{tx}[value][{key}]")
                };
                params.push((key, value));
            }
        };
        for inline in &publish.inlines {
            let values = match &inline.reply_to {
                // A reply may not name a location: it goes on the lines of the inline it answers.
                Some(phid) => vec![
                    ("content", inline.body.clone()),
                    ("replyToCommentPHID", phid.clone()),
                ],
                None => vec![
                    ("diff", diff_id.to_string()),
                    ("path", inline.file.clone()),
                    ("line", inline.line.to_string()),
                    ("length", inline.length.to_string()),
                    ("isNewFile", u8::from(inline.is_new_file).to_string()),
                    ("content", inline.body.clone()),
                ],
            };
            push("inline", values);
        }
        if let Some(comment) = &publish.comment {
            push("comment", vec![("", comment.clone())]);
        }
        match publish.action {
            ReviewAction::Comment => {}
            ReviewAction::Accept => push("accept", vec![("", "true".to_string())]),
            ReviewAction::RequestChanges => push("reject", vec![("", "true".to_string())]),
        }
        let _: serde_json::Value = self.conduit("differential.revision.edit", params).await?;
        Ok(())
    }
}

/// The Phabricator API token for `base_url`: from the environment when `base_url` is the
/// configured host, else from `~/.arcrc` (shared with moz-phab and arc), where it is stored per
/// host. Hosts can come from commit trailers, so the environment's token never goes elsewhere.
pub fn phabricator_token(base_url: &str, configured_base_url: &str) -> Result<String> {
    if normalize_base_url(base_url) == normalize_base_url(configured_base_url) {
        if let Ok(token) =
            std::env::var("PHABRICATOR_API_KEY").or_else(|_| std::env::var("PHABRICATOR_TOKEN"))
        {
            return Ok(token);
        }
    }
    if let Some(token) =
        dirs::home_dir().and_then(|home| arcrc_token(&home.join(".arcrc"), base_url))
    {
        return Ok(token);
    }
    anyhow::bail!(
        "Set PHABRICATOR_API_KEY or PHABRICATOR_TOKEN (or log in with moz-phab) to load Phabricator comments"
    )
}

fn normalize_base_url(url: &str) -> &str {
    url.trim_end_matches('/').trim_end_matches("/api")
}

fn arcrc_token(path: &std::path::Path, base_url: &str) -> Option<String> {
    let value: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let wanted = normalize_base_url(base_url);
    value
        .get("hosts")?
        .as_object()?
        .iter()
        .find(|(host, _)| normalize_base_url(host) == wanted)
        .and_then(|(_, entry)| entry.get("token")?.as_str())
        .map(str::to_string)
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct RevisionStatusInfo {
    pub id: String,
    pub title: String,
    pub url: String,
    pub commit_idxs: Vec<usize>,
    pub own: bool,
    pub closed: bool,
    pub status: Option<String>,
    pub status_name: Option<String>,
    pub my_review: MyReview,
    pub via_group: bool,
    /// Number of pending reviewer entries, including project reviewers.
    pub reviewers_pending: usize,
    pub publishable: bool,
    pub reason: Option<String>,
    pub published: bool,
    #[serde(skip)]
    pub outdated: bool,
    #[serde(skip)]
    diff_id: u64,
    #[serde(skip)]
    ownership_known: bool,
}

pub struct Validation {
    pub user: String,
    viewer_phid: String,
    pub error: Option<String>,
    pub revisions: Vec<RevisionStatusInfo>,
    client: Option<PhabricatorClient>,
}

/// Ownership is only known after authentication and a successful author lookup.
pub fn own_revisions(validation: &Validation, commit_count: usize) -> Vec<Option<bool>> {
    let mut ownership = vec![None; commit_count];
    if validation.error.is_none() {
        for revision in &validation.revisions {
            if revision.ownership_known {
                for &idx in &revision.commit_idxs {
                    if let Some(own) = ownership.get_mut(idx) {
                        *own = Some(revision.own);
                    }
                }
            }
        }
    }
    ownership
}

/// Revisions by someone else whose latest diff the local commit doesn't match.
pub fn foreign_outdated(validation: &Validation) -> Vec<&RevisionStatusInfo> {
    if validation.error.is_some() {
        return Vec::new();
    }
    validation
        .revisions
        .iter()
        .filter(|revision| revision.outdated && !revision.own)
        .collect()
}

pub struct Publisher {
    targets: Vec<Option<PhabTarget>>,
    /// The host the environment's token belongs to.
    configured_base_url: String,
    /// The blobs of each commit's files.
    blobs: Vec<DiffBlobs>,
    validation: tokio::sync::OnceCell<Validation>,
    /// The revisions published so far, by id.
    published: tokio::sync::Mutex<HashSet<String>>,
    refreshed: tokio::sync::Mutex<HashMap<String, ReviewState>>,
}

impl Publisher {
    #[cfg(test)]
    pub(crate) fn published_for_test() -> Self {
        let publisher = Self::new(Vec::new(), &[], "");
        publisher
            .validation
            .set(Validation {
                user: "reviewer".into(),
                viewer_phid: "PHID-USER-reviewer".into(),
                error: None,
                client: None,
                revisions: vec![RevisionStatusInfo {
                    id: "D123".into(),
                    title: "Revision".into(),
                    url: "https://phab.example/D123".into(),
                    commit_idxs: vec![0],
                    own: false,
                    closed: false,
                    status: None,
                    status_name: None,
                    my_review: MyReview::None,
                    via_group: false,
                    reviewers_pending: 0,
                    publishable: true,
                    reason: None,
                    published: false,
                    outdated: false,
                    diff_id: 1,
                    ownership_known: true,
                }],
            })
            .ok()
            .unwrap();
        publisher
            .published
            .try_lock()
            .unwrap()
            .insert("D123".into());
        publisher
    }

    pub fn new(
        targets: Vec<Option<PhabTarget>>,
        diffs: &[DiffResponse],
        configured_base_url: &str,
    ) -> Self {
        Self {
            targets,
            configured_base_url: configured_base_url.to_string(),
            blobs: diffs.iter().map(diff_blobs).collect(),
            validation: Default::default(),
            published: Default::default(),
            refreshed: Default::default(),
        }
    }

    /// Each commit's revision id, without contacting Phabricator.
    pub fn local_revisions(&self) -> Vec<Option<String>> {
        self.targets
            .iter()
            .map(|target| target.as_ref().map(|target| format!("D{}", target.id)))
            .collect()
    }

    /// Read startup ownership without retrying a timed-out validation or requiring a token.
    pub fn own_revisions(&self) -> Vec<Option<bool>> {
        match self.validation.get() {
            Some(validation) => own_revisions(validation, self.targets.len()),
            None => vec![None; self.targets.len()],
        }
    }

    pub async fn validate(&self) -> &Validation {
        self.validation
            .get_or_init(|| async {
                let base = &self
                    .targets
                    .iter()
                    .flatten()
                    .next()
                    .expect("publisher has targets")
                    .base_url;
                let mut revisions: Vec<RevisionStatusInfo> = Vec::new();
                for (idx, target) in self
                    .targets
                    .iter()
                    .enumerate()
                    .filter_map(|(i, t)| t.as_ref().map(|t| (i, t)))
                {
                    let id = format!("D{}", target.id);
                    if let Some(existing) = revisions
                        .iter_mut()
                        .find(|r| r.url == format!("{}/{}", target.base_url, id))
                    {
                        existing.commit_idxs.push(idx);
                        existing.reason = Some("Revision spans several commits".into());
                        continue;
                    }
                    revisions.push(RevisionStatusInfo {
                        id: id.clone(),
                        title: String::new(),
                        url: format!("{}/{}", target.base_url, id),
                        commit_idxs: vec![idx],
                        own: false,
                        closed: false,
                        status: None,
                        status_name: None,
                        my_review: MyReview::None,
                        via_group: false,
                        reviewers_pending: 0,
                        publishable: false,
                        published: false,
                        outdated: false,
                        diff_id: 0,
                        ownership_known: false,
                        reason: (target.base_url != *base)
                            .then(|| "Revision is on a different server".into()),
                    });
                }
                let client = phabricator_token(base, &self.configured_base_url)
                    .and_then(|token| PhabricatorClient::new(base.clone(), token));
                let client = match client {
                    Ok(client) => client,
                    Err(e) => {
                        return Validation {
                            user: String::new(),
                            viewer_phid: String::new(),
                            error: Some(format!("{e:#}")),
                            revisions,
                            client: None,
                        }
                    }
                };
                let ids: Vec<u32> = revisions
                    .iter()
                    .filter(|revision| revision.reason.is_none())
                    .map(|revision| revision.id[1..].parse().expect("revision id"))
                    .collect();
                let viewer = match client.whoami().await {
                    Ok(viewer) => viewer,
                    Err(e) => {
                        return Validation {
                            user: String::new(),
                            viewer_phid: String::new(),
                            error: Some(format!("{e:#}")),
                            revisions,
                            client: None,
                        }
                    }
                };
                let mut active_diffs = client.fetch_active_diffs(&ids, &viewer.phid).await;
                for revision in &mut revisions {
                    if revision.reason.is_some() {
                        continue;
                    }
                    let id = revision.id[1..].parse().expect("revision id");
                    let active = match &mut active_diffs {
                        Ok(diffs) => diffs.remove(&id).expect("requested revision"),
                        Err(e) => Err(anyhow::anyhow!("{e:#}")),
                    };
                    match active {
                        Ok(active) => {
                            revision.reason = check_diff_matches(
                                &revision.id,
                                &self.blobs[revision.commit_idxs[0]],
                                &active,
                            )
                            .err()
                            .map(|e| e.to_string());
                            revision.outdated = revision.reason.is_some();
                            revision.title = active.title;
                            revision.url = active.uri;
                            revision.ownership_known = active.author_phid.is_some();
                            revision.own =
                                active.author_phid.as_deref() == Some(viewer.phid.as_str());
                            revision.closed = active.closed;
                            revision.status = active.status;
                            revision.status_name = active.status_name;
                            revision.my_review = active.my_review;
                            revision.via_group = active.via_group;
                            revision.reviewers_pending = active.reviewers_pending;
                            revision.diff_id = active.diff_id;
                            revision.publishable = revision.reason.is_none();
                        }
                        Err(e) => revision.reason = Some(format!("{e:#}")),
                    }
                }
                Validation {
                    user: viewer.username,
                    viewer_phid: viewer.phid,
                    error: None,
                    revisions,
                    client: Some(client),
                }
            })
            .await
    }

    pub async fn statuses(&self) -> Vec<RevisionStatusInfo> {
        let validation = self.validate().await;
        let published = self.published.lock().await;
        let refreshed = self.refreshed.lock().await;
        validation
            .revisions
            .iter()
            .cloned()
            .map(|mut r| {
                if let Some(state) = refreshed.get(&r.id) {
                    state.apply_to(&mut r);
                }
                r.published = published.contains(&r.id);
                r
            })
            .collect()
    }

    pub async fn published_urls(&self) -> Vec<String> {
        // Reading the summary must not trigger authentication.
        if self.validation.get().is_none() {
            return Vec::new();
        }
        self.statuses()
            .await
            .into_iter()
            .filter(|r| r.published)
            .map(|r| r.url)
            .collect()
    }

    pub async fn publish_revision(
        &self,
        id: &str,
        comments: &[Comment],
        overall: Option<&str>,
        action: ReviewAction,
    ) -> Result<RevisionStatusInfo> {
        let validation = self.validate().await;
        if let Some(error) = &validation.error {
            anyhow::bail!("{error}");
        }
        let target = validation
            .revisions
            .iter()
            .find(|r| r.id == id)
            .context("Unknown revision")?;
        if !target.publishable {
            anyhow::bail!("{}", target.reason.as_deref().unwrap_or("Cannot publish"));
        }
        if target.own && action != ReviewAction::Comment {
            anyhow::bail!("{id} is your own revision; you can only comment on it");
        }
        let comments: Vec<Comment> = comments
            .iter()
            .filter(|c| target.commit_idxs.contains(&c.commit_idx.unwrap_or(0)))
            .cloned()
            .collect();
        let revision = build_revision_publish(&comments, overall, action);
        if revision.inlines.is_empty()
            && revision.comment.is_none()
            && action == ReviewAction::Comment
        {
            anyhow::bail!("Nothing to publish");
        }
        // Held while publishing, so that the same review can't be published twice.
        let mut published = self.published.lock().await;
        if published.contains(id) {
            anyhow::bail!("Revision already published");
        }
        let client = validation
            .client
            .as_ref()
            .context("No Phabricator client")?;
        let revision_id = id[1..].parse()?;
        client
            .publish_revision(revision_id, target.diff_id, &revision)
            .await?;
        published.insert(id.into());
        drop(published);

        let refreshed = async {
            let (mut revisions, responsible) = client
                .fetch_review_states(&[revision_id], &validation.viewer_phid)
                .await?;
            let revision = revisions
                .remove(&revision_id)
                .with_context(|| format!("No Phabricator revision found for {id}"))?;
            Ok::<_, anyhow::Error>(review_state(
                &revision,
                &validation.viewer_phid,
                responsible.contains(&revision_id),
            ))
        }
        .await;
        let state = match refreshed {
            Ok(state) => state,
            Err(error) => {
                eprintln!("Failed to refresh {id} after publishing: {error:#}");
                let mut state = ReviewState::from_status(target);
                if matches!(action, ReviewAction::Accept | ReviewAction::RequestChanges) {
                    state.my_review = MyReview::Done;
                }
                state
            }
        };
        let mut info = target.clone();
        state.apply_to(&mut info);
        info.published = true;
        self.refreshed.lock().await.insert(id.into(), state);
        Ok(info)
    }
}

/// Find the `Differential Revision: <url>` trailer that moz-phab and arc add to
/// commit messages. Returns the Phabricator base URL and the revision id, so the
/// host comes from the commit itself rather than from configuration.
pub fn detect_revision(commit_message: &str) -> Option<(String, u32)> {
    const TRAILER: &str = "differential revision:";
    let url = commit_message.lines().rev().find_map(|line| {
        let line = line.trim();
        let head = line.get(..TRAILER.len())?;
        head.eq_ignore_ascii_case(TRAILER)
            .then(|| line[TRAILER.len()..].trim())
    })?;
    let (base, _) = url.rsplit_once("/D")?;
    Some((base.to_string(), parse_revision_id(url)?))
}

/// A Phabricator revision a commit is reviewed on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhabTarget {
    pub base_url: String,
    pub id: u32,
}

/// The revision of each commit: the `named` revision at the same position when given, else the
/// commit's `Differential Revision:` trailer. `None` for commits with neither.
pub fn resolve_phab_targets(
    named: &[String],
    base_url: &str,
    commit_messages: &[Option<&str>],
) -> Vec<Option<PhabTarget>> {
    commit_messages
        .iter()
        .enumerate()
        .map(|(i, message)| {
            if let Some(id) = named.get(i).and_then(|r| parse_revision_id(r)) {
                return Some(PhabTarget {
                    base_url: base_url.to_string(),
                    id,
                });
            }
            let (base_url, id) = detect_revision((*message)?)?;
            Some(PhabTarget { base_url, id })
        })
        .collect()
}

fn parse_revision_id(input: &str) -> Option<u32> {
    let trimmed = input.trim();
    if let Some((_, tail)) = trimmed.rsplit_once("/D") {
        return tail
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .ok();
    }
    trimmed
        .trim_start_matches('D')
        .trim_start_matches('d')
        .parse()
        .ok()
}

fn display_user_name(fields: &UserFields) -> Option<String> {
    match (fields.real_name.as_deref(), fields.username.as_deref()) {
        (Some(real), Some(username)) if !real.is_empty() && !username.is_empty() => {
            Some(format!("{} ({})", real, username))
        }
        (Some(real), _) if !real.is_empty() => Some(real.to_string()),
        (_, Some(username)) if !username.is_empty() => Some(username.to_string()),
        _ => None,
    }
}

fn note_line_start(line: &CommentLine) -> usize {
    match line {
        CommentLine::Single(line) => *line,
        CommentLine::Range((start, _)) => *start,
    }
}

#[cfg(test)]
mod tests {
    use super::diff_blobs;
    use super::{
        build_revision_publish, check_diff_matches, detect_revision, foreign_outdated,
        parse_revision_id, remote_blobs, resolve_phab_targets, ActiveDiff, MyReview, PhabTarget,
        RevisionStatusInfo, Validation,
    };
    use crate::diff::parse_diff;
    use crate::types::{Comment, CommentLine, ReplyTarget, ReviewAction, Side};
    use std::collections::HashMap;

    fn comment(file: &str, line: CommentLine, side: Side, commit_idx: Option<usize>) -> Comment {
        Comment {
            file: file.to_string(),
            line,
            side,
            body: format!("body of {file}"),
            commit_idx,
            in_reply_to: None,
        }
    }

    fn revision_status(id: &str, own: bool, outdated: bool) -> RevisionStatusInfo {
        RevisionStatusInfo {
            id: id.into(),
            title: String::new(),
            url: format!("https://phab.example/{id}"),
            commit_idxs: vec![0],
            own,
            closed: false,
            status: None,
            status_name: None,
            my_review: MyReview::None,
            via_group: false,
            reviewers_pending: 0,
            publishable: !outdated,
            reason: outdated.then(|| "Diff mismatch".into()),
            published: false,
            outdated,
            diff_id: 1,
            ownership_known: true,
        }
    }

    fn review_revision(phid: &str, status: &str) -> super::RevisionData {
        serde_json::from_value(serde_json::json!({
            "id": 1,
            "fields": {"authorPHID": "other", "status": {"value": "needs-review", "closed": false}},
            "attachments": {"reviewers": {"reviewers": [
                {"reviewerPHID": phid, "status": status, "isBlocking": false}
            ]}}
        }))
        .unwrap()
    }

    #[test]
    fn classifies_direct_review_statuses() {
        for status in [
            "added",
            "blocking",
            "accepted-older",
            "rejected-older",
            "commented",
            "accepted",
            "rejected",
            "resigned",
        ] {
            let revision = review_revision("PHID-USER-me", status);
            let expected = match status {
                "accepted" => MyReview::Done,
                "resigned" => MyReview::None,
                _ => MyReview::Waiting,
            };
            // Direct requests work independently of the responsibility query result.
            for responsible in [false, true] {
                assert_eq!(
                    super::my_review(&revision, "PHID-USER-me", responsible),
                    (expected, false),
                    "{status}"
                );
            }
        }
    }

    #[test]
    fn sticky_reject_waits_only_after_review_is_requested_again() {
        // Phabricator keeps `rejected` across diff updates, so a revision back in
        // needs-review with the viewer's reject still standing is waiting on them.
        let mut revision = review_revision("PHID-USER-me", "rejected");
        assert_eq!(
            super::my_review(&revision, "PHID-USER-me", false),
            (MyReview::Waiting, false)
        );
        assert_eq!(
            super::review_state(&revision, "PHID-USER-me", false).reviewers_pending,
            1
        );
        revision.fields.status.as_mut().unwrap().value = Some("needs-revision".into());
        assert_eq!(
            super::my_review(&revision, "PHID-USER-me", false),
            (MyReview::Done, false)
        );
        let revision = review_revision("PHID-PROJ-group", "rejected");
        assert_eq!(
            super::my_review(&revision, "PHID-USER-me", true),
            (MyReview::Waiting, true)
        );
    }

    #[test]
    fn classifies_group_responsibility() {
        for status in ["added", "blocking", "accepted-older", "accepted"] {
            let revision = review_revision("PHID-PROJ-group", status);
            assert_eq!(
                super::my_review(&revision, "PHID-USER-me", false),
                (MyReview::None, false)
            );
            let expected = if status == "accepted" {
                (MyReview::None, false)
            } else {
                (MyReview::Waiting, true)
            };
            assert_eq!(
                super::my_review(&revision, "PHID-USER-me", true),
                expected,
                "{status}"
            );
        }
        let revision = review_revision("PHID-USER-other", "added");
        assert_eq!(
            super::my_review(&revision, "PHID-USER-me", false),
            (MyReview::None, false)
        );
    }

    #[test]
    fn own_closed_and_non_reviewable_revisions_do_not_wait() {
        let mut revision = review_revision("PHID-USER-me", "added");
        revision.fields.author_phid = Some("PHID-USER-me".into());
        assert_eq!(
            super::my_review(&revision, "PHID-USER-me", true),
            (MyReview::None, false)
        );
        revision.fields.author_phid = Some("other".into());
        for state in [
            "closed",
            "abandoned",
            "accepted",
            "needs-revision",
            "changes-planned",
            "draft",
        ] {
            let status = revision.fields.status.as_mut().unwrap();
            status.value = Some(state.into());
            status.closed = matches!(state, "closed" | "abandoned");
            assert_eq!(
                super::my_review(&revision, "PHID-USER-me", true),
                (MyReview::None, false),
                "{state}"
            );
        }
        revision.fields.status.as_mut().unwrap().value = Some("needs-review".into());
        revision.attachments.reviewers.reviewers.clear();
        assert_eq!(
            super::my_review(&revision, "PHID-USER-me", false),
            (MyReview::None, false)
        );
    }

    #[test]
    fn direct_verdict_overrides_pending_group_and_counts_pending_reviewers() {
        let revision = serde_json::from_value(serde_json::json!({
            "id": 1,
            "fields": {"authorPHID": "other", "status": {"value": "needs-review"}},
            "attachments": {"reviewers": {"reviewers": [
                {"reviewerPHID": "PHID-USER-me", "status": "accepted", "isBlocking": false},
                {"reviewerPHID": "PHID-PROJ-group", "status": "added", "isBlocking": true},
                {"reviewerPHID": "PHID-USER-other", "status": "accepted-older", "isBlocking": false}
            ]}}
        }))
        .unwrap();
        let active = super::PhabricatorClient::parse_active_diff(
            revision,
            1,
            &serde_json::json!({"1": {"changes": []}}),
            "PHID-USER-me",
            true,
        )
        .unwrap();
        assert_eq!(active.my_review, MyReview::Done);
        assert!(!active.via_group);
        assert_eq!(active.reviewers_pending, 2);
    }

    #[test]
    fn ownership_requires_authenticated_known_authors() {
        let mut own = revision_status("D1", true, false);
        own.commit_idxs = vec![0, 2];
        let mut foreign = revision_status("D2", false, true);
        foreign.commit_idxs = vec![1];
        let mut unknown = revision_status("D3", false, false);
        unknown.commit_idxs = vec![3];
        unknown.ownership_known = false;
        let mut validation = Validation {
            user: "reviewer".into(),
            viewer_phid: "PHID-USER-reviewer".into(),
            error: None,
            revisions: vec![own, foreign, unknown],
            client: None,
        };
        assert_eq!(
            super::own_revisions(&validation, 5),
            vec![Some(true), Some(false), Some(true), None, None]
        );
        validation.error = Some("Authentication failed".into());
        assert_eq!(super::own_revisions(&validation, 5), vec![None; 5]);
    }

    #[test]
    fn foreign_outdated_only_includes_foreign_mismatches() {
        let mut other_reason = revision_status("D4", false, false);
        other_reason.reason = Some("Revision spans several commits".into());
        other_reason.publishable = false;
        let validation = Validation {
            user: "reviewer".into(),
            viewer_phid: "PHID-USER-reviewer".into(),
            error: None,
            revisions: vec![
                revision_status("D1", true, true),
                revision_status("D2", false, true),
                revision_status("D3", false, false),
                other_reason,
            ],
            client: None,
        };
        let ids: Vec<_> = foreign_outdated(&validation)
            .iter()
            .map(|revision| revision.id.as_str())
            .collect();
        assert_eq!(ids, vec!["D2"]);
    }

    #[test]
    fn foreign_outdated_is_empty_when_authentication_failed() {
        let validation = Validation {
            user: String::new(),
            viewer_phid: String::new(),
            error: Some("Authentication failed".into()),
            revisions: vec![revision_status("D1", false, true)],
            client: None,
        };
        assert!(foreign_outdated(&validation).is_empty());
    }

    #[test]
    fn detects_revision_trailer() {
        let msg = "Bug 1 - Fix it r=reviewer\n\nDifferential Revision: https://phabricator.services.mozilla.com/D301379\n";
        assert_eq!(
            detect_revision(msg),
            Some((
                "https://phabricator.services.mozilla.com".to_string(),
                301379
            ))
        );
        assert_eq!(detect_revision("Bug 1 - no trailer"), None);
        assert_eq!(
            detect_revision("Differential Revision: https://example.com/not-a-revision"),
            None
        );
    }

    #[test]
    fn parse_revision_ids() {
        assert_eq!(parse_revision_id("D301379"), Some(301379));
        assert_eq!(parse_revision_id("301379"), Some(301379));
        assert_eq!(
            parse_revision_id("https://phabricator.services.mozilla.com/D301379"),
            Some(301379)
        );
        assert_eq!(parse_revision_id("Dnope"), None);
    }

    #[test]
    fn resolves_named_then_trailer_targets() {
        let trailer = "Bug 1\n\nDifferential Revision: https://phab.example/D7\n";
        let target = |base: &str, id| {
            Some(PhabTarget {
                base_url: base.to_string(),
                id,
            })
        };
        let targets = resolve_phab_targets(
            &["D5".to_string()],
            "https://named.example",
            &[Some("Bug 0"), Some(trailer), None],
        );
        assert_eq!(
            targets,
            vec![
                target("https://named.example", 5),
                target("https://phab.example", 7),
                None
            ]
        );
    }

    #[tokio::test]
    async fn validation_batches_revisions_and_preserves_individual_failures() {
        use super::Publisher;
        use axum::{
            extract::{Path, State},
            routing::post,
            Form, Json, Router,
        };
        use std::sync::Arc;

        // Give validation a token without changing the environment of other tests.
        const TEST: &str =
            "phabricator::tests::validation_batches_revisions_and_preserves_individual_failures";
        if std::env::var_os("LRV_PHAB_BATCH_TEST").is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST, "--nocapture"])
                .env("LRV_PHAB_BATCH_TEST", "1")
                .env("PHABRICATOR_API_KEY", "test-token")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        type Calls = Arc<tokio::sync::Mutex<Vec<(String, HashMap<String, String>)>>>;
        async fn conduit(
            State((calls, missing)): State<(Calls, bool)>,
            Path(method): Path<String>,
            Form(params): Form<HashMap<String, String>>,
        ) -> Json<serde_json::Value> {
            let responsible = params.contains_key("constraints[responsiblePHIDs][0]");
            calls.lock().await.push((method.clone(), params));
            let revision = |id| {
                serde_json::json!({
                    "id": id,
                    "fields": {
                        "title": format!("Revision {id}"),
                        "uri": format!("https://phab.example/D{id}"),
                        "diffPHID": format!("PHID-DIFF-{id}"),
                        "authorPHID": "PHID-USER-author",
                        "status": {"value": "needs-review", "name": "Needs Review", "closed": false}
                    },
                    "attachments": {"reviewers": {"reviewers": [{
                        "reviewerPHID": if id == 1 { "PHID-USER-reviewer" } else { "PHID-PROJ-group" },
                        "status": "added", "isBlocking": id == 1
                    }]}}
                })
            };
            let result = match method.as_str() {
                "user.whoami" => {
                    serde_json::json!({"phid": "PHID-USER-reviewer", "userName": "reviewer"})
                }
                "differential.revision.search" => serde_json::json!({
                    "data": if responsible { vec![revision(2)] } else if missing { vec![revision(1)] } else { vec![revision(2), revision(1)] }
                }),
                "differential.diff.search" => serde_json::json!({"data": [
                    {"id": 12, "phid": "PHID-DIFF-2"},
                    {"id": 11, "phid": "PHID-DIFF-1"}
                ]}),
                "differential.querydiffs" => serde_json::json!({
                    "11": {"changes": []}, "12": {"changes": []}
                }),
                _ => panic!("unexpected method {method}"),
            };
            Json(serde_json::json!({"error_code": null, "error_info": null, "result": result}))
        }
        for missing in [false, true] {
            let calls: Calls = Default::default();
            let app = Router::new()
                .route("/api/{method}", post(conduit))
                .with_state((calls.clone(), missing));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let publisher = Publisher::new(
                (1..=2)
                    .map(|id| {
                        Some(PhabTarget {
                            base_url: base.clone(),
                            id,
                        })
                    })
                    .collect(),
                &[parse_diff("").unwrap(), parse_diff("").unwrap()],
                &base,
            );
            assert_eq!(publisher.own_revisions(), vec![None, None]);
            let validation = publisher.validate().await;
            assert!(validation.error.is_none());
            assert_eq!(
                publisher.own_revisions(),
                vec![Some(false), if missing { None } else { Some(false) }]
            );
            assert!(validation.revisions[0].publishable);
            assert_eq!(validation.revisions[0].diff_id, 11);
            assert_eq!(validation.revisions[0].my_review, MyReview::Waiting);
            assert!(!validation.revisions[0].via_group);
            assert_eq!(validation.revisions[0].reviewers_pending, 1);
            if missing {
                assert!(!validation.revisions[1].publishable);
                assert_eq!(
                    validation.revisions[1].reason.as_deref(),
                    Some("No Phabricator revision found for D2")
                );
            } else {
                assert!(validation.revisions[1].publishable);
                assert_eq!(validation.revisions[1].diff_id, 12);
                assert_eq!(validation.revisions[1].my_review, MyReview::Waiting);
                assert!(validation.revisions[1].via_group);
            }
            let calls = calls.lock().await;
            assert_eq!(calls.len(), 5);
            for method in [
                "user.whoami",
                "differential.revision.search",
                "differential.diff.search",
                "differential.querydiffs",
            ] {
                assert_eq!(
                    calls.iter().filter(|(name, _)| name == method).count(),
                    if method == "differential.revision.search" {
                        2
                    } else {
                        1
                    }
                );
            }
            let params = &calls
                .iter()
                .find(|(name, params)| {
                    name == "differential.revision.search"
                        && params.contains_key("attachments[reviewers]")
                })
                .unwrap()
                .1;
            assert_eq!(params["constraints[ids][0]"], "1");
            assert_eq!(params["constraints[ids][1]"], "2");
            assert_eq!(params["attachments[reviewers]"], "1");
            let responsible_params = &calls
                .iter()
                .find(|(_, params)| params.contains_key("constraints[responsiblePHIDs][0]"))
                .unwrap()
                .1;
            assert_eq!(
                responsible_params["constraints[responsiblePHIDs][0]"],
                "PHID-USER-reviewer"
            );
            assert_eq!(responsible_params["constraints[ids][0]"], "1");
            assert_eq!(responsible_params["constraints[ids][1]"], "2");
            server.abort();
        }
    }

    #[tokio::test]
    async fn publishing_filters_commits_retries_and_rejects_duplicates() {
        use super::{PhabricatorClient, Publisher};
        use axum::{
            extract::{Path, State},
            routing::post,
            Form, Json, Router,
        };
        use std::sync::Arc;

        type Calls = Arc<tokio::sync::Mutex<Vec<(String, HashMap<String, String>)>>>;
        async fn conduit(
            State(calls): State<Calls>,
            Path(method): Path<String>,
            Form(params): Form<HashMap<String, String>>,
        ) -> Json<serde_json::Value> {
            let mut calls = calls.lock().await;
            let fail =
                method == "differential.revision.edit" && !calls.iter().any(|(m, _)| m == &method);
            calls.push((method, params));
            Json(if fail {
                serde_json::json!({"error_code": "ERR", "error_info": "retry me", "result": null})
            } else {
                serde_json::json!({"error_code": null, "error_info": null, "result": {}})
            })
        }
        let calls: Calls = Default::default();
        let app = Router::new()
            .route("/api/{method}", post(conduit))
            .with_state(calls.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut publisher = Publisher::published_for_test();
        let mut validation = publisher.validation.take().unwrap();
        validation.client = Some(PhabricatorClient::new(base, "test-token".into()).unwrap());
        publisher.validation.set(validation).ok().unwrap();
        publisher.published.lock().await.clear();
        let reply = Comment {
            body: "Agreed.".into(),
            in_reply_to: Some(ReplyTarget {
                origin: crate::types::NoteOrigin::Host,
                id: Some("PHID-XCMT-parent".into()),
                author: Some("alice".into()),
                body: "Why?".into(),
                source_url: None,
            }),
            ..comment("b.rs", CommentLine::Single(2), Side::New, Some(0))
        };
        let comments = vec![
            comment("a.rs", CommentLine::Range((5, 8)), Side::Old, Some(0)),
            comment("other.rs", CommentLine::Single(1), Side::New, Some(1)),
            reply,
        ];
        let result = publisher
            .publish_revision("D123", &comments, Some("overall"), ReviewAction::Accept)
            .await;
        assert!(result.unwrap_err().to_string().contains("retry me"));
        assert!(publisher.published_urls().await.is_empty());
        // Nothing was published, so the review may change before the retry.
        assert_eq!(
            publisher
                .publish_revision("D123", &comments, Some("changed"), ReviewAction::Accept)
                .await
                .unwrap()
                .url,
            "https://phab.example/D123"
        );
        assert_eq!(
            publisher
                .publish_revision("D123", &comments, Some("changed"), ReviewAction::Accept)
                .await
                .unwrap_err()
                .to_string(),
            "Revision already published"
        );
        assert_eq!(
            publisher.published_urls().await,
            vec!["https://phab.example/D123"]
        );
        let calls = calls.lock().await;
        let edits: Vec<_> = calls
            .iter()
            .filter(|(m, _)| m == "differential.revision.edit")
            .collect();
        assert_eq!(edits.len(), 2);
        let params = &edits[1].1;
        let expected: HashMap<String, String> = [
            ("objectIdentifier", "D123"),
            ("transactions[0][type]", "inline"),
            ("transactions[0][value][diff]", "1"),
            ("transactions[0][value][path]", "a.rs"),
            ("transactions[0][value][line]", "5"),
            ("transactions[0][value][length]", "4"),
            ("transactions[0][value][isNewFile]", "0"),
            ("transactions[0][value][content]", "body of a.rs"),
            ("transactions[1][type]", "inline"),
            ("transactions[1][value][content]", "Agreed."),
            (
                "transactions[1][value][replyToCommentPHID]",
                "PHID-XCMT-parent",
            ),
            ("transactions[2][type]", "comment"),
            ("transactions[2][value]", "changed"),
            ("transactions[3][type]", "accept"),
            ("transactions[3][value]", "true"),
            ("api.token", "test-token"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        assert_eq!(params, &expected);
        server.abort();
    }

    async fn publish_refresh_case(
        refresh: &str,
        action: ReviewAction,
    ) -> (RevisionStatusInfo, RevisionStatusInfo) {
        use axum::{
            extract::{Path, State},
            routing::post,
            Form, Json, Router,
        };

        async fn conduit(
            State(refresh): State<String>,
            Path(method): Path<String>,
            Form(params): Form<HashMap<String, String>>,
        ) -> Json<serde_json::Value> {
            let result = if method == "differential.revision.search" {
                assert_eq!(params["constraints[ids][0]"], "123");
                if refresh == "error" {
                    return Json(
                        serde_json::json!({"error_code": "ERR", "error_info": "refresh failed"}),
                    );
                }
                let responsible = params.contains_key("constraints[responsiblePHIDs][0]");
                if responsible {
                    assert_eq!(
                        params["constraints[responsiblePHIDs][0]"],
                        "PHID-USER-reviewer"
                    );
                }
                serde_json::json!({"data": if responsible || refresh == "missing" {
                    vec![]
                } else {
                    vec![serde_json::json!({
                        "id": 123,
                        "fields": {"status": {"value": "accepted", "name": "Accepted", "closed": true}},
                        "attachments": {"reviewers": {"reviewers": [
                            {"reviewerPHID": "PHID-USER-reviewer", "status": "accepted"}
                        ]}}
                    })]
                }})
            } else {
                assert_eq!(method, "differential.revision.edit");
                serde_json::json!({})
            };
            Json(serde_json::json!({"result": result, "error_code": null}))
        }
        let app = Router::new()
            .route("/api/{method}", post(conduit))
            .with_state(refresh.to_string());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut publisher = super::Publisher::published_for_test();
        let mut validation = publisher.validation.take().unwrap();
        validation.client = Some(super::PhabricatorClient::new(base, "test-token".into()).unwrap());
        let revision = &mut validation.revisions[0];
        revision.status = Some("needs-review".into());
        revision.status_name = Some("Needs Review".into());
        revision.my_review = MyReview::Waiting;
        revision.via_group = true;
        revision.reviewers_pending = 2;
        publisher.validation.set(validation).ok().unwrap();
        publisher.published.lock().await.clear();
        let info = publisher
            .publish_revision("D123", &[], Some("review"), action)
            .await
            .unwrap();
        let status = publisher.statuses().await.remove(0);
        server.abort();
        (info, status)
    }

    #[tokio::test]
    async fn publishing_refreshes_review_state() {
        let (info, status) = publish_refresh_case("success", ReviewAction::Accept).await;
        for revision in [info, status] {
            assert_eq!(revision.status.as_deref(), Some("accepted"));
            assert_eq!(revision.status_name.as_deref(), Some("Accepted"));
            assert_eq!(revision.my_review, MyReview::Done);
            assert!(!revision.via_group);
            assert_eq!(revision.reviewers_pending, 0);
            assert!(revision.closed);
            assert!(revision.published);
            assert!(revision.publishable);
            assert!(revision.reason.is_none());
            assert!(!revision.outdated);
        }
    }

    #[tokio::test]
    async fn publishing_refresh_failure_uses_optimistic_review_state() {
        for refresh in ["error", "missing"] {
            for action in [
                ReviewAction::Accept,
                ReviewAction::RequestChanges,
                ReviewAction::Comment,
            ] {
                let (info, status) = publish_refresh_case(refresh, action).await;
                for revision in [info, status] {
                    assert_eq!(
                        revision.my_review,
                        if action == ReviewAction::Comment {
                            MyReview::Waiting
                        } else {
                            MyReview::Done
                        }
                    );
                    assert_eq!(revision.status.as_deref(), Some("needs-review"));
                    assert_eq!(revision.status_name.as_deref(), Some("Needs Review"));
                    assert!(revision.via_group);
                    assert_eq!(revision.reviewers_pending, 2);
                    assert!(!revision.closed);
                    assert!(revision.published);
                }
            }
        }
    }

    #[tokio::test]
    async fn own_revision_verdict_is_rejected_before_creating_drafts() {
        let mut publisher = super::Publisher::published_for_test();
        let mut validation = publisher.validation.take().unwrap();
        validation.revisions[0].own = true;
        publisher.validation.set(validation).ok().unwrap();
        publisher.published.lock().await.clear();
        let error = publisher
            .publish_revision("D123", &[], None, ReviewAction::Accept)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("your own revision"));
        assert!(publisher.published.lock().await.is_empty());
    }

    #[test]
    fn revision_publish_joins_general_comments() {
        let comments = vec![
            comment("a.rs", CommentLine::Range((5, 8)), Side::Old, Some(1)),
            comment("(commit)", CommentLine::Single(1), Side::New, Some(1)),
        ];
        let plan = build_revision_publish(&comments, Some("overall"), ReviewAction::Accept);
        assert_eq!(plan.inlines[0].length, 4);
        assert!(!plan.inlines[0].is_new_file);
        assert_eq!(plan.comment.as_deref(), Some("body of (commit)\n\noverall"));
        assert_eq!(plan.action, ReviewAction::Accept);
        assert_eq!(
            build_revision_publish(&[], Some("  "), ReviewAction::Comment).comment,
            None
        );
    }

    #[test]
    fn revision_publish_skips_replies_without_a_body() {
        let note = ReplyTarget {
            origin: crate::types::NoteOrigin::Agent,
            id: Some("7".into()),
            author: Some("alice".into()),
            body: "Why?".into(),
            source_url: None,
        };
        let address = Comment {
            body: String::new(),
            in_reply_to: Some(note.clone()),
            ..comment("a.rs", CommentLine::Single(3), Side::New, None)
        };
        let reply = Comment {
            body: "Because of the cache.".into(),
            in_reply_to: Some(note),
            ..comment("a.rs", CommentLine::Single(3), Side::New, None)
        };
        let plan = build_revision_publish(&[address, reply], None, ReviewAction::Comment);
        assert_eq!(plan.inlines.len(), 1);
        assert_eq!(plan.inlines[0].body, "Because of the cache.");
        // Only a Phabricator comment PHID makes a threaded reply.
        assert_eq!(plan.inlines[0].reply_to, None);
        assert_eq!(plan.comment, None);
    }

    #[test]
    fn host_notes_are_identified_by_comment_phid() {
        let client =
            super::PhabricatorClient::new("http://phab.example".into(), "t".into()).unwrap();
        let revision: super::RevisionData =
            serde_json::from_value(serde_json::json!({"id": 1, "fields": {}})).unwrap();
        let comment = |phid: Option<&str>| {
            serde_json::json!({
                "id": 7,
                "phid": phid,
                "authorPHID": null,
                "removed": false,
                "content": {"raw": "Why?"}
            })
        };
        let transaction: super::TransactionData = serde_json::from_value(serde_json::json!({
            "type": "inline",
            "authorPHID": null,
            "fields": {"path": "a.rs", "line": 3, "length": 1, "isNewFile": true, "isDone": true},
            "comments": [comment(Some("PHID-XCMT-1")), comment(None)]
        }))
        .unwrap();
        let mut notes = Vec::new();
        client.append_inline_notes(&mut notes, &revision, &transaction, &HashMap::new());
        let ids: Vec<_> = notes.iter().map(|note| note.id.as_deref()).collect();
        assert_eq!(ids, [Some("PHID-XCMT-1"), Some("7")]);
        assert!(notes.iter().all(|note| note.done));
    }

    #[test]
    fn inline_side_comes_from_is_new_file() {
        let client =
            super::PhabricatorClient::new("http://phab.example".into(), "t".into()).unwrap();
        let revision: super::RevisionData =
            serde_json::from_value(serde_json::json!({"id": 1, "fields": {}})).unwrap();
        let mut notes = Vec::new();
        for is_new_file in [false, true] {
            let transaction: super::TransactionData = serde_json::from_value(serde_json::json!({
                "type": "inline",
                "authorPHID": null,
                "fields": {"path": "a.rs", "line": 3, "length": 1, "isNewFile": is_new_file},
                "comments": [{"id": 7, "phid": null, "authorPHID": null,
                              "content": {"raw": "text"}}]
            }))
            .unwrap();
            client.append_inline_notes(&mut notes, &revision, &transaction, &HashMap::new());
        }
        let sides: Vec<_> = notes.iter().map(|note| note.side).collect();
        assert_eq!(sides, [Side::Old, Side::New]);
    }

    #[test]
    fn replies_follow_the_inline_they_answer() {
        let client =
            super::PhabricatorClient::new("http://phab.example".into(), "t".into()).unwrap();
        let revision: super::RevisionData =
            serde_json::from_value(serde_json::json!({"id": 1, "fields": {}})).unwrap();
        // Newest first, as `transaction.search` returns them.
        let transactions: Vec<super::TransactionData> = [
            ("PHID-XCMT-2", 200, Some("PHID-XCMT-1")),
            ("PHID-XCMT-1", 100, None),
        ]
        .iter()
        .map(|(phid, date, reply_to)| {
            serde_json::from_value(serde_json::json!({
                "type": "inline",
                "authorPHID": null,
                "dateCreated": date,
                "fields": {"path": "a.rs", "line": 3, "length": 1, "isNewFile": true,
                           "replyToCommentPHID": reply_to},
                "comments": [{"id": 7, "phid": phid, "authorPHID": null,
                              "dateCreated": date, "content": {"raw": "text"}}]
            }))
            .unwrap()
        })
        .collect();
        let mut notes = Vec::new();
        for transaction in transactions.iter().rev() {
            client.append_inline_notes(&mut notes, &revision, transaction, &HashMap::new());
        }
        super::sort_notes(&mut notes);
        let ids: Vec<_> = notes.iter().map(|note| note.id.as_deref()).collect();
        assert_eq!(ids, [Some("PHID-XCMT-1"), Some("PHID-XCMT-2")]);
        assert_eq!(notes[0].date.as_deref(), Some("1970-01-01T00:01:40.000Z"));
        assert_eq!(notes[1].reply_to.as_deref(), Some("PHID-XCMT-1"));
    }

    #[test]
    fn diff_match_compares_file_blobs() {
        // Ids from `git hash-object`.
        let local = diff_blobs(
            &parse_diff(
                "diff --git a/a.rs b/a.rs\nindex 7d97293bac..a18c3e8473 100644\n\
                 --- a/a.rs\n+++ b/a.rs\n@@ -2,3 +2,3 @@\n two\n-old\n+new\n four\n\
                 diff --git a/gone.rs b/gone.rs\ndeleted file mode 100644\n\
                 index b023018cab..0000000000\n--- a/gone.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n",
            )
            .unwrap(),
        );
        // Phabricator hunks hold whole files; numbers may be strings.
        let active = |corpus: &str, missing_newline: serde_json::Value| ActiveDiff {
            title: String::new(),
            uri: String::new(),
            author_phid: None,
            closed: false,
            status: None,
            status_name: None,
            my_review: MyReview::None,
            via_group: false,
            reviewers_pending: 0,
            diff_id: 9,
            blobs: remote_blobs(&serde_json::json!({"changes": [
                {"currentPath": "a.rs", "oldPath": "a.rs", "type": "2",
                 "hunks": [{"corpus": corpus, "isMissingNewNewline": missing_newline}]},
                {"currentPath": "", "oldPath": "gone.rs", "type": 3,
                 "hunks": [{"corpus": "-bye\n"}]},
                // Binary files and moves have no hunks to compare.
                {"currentPath": "image.png", "type": "2", "hunks": []}
            ]})),
        };
        let check = |active: &ActiveDiff| check_diff_matches("D1", &local, active);

        // Any alignment of the same change matches.
        let corpus = " one\n two\n-old\n+new\n four\n";
        assert!(check(&active(corpus, serde_json::Value::Null)).is_ok());
        assert!(check(&active(" one\n two\n+new\n-old\n four\n", "0".into())).is_ok());

        let err = check(&active(
            " one\n two\n-old\n+newer\n four\n",
            serde_json::Value::Null,
        ))
        .unwrap_err()
        .to_string();
        assert!(err.contains("id 9") && err.contains("D1"), "{err}");
        assert!(err.ends_with("these files differ: a.rs"), "{err}");

        // A new file without a final newline differs from one with it.
        assert!(check(&active(corpus, "1".into())).is_err());
        let blobs = remote_blobs(&serde_json::json!({"changes": [{"currentPath": "a.rs",
            "type": "2", "hunks": [{"corpus": corpus, "isMissingNewNewline": "1"}]}]}));
        assert_eq!(
            blobs["a.rs"].new.as_deref(),
            Some("e31cbd97246d0c9b8abe52fd5ef9ed42533cf0e9")
        );
    }
}
