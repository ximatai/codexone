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

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ResetRank {
    Available(i64),
    Exhausted,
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

type ReadRank = fn(&Connection, &str, i64) -> Option<ResetRank>;

#[derive(Default, Clone, Copy)]
pub struct RoutingPolicy<'a> {
    /// Listed healthy primaries win in order. Unlisted backups balance normally.
    pub priority: &'a [String],
    pub reset_rank: Option<ReadRank>,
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
        &'static str,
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
    Account(&'a Candidate, &'static str),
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
        if matches!(
            availability,
            Availability::Rejected | Availability::Cooling(_)
        ) {
            continue;
        }
        let active = active_count(tx, identity)?;
        if active >= ACCOUNT_CAPACITY {
            at_capacity = true;
            continue;
        }
        let preferred = selection.preferred == Some(identity);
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
        return Ok(choose_ready(tx, health, selection, affinity, now, healthy));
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
) -> Ranked<'a> {
    if affinity.is_some() || selection.required.is_some() {
        return Ranked::Account(ready[0].2, "bound");
    }
    if let Some((_, _, candidate, _)) = ready
        .iter()
        .find(|(_, id, _, _)| selection.preferred == Some(id))
    {
        return Ranked::Account(candidate, "affinity");
    }
    let (candidate, reason) = choose_fresh(
        tx,
        health,
        selection.model,
        selection.policy,
        selection.seed,
        now,
        ready,
    );
    Ranked::Account(candidate, reason)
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
) -> (T, &'static str) {
    if ready.len() == 1 {
        return (ready[0].2, "only_ready");
    }
    for id in policy.priority {
        if let Some((_, _, value, _)) = ready.iter().find(|(_, identity, _, _)| &identity.id == id)
        {
            return (*value, "priority");
        }
    }
    let least = ready.iter().map(|(active, _, _, _)| *active).min().unwrap();
    ready.retain(|(active, _, _, _)| *active == least);
    if ready.len() == 1 {
        return (ready[0].2, "least_active");
    }
    // Preserve load and explicit quota ordering. Missing listings are neutral.
    if let Some(listings) = policy.listings
        && policy.reset_rank.is_none()
    {
        let rank = |(_, id, _, revision): &(i64, &Identity, T, i64)| {
            health.model_rank(id, model, *revision, now, listings)
        };
        let best = ready.iter().map(rank).max().unwrap();
        ready.retain(|row| rank(row) == best);
        if ready.len() == 1 {
            return (ready[0].2, "model_evidence");
        }
    }
    let tie = |identity: &'a Identity| (route_tie(seed, identity), &identity.id);
    let baseline = |reason| {
        let (_, _, value, _) = ready.iter().min_by_key(|(_, id, _, _)| tie(id)).unwrap();
        (*value, reason)
    };
    let Some(read) = policy.reset_rank else {
        return baseline("balanced");
    };
    // One stale or absent observation degrades the entire tie to balanced routing.
    let scores: Option<Vec<_>> = ready
        .iter()
        .map(|(_, id, value, _)| read(tx, &id.id, now).map(|rank| (rank, *id, *value)))
        .collect();
    let Some(scores) = scores else {
        return baseline("quota_fallback");
    };
    let (best, _, value) = scores
        .iter()
        .min_by_key(|(rank, id, _)| (*rank, tie(id)))
        .unwrap();
    let reason = if scores.iter().all(|(rank, _, _)| rank == best) {
        "balanced"
    } else if scores
        .iter()
        .any(|(rank, _, _)| *rank == ResetRank::Exhausted)
    {
        "available_quota"
    } else {
        "soonest_reset"
    };
    (*value, reason)
}

#[derive(Debug)]
pub struct Preview {
    pub selected: Option<String>,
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
    let (selected, reason) = if ready.is_empty() {
        (None, "unavailable")
    } else {
        let (i, reason) = choose_fresh(tx, health, model, policy, "preview", now, ready);
        candidates[i].reason = "selected";
        (Some(candidates[i].id.clone()), reason)
    };
    Ok(Preview {
        selected,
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
        choose_fresh(
            &tx,
            h,
            "sol",
            RoutingPolicy {
                listings: Some(&listings),
                priority,
                reset_rank: None,
            },
            "test",
            now,
            vec![(active, &a, 0, 1), (0, &b, 1, 1)],
        )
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
