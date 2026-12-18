use std::{
    sync::{Arc, OnceLock},
    time::Instant as Monotonic,
};

use bytes::Bytes;
use codexone_admin::AdminRouter;
use codexone_config::{MasterKeyring, ResponsesConfiguration};
use codexone_execution::{
    AccountCredentialRecord, AccountDispatch, AccountDispatchSnapshot, AccountIdentity,
    AuthenticatedKey, Execution, ExecutionError, ExecutionService, GovernanceWork,
    ManagedAdmissionRequest, ObjectBinding, PoolRouting, PreparedPool, SessionAffinity,
    SessionLabel, StaticAdmissionRequest, TurnStateOwners, TurnStateProblem,
};
use codexone_governance::{
    self as governance, AccountRuntime, Authorizations, Governance, GovernanceApi, KeyOptions,
};
use codexone_http_upstream::Proxy;
use codexone_identity_runtime::{IdentityRuntime, SubscriptionProvider};
use codexone_storage::{AccountCredentialCipher, AccountCredentialContext, Database};
use futures_util::{StreamExt, stream};
use http::{HeaderMap, Request, Response};
use rusqlite::Transaction;
use tokio::time::{Instant, timeout_at};
use zeroize::Zeroizing;

use crate::{
    headers,
    quota::{Jobs, ResponsesPriming, Worker},
};

mod turn_handoff;
pub(crate) use turn_handoff::take_turn_handoff;

const SUBSCRIPTION_BASE: &str = "https://chatgpt.com/backend-api/codex";

#[derive(Clone)]
pub(crate) struct GovernanceWriter(pub(crate) ExecutionService);

impl governance::Writer for GovernanceWriter {
    async fn run<T: Send + 'static>(
        &self,
        work: governance::Work,
        operation: impl FnOnce(&mut Database, i64, bool) -> governance::Result<T> + Send + 'static,
    ) -> governance::Result<T> {
        let work = match work {
            governance::Work::Read => GovernanceWork::Read,
            governance::Work::Optional => GovernanceWork::Optional,
            governance::Work::Restrict => GovernanceWork::Restrict,
            governance::Work::Admission => GovernanceWork::Admission,
            governance::Work::Critical => GovernanceWork::Critical,
        };
        self.0
            .governance_command(work, operation)
            .await
            .map_err(|error| match error {
                ExecutionError::Capacity => governance::Error::Capacity,
                ExecutionError::StoragePressure => governance::Error::StoragePressure,
                ExecutionError::Closed => governance::Error::AuthorizationUnavailable,
                _ => governance::Error::AccountStorageUnavailable,
            })?
    }
}

pub fn recover(tx: &Transaction<'_>, now: i64) -> codexone_execution::Result<()> {
    governance::recover_refreshes(tx, now).map_err(|_| ExecutionError::StorageUnavailable)
}

pub struct SubscriptionTarget {
    provider: SubscriptionProvider,
    base: String,
}

impl SubscriptionTarget {
    pub fn production(proxy: Option<Proxy>) -> Self {
        Self {
            provider: SubscriptionProvider::production(proxy),
            base: SUBSCRIPTION_BASE.into(),
        }
    }

    #[cfg(test)]
    pub fn synthetic_loopback(
        auth_port: std::num::NonZeroU16,
        data_port: std::num::NonZeroU16,
    ) -> Self {
        Self {
            provider: SubscriptionProvider::synthetic_loopback(
                auth_port,
                data_port,
                crate::unix_time,
            ),
            base: format!("http://127.0.0.1:{data_port}/backend-api/codex"),
        }
    }
}

pub struct Managed {
    api: GovernanceApi<GovernanceWriter, SubscriptionProvider, Runtime>,
    options: KeyOptions,
    pool: Option<Arc<Pool>>,
    runtime: Option<IdentityRuntime<GovernanceWriter>>,
    jobs: Option<Arc<Jobs>>,
    priming_worker: Option<Worker>,
}

