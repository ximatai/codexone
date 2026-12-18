use std::{
    collections::HashSet,
    thread,
    time::{Duration, Instant},
};

use codexone_execution::{AccountIdentity, DrainedDatabase, TurnStateHandoff, TurnStateOwners};
use codexone_storage::Database;
use rusqlite::{Transaction, params};
use tokio::{sync::oneshot, time::timeout};

use super::Pool;

const HANDOFF_MAX_AGE: i64 = 3600;
const HANDOFF_WRITE_BUDGET: Duration = Duration::from_millis(750);

pub(crate) fn take_turn_handoff(
    database: &mut Database,
) -> codexone_execution::Result<Option<(Vec<TurnStateHandoff>, i64)>> {
    let tx = database.begin_immediate()?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_state_handoff')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(None);
    }
    let handoff = match read(&tx, crate::unix_time()) {
        Ok(handoff) => handoff,
        Err(_) => {
            eprintln!("warning codexone.routing: turn-state handoff could not be read");
            None
        }
    };
    // Consume the handoff before the new process accepts requests. A later
    // crash must not make a previously consumed ownership snapshot active.
    tx.execute_batch("DROP TABLE turn_state_handoff")?;
    tx.commit()?;
    Ok(handoff)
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
    pub(crate) fn restore_turn_handoff(&self, records: Vec<TurnStateHandoff>, saved: i64) {
        let now = crate::unix_time();
        if (now - HANDOFF_MAX_AGE..=now).contains(&saved) {
            self.turn_states
                .restore(records, (now - saved) as u64, Instant::now());
        }
    }

    pub(crate) async fn save_turn_handoff(&self, database: DrainedDatabase) {
        let records = self.turn_states.handoff(Instant::now());
        if records.is_empty() {
            return;
        }
        let saved = crate::unix_time();
        if !try_handoff(HANDOFF_WRITE_BUDGET, move |done| {
            write(database, records, saved, done).is_ok()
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
