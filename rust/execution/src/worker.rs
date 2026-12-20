use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::ops::ControlFlow;
use std::path::Path;
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use codexone_account_pool::{Health, PacingWaiters};
use codexone_storage::{Database, bearer_digest};
use rusqlite::Transaction;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::model::*;
use crate::reserve::{StorageMonitor, StorageObservation, StoragePressure, StorageReserve};
use crate::{
    AccountIdentity, ExecutionError as Error, FixedIdentity, Result, StaticAdmissionRequest,
    StaticAuthorization, StaticIdentity, admission, ledger,
};

const REGULAR_CAPACITY: usize = 16;
const LIVE_OUTPUT_LIMIT: usize = 8192;

type Job = Box<dyn FnOnce(&mut Writer) + Send>;
type Recovery = fn(&Transaction<'_>, i64) -> Result<()>;

enum IdentitySource {
    Managed(String),
    Fixed(FixedIdentity),
    Pool,
    Static(Arc<StaticIdentity>),
}

pub struct Options {
    identity: IdentitySource,
    day_offset: i64,
    capacity: usize,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    governance_recovery: Option<Recovery>,
}

impl Options {
    pub fn new(account_id: impl Into<String>) -> Self {
        Self::with_identity(IdentitySource::Managed(account_id.into()))
    }

    pub fn for_account_pool() -> Self {
        Self::with_identity(IdentitySource::Pool)
    }

    pub fn for_fixed_identity_with_managed_keys(identity: FixedIdentity) -> Self {
        Self::with_identity(IdentitySource::Fixed(identity))
    }

    pub fn for_static_identity(policy: StaticIdentity) -> Self {
        Self::with_identity(IdentitySource::Static(Arc::new(policy)))
    }

    fn with_identity(identity: IdentitySource) -> Self {
        Self {
            identity,
            day_offset: 0,
            capacity: 16,
            clock: Arc::new(system_time),
            governance_recovery: None,
        }
    }

    /// The configured business-day offset in whole hours, between -12 and +14.
    pub fn with_business_day_offset_hours(mut self, hours: i8) -> Self {
        self.day_offset = i64::from(hours) * 3600;
        self
    }

    /// Active leases, queued terminal work and the current finalization share these slots.
    pub fn with_finalization_capacity(mut self, capacity: usize) -> Self {
        self.capacity = capacity;
        self
    }

    pub fn with_clock(self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.with_clock_micros(move || clock().saturating_mul(1_000_000))
    }

    /// Wall-clock Unix microseconds, including the subsecond pacing boundary.
    pub fn with_clock_micros(mut self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.clock = Arc::new(clock);
        self
    }

    /// Recover durable governance intents in the startup ledger transaction.
    pub fn with_governance_recovery(mut self, recover: Recovery) -> Self {
        self.governance_recovery = Some(recover);
        self
    }
}

fn system_time() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_micros()).ok())
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExecutionStatus {
    Accepting,
    Draining,
    Failed,
    Closed,
}

#[derive(Clone, Copy)]
pub enum GovernanceWork {
    Read,
    Optional,
    Restrict,
    Admission,
    Critical,
}

/// Independent pause owners. A restart clears both. Neither can release the other's hold.
#[derive(Clone, Copy, Debug)]
pub enum DrainOwner {
    Admin,
    Host,
}

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainStatus {
    pub admin_paused: bool,
    pub host_paused: bool,
    pub pending: usize,
}
impl DrainStatus {
    pub fn paused(self) -> bool {
        self.admin_paused || self.host_paused
    }
}

struct Gate {
    admin_paused: bool,
    host_paused: bool,
    idle_drain: Option<([u8; 32], Instant)>,
    ingress: usize,
    ingress_revision: u64,
    sender: Option<SyncSender<Job>>,
    shutdown_database: Option<oneshot::Sender<DrainedDatabase>>,
    status: watch::Sender<ExecutionStatus>,
}

impl Gate {
    fn paused(&self) -> bool {
        self.admin_paused || self.host_paused || self.idle_drain_active()
    }

    fn idle_drain_active(&self) -> bool {
        self.idle_drain
            .is_some_and(|(_, expires)| expires > Instant::now())
    }

    fn status(&self) -> ExecutionStatus {
        *self.status.borrow()
    }
}

pub struct IngressWork(Arc<Inner>);

impl Drop for IngressWork {
    fn drop(&mut self) {
        self.0.gate().ingress -= 1;
    }
}

struct Inner {
    static_identity: Option<Arc<StaticIdentity>>,
    pool_enabled: bool,
    gate: Mutex<Gate>,
    regular: Arc<Semaphore>,
    tickets: Arc<Semaphore>,
    pacing: PacingWaiters,
    capacity: u32,
    done: watch::Receiver<bool>,
    active: Mutex<HashMap<String, ActiveExecution>>,
    connections: Mutex<HashMap<String, ActiveAccountExecution>>,
    activity_revision: watch::Sender<u64>,
    live_output: Mutex<VecDeque<(String, i64)>>,
}

struct ActiveExecution {
    account: Option<ActiveAccountExecution>,
    first_event: Option<bool>,
}

struct ActiveAccountExecution {
    account: String,
    stop: CancellationToken,
}

impl Inner {
    fn gate(&self) -> MutexGuard<'_, Gate> {
        self.gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn fail(&self) {
        self.gate().status.send_replace(ExecutionStatus::Failed);
    }

    fn active(&self) -> MutexGuard<'_, HashMap<String, ActiveExecution>> {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn connections(&self) -> MutexGuard<'_, HashMap<String, ActiveAccountExecution>> {
        self.connections
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn notify_activity(&self) {
        if self.activity_revision.receiver_count() > 0 {
            self.activity_revision
                .send_modify(|revision| *revision = revision.wrapping_add(1));
        }
    }

    fn note_first_event(&self, attempt: &str) {
        let changed = self
            .active()
            .get_mut(attempt)
            .and_then(|entry| entry.first_event.as_mut())
            .is_some_and(|first| !std::mem::replace(first, true));
        if changed {
            self.notify_activity();
        }
    }

    fn finish_activity(&self, attempt: &str) {
        if self.active().remove(attempt).is_some() {
            self.notify_activity();
        }
    }

    fn live_output(&self) -> MutexGuard<'_, VecDeque<(String, i64)>> {
        self.live_output
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn record_output_settlement(&self, attempt: &str, at: i64) {
        let mut live = self.live_output();
        if live.len() == LIVE_OUTPUT_LIMIT {
            live.pop_front();
        }
        live.push_back((attempt.to_owned(), at));
    }

    fn enqueue(&self, job: Job, admission: bool) -> Result<()> {
        let gate = self.gate();
        if admission {
            match gate.status() {
                ExecutionStatus::Accepting => {}
                ExecutionStatus::Failed => return Err(Error::StorageUnavailable),
                _ => return Err(Error::Closed),
            }
        }
        let sender = gate.sender.as_ref().ok_or(Error::Closed)?;
        if let Err(error) = sender.try_send(job) {
            gate.status.send_replace(ExecutionStatus::Failed);
            // A rejected job can own a semaphore permit. Drop after releasing the gate.
            drop(gate);
            return match error {
                TrySendError::Full(_) => Err(Error::StorageUnavailable),
                TrySendError::Disconnected(_) => Err(Error::Closed),
            };
        }
        Ok(())
    }
}

struct WorkerExit {
    inner: Weak<Inner>,
    done: watch::Sender<bool>,
}

impl Drop for WorkerExit {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            let mut gate = inner.gate();
            gate.sender.take();
            if thread::panicking() {
                gate.status.send_replace(ExecutionStatus::Failed);
            }
        }
        self.done.send_replace(true);
    }
}