impl Managed {
    pub fn new(
        execution: ExecutionService,
        history_reader: codexone_usage::Reader,
        keyring: Option<MasterKeyring>,
        target: SubscriptionTarget,
        options: KeyOptions,
        pool_config: Option<&ResponsesConfiguration>,
        proxy: Option<Proxy>,
    ) -> Result<(Self, Option<Arc<Pool>>), ()> {
        let writer = GovernanceWriter(execution.clone());
        let keyring = keyring.map(Keyring::new);
        let cipher = || keyring.as_ref().map(Keyring::cipher).transpose();
        let store = Arc::new(Governance::new(writer.clone(), cipher()?));
        let authorization = keyring
            .as_ref()
            .map(|_| Authorizations::new(store.clone(), target.provider.clone()));
        let runtime = if let Some(cipher) = cipher()? {
            Some(IdentityRuntime::new(
                writer.clone(),
                store.clone(),
                cipher,
                target.provider.clone(),
            ))
        } else {
            None
        };
        let pool = runtime.clone().zip(cipher()?).map(|(runtime, cipher)| {
            Arc::new(Pool {
                runtime,
                cipher,
                target,
                prefer_soonest_reset: pool_config.is_some_and(|config| config.prefer_soonest_reset),
                sessions: SessionAffinity::default(),
                turn_states: TurnStateOwners::default(),
                directory: OnceLock::new(),
                control_health: Default::default(),
            })
        });
        let (jobs, priming_worker) = if let Some((config, pool)) = pool_config.zip(pool.clone()) {
            let (jobs, worker) = Jobs::new(
                config,
                pool.clone(),
                ResponsesPriming::new(config, pool.base(), proxy)?,
                writer,
                store.clone(),
                pool.runtime.clone(),
                execution.clone(),
            );
            (Some(jobs), Some(worker))
        } else {
            (None, None)
        };
        let api = GovernanceApi::new(
            store,
            authorization,
            Runtime {
                identity: runtime.clone(),
                execution,
                jobs: jobs.clone(),
                history_reader,
            },
        );
        Ok((
            Self {
                api,
                options,
                runtime,
                jobs,
                priming_worker,
                pool: pool.clone(),
            },
            pool,
        ))
    }

    pub async fn route(
        &self,
        admin: &AdminRouter,
        request: &Request<Bytes>,
    ) -> Option<Response<Bytes>> {
        let directory = self.pool.as_deref().and_then(Pool::directory);
        if let Some(directory) = directory
            && let Some(response) = directory.route(admin, request).await
        {
            return Some(response);
        }
        self.api
            .route(admin, request, || {
                directory.map_or_else(
                    || self.options.clone(),
                    crate::model_directory::Directory::options,
                )
            })
            .await
    }

    pub async fn overview_accounts(&self) -> codexone_usage::Result<serde_json::Value> {
        self.api
            .overview_accounts()
            .await
            .map_err(|_| codexone_usage::Error::Unavailable)
    }

    pub fn spawn_workers(&mut self, tasks: &mut tokio::task::JoinSet<governance::Result<()>>) {
        if let Some(runtime) = self.runtime.clone() {
            tasks.spawn(async move { runtime.run_periodic().await });
        }
        if let Some((jobs, worker)) = self.jobs.as_ref().zip(self.priming_worker.take()) {
            jobs.spawn(worker, tasks);
        }
    }

    pub fn stop_quota(&self) {
        if let Some(jobs) = &self.jobs {
            jobs.stop();
        }
    }

    pub async fn shutdown(&self) {
        if let Some(jobs) = &self.jobs {
            jobs.drain().await;
        }
        self.api.shutdown().await;
        if let Some(runtime) = &self.runtime {
            runtime.shutdown().await;
        }
    }
}

struct Runtime {
    identity: Option<IdentityRuntime<GovernanceWriter>>,
    execution: ExecutionService,
    jobs: Option<Arc<Jobs>>,
    history_reader: codexone_usage::Reader,
}

impl AccountRuntime for Runtime {
    fn in_flight(&self, account: &str) -> usize {
        self.execution.account_in_flight(account)
    }

    fn force_stop(&self, account: &str) -> governance::Result<usize> {
        Ok(self.execution.stop_account_executions(account))
    }

    async fn release_unknown(&self, before: i64, expected: i64) -> governance::Result<usize> {
        self.execution
            .release_unknown(before, expected)
            .await
            .map_err(|error| match error {
                ExecutionError::InvalidCommand => governance::Error::InvalidCommand,
                ExecutionError::Conflict => governance::Error::Conflict,
                _ => governance::Error::Unavailable,
            })
    }

    async fn refresh(
        &self,
        account: String,
        revision: i64,
    ) -> governance::Result<governance::Account> {
        self.identity
            .as_ref()
            .ok_or(governance::Error::AuthorizationUnavailable)?
            .refresh(account, revision)
            .await
    }

    async fn quota_command(
        &self,
        account: &str,
        command: governance::QuotaCommand,
        body: Option<codexone_responses::JsonValue>,
    ) -> governance::Result<serde_json::Value> {
        self.jobs
            .as_ref()
            .ok_or(governance::Error::AuthorizationUnavailable)?
            .command(account, command, body)
            .await
    }

