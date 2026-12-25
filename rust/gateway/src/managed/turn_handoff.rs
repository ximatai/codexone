use std::{
    collections::HashSet,
    thread,
    time::{Duration, Instant},
};

use codexone_execution::{
    AccountIdentity, DrainedDatabase, SessionHandoff, TurnStateHandoff, TurnStateOwners,
};
use codexone_storage::Database;
use rusqlite::{Transaction, params};
use tokio::{sync::oneshot, time::timeout};

use super::Pool;

const HANDOFF_MAX_AGE: i64 = 3600;
const HANDOFF_WRITE_BUDGET: Duration = Duration::from_millis(750);

pub(crate) struct Handoff {
    turns: Vec<TurnStateHandoff>,
    sessions: Vec<SessionHandoff>,
    saved: i64,
}

pub(crate) fn take_turn_handoff(
    database: &mut Database,
) -> codexone_execution::Result<Option<Handoff>> {
    let tx = database.begin_immediate()?;
    let (has_turns, has_sessions): (bool, bool) = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_state_handoff'),
                EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_affinity_handoff')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if !has_turns && !has_sessions {
        return Ok(None);
    }
    let now = crate::unix_time();
    let turns = if has_turns {
        read(&tx, now).unwrap_or_else(|_| {
            eprintln!("warning codexone.routing: turn-state handoff could not be read");
            None
        })
    } else {
        None
    };
    // A legacy reader may already have consumed the paired turn-state table.
    // Never trust an orphan preference table or let it invalidate a strong owner.
    let sessions = if has_turns && has_sessions {
        read_sessions(&tx, now).unwrap_or_else(|_| {
            eprintln!("warning codexone.routing: session handoff could not be read");
            None
        })
    } else {
        None
    };
    tx.execute_batch(
        "DROP TABLE IF EXISTS turn_state_handoff; DROP TABLE IF EXISTS session_affinity_handoff;",
    )?;
    tx.commit()?;
    let Some(saved) = turns
        .as_ref()
        .map(|t| t.1)
        .or_else(|| sessions.as_ref().map(|s| s.1))
    else {
        return Ok(None);
    };
    Ok(Some(Handoff {
        turns: turns.map(|t| t.0).unwrap_or_default(),
        sessions: sessions
            .filter(|s| s.1 == saved)
            .map(|s| s.0)
            .unwrap_or_default(),
        saved,
    }))
}

fn read_sessions(
    tx: &Transaction<'_>,
    now: i64,
) -> rusqlite::Result<Option<(Vec<SessionHandoff>, i64)>> {
    let mut stmt = tx.prepare(
        "SELECT CASE WHEN length(digest)=32 THEN digest END,
        CASE WHEN length(CAST(account AS BLOB))<=64 THEN account END,
        CASE WHEN length(CAST(namespace AS BLOB))<=512 THEN namespace END,
        remaining, saved FROM session_affinity_handoff LIMIT ?1",
    )?;
    let mut rows = stmt.query([codexone_execution::SessionAffinity::CAPACITY as i64 + 1])?;
    let mut records = Vec::new();
    let mut seen = HashSet::new();
    let mut saved_at = None;
    while let Some(row) = rows.next()? {
        let saved: i64 = row.get(4)?;
        let digest = row.get(0)?;
        if !(now - HANDOFF_MAX_AGE..=now).contains(&saved)
            || saved_at.replace(saved).is_some_and(|prior| prior != saved)
            || records.len() == codexone_execution::SessionAffinity::CAPACITY
            || !seen.insert(digest)
        {
            return Ok(None);
        }
        records.push(SessionHandoff {
            digest,
            account: AccountIdentity {
                id: row.get(1)?,
                namespace: row.get(2)?,
            },
            remaining_seconds: u64::from(row.get::<_, u16>(3)?),
        });
    }
    Ok(saved_at.map(|saved| (records, saved)))
}

fn read(tx: &Transaction<'_>, now: i64) -> rusqlite::Result<Option<(Vec<TurnStateHandoff>, i64)>> {
    let mut statement = tx.prepare(
        "SELECT CASE WHEN length(digest)=32 THEN digest END,
                CASE WHEN length(CAST(account AS BLOB))<=64 THEN account END,
                CASE WHEN length(CAST(namespace AS BLOB))<=512 THEN namespace END,
                remaining, saved, account IS NULL AND namespace IS NULL
           FROM turn_state_handoff LIMIT ?1",
    )?;
    let mut rows = statement.query([TurnStateOwners::CAPACITY as i64 + 1])?;
    let mut records = Vec::new();
    let mut digests = HashSet::new();
    let mut saved_at = None;
    while let Some(row) = rows.next()? {
        let saved: i64 = row.get(4)?;
        if !(now - HANDOFF_MAX_AGE..=now).contains(&saved)
            || saved_at
                .replace(saved)
                .is_some_and(|previous| saved != previous)
            || records.len() == TurnStateOwners::CAPACITY
        {
            return Ok(None);
        }
        let owner = match (row.get(1)?, row.get(2)?, row.get::<_, bool>(5)?) {
            (None, None, true) => None,
            (Some(id), Some(namespace), false) => Some(AccountIdentity { id, namespace }),
            _ => return Ok(None),
        };
        let digest = row.get(0)?;
        if !digests.insert(digest) {
            return Ok(None);
        }
        records.push(TurnStateHandoff {
            digest,
            owner,
            remaining_seconds: u64::from(row.get::<_, u16>(3)?),
        });
    }
    Ok(saved_at.map(|saved| (records, saved)))
}