struct Writer {
    db: Database,
    reserve: StorageReserve,
    options: Options,
    health: Health,
}

/// The writer has drained its queue and transferred the database and its lock.
pub struct DrainedDatabase {
    db: Database,
    reserve: StorageReserve,
}

impl DrainedDatabase {
    pub fn optional_writer(&mut self) -> Result<&mut Database> {
        self.reserve.check_optional()?;
        Ok(&mut self.db)
    }
}

impl Writer {
    fn open(db: Database, options: Options) -> Result<Self> {
        let reserve = StorageReserve::open(db.path())?;
        let mut writer = Self {
            db,
            reserve,
            options,
            health: Health::default(),
        };
        writer.reserve.maintain(writer.db.connection())?;
        let governance = writer.options.governance_recovery;
        writer.write(true, |tx, now| {
            ledger::recover(tx, now)?;
            if let Some(recover) = governance {
                recover(tx, now)?;
            }
            Ok(())
        })?;
        Ok(writer)
    }

    fn now(&self) -> Result<i64> {
        Ok(self.now_micros()?.div_euclid(1_000_000))
    }

    fn now_micros(&self) -> Result<i64> {
        let micros = (self.options.clock)();
        check_time(micros.div_euclid(1_000_000))?;
        Ok(micros)
    }

    fn finalize(
        &mut self,
        attempt: &str,
        evidence: Option<&UsageEvidence>,
        outcome: Option<&Outcome>,
    ) -> Result<Option<i64>> {
        self.reserve.prepare_critical()?;
        let now_micros = self.now_micros()?;
        // Keep the fixed-account route's original cooldown when no hint was supplied.
        let overload_default =
            matches!(self.options.identity, IdentitySource::Managed(_)).then_some(15);
        ledger::finalize(
            &mut self.db,
            &mut self.health,
            attempt,
            evidence,
            outcome,
            now_micros,
            overload_default,
        )
    }

    fn write<T>(
        &mut self,
        essential: bool,
        body: impl FnOnce(&Transaction<'_>, i64) -> Result<T>,
    ) -> Result<T> {
        if essential {
            self.reserve.prepare_critical()?;
        }
        let tx = self.db.begin_immediate()?;
        let now = check_time((self.options.clock)().div_euclid(1_000_000))?;
        let result = body(&tx, now)?;
        tx.commit()?;
        Ok(result)
    }
}

/// Cloneable handle to a single bounded SQLite writer and execution finalizer.
#[derive(Clone)]
pub struct ExecutionService {
    inner: Arc<Inner>,
    storage: StorageMonitor,
}

impl ExecutionService {
    /// Open a v19 database, acquire the instance lock and recover abandoned intents before returning.
    pub async fn open(path: impl AsRef<Path>, options: Options) -> Result<Self> {
        let path = path.as_ref().to_owned();
        Self::start(move || Ok(Database::open_existing(path)?), options).await
    }

    /// Transfer an initialized writer and its instance lock, then recover abandoned intents.
    pub async fn open_database(db: Database, options: Options) -> Result<Self> {
        Self::start(move || Ok(db), options).await
    }

    async fn start(
        open: impl FnOnce() -> Result<Database> + Send + 'static,
        options: Options,
    ) -> Result<Self> {
        if matches!(&options.identity, IdentitySource::Managed(id) if !valid_id(id))
            || !(-12 * 3600..=14 * 3600).contains(&options.day_offset)
            || !(1..=16).contains(&options.capacity)
        {
            return Err(Error::InvalidCommand);
        }
        let capacity = options.capacity;
        let (sender, receiver) = mpsc::sync_channel::<Job>(REGULAR_CAPACITY + capacity);
        let (done_tx, done_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel();
        let inner = Arc::new(Inner {
            static_identity: match &options.identity {
                IdentitySource::Static(policy) => Some(policy.clone()),
                IdentitySource::Managed(_) | IdentitySource::Fixed(_) | IdentitySource::Pool => {
                    None
                }
            },
            pool_enabled: matches!(options.identity, IdentitySource::Pool),
            gate: Mutex::new(Gate {
                admin_paused: false,
                host_paused: false,
                idle_drain: None,
                ingress: 0,
                ingress_revision: 0,
                sender: Some(sender),
                shutdown_database: None,
                status: watch::Sender::new(ExecutionStatus::Accepting),
            }),
            regular: Arc::new(Semaphore::new(REGULAR_CAPACITY)),
            tickets: Arc::new(Semaphore::new(capacity)),
            pacing: PacingWaiters::default(),
            capacity: capacity as u32,
            done: done_rx,
            active: Mutex::new(HashMap::with_capacity(capacity)),
            activity_revision: watch::channel(0).0,
            live_output: Mutex::new(VecDeque::new()),
            connections: Mutex::new(HashMap::new()),
        });
        let exit = WorkerExit {
            inner: Arc::downgrade(&inner),
            done: done_tx,
        };
        thread::Builder::new()
            .name("codexone-execution".into())
            .spawn(move || {
                let worker_exit = exit;
                match open().and_then(|db| Writer::open(db, options)) {
                    Ok(mut writer) => {
                        if ready_tx.send(Ok(writer.reserve.monitor())).is_ok() {
                            for job in receiver {
                                job(&mut writer);
                            }
                            let recipient = worker_exit
                                .inner
                                .upgrade()
                                .and_then(|inner| inner.gate().shutdown_database.take());
                            if let Some(recipient) = recipient {
                                let _ = recipient.send(DrainedDatabase {
                                    db: writer.db,
                                    reserve: writer.reserve,
                                });
                            }
                        }
                    }
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                    }
                }
            })
            .map_err(|_| Error::StorageUnavailable)?;
        let storage = ready_rx.await.map_err(|_| Error::StorageUnavailable)??;
        Ok(Self { inner, storage })
    }

    pub fn status(&self) -> ExecutionStatus {
        self.inner.gate().status()
    }