    async fn observation(
        &self,
        account: &str,
        command: governance::ObservationCommand,
    ) -> governance::Result<serde_json::Value> {
        use governance::ObservationCommand::*;
        if matches!(command, Detail | Observe) {
            return self
                .identity
                .as_ref()
                .ok_or(governance::Error::AuthorizationUnavailable)?
                .observation_detail(account, matches!(command, Observe))
                .await;
        }
        let id = account.to_owned();
        let now = crate::management_usage::unix_now();
        self.history_reader
            .read(move |db| {
                use codexone_identity_runtime::history;
                Ok(match command {
                    Trend => history::quota_trend(db, &id).map(|trend| serde_json::json!(trend)),
                    CreditHistory(range) => history::credit_history(db, &id, range, now)
                        .map(|history| serde_json::json!(history)),
                    _ => unreachable!(),
                })
            })
            .await
            .map_err(|error| match (command, error) {
                (Trend, codexone_usage::Error::Capacity) => governance::Error::QuotaTrendCapacity,
                (_, codexone_usage::Error::Capacity) => governance::Error::Capacity,
                _ => governance::Error::Unavailable,
            })?
    }

    async fn observability(&self, account: &str) -> governance::Result<serde_json::Value> {
        self.identity
            .as_ref()
            .ok_or(governance::Error::AuthorizationUnavailable)?
            .observability(account)
            .await
    }
}

struct Keyring {
    active: Zeroizing<String>,
    decrypt_only: Vec<Zeroizing<String>>,
}

impl Keyring {
    fn new(keyring: MasterKeyring) -> Self {
        Self {
            active: Zeroizing::new(hex::encode(keyring.active.as_slice())),
            decrypt_only: keyring
                .decrypt_only
                .iter()
                .map(|key| Zeroizing::new(hex::encode(key.as_slice())))
                .collect(),
        }
    }

    fn cipher(&self) -> Result<AccountCredentialCipher, ()> {
        let keys: Vec<_> = self.decrypt_only.iter().map(|key| key.as_str()).collect();
        AccountCredentialCipher::from_hex(&self.active, &keys).map_err(|_| ())
    }
}

pub struct Pool {
    runtime: IdentityRuntime<GovernanceWriter>,
    cipher: AccountCredentialCipher,
    target: SubscriptionTarget,
    prefer_soonest_reset: bool,
    sessions: SessionAffinity,
    turn_states: TurnStateOwners,
    directory: OnceLock<crate::model_directory::Directory>,
    pub(crate) control_health: crate::control::EndpointHealth,
}

pub struct Affinity<'a> {
    pub connection: Option<&'a AccountIdentity>,
    pub hints: &'a [ObjectBinding],
    pub turn_state: Option<&'a str>,
    pub headers: &'a HeaderMap,
}

pub struct ManagedRoute {
    pub pool: Option<Arc<Pool>>,
    pub versions: (String, String),
    pub reserved_micros: i64,
    pub catalog_revision: Option<i64>,
}

impl ManagedRoute {
    pub fn snapshot(&self) -> Option<Arc<crate::model_directory::Snapshot>> {
        self.pool
            .as_deref()
            .and_then(Pool::directory)
            .map(|directory| directory.snapshot())
    }

    pub fn versioned(
        &self,
        config: &ResponsesConfiguration,
        snapshot: &crate::model_directory::Snapshot,
    ) -> codexone_execution::Result<Self> {
        let versions = crate::gateway::model_versions(
            config,
            &snapshot.active,
            codexone_config::UpstreamContract::CodexSubscription,
        )
        .map_err(|_| ExecutionError::StorageUnavailable)?;
        Ok(Self {
            pool: self.pool.clone(),
            versions,
            reserved_micros: self.reserved_micros,
            catalog_revision: Some(snapshot.revision),
        })
    }

    pub async fn admit(
        &self,
        execution: &ExecutionService,
        key: AuthenticatedKey,
        request: StaticAdmissionRequest,
        reasoning_context: Option<codexone_responses::ReasoningContext>,
        deadline: Instant,
        affinity: Option<Affinity<'_>>,
    ) -> codexone_execution::Result<(Execution, HeaderMap)> {
        let request = ManagedAdmissionRequest {
            client: request.client,
            key,
            attempt: request.attempt,
            request_id: request.request_id,
            model: request.model,
            mode: request.mode,
            requirements: request.requirements,
            references: request.references,
            reasoning_effort: request.reasoning_effort,
            selected_reasoning_effort: request.selected_reasoning_effort,
            reasoning_context: reasoning_context.map(|facts| facts.efforts().collect()),
            service_tier: request.service_tier,
            policy_version: self.versions.0.clone(),
            pricing_version: self.versions.1.clone(),
            reserved_micros: self.reserved_micros,
        };
        match (&self.pool, affinity) {
            (Some(pool), affinity) => {
                pool.admit_with_affinity(
                    execution,
                    request,
                    deadline,
                    affinity,
                    self.catalog_revision,
                )
                .await
            }
            (None, _) => timeout_at(deadline, execution.admit_fixed(request))
                .await
                .map_err(|_| ExecutionError::DeadlineExceeded)?
                .map(|lease| (lease, HeaderMap::new())),
        }
    }
}