impl Pool {
    pub(crate) fn restore_turn_handoff(&self, handoff: Handoff) {
        let now = crate::unix_time();
        if (now - HANDOFF_MAX_AGE..=now).contains(&handoff.saved) {
            let elapsed = (now - handoff.saved) as u64;
            let instant = Instant::now();
            self.turn_states.restore(handoff.turns, elapsed, instant);
            self.sessions.restore(handoff.sessions, elapsed, instant);
        }
    }

    pub(crate) async fn save_turn_handoff(&self, database: DrainedDatabase) {
        let now = Instant::now();
        let saved = crate::unix_time();
        let records = self.turn_states.handoff(now);
        let sessions = self.sessions.handoff(now);
        if records.is_empty() && sessions.is_empty() {
            return;
        }
        if !try_handoff(HANDOFF_WRITE_BUDGET, move |done| {
            write(database, records, sessions, saved, done).is_ok()
        })
        .await
        {
            eprintln!("warning codexone.routing: turn-state handoff could not be saved");
        }
    }
}

async fn try_handoff(
    budget: Duration,
    operation: impl FnOnce(&oneshot::Sender<bool>) -> bool + Send + 'static,
) -> bool {
    let (done, result) = oneshot::channel();
    // A stalled filesystem must not delay Tokio shutdown. This thread owns
    // only an optional transaction and retains the database's instance lock.
    if thread::Builder::new()
        .name("codexone-turn-handoff".into())
        .spawn(move || {
            let saved = operation(&done);
            let _ = done.send(saved);
        })
        .is_err()
    {
        return false;
    }
    matches!(timeout(budget, result).await, Ok(Ok(true)))
}