    pub fn paused(&self) -> bool {
        self.inner.gate().paused()
    }

    /// Count finalization tickets until settlement, plus control requests which
    /// use a cancellation registration but never own a ledger ticket.
    pub fn drain_status(&self) -> DrainStatus {
        let (admin_paused, host_paused) = {
            let gate = self.inner.gate();
            (
                gate.admin_paused,
                gate.host_paused || gate.idle_drain_active(),
            )
        };
        let controls = self
            .inner
            .active()
            .values()
            .filter(|v| v.first_event.is_none())
            .count();
        DrainStatus {
            admin_paused,
            host_paused,
            pending: self.outstanding() + controls,
        }
    }

    /// Order the barrier with both intent commits and control registrations.
    /// An already accepted command remains in effect if its caller disconnects.
    pub async fn set_drain(&self, owner: DrainOwner, enabled: bool) -> Result<DrainStatus> {
        let service = self.clone();
        self.regular_command(true, false, true, false, move |_| {
            {
                let mut gate = service.inner.gate();
                match owner {
                    DrainOwner::Admin => gate.admin_paused = enabled,
                    DrainOwner::Host => gate.host_paused = enabled,
                }
            }
            service.inner.notify_activity();
            Ok(service.drain_status())
        })
        .await
    }

    /// Track work that has reached the data plane, including uploads and ticketless pacing.
    pub fn track_ingress(&self) -> Result<IngressWork> {
        let mut gate = self.inner.gate();
        if gate.idle_drain_active() {
            return Err(Error::MaintenanceRequired);
        }
        gate.ingress += 1;
        gate.ingress_revision = gate.ingress_revision.wrapping_add(1);
        Ok(IngressWork(self.inner.clone()))
    }

    fn idle_revision_under(&self, gate: &Gate) -> Option<u64> {
        (gate.status() == ExecutionStatus::Accepting
            && !gate.paused()
            && gate.ingress == 0
            && self.outstanding() == 0
            && !self
                .inner
                .active()
                .values()
                .any(|v| v.first_event.is_none()))
        .then_some(gate.ingress_revision)
    }

    pub fn idle_revision(&self) -> Option<u64> {
        self.idle_revision_under(&self.inner.gate())
    }

    /// Bind the quiet observation to the admission barrier. A lost reply can leave
    /// only a bounded lease, and neither the manual hold nor a different owner can release it.
    pub async fn drain_idle(&self, owner: [u8; 32], revision: u64) -> Result<bool> {
        let service = self.clone();
        self.regular_command(true, false, false, false, move |_| {
            {
                let mut gate = service.inner.gate();
                if service.idle_revision_under(&gate) != Some(revision) {
                    return Ok(false);
                }
                gate.idle_drain = Some((owner, Instant::now() + Duration::from_secs(240)));
            }
            service.inner.notify_activity();
            Ok(true)
        })
        .await
    }

    pub fn owns_idle_drain(&self, owner: [u8; 32]) -> bool {
        let gate = self.inner.gate();
        gate.status() == ExecutionStatus::Accepting
            && gate.idle_drain_active()
            && gate.idle_drain.is_some_and(|(id, _)| id == owner)
            && !gate.admin_paused
            && !gate.host_paused
    }

    pub async fn release_idle_drain(&self, owner: [u8; 32]) -> Result<bool> {
        let service = self.clone();
        // Order the release with a claim whose response may have timed out.
        self.regular_command(false, true, true, false, move |_| {
            let mut gate = service.inner.gate();
            if !gate.idle_drain.is_some_and(|(id, _)| id == owner) {
                return Ok(false);
            }
            gate.idle_drain = None;
            drop(gate);
            service.inner.notify_activity();
            Ok(true)
        })
        .await
    }

    /// Optional work uses a read-only pressure sample outside the bounded writer queue.
    pub fn storage_pressure(&self) -> StoragePressure {
        if self.status() == ExecutionStatus::Accepting {
            self.storage.pressure()
        } else {
            StoragePressure::Unknown
        }
    }

    /// Sample the same reserve and WAL used by admission without running SQLite.
    /// Call from a blocking thread and treat absent metrics as unknown.
    pub fn storage_observation(&self) -> StorageObservation {
        if self.status() == ExecutionStatus::Accepting {
            self.storage.observation()
        } else {
            StorageObservation::unavailable()
        }
    }

    /// Bounded by finalization tickets, with changes coalesced for the overview.
    pub fn activity_revision(&self) -> watch::Receiver<u64> {
        self.inner.activity_revision.subscribe()
    }

    pub fn first_events(&self) -> HashMap<String, bool> {
        self.inner
            .active()
            .iter()
            .filter_map(|(id, execution)| execution.first_event.map(|first| (id.clone(), first)))
            .collect()
    }

    /// Current-process provenance for rates with a settlement second shared with history.
    pub fn live_output_attempts(&self, now: i64) -> HashSet<String> {
        self.inner
            .live_output()
            .iter()
            .filter(|(_, at)| (now.saturating_sub(59)..=now).contains(at))
            .map(|(attempt, _)| attempt.clone())
            .collect()
    }

    /// Resolve on a fatal command or an unexpected writer panic, including prior failures.
    pub async fn wait_until_failed(&self) {
        let mut status = self.inner.gate().status.subscribe();
        let _ = status
            .wait_for(|status| *status == ExecutionStatus::Failed)
            .await;
    }

    /// Use the same storage and restore admission gates as the writer. The existing command
    /// budget bounds concurrent probes, which report unavailable when the queue is saturated.
    pub async fn admission_ready(&self) -> bool {
        self.command(true, |writer| {
            writer.reserve.check_admission()?;
            let managed = !matches!(writer.options.identity, IdentitySource::Static(_));
            admission::restore_allows_admission(writer.db.connection(), managed, writer.now()?)
        })
        .await
        .is_ok()
            && self.status() == ExecutionStatus::Accepting
    }

    pub fn outstanding(&self) -> usize {
        self.inner.capacity as usize - self.inner.tickets.available_permits()
    }

    pub fn account_in_flight(&self, account: &str) -> usize {
        self.inner
            .active()
            .values()
            .filter_map(|entry| entry.account.as_ref())
            .filter(|entry| entry.account == account)
            .count()
    }

    /// Call inside the same writer command that verifies the disabled mode and revision.
    pub fn stop_account_executions(&self, account: &str) -> usize {
        let active = self.inner.active();
        let mut count = 0;
        for entry in active
            .values()
            .filter_map(|entry| entry.account.as_ref())
            .filter(|entry| entry.account == account)
        {
            if !entry.stop.is_cancelled() {
                count += 1;
                entry.stop.cancel();
            }
        }
        for entry in self
            .inner
            .connections()
            .values()
            .filter(|entry| entry.account == account)
        {
            entry.stop.cancel();
        }
        count
    }