impl Pool {
    pub fn directory(&self) -> Option<&crate::model_directory::Directory> {
        self.directory.get()
    }

    pub async fn open_directory(
        &self,
        execution: &ExecutionService,
        config: &ResponsesConfiguration,
    ) -> governance::Result<()> {
        let directory = crate::model_directory::Directory::open(
            GovernanceWriter(execution.clone()),
            self.runtime.clone(),
            config,
            self.prefer_soonest_reset,
        )
        .await?;
        self.directory
            .set(directory)
            .map_err(|_| governance::Error::Unavailable)
    }

    pub fn base(&self) -> &str {
        &self.target.base
    }

    pub async fn ready(&self, execution: &ExecutionService) -> bool {
        execution
            .pool_readiness_credentials()
            .await
            .is_ok_and(|records| records.iter().any(|record| self.check_credential(record)))
    }

    fn check_credential(&self, record: &AccountCredentialRecord) -> bool {
        let Ok(context) = AccountCredentialContext::new(
            record.id(),
            record.namespace(),
            record.credential_version(),
        ) else {
            return false;
        };
        self.cipher
            .open(record.sealed_credential(), &context)
            .is_ok_and(|credential| {
                self.target
                    .provider
                    .verified_headers(record.namespace(), &credential)
                    .is_some()
                    || (credential.expires_at_unix_seconds() <= crate::unix_time()
                        && self
                            .target
                            .provider
                            .verifies_identity(record.namespace(), &credential))
            })
    }

    pub async fn admit_with_affinity(
        &self,
        execution: &ExecutionService,
        request: ManagedAdmissionRequest,
        deadline: Instant,
        affinity: Option<Affinity<'_>>,
        catalog_revision: Option<i64>,
    ) -> codexone_execution::Result<(Execution, HeaderMap)> {
        let key_id = request.key.id();
        let labels = affinity
            .as_ref()
            .map(|affinity| session_labels(affinity.headers))
            .unwrap_or_default();
        let required = affinity
            .as_ref()
            .and_then(|affinity| affinity.turn_state)
            .map(|token| self.turn_owner(key_id, token))
            .transpose()?;
        let has_required_owner = required.is_some();
        let operation = async {
            let preferred = if let Some(affinity) = &affinity
                && !affinity.hints.is_empty()
            {
                execution.pool_hint(&request.key, affinity.hints).await?
            } else {
                None
            };
            let policy = self
                .directory()
                .map(|directory| directory.routing(&directory.snapshot()))
                .unwrap_or_else(|| PoolRouting {
                    prefer_soonest_reset: self.prefer_soonest_reset,
                    ..Default::default()
                });
            let routing = PoolRouting {
                prefer_soonest_reset: policy.prefer_soonest_reset,
                priority: policy.priority,
                listings: policy.listings,
                catalog_revision,
                connection: affinity
                    .as_ref()
                    .and_then(|affinity| affinity.connection)
                    .cloned(),
                required,
                preferred: preferred
                    .or_else(|| self.sessions.preferred(key_id, &labels, Monotonic::now())),
            };
            let result = execution
                .admit_pool(request.clone(), || async {
                    self.prepare(execution, &request, &routing).await
                })
                .await
                .map_err(|error| match error {
                    ExecutionError::AccountUnavailable if has_required_owner => {
                        ExecutionError::ContinuationAccountUnavailable
                    }
                    other => other,
                })?;
            let owner = &result.0.admission().owner;
            self.sessions.observe(
                key_id,
                &labels,
                &AccountIdentity {
                    id: owner.identity.clone(),
                    namespace: owner.namespace.clone(),
                },
                Monotonic::now(),
            );
            Ok(result)
        };
        timeout_at(deadline, operation)
            .await
            .map_err(|_| ExecutionError::DeadlineExceeded)?
    }

