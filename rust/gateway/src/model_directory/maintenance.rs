use super::*;
use rusqlite::Connection;
use std::time::Duration;

pub(super) type Saved = Vec<(i64, Arc<Snapshot>)>;
type Observations = HashMap<String, ObservedModels>;

fn exists(db: &Connection, name: &str, columns: &[(&str, &str)]) -> Result<bool> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?1)",
        [name],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(false);
    }
    let mut stmt =
        db.prepare("SELECT name,pk,type,[notnull] FROM pragma_table_info(?1) ORDER BY cid")?;
    let mut rows = stmt.query([name])?;
    for (i, &(expected, kind)) in columns.iter().enumerate() {
        let row = rows.next()?.ok_or(Error::Unavailable)?;
        if row.get::<_, String>(0)? != expected
            || row.get::<_, i64>(1)? != i64::from(i == 0)
            || !row.get::<_, String>(2)?.eq_ignore_ascii_case(kind)
            || (i != 0 && !row.get::<_, bool>(3)?)
        {
            return Err(Error::Unavailable);
        }
    }
    if rows.next()?.is_some() {
        return Err(Error::Unavailable);
    }
    Ok(true)
}

fn load_history(db: &Connection) -> Result<Saved> {
    let mut history = Vec::new();
    if exists(
        db,
        "model_history",
        &[
            ("revision", "INTEGER"),
            ("saved", "INTEGER"),
            ("document", "TEXT"),
        ],
    )? {
        let mut stmt = db.prepare(
            "SELECT saved,CASE WHEN length(CAST(document AS BLOB))<=?1 THEN document END,revision
             FROM model_history ORDER BY revision DESC LIMIT 5",
        )?;
        let mut rows = stmt.query([DIRECTORY_BYTES as i64])?;
        while let Some(row) = rows.next()? {
            let snapshot: Snapshot =
                serde_json::from_str(&row.get::<_, String>(1)?).map_err(|_| Error::Unavailable)?;
            if snapshot.revision < 0 || snapshot.revision != row.get::<_, i64>(2)? {
                return Err(Error::Unavailable);
            }
            snapshot.validate(None)?;
            history.push((row.get(0)?, Arc::new(snapshot)));
        }
    }
    Ok(history)
}

fn load_observations(db: &Connection) -> Result<Observations> {
    let mut observations = HashMap::new();
    if exists(
        db,
        "model_observations",
        &[
            ("account", "TEXT"),
            ("revision", "INTEGER"),
            ("observed", "INTEGER"),
            ("models", "TEXT"),
        ],
    )? {
        let now = crate::unix_time();
        let mut stmt=db.prepare("SELECT account,revision,observed,CASE WHEN length(CAST(models AS BLOB))<=20000 THEN models END
             FROM model_observations ORDER BY observed DESC LIMIT 64")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let revision: i64 = row.get(1)?;
            let observed_at: i64 = row.get(2)?;
            if !valid_id(&id) || id.len() > 64 || revision < 1 || observed_at < 1 {
                return Err(Error::Unavailable);
            }
            if !(0..DISCOVERY_TTL).contains(&(now - observed_at)) {
                continue;
            }
            let models: Vec<String> =
                serde_json::from_str(&row.get::<_, String>(3)?).map_err(|_| Error::Unavailable)?;
            if models.len() > 128 || !models.iter().all(|id| valid_id(id)) {
                return Err(Error::Unavailable);
            }
            observations.insert(
                id,
                ObservedModels {
                    revision,
                    observed_at,
                    models,
                },
            );
        }
    }
    Ok(observations)
}

pub(super) fn load(db: &Connection) -> (Option<Saved>, Option<Observations>) {
    (load_history(db).ok(), load_observations(db).ok())
}

pub(super) fn index(observations: &Observations) -> Arc<codexone_execution::ModelListings> {
    let mut listings = codexone_execution::ModelListings::default();
    for (id, entry) in observations {
        listings.insert(id, entry.revision, entry.observed_at, &entry.models);
    }
    Arc::new(listings)
}

