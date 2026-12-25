use std::{collections::HashSet, time::Duration};

use rusqlite::{Connection, Transaction, params};

use crate::{
    ACCOUNT_CAPACITY, Error, Health, Identity, MAX_ACCOUNTS, MAX_PACING_WAIT, MAX_TIME, Reference,
    Result, health::Availability, unix_seconds, valid_field,
};

const BINDING_TTL_SECONDS: i64 = 30 * 86_400;
const PREFERRED_WAIT: Duration = Duration::from_secs(3);

/// Prepared from a trusted account record and decrypted credential outside the writer.
#[derive(Clone, Debug)]
pub struct Candidate {
    pub identity: Identity,
    pub revision: i64,
    pub credential_version: i64,
    pub access_expires_at_unix_seconds: i64,
    pub continuation: bool,
}

impl Candidate {
    fn valid(&self) -> bool {
        self.identity.valid()
            && (1..=1_000_000).contains(&self.revision)
            && (1..=1_000_000).contains(&self.credential_version)
            && (1..=MAX_TIME).contains(&self.access_expires_at_unix_seconds)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuotaOrder {
    SoonestReset,
    Progress,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowDeviation {
    pub duration_seconds: i64,
    /// Signed tenths of a percentage point, matching the overview.
    pub tenths: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct QuotaRank {
    pub earliest: i64,
    pub auto_reset_in: Option<i64>,
    pub exhausted: bool,
    pub windows: [Option<WindowDeviation>; 2],
}

impl QuotaRank {
    fn progress(self) -> i64 {
        progress_band(self.windows.into_iter().flatten().map(|w| w.tenths))
    }

    fn score(self, order: QuotaOrder) -> i64 {
        if self.exhausted {
            return i64::MAX;
        }
        match order {
            QuotaOrder::SoonestReset => self.earliest,
            QuotaOrder::Progress => {
                let base = self.progress();
                match self.auto_reset_in {
                    Some(1..=1800) => -6,
                    Some(1801..=7200) => -5,
                    Some(7201..=21600) if base > 0 => base - 1,
                    _ => base,
                }
            }
        }
    }
}

// A tight window always wins over spare capacity in the other window.
// One reported window is sufficient. Never infer headroom from a missing field.
fn progress_band(deviations: impl Iterator<Item = i32>) -> i64 {
    let mut bands = deviations.map(|d| match d {
        ..=-200 => -2,
        -199..=-51 => -1,
        -50..=50 => 0,
        51..=199 => 1,
        _ => 2,
    });
    let first = bands.next().unwrap_or(0);
    let second = bands.next().unwrap_or(first);
    let worst = first.max(second);
    if worst > 0 {
        worst
    } else if worst == 0 {
        first.min(second).max(-1)
    } else {
        first + second
    }
}

pub struct Selection<'a> {
    pub principal: &'a str,
    pub model: &'a str,
    /// Request ID, falling back to the attempt ID.
    pub seed: &'a str,
    pub candidates: &'a [Candidate],
    pub references: &'a [Reference<'a>],
    pub connection: Option<&'a Identity>,
    /// Verified turn-state owner. It restricts selection without granting draining access.
    pub required: Option<&'a Identity>,
    pub preferred: Option<&'a Identity>,
    pub policy: RoutingPolicy<'a>,
}

pub trait QuotaReader {
    fn rank(&self, db: &Connection, id: &str, revision: i64, now: i64) -> Option<QuotaRank>;
}

#[derive(Default, Clone, Copy)]
pub struct RoutingPolicy<'a> {
    /// Listed healthy primaries win in order. Unlisted backups balance normally.
    pub priority: &'a [String],
    pub quota: Option<(QuotaOrder, &'a dyn QuotaReader)>,
    pub listings: Option<&'a crate::ModelListings>,
}

fn binding_owners(
    db: &Connection,
    principal: &str,
    reference: Reference<'_>,
    connection: Option<&Identity>,
    now: i64,
    limit: i64,
) -> Result<HashSet<Identity>> {
    let mut stmt = db.prepare_cached(
        "SELECT DISTINCT b.identity,b.namespace FROM bindings b
         JOIN accounts a ON a.id=b.identity AND a.namespace=b.namespace
         WHERE b.principal=?1 AND b.object_type=?2 AND b.raw_id=?3 AND b.expires_at_epoch>?4
           AND (?5 IS NULL OR (b.identity=?5 AND b.namespace=?6)) LIMIT ?7",
    )?;
    let rows = stmt.query_map(
        params![
            principal,
            reference.kind,
            reference.raw_id,
            now,
            connection.map(|owner| &owner.id),
            connection.map(|owner| &owner.namespace),
            limit
        ],
        |row| {
            Ok(Identity {
                id: row.get(0)?,
                namespace: row.get(1)?,
            })
        },
    )?;
    let mut owners = HashSet::new();
    for row in rows {
        let identity = row?;
        if !identity.valid() {
            return Err(Error::StorageUnavailable);
        }
        owners.insert(identity);
    }
    Ok(owners)
}

/// Resolve before preparing credentials. Admission recomputes the intersection under the writer.
pub fn resolve_affinity(
    db: &Connection,
    principal: &str,
    references: &[Reference<'_>],
    connection: Option<&Identity>,
    now: i64,
) -> Result<Option<Identity>> {
    if !valid_field(principal, 256)
        || references.len() > 32
        || references.iter().any(|reference| !reference.valid())
        || connection.is_some_and(|owner| !owner.valid())
        || !(1..=MAX_TIME).contains(&now)
    {
        return Err(Error::InvalidCommand);
    }
    let mut matching = connection.cloned().map(|owner| HashSet::from([owner]));
    for &reference in references {
        let mut owners = binding_owners(
            db,
            principal,
            reference,
            connection,
            now,
            MAX_ACCOUNTS as i64 + 1,
        )?;
        if owners.len() > MAX_ACCOUNTS {
            return Err(Error::AmbiguousObject);
        }
        if let Some(prior) = &matching {
            owners.retain(|owner| prior.contains(owner));
        }
        if owners.is_empty() {
            return Err(Error::UnknownObject);
        }
        matching = Some(owners);
    }
    match matching {
        Some(owners) if owners.len() != 1 => Err(Error::AmbiguousObject),
        Some(owners) => Ok(owners.into_iter().next()),
        None => Ok(None),
    }
}

/// Look at the most recent 64 soft hints. Missing or ambiguous hints grant no affinity.
pub fn resolve_hint(
    db: &Connection,
    principal: &str,
    hints: &[Reference<'_>],
    now: i64,
) -> Result<Option<Identity>> {
    if !valid_field(principal, 256) || !(1..=MAX_TIME).contains(&now) {
        return Err(Error::InvalidCommand);
    }
    for &hint in hints.iter().rev().take(64).filter(|hint| hint.valid()) {
        let owners = binding_owners(db, principal, hint, None, now, 2)?;
        if owners.len() == 1 {
            return Ok(owners.into_iter().next());
        }
    }
    Ok(None)
}

/// The preference miss is independent of how the replacement was selected.
pub struct RoutingDecision {
    pub reason: &'static str,
    pub preference_miss: Option<&'static str>,
}

/// Select and insert the intent on the caller's immediate transaction. Roll back the transaction
/// on every error. `check_key` runs once before an eligible selection or a pacing response.
/// `allows_account` checks the current model catalog and any configured account pin.
/// `insert_intent` uses the already-verified owner and writes the normal ledger admission.
/// A `Wait` result holds neither an intent nor a database resource after the caller rolls back.
pub fn admit<T, E: From<Error>>(
    tx: &Transaction<'_>,
    health: &Health,
    selection: Selection<'_>,
    now_micros: i64,
    check_key: impl FnOnce(&Transaction<'_>, i64) -> std::result::Result<(), E>,
    allows_account: impl FnMut(&Transaction<'_>, &Candidate) -> std::result::Result<bool, E>,
    insert_intent: impl FnOnce(
        &Transaction<'_>,
        &Candidate,
        i64,
        RoutingDecision,
    ) -> std::result::Result<T, E>,
) -> std::result::Result<T, E> {
    let now = unix_seconds(now_micros)?;
    let mut ids = HashSet::new();
    if !(1..=MAX_ACCOUNTS).contains(&selection.candidates.len())
        || !valid_field(selection.model, 128)
        || !valid_field(selection.seed, 256)
        || [selection.preferred, selection.required]
            .into_iter()
            .flatten()
            .any(|id| !id.valid())
        || selection
            .candidates
            .iter()
            .any(|candidate| !candidate.valid() || !ids.insert(&candidate.identity.id))
    {
        return Err(Error::InvalidCommand.into());
    }
    let affinity = resolve_affinity(
        tx,
        selection.principal,
        selection.references,
        selection.connection,
        now,
    )?;
    let decision = rank(
        tx,
        health,
        &selection,
        affinity.as_ref(),
        now_micros,
        allows_account,
    )?;
    check_key(tx, now)?;
    let (selected, reason) = match decision {
        Ranked::Account(candidate, reason) => (candidate, reason),
        Ranked::Pacing(duration) if duration <= MAX_PACING_WAIT => {
            return Err(Error::Wait(duration).into());
        }
        Ranked::Pacing(duration) => {
            return Err(Error::Cooldown {
                retry_after_seconds: duration.as_micros().div_ceil(1_000_000) as u64,
            }
            .into());
        }
    };
    let output = insert_intent(tx, selected, now, reason)?;
    if selection.references.is_empty() {
        return Ok(output);
    }
    let mut renew = tx
        .prepare_cached(
            "UPDATE bindings SET expires_at_epoch=?1 WHERE principal=?2 AND namespace=?3
         AND identity=?4 AND object_type=?5 AND raw_id=?6",
        )
        .map_err(Error::from)?;
    for reference in selection.references {
        renew
            .execute(params![
                now + BINDING_TTL_SECONDS,
                selection.principal,
                selected.identity.namespace,
                selected.identity.id,
                reference.kind,
                reference.raw_id
            ])
            .map_err(Error::from)?;
    }
    Ok(output)
}

enum Ranked<'a> {
    Account(&'a Candidate, RoutingDecision),
    Pacing(Duration),
}

fn rank<'a, E: From<Error>>(
    tx: &Transaction<'_>,
    health: &Health,
    selection: &Selection<'a>,
    affinity: Option<&Identity>,
    now_micros: i64,
    mut allows_account: impl FnMut(&Transaction<'_>, &Candidate) -> std::result::Result<bool, E>,
) -> std::result::Result<Ranked<'a>, E> {
    let now = unix_seconds(now_micros)?;
    let mut healthy = Vec::new();
    let mut shortest = None::<Duration>;
    let mut at_capacity = false;
    let mut preferred_wait = None;
    let mut miss = selection.preferred.map(|_| "unavailable");
    for candidate in selection.candidates {
        let identity = &candidate.identity;
        let continuation = affinity == Some(identity);
        if (affinity.is_some() && !continuation)
            || candidate.continuation != continuation
            || selection
                .required
                .is_some_and(|required| required != identity)
            || !current(tx, candidate, now)?
            || !allows_account(tx, candidate)?
        {
            continue;
        }
        let availability = health.availability(
            tx,
            identity,
            candidate.credential_version,
            selection.model,
            now_micros,
        )?;
        let preferred = selection.preferred == Some(identity);
        if preferred {
            miss = match availability {
                Availability::Rejected => Some("authorization"),
                Availability::Cooling(_) => Some("rate_limit"),
                Availability::Pacing(_) => Some("overload"),
                Availability::Ready => None,
            };
        }
        if matches!(
            availability,
            Availability::Rejected | Availability::Cooling(_)
        ) {
            continue;
        }
        let active = active_count(tx, identity)?;
        if active >= ACCOUNT_CAPACITY {
            at_capacity = true;
            if preferred {
                miss = Some("concurrency");
            }
            continue;
        }
        if let Availability::Pacing(delay) = availability {
            shortest = Some(shortest.map_or(delay, |previous| previous.min(delay)));
            if preferred && delay <= PREFERRED_WAIT {
                preferred_wait = Some(delay);
            }
        } else {
            healthy.push((active, identity, candidate, candidate.revision));
        }
    }
    if let Some(wait) = preferred_wait {
        return Ok(Ranked::Pacing(wait));
    }
    if !healthy.is_empty() {
        return Ok(choose_ready(
            tx, health, selection, affinity, now, healthy, miss,
        ));
    }
    if let Some(wait) = shortest {
        return Ok(Ranked::Pacing(wait));
    }
    Err(if at_capacity {
        Error::AccountConcurrency
    } else {
        Error::AccountUnavailable
    }
    .into())
}

fn active_count(tx: &Transaction<'_>, identity: &Identity) -> Result<i64> {
    Ok(tx.query_row(
        "SELECT COUNT(*) FROM attempts WHERE namespace=?1 AND identity=?2 AND state='intent'",
        params![identity.namespace, identity.id],
        |row| row.get(0),
    )?)
}

fn choose_ready<'a>(
    tx: &Transaction<'_>,
    health: &Health,
    selection: &Selection<'a>,
    affinity: Option<&Identity>,
    now: i64,
    ready: Vec<(i64, &'a Identity, &'a Candidate, i64)>,
    miss: Option<&'static str>,
) -> Ranked<'a> {
    if affinity.is_some() || selection.required.is_some() {
        return Ranked::Account(
            ready[0].2,
            RoutingDecision {
                reason: "bound",
                preference_miss: None,
            },
        );
    }
    if let Some((_, _, candidate, _)) = ready
        .iter()
        .find(|(_, id, _, _)| selection.preferred == Some(id))
    {
        return Ranked::Account(
            candidate,
            RoutingDecision {
                reason: "affinity",
                preference_miss: None,
            },
        );
    }
    let (candidate, reason, _) = choose_fresh(
        tx,
        health,
        selection.model,
        selection.policy,
        selection.seed,
        now,
        ready,
    );
    Ranked::Account(
        candidate,
        RoutingDecision {
            reason,
            preference_miss: miss,
        },
    )
}

/// Both dispatch and the administrative forecast pass only eligible, ready identities.
/// The payload is the prepared candidate for dispatch, or a row index for a forecast.
fn choose_fresh<'a, T: Copy>(
    tx: &Transaction<'_>,
    health: &Health,
    model: &str,
    policy: RoutingPolicy<'_>,
    seed: &str,
    now: i64,
    mut ready: Vec<(i64, &'a Identity, T, i64)>,
) -> (T, &'static str, Option<QuotaRank>) {
    if ready.len() == 1 {
        return (ready[0].2, "only_ready", None);
    }
    for id in policy.priority {
        if let Some((_, _, value, _)) = ready.iter().find(|(_, identity, _, _)| &identity.id == id)
        {
            return (*value, "priority", None);
        }
    }
    let least = ready.iter().map(|(active, _, _, _)| *active).min().unwrap();
    ready.retain(|(active, _, _, _)| *active == least);
    if ready.len() == 1 {
        return (ready[0].2, "least_active", None);
    }
    let tie = |identity: &'a Identity| (route_tie(seed, identity), &identity.id);
    let mut reason = "balanced";
    if let Some((order, read)) = policy.quota {
        // Each tied account contributes one snapshot or the entire tie falls back.
        let scores: Option<Vec<_>> = ready
            .iter()
            .map(|row| {
                let rank = read.rank(tx, &row.1.id, row.3, now)?;
                Some((rank.score(order), rank, row))
            })
            .collect();
        if let Some(scores) = scores {
            let best = scores.iter().map(|(score, ..)| *score).min().unwrap();
            let split = scores.iter().any(|(score, ..)| *score != best);
            let use_progress = order == QuotaOrder::Progress;
            // An upcoming reset can bring a trailing account into a tie.
            // Even when every adjusted score matches, the winner may owe
            // its eligibility to the reset.
            if split
                || (use_progress
                    && scores
                        .iter()
                        .any(|(_, r, _)| !r.exhausted && r.progress() != best))
            {
                let reason = match order {
                    QuotaOrder::Progress
                        if scores
                            .iter()
                            .any(|(score, r, _)| !r.exhausted && *score != best) =>
                    {
                        "quota_progress"
                    }
                    QuotaOrder::SoonestReset if !scores.iter().any(|(_, r, _)| r.exhausted) => {
                        "soonest_reset"
                    }
                    _ => "available_quota",
                };
                let (_, rank, (_, _, value, _)) = scores
                    .iter()
                    .filter(|(score, ..)| *score == best)
                    .min_by_key(|(_, _, (_, id, _, revision))| {
                        let evidence = policy
                            .listings
                            .filter(|_| use_progress)
                            .map(|l| health.model_rank(id, model, *revision, now, l));
                        (std::cmp::Reverse(evidence), tie(id))
                    })
                    .unwrap();
                if use_progress
                    && !rank.exhausted
                    && rank.progress() != best
                    && scores.iter().any(|(score, other, _)| {
                        !other.exhausted
                            && (other.progress() < rank.progress()
                                || (*score != best && other.progress() == rank.progress()))
                    })
                {
                    return (*value, "reset_due", Some(*rank));
                }
                if split {
                    return (*value, reason, use_progress.then_some(*rank));
                }
            }
        } else {
            reason = "quota_fallback";
        }
    }
    // Keep the reset policy's original seed-only tiebreaker.
    if let Some(listings) = policy.listings
        && !matches!(policy.quota, Some((QuotaOrder::SoonestReset, _)))
        && ready.len() > 1
    {
        let rank = |(_, id, _, revision): &(i64, &Identity, T, i64)| {
            health.model_rank(id, model, *revision, now, listings)
        };
        let best = ready.iter().map(rank).max().unwrap();
        ready.retain(|row| rank(row) == best);
        if ready.len() == 1 && reason == "balanced" {
            reason = "model_evidence";
        }
    }
    let (_, _, value, _) = ready.iter().min_by_key(|(_, id, _, _)| tie(id)).unwrap();
    (*value, reason, None)
}

#[derive(Debug)]
pub struct Preview {
    pub selected: Option<String>,
    pub progress: Option<QuotaRank>,
    pub reason: &'static str,
    pub candidates: Vec<PreviewCandidate>,
}

#[derive(Debug)]
pub struct PreviewCandidate {
    pub id: String,
    pub active: i64,
    pub reason: &'static str,
    pub until: Option<i64>,
}

/// Evaluate a new request using only dispatch metadata. No credentials, no writes,
/// no affinity lookups and no waits. A refresh may still change actual eligibility.
pub fn preview<E: From<Error>>(
    tx: &Transaction<'_>,
    health: &Health,
    model: &str,
    policy: RoutingPolicy<'_>,
    now_micros: i64,
    allows_account: impl Fn(&str) -> std::result::Result<bool, E>,
) -> std::result::Result<Preview, E> {
    let now = unix_seconds(now_micros)?;
    let mut statement=tx.prepare("SELECT id,namespace,mode,authorization,credential_version,revision FROM accounts ORDER BY id LIMIT 65").map_err(Error::from)?;
    let accounts = statement
        .query_map([], |row| {
            Ok((
                Identity {
                    id: row.get(0)?,
                    namespace: row.get(1)?,
                },
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(Error::from)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Error::from)?;
    if accounts.len() > MAX_ACCOUNTS {
        return Err(Error::StorageUnavailable.into());
    }
    let mut ready = Vec::new();
    let mut candidates = Vec::new();
    for (identity, mode, auth, version, revision) in &accounts {
        if !identity.valid() {
            return Err(Error::StorageUnavailable.into());
        }
        let active = active_count(tx, identity)?;
        let mut until = None;
        let reason = if mode == "draining" {
            "draining"
        } else if mode != "enabled" {
            "disabled"
        } else if auth != "ready" {
            "authorization"
        } else if !allows_account(&identity.id)? {
            "catalog"
        } else {
            match health.availability(tx, identity, *version, model, now_micros)? {
                Availability::Rejected => "authorization",
                Availability::Cooling(at) => {
                    until = Some(at);
                    "rate_limited"
                }
                _ if active >= ACCOUNT_CAPACITY => "capacity",
                Availability::Pacing(delay) => {
                    until = Some((now_micros + delay.as_micros() as i64 + 999999) / 1_000_000);
                    "pacing"
                }
                Availability::Ready => {
                    ready.push((active, identity, candidates.len(), *revision));
                    "ready"
                }
            }
        };
        candidates.push(PreviewCandidate {
            id: identity.id.clone(),
            active,
            reason,
            until,
        });
    }
    let (selected, reason, progress) = if ready.is_empty() {
        (None, "unavailable", None)
    } else {
        let (i, reason, progress) = choose_fresh(tx, health, model, policy, "preview", now, ready);
        candidates[i].reason = "selected";
        (Some(candidates[i].id.clone()), reason, progress)
    };
    Ok(Preview {
        selected,
        progress,
        reason,
        candidates,
    })
}

fn current(tx: &Transaction<'_>, candidate: &Candidate, now: i64) -> Result<bool> {
    if candidate.access_expires_at_unix_seconds <= now {
        return Ok(false);
    }
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND namespace=?2 AND revision=?3
         AND credential_version=?4 AND authorization='ready'
         AND (mode='enabled' OR (mode='draining' AND ?5)))",
        params![
            candidate.identity.id,
            candidate.identity.namespace,
            candidate.revision,
            candidate.credential_version,
            candidate.continuation
        ],
        |row| row.get(0),
    )?)
}

fn route_tie(seed: &str, identity: &Identity) -> u64 {
    seed.bytes()
        .chain([0])
        .chain(identity.namespace.bytes())
        .chain([0])
        .chain(identity.id.bytes())
        .fold(14_695_981_039_346_656_037, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(1_099_511_628_211)
        })
}

#[test]
fn model_hints_break_only_current_balanced_ties() {
    let mut db = Connection::open_in_memory().unwrap();
    let mut listings = crate::ModelListings::default();
    listings.insert("a", 1, 100, &["sol".into()]);
    let tx = db.transaction().unwrap();
    let a = Identity {
        id: "a".into(),
        namespace: "a".into(),
    };
    let b = Identity {
        id: "b".into(),
        namespace: "b".into(),
    };
    let mut health = Health::default();
    let pick = |h: &Health, now, active, priority: &[String]| {
        let (chosen, reason, _) = choose_fresh(
            &tx,
            h,
            "sol",
            RoutingPolicy {
                listings: Some(&listings),
                priority,
                quota: None,
            },
            "test",
            now,
            vec![(active, &a, 0, 1), (0, &b, 1, 1)],
        );
        (chosen, reason)
    };
    assert_eq!(pick(&health, 100, 0, &[]), (0, "model_evidence"));
    assert_eq!(pick(&health, 100, 1, &[]), (1, "least_active"));
    health.observe_model(b.clone(), "sol".into(), 1, 101, true);
    assert_eq!(pick(&health, 101, 0, &[]).1, "balanced");
    assert_eq!(health.model_rank(&a, "sol", 2, 101, &listings), 0);
    assert_eq!(health.model_rank(&b, "sol", 2, 101, &listings), 0);
    assert_eq!(pick(&health, 101, 0, &["a".into()]), (0, "priority"));
    health.observe_model(b.clone(), "sol".into(), 1, 102, false);
    assert_eq!(pick(&health, 102, 0, &[]), (0, "model_evidence"));
    assert_eq!(pick(&health, 1002, 0, &[]).1, "balanced");
    assert_eq!(health.model_rank(&b, "sol", 1, 103, &listings), -1);
    health.observe_model(b.clone(), "sol".into(), 2, 104, false);
    health.observe_model(b.clone(), "sol".into(), 1, 105, true);
    assert_eq!(health.model_rank(&b, "sol", 2, 106, &listings), -1);
}

#[test]
fn progress_protects_the_tightest_window_and_ignores_small_differences() {
    let band = |v: &[i32]| progress_band(v.iter().copied());
    assert_eq!(band(&[-50, 50]), 0);
    assert_eq!(band(&[51, -400]), 1);
    assert_eq!(band(&[-400, 200]), 2);
    assert_eq!(band(&[-200]), band(&[-200, -200]));
    assert!(band(&[-200, -200]) < band(&[-199, -200]));
    assert!(band(&[-51, -51]) < band(&[-400, 0]));
    assert!(band(&[0, -51]) < 0);
}

#[test]
fn planned_reset_can_outweigh_progress_only_with_spare_quota_and_equal_load() {
    struct Ranks(Option<i64>, bool, i32, i32);
    impl QuotaReader for Ranks {
        fn rank(&self, _: &Connection, id: &str, _: i64, _: i64) -> Option<QuotaRank> {
            Some(QuotaRank {
                earliest: 2500,
                auto_reset_in: if id == "a" { self.0 } else { None },
                exhausted: id == "a" && self.1,
                windows: [Some(WindowDeviation {
                    duration_seconds: 18000,
                    tenths: if id == "a" { self.2 } else { self.3 },
                }); 2],
            })
        }
    }
    let mut db = Connection::open_in_memory().unwrap();
    let tx = db.transaction().unwrap();
    let a = Identity {
        id: "a".into(),
        namespace: "a".into(),
    };
    let b = Identity {
        id: "b".into(),
        namespace: "b".into(),
    };
    let pick = |seconds, exhausted, active| {
        let ranks = Ranks(seconds, exhausted, 250, -250);
        let (chosen, reason, _) = choose_fresh(
            &tx,
            &Health::default(),
            "sol",
            RoutingPolicy {
                listings: None,
                priority: &[],
                quota: Some((QuotaOrder::Progress, &ranks)),
            },
            "test",
            100,
            vec![(active, &a, 0, 1), (0, &b, 1, 1)],
        );
        (chosen, reason)
    };
    assert_eq!(pick(None, false, 0), (1, "quota_progress"));
    assert_eq!(pick(Some(7200), false, 0), (0, "reset_due"));
    assert_eq!(pick(Some(7201), false, 0), (1, "quota_progress"));
    assert_eq!(pick(Some(60), true, 0), (1, "available_quota"));
    assert_eq!(pick(Some(60), false, 1), (1, "least_active"));
    // A was behind, but its scheduled reset draws it level with B.
    // Only a winner promoted into the tie should report the reset.
    let tied = |listed: &str, seconds| {
        let mut listings = crate::ModelListings::default();
        listings.insert(listed, 1, 100, &["sol".into()]);
        let ranks = Ranks(seconds, false, 100, 0);
        let (chosen, reason, rank) = choose_fresh(
            &tx,
            &Health::default(),
            "sol",
            RoutingPolicy {
                listings: Some(&listings),
                priority: &[],
                quota: Some((QuotaOrder::Progress, &ranks)),
            },
            "test",
            100,
            vec![(0, &a, 0, 1), (0, &b, 1, 1)],
        );
        (chosen, reason, rank.and_then(|r| r.auto_reset_in))
    };
    assert_eq!(tied("a", None), (1, "quota_progress", None));
    assert_eq!(tied("a", Some(10800)), (0, "reset_due", Some(10800)));
    assert_eq!(tied("b", Some(10800)), (1, "model_evidence", None));
    for (seconds, score) in [
        (0, 2),
        (1, -6),
        (1800, -6),
        (1801, -5),
        (21600, 1),
        (21601, 2),
    ] {
        let rank = Ranks(Some(seconds), false, 250, -250)
            .rank(&tx, "a", 1, 100)
            .unwrap();
        assert_eq!(rank.score(QuotaOrder::Progress), score);
        assert_eq!(rank.score(QuotaOrder::SoonestReset), 2500);
    }
}
