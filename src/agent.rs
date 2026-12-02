use crate::review_context::ContextFile;
use crate::types::{CommentLine, ReplyTarget, Side};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{watch, Notify};
use tokio::time::Instant;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Discussion {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<ReplyTarget>,
    pub id: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub summarize: bool,
    pub file: String,
    pub line: CommentLine,
    pub side: Side,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_idx: Option<usize>,
}

#[derive(Deserialize)]
pub struct DiscussionRequest {
    pub note: Option<ReplyTarget>,
    pub file: Option<String>,
    pub line: Option<CommentLine>,
    pub side: Option<Side>,
    pub body: String,
    pub commit_idx: Option<usize>,
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub summarize: bool,
}

impl DiscussionRequest {
    pub fn is_valid(&self) -> bool {
        !self.body.trim().is_empty()
            && (self.note.is_none() || self.thread_id.is_none())
            && (!self.summarize || self.thread_id.is_some())
            && (self.thread_id.is_some()
                || (self.file.as_ref().is_some_and(|file| !file.is_empty())
                    && self.line.as_ref().is_some_and(CommentLine::is_valid)
                    && self.side.is_some()))
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    Discussion {
        discussion: Discussion,
    },
    DiscussionDeleted {
        id: String,
    },
    ReviewRequest {
        commit_idx: usize,
        commit_hash: Option<String>,
        subject: Option<String>,
        /// Guidance the repository's `review-context.toml` gives for the commit.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        review_context: Vec<ContextFile>,
    },
}

#[derive(Serialize, Deserialize, Clone)]
pub struct QueuedEvent {
    pub seq: u64,
    #[serde(flatten)]
    pub event: AgentEvent,
}

#[derive(Serialize, Deserialize)]
pub struct Poll {
    pub events: Vec<QueuedEvent>,
    pub cursor: u64,
    pub ended: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct AgentPresence {
    pub attached: bool,
    pub busy: bool,
    /// Highest cursor the agent has polled from: every event up to it has been handled.
    pub acked: u64,
}

struct Inner {
    events: Vec<QueuedEvent>,
    deleted: HashSet<String>,
    next_seq: u64,
    next_reply: u64,
    active_polls: usize,
    last_activity: Option<Instant>,
    closed: bool,
    busy: bool,
    acked: u64,
    polls_started: u64,
}

pub struct AgentChannel {
    inner: Mutex<Inner>,
    latest: watch::Sender<u64>,
    lease: Duration,
    presence: watch::Sender<AgentPresence>,
    activity: Notify,
}

struct PollGuard<'a>(&'a AgentChannel);

impl Drop for PollGuard<'_> {
    fn drop(&mut self) {
        let mut inner = self.0.inner.lock().unwrap();
        inner.active_polls -= 1;
        inner.last_activity = Some(Instant::now());
        self.0.activity.notify_one();
    }
}