pub(super) fn save(tx: &Transaction<'_>, snapshot: &Snapshot, now: i64) -> Result<()> {
    codexone_storage::Database::ensure_model_history(tx)?;
    let raw = serde_json::to_string(snapshot).map_err(|_| Error::Unavailable)?;
    if raw.len() > DIRECTORY_BYTES {
        return Err(Error::Capacity);
    }
    tx.execute(
        "INSERT OR REPLACE INTO model_history VALUES(?1,?2,?3)",
        params![snapshot.revision, now, raw],
    )?;
    tx.execute("DELETE FROM model_history WHERE revision NOT IN (SELECT revision FROM model_history ORDER BY revision DESC LIMIT 5)",[])?;
    Ok(())
}

pub(super) fn history(history: &Saved) -> Vec<Value> {
    history
        .iter()
        .map(|(saved, s)| {
            let models: Vec<_> = s
                .active
                .iter()
                .chain(&s.retired)
                .map(|m| {
                    let mut row = metadata(
                        m,
                        if s.is_retired(&m.id) {
                            "retired"
                        } else {
                            "enabled"
                        },
                        None,
                        false,
                    );
                    s.describe_scope(&m.id, &mut row);
                    row["inputMicrosPerMillion"] = json!(m.input_micros_per_million);
                    row["outputMicrosPerMillion"] = json!(m.output_micros_per_million);
                    row
                })
                .collect();
            json!({"revision":s.revision,"saved":saved,"models":models})
        })
        .collect()
}

pub(super) fn restore(
    next: &mut Snapshot,
    state: &State,
    id: &str,
    body: &Map<String, Value>,
) -> Result<()> {
    if !fields_only(body, &["revision", "model", "sourceRevision"]) {
        return Err(Error::InvalidCommand);
    }
    let source = body
        .get("sourceRevision")
        .and_then(Value::as_i64)
        .ok_or(Error::InvalidCommand)?;
    let (_, s) = state
        .history
        .as_ref()
        .ok_or(Error::Unavailable)?
        .iter()
        .find(|(_, s)| s.revision == source)
        .ok_or(Error::Conflict)?;
    let old = s
        .active
        .iter()
        .chain(&s.retired)
        .find(|m| m.id == id)
        .ok_or(Error::Conflict)?;
    let retired = s.is_retired(id);
    let was_retired = next.is_retired(id);
    let current = if was_retired {
        &mut next.retired
    } else {
        &mut next.active
    };
    let i = current
        .iter()
        .position(|m| m.id == id)
        .ok_or(Error::Conflict)?;
    if retired == was_retired {
        current[i] = old.clone();
    } else {
        current.remove(i);
        if retired {
            next.retired.push(old.clone())
        } else {
            next.active.push(old.clone())
        }
    }
    next.set_scope(id, &json!(s.route_accounts(id)))
}

pub(super) fn batch(
    next: &mut Snapshot,
    body: &Map<String, Value>,
    discovery: Option<&Discovery>,
    now: i64,
) -> Result<(String, i64)> {
    if !fields_only(
        body,
        &["revision", "models", "candidateRevision", "replaceAccount"],
    ) {
        return Err(Error::InvalidCommand);
    }
    let d = matching_discovery(discovery, body, now)?;
    let ids = body
        .get("models")
        .and_then(Value::as_array)
        .filter(|ids| (1..=32).contains(&ids.len()))
        .ok_or(Error::InvalidCommand)?;
    let mut seen = HashSet::new();
    for value in ids {
        let id = value
            .as_str()
            .filter(|id| seen.insert(*id))
            .ok_or(Error::InvalidCommand)?;
        if let Some(from) = body.get("replaceAccount") {
            let from = from.as_str().ok_or(Error::InvalidCommand)?;
            let mut scope = next.route_accounts(id).to_vec();
            if from == d.account
                || d.entry(id).is_none()
                || !scope.iter().any(|a| a == from)
                || !next.active.iter().chain(&next.retired).any(|m| m.id == id)
            {
                return Err(Error::Conflict);
            }
            scope.retain(|a| a != from);
            if !scope.contains(&d.account) {
                scope.push(d.account.clone());
            }
            next.set_scope(id, &json!(scope))?;
        } else {
            let m = next
                .active
                .iter_mut()
                .find(|m| m.id == id)
                .ok_or(Error::Conflict)?;
            let update = refreshed_profile(m, Some(d), now)
                .filter(|m| !reasoning_reset(m))
                .ok_or(Error::Conflict)?;
            *m = update;
        }
    }
    Ok((d.account.clone(), d.account_revision))
}