fn write(
    mut database: DrainedDatabase,
    records: Vec<TurnStateHandoff>,
    sessions: Vec<SessionHandoff>,
    saved: i64,
    done: &oneshot::Sender<bool>,
) -> codexone_execution::Result<()> {
    let db = database.optional_writer()?;
    if done.is_closed() {
        return Err(codexone_execution::ExecutionError::DeadlineExceeded);
    }
    let tx = db.begin_immediate()?;
    Database::ensure_turn_state_handoff(&tx)?;
    {
        let mut statement = tx.prepare("INSERT INTO turn_state_handoff VALUES (?1,?2,?3,?4,?5)")?;
        for record in records {
            let (account, namespace) = record
                .owner
                .map(|identity| (Some(identity.id), Some(identity.namespace)))
                .unwrap_or_default();
            statement.execute(params![
                record.digest,
                account,
                namespace,
                record.remaining_seconds as i64,
                saved
            ])?;
        }
    }
    if !sessions.is_empty() {
        Database::ensure_session_handoff(&tx)?;
        let mut statement =
            tx.prepare("INSERT INTO session_affinity_handoff VALUES (?1,?2,?3,?4,?5)")?;
        for s in sessions {
            statement.execute(params![
                s.digest,
                s.account.id,
                s.account.namespace,
                s.remaining_seconds as i64,
                saved
            ])?;
        }
    }
    if done.is_closed() {
        return Err(codexone_execution::ExecutionError::DeadlineExceeded);
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use codexone_execution::{ExecutionService, ExecutionStatus, Options};
    use codexone_storage::DatabaseError;

    #[test]
    fn an_old_handoff_is_consumed_without_restoring_ownership() {
        let root = tempfile::tempdir().unwrap();
        let mut db = Database::open_or_create(root.path().join("core.sqlite")).unwrap();
        let tx = db.begin_immediate().unwrap();
        Database::ensure_turn_state_handoff(&tx).unwrap();
        tx.execute(
            "INSERT INTO turn_state_handoff VALUES(zeroblob(32), 'synthetic', 'synthetic', 7200, ?1)",
            [crate::unix_time() - HANDOFF_MAX_AGE - 1],
        )
        .unwrap();
        tx.commit().unwrap();

        assert!(take_turn_handoff(&mut db).unwrap().is_none());
        assert!(
            !db.connection()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='turn_state_handoff')",
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .unwrap()
        );
    }

    #[test]
    fn legacy_turn_owners_survive_missing_or_invalid_session_tables() {
        let root = tempfile::tempdir().unwrap();
        let mut db = Database::open_or_create(root.path().join("core.sqlite")).unwrap();
        for broken in [false, true] {
            let tx = db.begin_immediate().unwrap();
            Database::ensure_turn_state_handoff(&tx).unwrap();
            tx.execute(
                "INSERT INTO turn_state_handoff VALUES(zeroblob(32),'a','synthetic',7200,?1)",
                [crate::unix_time()],
            )
            .unwrap();
            if broken {
                tx.execute_batch("CREATE TABLE session_affinity_handoff(unexpected TEXT)")
                    .unwrap();
            }
            tx.commit().unwrap();
            let snapshot = take_turn_handoff(&mut db).unwrap().unwrap();
            assert_eq!(snapshot.turns.len(), 1);
            assert!(snapshot.sessions.is_empty());
            assert!(take_turn_handoff(&mut db).unwrap().is_none());
        }
    }

    #[test]
    fn orphaned_or_stale_soft_preferences_are_discarded() {
        let root = tempfile::tempdir().unwrap();
        let mut db = Database::open_or_create(root.path().join("core.sqlite")).unwrap();
        for paired in [false, true] {
            let tx = db.begin_immediate().unwrap();
            let mut saved = crate::unix_time();
            if paired {
                Database::ensure_turn_state_handoff(&tx).unwrap();
                saved -= HANDOFF_MAX_AGE + 1;
            }
            Database::ensure_session_handoff(&tx).unwrap();
            tx.execute(
                "INSERT INTO session_affinity_handoff VALUES(zeroblob(32),'a','synthetic',7200,?1)",
                [saved],
            )
            .unwrap();
            tx.commit().unwrap();
            assert!(take_turn_handoff(&mut db).unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn soft_handoff_is_consumed_once_and_never_confers_turn_ownership() {
        use codexone_execution::{SessionAffinity, SessionLabel};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("core.sqlite");
        let service = ExecutionService::open_database(
            Database::open_or_create(&path).unwrap(),
            Options::new("synthetic"),
        )
        .await
        .unwrap();
        service.maintain_storage().await.unwrap();
        let database = service.shutdown_for_handoff().await.unwrap().unwrap();
        let now = Instant::now();
        let owner = AccountIdentity {
            id: "account-a".into(),
            namespace: "synthetic".into(),
        };
        let labels = [(SessionLabel::ThreadId, "synthetic-thread")];
        let sessions = SessionAffinity::default();
        sessions.observe("key", &labels, &owner, now);
        let (sender, _reply) = oneshot::channel();
        write(
            database,
            vec![],
            sessions.handoff(now),
            crate::unix_time(),
            &sender,
        )
        .unwrap();
        let mut db = Database::open_or_create(path).unwrap();
        let snapshot = take_turn_handoff(&mut db).unwrap().unwrap();
        assert!(snapshot.turns.is_empty());
        let restored = SessionAffinity::default();
        restored.restore(snapshot.sessions, 0, now);
        assert_eq!(restored.preferred("key", &labels, now), Some(owner));
        assert!(take_turn_handoff(&mut db).unwrap().is_none());
    }

    #[tokio::test]
    async fn slow_optional_handoff_does_not_hold_up_writer_shutdown() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("core.sqlite");
        let db = Database::open_or_create(&path).unwrap();
        let service = ExecutionService::open_database(db, Options::new("synthetic"))
            .await
            .unwrap();
        service.maintain_storage().await.unwrap();
        let database = service.shutdown_for_handoff().await.unwrap().unwrap();
        assert_eq!(service.status(), ExecutionStatus::Closed);

        let (started, start) = oneshot::channel();
        let (release, hold) = std::sync::mpsc::channel();
        let (finished, finish) = oneshot::channel();
        let handoff = tokio::spawn(try_handoff(Duration::from_millis(50), move |done| {
            started.send(()).unwrap();
            hold.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(done.is_closed());
            drop(database);
            finished.send(()).unwrap();
            false
        }));

        timeout(Duration::from_secs(5), start)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !timeout(Duration::from_secs(2), handoff)
                .await
                .unwrap()
                .unwrap()
        );
        assert_eq!(service.status(), ExecutionStatus::Closed);
        assert!(matches!(
            Database::open_existing(&path),
            Err(DatabaseError::InstanceLocked)
        ));
        release.send(()).unwrap();
        timeout(Duration::from_secs(5), finish)
            .await
            .unwrap()
            .unwrap();
        assert!(Database::open_existing(&path).is_ok());
    }
}