impl AgentChannel {
    pub fn new(lease: Duration) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                events: Vec::new(),
                deleted: HashSet::new(),
                next_seq: 1,
                next_reply: 1,
                active_polls: 0,
                last_activity: None,
                closed: false,
                busy: false,
                acked: 0,
                polls_started: 0,
            }),
            latest: watch::channel(0).0,
            lease,
            presence: watch::channel(AgentPresence::default()).0,
            activity: Notify::new(),
        })
    }

    pub fn push(&self, event: AgentEvent) -> u64 {
        let mut inner = self.inner.lock().unwrap();
        self.push_locked(&mut inner, event)
    }

    fn push_locked(&self, inner: &mut Inner, event: AgentEvent) -> u64 {
        let seq = inner.next_seq;
        inner.next_seq += 1;
        inner.events.push(QueuedEvent { seq, event });
        self.latest.send_replace(seq);
        seq
    }

    pub fn request_review(
        &self,
        commit_idx: usize,
        commit_hash: Option<String>,
        subject: Option<String>,
        review_context: Vec<ContextFile>,
    ) -> u64 {
        self.push(AgentEvent::ReviewRequest {
            commit_idx,
            commit_hash,
            subject,
            review_context,
        })
    }

    pub fn add_discussion(&self, req: DiscussionRequest) -> Option<Discussion> {
        if !req.is_valid() {
            return None;
        }
        let mut inner = self.inner.lock().unwrap();
        let (file, line, side, commit_idx) = if let Some(id) = &req.thread_id {
            let root = inner.events.iter().find_map(|event| match &event.event {
                AgentEvent::Discussion { discussion }
                    if discussion.id == *id && discussion.thread_id.is_none() =>
                {
                    Some(discussion)
                }
                _ => None,
            })?;
            (
                root.file.clone(),
                root.line.clone(),
                root.side,
                root.commit_idx,
            )
        } else {
            (req.file?, req.line?, req.side?, req.commit_idx)
        };
        let discussion = Discussion {
            note: req.note,
            id: format!("lrv-discussion-{}", inner.next_seq),
            created_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            thread_id: req.thread_id,
            summarize: req.summarize,
            file,
            line,
            side,
            body: req.body,
            commit_idx,
        };
        self.push_locked(
            &mut inner,
            AgentEvent::Discussion {
                discussion: discussion.clone(),
            },
        );
        Some(discussion)
    }

    pub fn root_discussion(&self, id: &str) -> Option<Discussion> {
        self.inner
            .lock()
            .unwrap()
            .events
            .iter()
            .find_map(|event| match &event.event {
                AgentEvent::Discussion { discussion }
                    if discussion.id == id && discussion.thread_id.is_none() =>
                {
                    Some(discussion.clone())
                }
                _ => None,
            })
    }

    pub fn delete_discussion(&self, id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if !inner.events.iter().any(|event| {
            matches!(
                &event.event,
                AgentEvent::Discussion { discussion }
                    if discussion.id == id && discussion.thread_id.is_none()
            )
        }) {
            return false;
        }
        inner.events.retain(|event| match &event.event {
            AgentEvent::Discussion { discussion } => {
                discussion.id != id && discussion.thread_id.as_deref() != Some(id)
            }
            AgentEvent::DiscussionDeleted { .. } | AgentEvent::ReviewRequest { .. } => true,
        });
        inner.deleted.insert(id.to_string());
        self.push_locked(
            &mut inner,
            AgentEvent::DiscussionDeleted { id: id.to_string() },
        );
        true
    }

    pub fn is_deleted(&self, id: &str) -> bool {
        self.inner.lock().unwrap().deleted.contains(id)
    }

    pub fn reply_id(&self) -> String {
        let mut inner = self.inner.lock().unwrap();
        let id = format!("lrv-reply-{}", inner.next_reply);
        inner.next_reply += 1;
        id
    }

    pub fn discussions(&self) -> Vec<Discussion> {
        self.inner
            .lock()
            .unwrap()
            .events
            .iter()
            .filter_map(|event| match &event.event {
                AgentEvent::Discussion { discussion } => Some(discussion.clone()),
                AgentEvent::DiscussionDeleted { .. } | AgentEvent::ReviewRequest { .. } => None,
            })
            .collect()
    }

    pub async fn wait(&self, after: u64, timeout: Duration) -> Poll {
        {
            let mut inner = self.inner.lock().unwrap();
            inner.active_polls += 1;
            inner.polls_started += 1;
            inner.busy = false;
            inner.acked = inner.acked.max(after);
            inner.last_activity = Some(Instant::now());
            // Also notify when a note write already attached the agent: the launcher
            // needs to distinguish startup from its first listen poll.
            self.presence.send_replace(AgentPresence {
                attached: !inner.closed,
                busy: false,
                acked: inner.acked,
            });
            self.activity.notify_one();
        }
        let _guard = PollGuard(self);
        let mut rx = self.latest.subscribe();
        let _ = tokio::time::timeout(timeout, async {
            loop {
                {
                    let inner = self.inner.lock().unwrap();
                    if inner.closed || inner.events.iter().any(|event| event.seq > after) {
                        break;
                    }
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
        let mut inner = self.inner.lock().unwrap();
        let events: Vec<_> = inner
            .events
            .iter()
            .filter(|event| event.seq > after)
            .cloned()
            .collect();
        if !events.is_empty() && !inner.closed {
            inner.busy = true;
            self.set_presence(&inner, true, true);
        }
        Poll {
            cursor: events.last().map_or(after, |event| event.seq),
            events,
            ended: inner.closed,
        }
    }

    pub fn touch(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.last_activity = Some(Instant::now());
        self.set_presence(&inner, !inner.closed, inner.busy);
        self.activity.notify_one();
    }

    fn set_presence(&self, inner: &Inner, attached: bool, busy: bool) {
        let presence = AgentPresence {
            attached,
            busy: attached && busy,
            acked: inner.acked,
        };
        self.presence.send_if_modified(|value| {
            if *value == presence {
                return false;
            }
            *value = presence;
            true
        });
    }

    pub fn presence(&self) -> watch::Receiver<AgentPresence> {
        self.presence.subscribe()
    }

    pub async fn track_presence(&self) {
        loop {
            let expiry = {
                let mut inner = self.inner.lock().unwrap();
                if inner.closed {
                    break;
                }
                let expiry = if inner.active_polls > 0 {
                    None
                } else {
                    inner.last_activity.map(|time| time + self.lease)
                };
                let now = Instant::now();
                let attached = inner.active_polls > 0 || expiry.is_some_and(|time| time > now);
                if !attached {
                    inner.busy = false;
                }
                self.set_presence(&inner, attached, inner.busy);
                expiry.filter(|time| *time > now)
            };
            tokio::select! {
                _ = async {
                    if let Some(expiry) = expiry {
                        tokio::time::sleep_until(expiry).await;
                    }
                }, if expiry.is_some() => {}
                _ = self.activity.notified() => {}
            }
        }
    }

    pub fn attached(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        !inner.closed
            && (inner.active_polls > 0
                || inner
                    .last_activity
                    .is_some_and(|t| t.elapsed() < self.lease))
    }

    pub fn polls_started(&self) -> u64 {
        self.inner.lock().unwrap().polls_started
    }

    pub fn close(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.closed = true;
        inner.busy = false;
        self.set_presence(&inner, false, false);
        self.activity.notify_one();
        self.latest.send_modify(|version| *version += 1);
    }

    pub async fn drain(&self, max: Duration) {
        let _ = tokio::time::timeout(max, async {
            loop {
                if self.inner.lock().unwrap().active_polls == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
    }
}

pub fn lease_from_env() -> Duration {
    Duration::from_secs(
        std::env::var("LRV_AGENT_LEASE_SECS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(300),
    )
}