impl Directory {
    // One outstanding listing at most. A failing account cannot starve the rest.
    pub async fn maintain(&self) {
        let mut attempted = HashMap::<String, i64>::new();
        let mut cursor = String::new();
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            if !self.snapshot().auto_discovery {
                continue;
            }
            let now = crate::unix_time();
            attempted.retain(|_, at| now - *at < 300);
            let Ok(accounts) = self
                .writer
                .run(Work::Read, |db, _, _| {
                    let mut stmt = db.connection().prepare(
                        "SELECT id,revision FROM accounts WHERE mode='enabled'
                    AND authorization='ready' ORDER BY id LIMIT 64",
                    )?;
                    let rows =
                        stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
                    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
                })
                .await
            else {
                continue;
            };
            let candidate = {
                let state = self.state.lock().unwrap();
                accounts
                    .into_iter()
                    .filter(|(id, revision)| {
                        !attempted.contains_key(id)
                            && state.capabilities.get(id).is_none_or(|v| {
                                v.revision != *revision || now - v.observed_at >= 720
                            })
                    })
                    .min_by_key(|(id, _)| (id <= &cursor, id.clone()))
            };
            if let Some((id, _)) = candidate {
                if attempted.len() >= 64 {
                    continue;
                }
                cursor = id.clone();
                attempted.insert(id.clone(), now);
                let _ = self.refresh(&id, false).await;
            }
        }
    }
}

pub(super) fn save_listing(
    tx: &Transaction<'_>,
    id: &str,
    revision: i64,
    at: i64,
    models: &[String],
) -> Result<()> {
    codexone_storage::Database::ensure_model_observations(tx)?;
    let raw = serde_json::to_string(models).map_err(|_| Error::Unavailable)?;
    let changed = tx.execute(
        "INSERT OR REPLACE INTO model_observations(account,revision,observed,models)
         SELECT id,revision,?3,?4 FROM accounts
         WHERE id=?1 AND revision=?2 AND mode='enabled' AND authorization='ready'",
        params![id, revision, at, raw],
    )?;
    if changed != 1 {
        return Err(Error::Conflict);
    }
    tx.execute(
        "DELETE FROM model_observations WHERE observed<=?1",
        [at - DISCOVERY_TTL],
    )?;
    Ok(())
}

pub(super) fn check_target(tx: &Transaction<'_>, id: &str, models: &[String]) -> Result<()> {
    for model in models {
        let blocked: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM account_health h JOIN accounts a ON a.id=h.account_id
             WHERE a.id=?1 AND h.auth_rejected_version=a.credential_version)
             OR EXISTS(SELECT 1 FROM account_model_health
             WHERE account_id=?1 AND model=?2 AND until_epoch>?3)
             OR (SELECT count(*) FROM attempts t JOIN accounts a ON a.id=t.identity
             AND a.namespace=t.namespace WHERE a.id=?1 AND t.state='intent')>=16",
            params![id, model, crate::unix_time()],
            |r| r.get(0),
        )?;
        if blocked {
            return Err(Error::Conflict);
        }
    }
    Ok(())
}

#[test]
fn replacement_rechecks_the_latest_listing_without_discarding_manual_profile_review() {
    let manual = Discovery {
        account: "account".into(),
        account_revision: 1,
        revision: "candidate".into(),
        fetched_at: 100,
        entries: vec![json!({"slug":"text"})],
    };
    let latest = ObservedModels {
        revision: 1,
        observed_at: 820,
        models: vec![],
    };
    assert!(manual.fresh(821));
    assert!(!manual.replacement_listed(Some(&latest), "text"));
    assert!(manual.entry("text").is_some());
    assert!(manual.replacement_listed(
        Some(&ObservedModels {
            models: vec!["text".into()],
            ..latest
        }),
        "text"
    ));
}