    async fn prepare(
        &self,
        execution: &ExecutionService,
        request: &ManagedAdmissionRequest,
        routing: &PoolRouting,
    ) -> codexone_execution::Result<PreparedPool<HeaderMap>> {
        let records = execution.pool_credentials(request, routing).await?;
        let mut prepared = stream::iter(records)
            .map(|candidate| {
                self.prepare_candidate(candidate.record.identity(), candidate.continuation)
            })
            .buffer_unordered(4);
        let mut candidates = Vec::new();
        while let Some(candidate) = prepared.next().await {
            candidates.extend(candidate?);
        }
        Ok(PreparedPool {
            routing: routing.clone(),
            candidates,
        })
    }

    async fn prepare_candidate(
        &self,
        identity: AccountIdentity,
        continuation: bool,
    ) -> codexone_execution::Result<Option<(AccountDispatch, HeaderMap)>> {
        match self
            .runtime
            .prepare_dispatch(&identity.id, continuation)
            .await
        {
            Ok(credential) if identity.namespace == credential.account.namespace => Ok(Some((
                AccountDispatch::from_snapshot(
                    identity,
                    AccountDispatchSnapshot {
                        revision: credential.account.revision,
                        credential_version: credential.account.credential_version,
                        access_expires_at_unix_seconds: credential.expires_at_unix_seconds,
                        continuation,
                    },
                ),
                credential.headers,
            ))),
            Ok(_)
            | Err(
                governance::Error::UnknownAccount
                | governance::Error::AuthorizationUnavailable
                | governance::Error::AuthorizationRequired
                | governance::Error::AccountConflict
                | governance::Error::Conflict
                | governance::Error::IdentityMismatch,
            ) => Ok(None),
            Err(governance::Error::Capacity) => Err(ExecutionError::Capacity),
            Err(governance::Error::StoragePressure) => Err(ExecutionError::StoragePressure),
            Err(_) => Err(ExecutionError::StorageUnavailable),
        }
    }

    pub async fn select_control(
        &self,
        execution: &ExecutionService,
        key: &AuthenticatedKey,
        headers: &HeaderMap,
        route: crate::control::Route,
    ) -> codexone_execution::Result<(codexone_execution::ControlAccount, HeaderMap)> {
        let required = headers
            .get("x-codex-turn-state")
            .and_then(|value| value.to_str().ok())
            .map(|token| self.turn_owner(key.id(), token))
            .transpose()?;
        let preferred =
            self.sessions
                .preferred(key.id(), &session_labels(headers), Monotonic::now());
        let accounts = execution.control_accounts(required.clone()).await?;
        let mut prepared = stream::iter(accounts)
            .map(|identity| self.prepare_candidate(identity, false))
            .buffer_unordered(4);
        let mut candidates = Vec::new();
        let mut headers = Vec::new();
        while let Some(candidate) = prepared.next().await {
            if let Some((dispatch, work_headers)) = candidate? {
                candidates.push(dispatch);
                headers.push(work_headers);
            }
        }
        let health = self.control_health.clone();
        let (index, account) = execution
            .select_control(
                key.clone(),
                candidates,
                preferred,
                required.is_some(),
                move |identity| health.remaining(route, identity),
            )
            .await
            .map_err(|error| match error {
                ExecutionError::AccountUnavailable if required.is_some() => {
                    ExecutionError::ContinuationAccountUnavailable
                }
                other => other,
            })?;
        Ok((account, headers.swap_remove(index)))
    }

    pub fn observe_turn_state(&self, key: &str, owner: &AccountIdentity, response: &HeaderMap) {
        let filtered = headers::provider(response, false);
        if let Some(token) = filtered
            .get("x-codex-turn-state")
            .and_then(|value| value.to_str().ok())
        {
            self.observe_turn_token(key, owner, token);
        }
    }

    pub fn observe_turn_token(&self, key: &str, owner: &AccountIdentity, token: &str) {
        self.turn_states
            .observe(key, token, owner, Monotonic::now());
    }

    fn turn_owner(&self, key: &str, token: &str) -> codexone_execution::Result<AccountIdentity> {
        self.turn_states
            .owner(key, token, Monotonic::now())
            .map_err(|problem| match problem {
                TurnStateProblem::Invalid => ExecutionError::InvalidCommand,
                other => ExecutionError::ContinuationState(other),
            })
    }
}

fn session_labels(headers: &HeaderMap) -> Vec<(SessionLabel, &str)> {
    use SessionLabel::*;
    [
        ThreadId,
        SessionId,
        SessionIdUnderscore,
        XSessionId,
        ConversationIdUnderscore,
        XConversationId,
    ]
    .into_iter()
    .filter_map(|label| {
        headers
            .get(label.name())?
            .to_str()
            .ok()
            .map(|value| (label, value))
    })
    .collect()
}
