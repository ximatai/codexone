use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use sha2::{Digest, Sha256};

use crate::{Identity, valid_field};

const SESSION_TTL: Duration = Duration::from_secs(4 * 3600);
const TURN_STATE_TTL: Duration = Duration::from_secs(4 * 3600);
const CAPACITY: usize = 1024;
type Hash = [u8; 32];

struct SessionEntry {
    account: Identity,
    expires: Instant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionMatch {
    Active(Identity),
    Expired(Identity),
}

impl SessionMatch {
    pub fn active(&self) -> Option<&Identity> {
        match self {
            Self::Active(owner) => Some(owner),
            Self::Expired(_) => None,
        }
    }
}

/// A soft preference must never be restored into the trusted turn-state map.
pub struct SessionHandoff {
    pub digest: Hash,
    pub account: Identity,
    pub remaining_seconds: u64,
}

fn digest(key: &str, label: Option<SessionLabel>, value: &str) -> Hash {
    let mut hash = Sha256::new();
    hash.update(key);
    hash.update([0]);
    if let Some(label) = label {
        hash.update(label.name());
        hash.update([0]);
    }
    hash.update(value);
    hash.finalize().into()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionLabel {
    ThreadId,
    SessionId,
    SessionIdUnderscore,
    XSessionId,
    ConversationIdUnderscore,
    XConversationId,
}

impl SessionLabel {
    const PRIORITY: [Self; 6] = [
        Self::ThreadId,
        Self::SessionId,
        Self::SessionIdUnderscore,
        Self::XSessionId,
        Self::ConversationIdUnderscore,
        Self::XConversationId,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::ThreadId => "thread-id",
            Self::SessionId => "session-id",
            Self::SessionIdUnderscore => "session_id",
            Self::XSessionId => "x-session-id",
            Self::ConversationIdUnderscore => "conversation_id",
            Self::XConversationId => "x-conversation-id",
        }
    }
}

fn labels<'a>(
    key: &'a str,
    headers: &'a [(SessionLabel, &str)],
) -> impl Iterator<Item = Hash> + 'a {
    SessionLabel::PRIORITY.into_iter().filter_map(move |label| {
        let (_, value) = headers.iter().find(|(name, _)| *name == label)?;
        (!value.is_empty() && value.len() <= 8192).then(|| digest(key, Some(label), value))
    })
}

/// Key-scoped soft preferences. Each transport supplies its first value for each known label.
#[derive(Default)]
pub struct SessionAffinity {
    entries: Mutex<HashMap<Hash, SessionEntry>>,
}

/// Only digests cross the preparation queue. Resolve again on every admission attempt.
#[derive(Clone)]
pub struct SessionLookup {
    sessions: Arc<SessionAffinity>,
    hashes: Vec<Hash>,
}

impl std::fmt::Debug for SessionLookup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionLookup").finish_non_exhaustive()
    }
}

impl SessionLookup {
    pub fn resolve(&self, now: Instant) -> Option<SessionMatch> {
        self.sessions
            .lookup_hashes(self.hashes.iter().copied(), now)
    }
}

impl SessionAffinity {
    pub fn for_admission(
        self: &Arc<Self>,
        key: &str,
        headers: &[(SessionLabel, &str)],
    ) -> Option<SessionLookup> {
        if !valid_field(key, 256) {
            return None;
        }
        let hashes: Vec<_> = labels(key, headers).collect();
        (!hashes.is_empty()).then(|| SessionLookup {
            sessions: Arc::clone(self),
            hashes,
        })
    }

    pub const CAPACITY: usize = CAPACITY;

    pub fn preferred(
        &self,
        key: &str,
        headers: &[(SessionLabel, &str)],
        now: Instant,
    ) -> Option<Identity> {
        match self.lookup(key, headers, now)? {
            SessionMatch::Active(owner) => Some(owner),
            SessionMatch::Expired(_) => None,
        }
    }

    pub fn lookup(
        &self,
        key: &str,
        headers: &[(SessionLabel, &str)],
        now: Instant,
    ) -> Option<SessionMatch> {
        if !valid_field(key, 256) {
            return None;
        }
        self.lookup_hashes(labels(key, headers), now)
    }