    pub fn stop_admission(&self) {
        let gate = self.inner.gate();
        if gate.status() == ExecutionStatus::Accepting {
            gate.status.send_replace(ExecutionStatus::Draining);
        }
    }

    /// Stop admission, wait for leases to hand off and drain queued writes. Apply the runtime's
    /// shutdown deadline to this future, then call force_shutdown if the deadline elapses.
    pub async fn shutdown(&self) -> Result<()> {
        self.drain_and_close(None).await
    }

    /// Finish critical execution writes and transfer the locked database for
    /// independent optional work only after the writer has stopped.
    pub async fn shutdown_for_handoff(&self) -> Result<Option<DrainedDatabase>> {
        let (send, receive) = oneshot::channel();
        self.drain_and_close(Some(send)).await?;
        Ok(receive.await.ok())
    }

    async fn drain_and_close(
        &self,
        database: Option<oneshot::Sender<DrainedDatabase>>,
    ) -> Result<()> {
        self.stop_admission();
        self.inner.pacing.close().await;
        let _all = self
            .inner
            .tickets
            .clone()
            .acquire_many_owned(self.inner.capacity)
            .await
            .map_err(|_| Error::Closed)?;
        self.close_sender(database);
        self.wait_for_writer().await
    }

    /// Stop accepting work and wait only for already queued writes. Unhanded intents are recovered
    /// on the next open. It is safe for the runtime to bound its wait for this future as well.
    pub async fn force_shutdown(&self) -> Result<()> {
        self.close_sender(None);
        self.inner.pacing.close().await;
        self.wait_for_writer().await
    }

    fn close_sender(&self, database: Option<oneshot::Sender<DrainedDatabase>>) {
        let mut gate = self.inner.gate();
        if gate.status() != ExecutionStatus::Failed {
            gate.status.send_replace(ExecutionStatus::Closed);
            if gate.sender.is_some() {
                gate.shutdown_database = database;
            }
        }
        gate.sender.take();
    }

    async fn wait_for_writer(&self) -> Result<()> {
        let mut done = self.inner.done.clone();
        done.wait_for(|done| *done)
            .await
            .map_err(|_| Error::StorageUnavailable)?;
        if self.status() == ExecutionStatus::Failed {
            Err(Error::StorageUnavailable)
        } else {
            Ok(())
        }
    }

    async fn command<T: Send + 'static>(
        &self,
        opening_attempt: bool,
        body: impl FnOnce(&mut Writer) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let inner = self.inner.clone();
        self.regular_command(
            opening_attempt,
            !opening_attempt,
            false,
            false,
            move |writer| {
                if opening_attempt && inner.gate().paused() {
                    return Err(Error::MaintenanceRequired);
                }
                body(writer)
            },
        )
        .await
    }

    async fn regular_command<T: Send + 'static>(
        &self,
        accepting_required: bool,
        allow_drain: bool,
        complete_on_cancel: bool,
        wait_for_capacity: bool,
        body: impl FnOnce(&mut Writer) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let slots = self.inner.regular.clone();
        let permit = if wait_for_capacity {
            // Only already-durable refresh operations may wait. Their owner bounds
            // the number of refresh jobs and is joined before shutting down this writer.
            slots.acquire_owned().await.map_err(|_| Error::Closed)?
        } else {
            slots.try_acquire_owned().map_err(|_| Error::Capacity)?
        };
        let inner = self.inner.clone();
        let (reply, response) = oneshot::channel();
        self.inner.enqueue(
            Box::new(move |writer| {
                let _permit = permit;
                if !complete_on_cancel && reply.is_closed() {
                    return;
                }
                let status = inner.gate().status();
                let result = match (allow_drain, status) {
                    (_, ExecutionStatus::Accepting) | (true, _) => body(writer),
                    (_, ExecutionStatus::Failed) => Err(Error::StorageUnavailable),
                    _ => Err(Error::Closed),
                };
                if matches!(result, Err(Error::StorageUnavailable)) {
                    inner.fail();
                }
                let _ = reply.send(result);
            }),
            accepting_required,
        )?;
        response.await.map_err(|_| Error::StorageUnavailable)?
    }

    /// Give a bounded governance command the existing writer, its clock and storage gates.
    /// The command owns its transaction and runs to completion after enqueueing.
    pub async fn governance_command<T: Send + 'static>(
        &self,
        work: GovernanceWork,
        operation: impl FnOnce(&mut Database, i64, bool) -> T + Send + 'static,
    ) -> Result<T> {
        use GovernanceWork::*;
        self.regular_command(
            !matches!(work, Read | Critical),
            true,
            true,
            matches!(work, Critical),
            move |writer| {
                let optional = match work {
                    Read => match writer.reserve.check_optional() {
                        Ok(()) => true,
                        Err(Error::StoragePressure) => false,
                        Err(error) => return Err(error),
                    },
                    Optional => {
                        writer.reserve.check_optional()?;
                        true
                    }
                    Restrict => match writer.reserve.check_optional() {
                        Ok(()) => true,
                        Err(Error::StoragePressure) => {
                            writer.reserve.prepare_critical()?;
                            false
                        }
                        Err(error) => return Err(error),
                    },
                    Admission => {
                        writer.reserve.check_admission()?;
                        match writer.reserve.check_optional() {
                            Ok(()) => true,
                            Err(Error::StoragePressure) => false,
                            Err(error) => return Err(error),
                        }
                    }
                    Critical => {
                        writer.reserve.prepare_critical()?;
                        false
                    }
                };
                let now = writer.now()?;
                Ok(operation(&mut writer.db, now, optional))
            },
        )
        .await
    }

    pub async fn authenticate(&self, headers: &[&str]) -> Result<AuthenticatedKey> {
        if self.inner.static_identity.is_some() {
            return Err(Error::Unauthorized);
        }
        let digest = bearer_digest(headers).map_err(|_| Error::Unauthorized)?;
        self.command(false, move |writer| {
            admission::authenticate(writer.db.connection(), &digest, writer.now()?)
        })
        .await
    }

    /// Resolve the current catalog scope by ID for an authorized management caller.
    pub async fn key_for_catalog(&self, id: String) -> Result<AuthenticatedKey> {
        if !self.inner.pool_enabled || !crate::model::valid_id(&id) {
            return Err(Error::InvalidCommand);
        }
        self.command(false, move |writer| {
            admission::key_for_catalog(writer.db.connection(), &id, writer.now()?)
        })
        .await
    }

    pub async fn account_credential(&self) -> Result<AccountCredentialRecord> {
        self.command(false, |writer| {
            let IdentitySource::Managed(account) = &writer.options.identity else {
                return Err(Error::AccountUnavailable);
            };
            admission::credential(writer.db.connection(), account)
        })
        .await
    }

    pub async fn admit(&self, request: AdmissionRequest) -> Result<Execution> {
        let (request, dispatch) = request.into_parts();
        request.validate()?;
        dispatch.validate()?;
        let ticket = self.admission_ticket()?;
        self.submit_single_admission(ticket, move |tx, options, now_micros| {
            let now = now_micros.div_euclid(1_000_000);
            let IdentitySource::Managed(account) = &options.identity else {
                return Err(Error::Unauthorized);
            };
            admission::admit(tx, account, options.day_offset, request, dispatch, now)
        })
        .await
    }

    /// Recheck current Key limits and revision for the configured fixed upstream.
    pub async fn admit_fixed(&self, request: ManagedAdmissionRequest) -> Result<Execution> {
        request.validate()?;
        let ticket = self.admission_ticket()?;
        self.submit_single_admission(ticket, move |tx, options, now_micros| {
            let IdentitySource::Fixed(identity) = &options.identity else {
                return Err(Error::Unauthorized);
            };
            admission::admit_fixed(
                tx,
                identity,
                options.day_offset,
                request,
                now_micros.div_euclid(1_000_000),
            )
        })
        .await
    }

    /// Admit one internal priming attempt and its window barrier atomically.
    pub async fn admit_priming(&self, request: PrimingAdmission) -> Result<Execution> {
        request.validate()?;
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        let ticket = self.admission_ticket()?;
        self.submit_single_admission(ticket, move |tx, options, now_micros| {
            admission::admit_priming(
                tx,
                options.day_offset,
                request,
                now_micros.div_euclid(1_000_000),
            )
        })
        .await
    }

    /// Authenticate a fixed Key with the policy supplied when opening this service.
    pub fn authenticate_static(&self, headers: &[&str]) -> Result<StaticAuthorization> {
        self.inner
            .static_identity
            .as_ref()
            .ok_or(Error::Unauthorized)?
            .authenticate(headers)
    }

    /// Validate a static turn with the fixed policy and commit the durable intent.
    pub async fn admit_static(
        &self,
        authorization: &StaticAuthorization,
        request: StaticAdmissionRequest,
    ) -> Result<Execution> {
        let policy = self
            .inner
            .static_identity
            .as_ref()
            .ok_or(Error::Unauthorized)?;
        if !Arc::ptr_eq(policy, &authorization.0) {
            return Err(Error::Unauthorized);
        }
        let authorized = policy.authorize(request)?;
        let ticket = self.admission_ticket()?;
        self.submit_single_admission(ticket, move |tx, options, now_micros| {
            let now = now_micros.div_euclid(1_000_000);
            admission::admit_static(tx, options.day_offset, authorized, now)
        })
        .await
    }

    /// Inspect local dispatch state in one read transaction without reserving a ticket.
    pub async fn route_preview(
        &self,
        input: RoutePreview,
    ) -> Result<codexone_account_pool::Preview> {
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        self.command(true, move |writer| {
            let now = writer.now_micros()?;
            writer.reserve.check_admission()?;
            let tx = writer.db.connection().unchecked_transaction()?;
            admission::preview(&tx, &writer.health, writer.options.day_offset, &input, now)
        })
        .await
    }

    /// Resolve hard affinity and list current eligible credential records for this pass.
    /// The writer checks affinity, catalog and all snapshots again at admission.
    pub async fn pool_credentials(
        &self,
        request: &ManagedAdmissionRequest,
        routing: &PoolRouting,
    ) -> Result<Vec<PoolCredential>> {
        request.validate()?;
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        let request = request.clone();
        let routing = routing.clone();
        self.command(true, move |writer| {
            let now = writer.now()?;
            writer.reserve.check_admission()?;
            admission::restore_allows_admission(writer.db.connection(), true, now)?;
            admission::pool_credentials(writer.db.connection(), &request, &routing, now)
        })
        .await
    }

    /// Local readiness candidates have at least one usable configured model and no
    /// credential-version authentication barrier. The caller verifies the envelope.
    pub async fn pool_readiness_credentials(&self) -> Result<Vec<AccountCredentialRecord>> {
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        self.command(true, |writer| {
            admission::pool_readiness_credentials(writer.db.connection(), writer.now()?)
        })
        .await
    }

    pub async fn control_accounts(
        &self,
        required: Option<AccountIdentity>,
    ) -> Result<Vec<AccountIdentity>> {
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        self.command(true, move |writer| {
            admission::control_accounts(writer.db.connection(), required.as_ref())
        })
        .await
    }

    /// Recheck account and Key revisions on the writer, and register cancellation
    /// before a concurrent account mode change can pass the selected request.
    pub async fn select_control(
        &self,
        key: AuthenticatedKey,
        candidates: Vec<AccountDispatch>,
        preferred: Option<AccountIdentity>,
        required: bool,
        cooldown: impl Fn(&AccountIdentity) -> Duration + Send + 'static,
    ) -> Result<(usize, ControlAccount)> {
        if !self.inner.pool_enabled || candidates.len() > 64 {
            return Err(Error::InvalidCommand);
        }
        let service = self.clone();
        self.command(true, move |writer| {
            use std::sync::atomic::{AtomicU64, Ordering};
            static SEQUENCE: AtomicU64 = AtomicU64::new(0);
            let index = admission::select_control(
                writer.db.connection(),
                writer.now()?,
                &key,
                &candidates,
                preferred.as_ref(),
                required,
                cooldown,
            )?;
            let picked = &candidates[index];
            let identity = AccountIdentity {
                id: picked.id.clone(),
                namespace: picked.namespace.clone(),
            };
            let registry_id = format!("control:{}", SEQUENCE.fetch_add(1, Ordering::Relaxed));
            let stop = CancellationToken::new();
            service.inner.active().insert(
                registry_id.clone(),
                ActiveExecution {
                    account: Some(ActiveAccountExecution {
                        account: identity.id.clone(),
                        stop: stop.clone(),
                    }),
                    first_event: None,
                },
            );
            Ok((
                index,
                ControlAccount {
                    service,
                    registry_id,
                    identity,
                    stop,
                    credential_version: picked.snapshot.credential_version,
                },
            ))
        })
        .await
    }

    pub async fn record_control_failure(
        &self,
        account: &ControlAccount,
        rejected: bool,
        cooldown_seconds: Option<i64>,
    ) -> Result<()> {
        use codexone_account_pool::{HealthObservation, HealthOutcome};
        let identity = account.identity.clone();
        let credential_version = account.credential_version;
        self.command(false, move |writer| {
            let outcome = if rejected {
                HealthOutcome::AuthenticationRejected
            } else {
                HealthOutcome::RateLimited { cooldown_seconds }
            };
            writer.reserve.prepare_critical()?;
            let micros = writer.now_micros()?;
            let tx = writer.db.begin_immediate()?;
            let models = if rejected {
                Vec::new()
            } else {
                tx.prepare("SELECT model FROM health_models")?
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            for model in
                std::iter::once(None).chain(models.iter().map(|model| Some(model.as_str())))
            {
                let _ = writer.health.record(
                    &tx,
                    HealthObservation {
                        identity: &identity,
                        credential_version,
                        model,
                        outcome,
                        at_unix_seconds: micros / 1_000_000,
                    },
                    micros,
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }

    /// Resolve recent object history to a soft affinity for this Key's principal.
    pub async fn pool_hint(
        &self,
        key: &AuthenticatedKey,
        hints: &[ObjectBinding],
    ) -> Result<Option<AccountIdentity>> {
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        let key = key.clone();
        let recent = hints[hints.len().saturating_sub(64)..].to_vec();
        self.command(true, move |writer| {
            admission::resolve_hint(writer.db.connection(), &key, &recent, writer.now()?)
        })
        .await
    }

    /// Configure the complete health-tracked model set on the execution writer.
    pub async fn configure_health_models(&self, models: Vec<String>) -> Result<()> {
        let models: HashSet<_> = models.into_iter().collect();
        if models.len() > 48 || models.iter().any(|model| !valid_model(model)) {
            return Err(Error::InvalidCommand);
        }
        self.command(false, move |writer| {
            writer.write(true, |tx, _| {
                let mut stmt = tx.prepare("SELECT model FROM health_models")?;
                let existing = stmt
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<HashSet<_>>>()?;
                for removed in existing.difference(&models) {
                    tx.execute("DELETE FROM health_models WHERE model=?1", [removed])?;
                }
                for added in models.difference(&existing) {
                    tx.execute("INSERT INTO health_models VALUES(?1)", [added])?;
                }
                Ok(())
            })?;
            writer.health.retain_models(|model| models.contains(model));
            Ok(())
        })
        .await
    }

    /// Prepare credentials on each pass and return only the selected transport work and lease.
    /// The caller's deadline or cancellation owns this future, including any pacing wait.
    pub async fn admit_pool<T, F, Fut>(
        &self,
        request: ManagedAdmissionRequest,
        mut prepare: F,
    ) -> Result<(Execution, T)>
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = Result<PreparedPool<T>>>,
    {
        request.validate()?;
        if !self.inner.pool_enabled {
            return Err(Error::Unauthorized);
        }
        let mut preparation = Duration::ZERO;
        let mut queued = Duration::ZERO;
        loop {
            let ticket = self.admission_ticket()?;
            let preparing = Instant::now();
            let PreparedPool {
                routing,
                candidates,
            } = prepare().await?;
            preparation += preparing.elapsed();
            if candidates.len() > 64 {
                return Err(Error::InvalidCommand);
            }
            let snapshots = candidates
                .iter()
                .map(|(dispatch, _)| dispatch.clone())
                .collect();
            let request = request.clone();
            let waiting = Instant::now();
            let admission = self
                .submit_admission(ticket, move |tx, options, health, now_micros| {
                    admission::admit_pool(
                        tx,
                        health,
                        options.day_offset,
                        request,
                        routing,
                        snapshots,
                        now_micros,
                    )
                })
                .await?;
            match admission {
                ControlFlow::Continue(mut execution) => {
                    execution.metrics.preparation_milliseconds = Some(duration_ms(preparation));
                    execution.metrics.queue_milliseconds += duration_ms(queued);
                    let owner = &execution.admission().owner;
                    let (_, payload) = candidates
                        .into_iter()
                        .find(|(dispatch, _)| {
                            dispatch.id == owner.identity && dispatch.namespace == owner.namespace
                        })
                        .ok_or(Error::StorageUnavailable)?;
                    return Ok((execution, payload));
                }
                ControlFlow::Break(delay) => {
                    drop(candidates);
                    self.inner.pacing.wait(delay).await?;
                    queued += waiting.elapsed();
                }
            }
        }
    }

    fn admission_ticket(&self) -> Result<OwnedSemaphorePermit> {
        let gate = self.inner.gate();
        if gate.paused() {
            return Err(Error::MaintenanceRequired);
        }
        match gate.status() {
            ExecutionStatus::Accepting => {}
            ExecutionStatus::Failed => return Err(Error::StorageUnavailable),
            _ => return Err(Error::Closed),
        }
        self.inner
            .tickets
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Capacity)
    }

    async fn submit_single_admission(
        &self,
        ticket: OwnedSemaphorePermit,
        write_intent: impl FnOnce(&Transaction<'_>, &Options, i64) -> Result<Admission> + Send + 'static,
    ) -> Result<Execution> {
        match self
            .submit_admission(ticket, move |tx, options, _, micros| {
                write_intent(tx, options, micros).map(ControlFlow::Continue)
            })
            .await?
        {
            ControlFlow::Continue(execution) => Ok(execution),
            ControlFlow::Break(_) => unreachable!("single-account admission does not pace"),
        }
    }

    async fn submit_admission(
        &self,
        ticket: OwnedSemaphorePermit,
        write_intent: impl FnOnce(
            &Transaction<'_>,
            &Options,
            &Health,
            i64,
        ) -> Result<ControlFlow<Duration, Admission>>
        + Send
        + 'static,
    ) -> Result<ControlFlow<Duration, Execution>> {
        let service = self.clone();
        let enqueued = Instant::now();
        self.command(true, move |writer| {
            let queue_milliseconds = duration_ms(enqueued.elapsed());
            writer.reserve.check_admission()?;
            let tx = writer.db.begin_immediate()?;
            let now_micros = (writer.options.clock)();
            check_time(now_micros.div_euclid(1_000_000))?;
            let admission = match write_intent(&tx, &writer.options, &writer.health, now_micros)? {
                ControlFlow::Continue(admission) => admission,
                ControlFlow::Break(delay) => return Ok(ControlFlow::Break(delay)),
            };
            tx.commit()?;
            // Register observations and force-stop ownership in writer order, after commit.
            // The finalization ticket bounds the registry until settlement.
            let stop = admission
                .account_snapshot
                .as_ref()
                .map(|_| CancellationToken::new());
            service.inner.active().insert(
                admission.attempt.clone(),
                ActiveExecution {
                    account: stop.as_ref().map(|stop| ActiveAccountExecution {
                        account: admission.owner.identity.clone(),
                        stop: stop.clone(),
                    }),
                    first_event: Some(false),
                },
            );
            service.inner.notify_activity();
            // If the admission future is cancelled after commit, dropping the undelivered
            // lease transfers finalization to the worker just like any other cancellation.
            Ok(ControlFlow::Continue(Execution {
                metrics: ExecutionMetrics {
                    queue_milliseconds,
                    ..Default::default()
                },
                service,
                admission,
                ticket: Some(ticket),
                evidence: None,
                dispatched: false,
                binding_failed: false,
                stop,
            }))
        })
        .await
    }

    pub async fn snapshot(&self, attempt: &str) -> Result<Snapshot> {
        if !valid_string(attempt, 256) {
            return Err(Error::InvalidCommand);
        }
        let attempt = attempt.to_owned();
        self.command(false, move |writer| {
            ledger::snapshot(writer.db.connection(), &attempt)
        })
        .await
    }

    /// Account for an upstream execution that has already happened outside an admitted turn.
    /// A server-generated ID and the first durable turn on that connection identify the entry.
    pub async fn record_unadmitted(
        &self,
        first_attempt: String,
        attempt: String,
        request_id: String,
    ) -> Result<()> {
        if !valid_id(&first_attempt) || !valid_id(&attempt) || !valid_id(&request_id) {
            return Err(Error::InvalidCommand);
        }
        self.command(false, move |writer| {
            let offset = writer.options.day_offset;
            writer.write(true, |tx, now| {
                ledger::record_unadmitted(tx, &first_attempt, attempt, request_id, offset, now)
            })
        })
        .await
    }

    /// Reconcile a trusted observation delivered after the attempt's transport handed off.
    pub async fn reconcile(&self, attempt: &str, evidence: UsageEvidence) -> Result<()> {
        if !valid_string(attempt, 256) {
            return Err(Error::InvalidCommand);
        }
        evidence.validate()?;
        let attempt = attempt.to_owned();
        let inner = self.inner.clone();
        self.command(false, move |writer| {
            let snapshot = ledger::snapshot(writer.db.connection(), &attempt)?;
            if snapshot.state == State::Intent {
                return Err(Error::Conflict);
            }
            evidence.validate_for(&snapshot.admission)?;
            if let Some(at) = writer.finalize(&attempt, Some(&evidence), None)? {
                inner.record_output_settlement(&attempt, at);
                inner.notify_activity();
            }
            Ok(())
        })
        .await
    }

    /// Run one optional retention batch. Returns the number of unknown executions closed.
    pub async fn maintain_executions(&self) -> Result<usize> {
        self.command(false, |writer| {
            writer.reserve.check_optional()?;
            let closed = writer.write(false, ledger::maintain)?;
            match writer.reserve.check_optional() {
                Ok(()) => ledger::reclaim_free_pages(writer.db.connection())?,
                Err(Error::StoragePressure) => {}
                Err(error) => return Err(error),
            }
            Ok(closed)
        })
        .await
    }

    pub async fn release_unknown(&self, before: i64, expected: i64) -> Result<usize> {
        if before < 0 || expected < 0 {
            return Err(Error::InvalidCommand);
        }
        self.command(false, move |writer| {
            writer.write(true, |tx, now| {
                ledger::release_unknown(tx, before, expected, now)
            })
        })
        .await
    }

    /// Replenish the physical reserve and checkpoint WAL without waiting for readers.
    pub async fn maintain_storage(&self) -> Result<()> {
        self.command(false, |writer| {
            writer.reserve.maintain(writer.db.connection())
        })
        .await
    }
}

/// Linear dispatch and finalization ownership. Dropping an unfinished lease enqueues its
/// last captured usage snapshot, or leaves a durable intent if the worker has already closed.
#[must_use]
/// Live auxiliary dispatch with no ledger intent or quota reservation.
pub struct ControlAccount {
    service: ExecutionService,
    registry_id: String,
    identity: AccountIdentity,
    credential_version: i64,
    stop: CancellationToken,
}

impl ControlAccount {
    pub fn identity(&self) -> &AccountIdentity {
        &self.identity
    }
    pub fn stop_token(&self) -> &CancellationToken {
        &self.stop
    }
}

impl Drop for ControlAccount {
    fn drop(&mut self) {
        self.service.inner.active().remove(&self.registry_id);
    }
}

fn duration_ms(duration: Duration) -> i64 {
    duration.as_millis().min(i64::MAX as u128) as i64
}

pub struct Execution {
    metrics: ExecutionMetrics,
    service: ExecutionService,
    admission: Admission,
    ticket: Option<OwnedSemaphorePermit>,
    evidence: Option<UsageEvidence>,
    dispatched: bool,
    binding_failed: bool,
    stop: Option<CancellationToken>,
}

impl Execution {
    /// An established socket was reused iff there was no setup for this turn.
    pub fn note_connection(&mut self, setup: Option<Duration>) {
        self.metrics.connection_reused = Some(setup.is_none());
        self.metrics.connect_milliseconds = setup.map(duration_ms);
    }

    pub fn note_http_fallback(&mut self) {
        self.metrics.http_fallback = true;
        self.metrics.connection_reused = None;
        self.metrics.connect_milliseconds = None;
    }

    pub fn admission(&self) -> &Admission {
        &self.admission
    }

    pub fn account_stop_token(&self) -> Option<&CancellationToken> {
        self.stop.as_ref()
    }

    /// Register the pooled WebSocket connection before its first execution is released.
    /// Force-stop takes the same locks in this order, so it cannot miss the handoff.
    pub fn watch_account_connection(&self) -> Result<Option<AccountConnection>> {
        let Some(stop) = &self.stop else {
            return Ok(None);
        };
        let _active = self.service.inner.active();
        if stop.is_cancelled() {
            return Err(Error::AccountForceStopped);
        }
        let mut connections = self.service.inner.connections();
        let id = &self.admission.attempt;
        if connections.contains_key(id) {
            return Err(Error::Conflict);
        }
        // The transport also retains its data connection slot for the watcher's lifetime.
        if connections.len() >= 1024 {
            return Err(Error::Capacity);
        }
        let stop = CancellationToken::new();
        connections.insert(
            id.clone(),
            ActiveAccountExecution {
                account: self.admission.owner.identity.clone(),
                stop: stop.clone(),
            },
        );
        Ok(Some(AccountConnection {
            inner: self.service.inner.clone(),
            id: id.clone(),
            stop,
        }))
    }

    pub fn was_force_stopped(&self) -> bool {
        self.stop
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
    }

    /// Call immediately before dispatch. This authorizes one logical upstream operation.
    pub fn begin_dispatch(&mut self) -> Result<()> {
        if self.dispatched {
            return Err(Error::Conflict);
        }
        if self.was_force_stopped() {
            return Err(Error::AccountForceStopped);
        }
        match self.service.status() {
            ExecutionStatus::Accepting => {
                self.dispatched = true;
                Ok(())
            }
            ExecutionStatus::Failed => Err(Error::StorageUnavailable),
            _ => Err(Error::Closed),
        }
    }

    /// Record the first valid provider event for the bounded management activity view.
    pub fn note_first_event(&self) {
        if self.dispatched {
            self.service.inner.note_first_event(&self.admission.attempt);
        }
    }

    /// Give the correlated provider reader a single-use first-event notification.
    /// This does not reserve a ticket or keep the execution active after finalization.
    pub fn first_event_observer(&self) -> FirstEventObserver {
        FirstEventObserver {
            inner: Arc::downgrade(&self.service.inner),
            attempt: self.admission.attempt.clone(),
        }
    }

    /// Commit all referenceable identifiers in an output before emitting any of that output.
    /// An error or cancelled bind poisons further binding on this lease. Stop exposing output.
    pub async fn bind(&mut self, objects: &[ObjectBinding]) -> Result<()> {
        if !self.dispatched || self.binding_failed {
            return Err(Error::Conflict);
        }
        self.binding_failed = true;
        if objects.len() > MAX_REFERENCES {
            return Err(Error::InvalidCommand);
        }
        objects.iter().try_for_each(ObjectBinding::validate)?;
        let objects = objects.to_vec();
        let attempt = self.admission.attempt.clone();
        self.service
            .command(false, move |writer| {
                writer.write(true, |tx, now| ledger::bind(tx, &attempt, &objects, now))
            })
            .await?;
        self.binding_failed = false;
        Ok(())
    }

    /// Observe trusted provider usage before attempting downstream output. Keeps one bounded snapshot.
    pub fn observe(&mut self, evidence: UsageEvidence) -> Result<()> {
        if !self.dispatched {
            return Err(Error::Conflict);
        }
        evidence.validate_for(&self.admission)?;
        if let Some(previous) = &self.evidence {
            if evidence.revision < previous.revision {
                return if previous.dominates(&evidence) {
                    Ok(())
                } else {
                    Err(Error::Conflict)
                };
            }
            if evidence.revision == previous.revision {
                return if evidence.same_revision(previous) {
                    Ok(())
                } else {
                    Err(Error::Conflict)
                };
            }
            if !evidence.dominates(previous) {
                return Err(Error::Conflict);
            }
        }
        self.evidence = Some(evidence);
        Ok(())
    }

    /// A provider may explicitly reject the upgrade before the application can send a turn.
    /// The adapter must establish that the response came from the provider, beyond any proxy.
    pub fn observe_upgrade_rejection(
        &mut self,
        status: i64,
        evidence: UsageEvidence,
    ) -> Result<()> {
        if self.dispatched || self.evidence.is_some() {
            return Err(Error::Conflict);
        }
        if !(400..=499).contains(&status) || evidence.provider_rejected_before_output != Some(true)
        {
            return Err(Error::InvalidCommand);
        }
        evidence.validate_for(&self.admission)?;
        self.evidence = Some(evidence);
        Ok(())
    }

    /// Transfer finalization without awaiting I/O. Failure means the intent remains recoverable.
    pub fn finish(mut self, mut outcome: Option<Outcome>) -> Result<()> {
        if let Some(outcome) = &mut outcome {
            outcome.validate()?;
            outcome.actual_service_tier = outcome.actual_service_tier.take().map(sanitize_metadata);
            if outcome.kind == OutcomeKind::Succeeded && (!self.dispatched || self.binding_failed) {
                return Err(Error::Conflict);
            }
        }
        self.handoff(outcome)
    }

    pub fn cancel(self, at_unix_seconds: i64) -> Result<()> {
        self.finish(Some(Outcome::new(
            Some(Failure::ClientCancelled),
            at_unix_seconds,
        )))
    }

    fn handoff(&mut self, mut outcome: Option<Outcome>) -> Result<()> {
        let Some(ticket) = self.ticket.take() else {
            return Ok(());
        };
        let attempt = self.admission.attempt.clone();
        let evidence = self.evidence.take();
        let inner = self.service.inner.clone();
        if self.stop.is_some() {
            let stopped = inner
                .active()
                .get_mut(&attempt)
                .and_then(|entry| entry.account.take())
                .is_some_and(|entry| entry.stop.is_cancelled());
            let priming = self.admission.mode == Some(Mode::Priming);
            let has_priming_result = priming
                && outcome.as_ref().is_some_and(|outcome| {
                    matches!(
                        outcome.failure,
                        None | Some(Failure::AuthenticationRejected | Failure::RateLimited)
                    )
                });
            if stopped && !has_priming_result {
                let at = outcome.as_ref().map_or_else(
                    || system_time().div_euclid(1_000_000).max(1),
                    |outcome| outcome.at_unix_seconds,
                );
                // A forced stop after dispatch may have started a priming window.
                // Keep its barrier even when the generic account-stop result is definite.
                let failure = if priming && self.dispatched {
                    Failure::ClientCancelled
                } else {
                    Failure::AccountUnavailable
                };
                let mut updated = Outcome::new(Some(failure), at);
                if let Some(previous) = outcome {
                    updated.first_event_milliseconds = previous.first_event_milliseconds;
                    updated.first_token_milliseconds = previous.first_token_milliseconds;
                    updated.first_text_milliseconds = previous.first_text_milliseconds;
                    updated.total_milliseconds = previous.total_milliseconds;
                    updated.actual_service_tier = previous.actual_service_tier;
                }
                outcome = Some(updated);
            }
        }
        if self.admission.client.is_some()
            && let Some(result) = &mut outcome
        {
            self.metrics.dispatch_started = self.dispatched;
            result.metrics = Some(std::mem::take(&mut self.metrics));
        }
        let attempt_for_job = attempt.clone();
        let queued = self.service.inner.enqueue(
            Box::new(move |writer| {
                let attempt = attempt_for_job;
                let _ticket = ticket;
                let result = writer.finalize(&attempt, evidence.as_ref(), outcome.as_ref());
                if let Ok(Some(at)) = &result {
                    inner.record_output_settlement(&attempt, *at);
                }
                inner.finish_activity(&attempt);
                if let Err(error) = result {
                    // Evidence within a retired revision range cannot replace newer truth. An
                    // active lease's normal handoff cannot be stale; other failures close admission.
                    if error != Error::StaleEvidence {
                        inner.fail();
                    }
                }
            }),
            false,
        );
        if queued.is_err() {
            self.service.inner.finish_activity(&attempt);
        }
        queued
    }
}

pub struct FirstEventObserver {
    inner: Weak<Inner>,
    attempt: String,
}

impl FirstEventObserver {
    pub fn observe(self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.note_first_event(&self.attempt);
        }
    }
}

/// Lifetime of the fixed account binding for a native pooled socket.
pub struct AccountConnection {
    inner: Arc<Inner>,
    id: String,
    stop: CancellationToken,
}

impl AccountConnection {
    pub fn stop_token(&self) -> &CancellationToken {
        &self.stop
    }
}

impl Drop for AccountConnection {
    fn drop(&mut self) {
        self.inner.connections().remove(&self.id);
    }
}

impl Drop for Execution {
    fn drop(&mut self) {
        let _ = self.handoff(None);
    }
}