    fn lookup_hashes(
        &self,
        hashes: impl Iterator<Item = Hash>,
        now: Instant,
    ) -> Option<SessionMatch> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let mut expired = None;
        for hash in hashes {
            if let Some(entry) = entries.get(&hash) {
                if entry.expires > now {
                    return Some(SessionMatch::Active(entry.account.clone()));
                }
                expired.get_or_insert(&entry.account);
            }
        }
        expired.cloned().map(SessionMatch::Expired)
    }

    pub fn observe(
        &self,
        key: &str,
        headers: &[(SessionLabel, &str)],
        account: &Identity,
        now: Instant,
    ) {
        if !valid_field(key, 256) || !account.valid() {
            return;
        }
        let hashes: Vec<_> = labels(key, headers).collect();
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let expires = now + SESSION_TTL;
        for (index, &hash) in hashes.iter().enumerate() {
            if let Some(entry) = entries.get_mut(&hash) {
                // A thread can move without redirecting unrelated threads sharing a session.
                if index == 0 || entry.expires <= now {
                    entry.account = account.clone();
                }
                entry.expires = expires;
                continue;
            }
            if entries.len() >= CAPACITY
                && let Some(oldest) = entries
                    .iter()
                    // A new thread must not evict its own shared session before renewal.
                    .filter(|(hash, _)| !hashes.contains(hash))
                    .min_by_key(|(hash, e)| (e.expires, *hash))
                    .map(|(&k, _)| k)
            {
                entries.remove(&oldest);
            }
            entries.insert(
                hash,
                SessionEntry {
                    account: account.clone(),
                    expires,
                },
            );
        }
    }

    pub fn handoff(&self, now: Instant) -> Vec<SessionHandoff> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter_map(|(&digest, entry)| {
                let remaining_seconds = entry.expires.checked_duration_since(now)?.as_secs();
                (remaining_seconds > 0).then(|| SessionHandoff {
                    digest,
                    account: entry.account.clone(),
                    remaining_seconds,
                })
            })
            .collect()
    }

    pub fn restore(&self, records: Vec<SessionHandoff>, elapsed_seconds: u64, now: Instant) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if !entries.is_empty() || records.len() > CAPACITY {
            return;
        }
        for record in records {
            let remaining = record.remaining_seconds.saturating_sub(elapsed_seconds);
            if remaining > 0
                && record.remaining_seconds <= SESSION_TTL.as_secs()
                && record.account.valid()
            {
                entries.insert(
                    record.digest,
                    SessionEntry {
                        account: record.account,
                        expires: now + Duration::from_secs(remaining),
                    },
                );
            }
        }
    }
}

/// Key-scoped owners of trusted upstream turn-state. A token observed on different accounts
/// remains ambiguous until the entry expires. A token never grants object or draining access.
#[derive(Default)]
pub struct TurnStateOwners {
    entries: Mutex<HashMap<Hash, TurnStateEntry>>,
}

struct TurnStateEntry {
    owner: Option<Identity>,
    expires: Instant,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TurnStateProblem {
    Invalid,
    Unknown,
    Expired,
    Conflict,
}

/// One bounded digest and its owner, or a tombstone for a conflicting observation.
pub struct TurnStateHandoff {
    pub digest: Hash,
    pub owner: Option<Identity>,
    pub remaining_seconds: u64,
}

impl TurnStateOwners {
    pub const CAPACITY: usize = CAPACITY;

    pub fn valid_token(token: &str) -> bool {
        !token.is_empty()
            && token.len() <= 8192
            && token
                .bytes()
                .all(|byte| byte == 9 || (byte >= 32 && byte != 127))
    }

    pub fn owner(
        &self,
        key: &str,
        token: &str,
        now: Instant,
    ) -> std::result::Result<Identity, TurnStateProblem> {
        if !valid_field(key, 256) || !Self::valid_token(token) {
            return Err(TurnStateProblem::Invalid);
        }
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let owner = entries
            .get_mut(&digest(key, None, token))
            .ok_or(TurnStateProblem::Unknown)?;
        if owner.expires <= now {
            return Err(TurnStateProblem::Expired);
        }
        let account = owner.owner.clone().ok_or(TurnStateProblem::Conflict)?;
        owner.expires = now + TURN_STATE_TTL;
        Ok(account)
    }

    pub fn observe(&self, key: &str, token: &str, account: &Identity, now: Instant) {
        if !valid_field(key, 256) || !Self::valid_token(token) || !account.valid() {
            return;
        }
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let hash = digest(key, None, token);
        if let Some(entry) = entries.get_mut(&hash) {
            if entry.expires <= now {
                entry.owner = Some(account.clone());
            } else if entry.owner.as_ref() != Some(account) {
                entry.owner = None;
            }
            entry.expires = now + TURN_STATE_TTL;
        } else {
            if entries.len() >= CAPACITY
                && let Some(oldest) = entries
                    .iter()
                    .min_by_key(|(hash, entry)| (entry.expires, *hash))
                    .map(|(&hash, _)| hash)
            {
                entries.remove(&oldest);
            }
            entries.insert(
                hash,
                TurnStateEntry {
                    owner: Some(account.clone()),
                    expires: now + TURN_STATE_TTL,
                },
            );
        }
    }

    pub fn handoff(&self, now: Instant) -> Vec<TurnStateHandoff> {
        self.entries
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .filter_map(|(&digest, entry)| {
                let remaining_seconds = entry.expires.checked_duration_since(now)?.as_secs();
                (remaining_seconds != 0).then(|| TurnStateHandoff {
                    digest,
                    owner: entry.owner.clone(),
                    remaining_seconds,
                })
            })
            .collect()
    }

    pub fn restore(&self, records: Vec<TurnStateHandoff>, elapsed_seconds: u64, now: Instant) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !entries.is_empty() || records.len() > CAPACITY {
            return;
        }
        for record in records {
            if record.remaining_seconds > TURN_STATE_TTL.as_secs()
                || record
                    .owner
                    .as_ref()
                    .is_some_and(|identity| !identity.valid())
            {
                continue;
            }
            let remaining = record.remaining_seconds.saturating_sub(elapsed_seconds);
            if remaining != 0 {
                entries.insert(
                    record.digest,
                    TurnStateEntry {
                        owner: record.owner,
                        expires: now + Duration::from_secs(remaining),
                    },
                );
            }
        }
    }
}
