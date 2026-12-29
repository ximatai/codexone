use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use bytes::Bytes;
use codexone_admin::AdminRouter;
use codexone_config::{
    ImageConfiguration, Model, ModelReasoningSettings, ResponsesConfiguration, UpstreamTransport,
    valid_models,
};
use codexone_governance::{self as governance, Error, KeyOptions, Result, Work, Writer};
use codexone_identity_runtime::IdentityRuntime;
use codexone_wire::JsonValue;
use http::{Method, Request, Response, StatusCode, header};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::managed::GovernanceWriter;

mod maintenance;
mod routing;
use routing::{Routing, Strategy};

const DIRECTORY_BYTES: usize = 4 * 1024 * 1024;
const DISCOVERY_TTL: i64 = 900;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub revision: i64,
    pub active: Vec<Model>,
    retired: Vec<Model>,
    #[serde(default)]
    account_for_model: HashMap<String, AccountScope>,
    #[serde(default)]
    routing: Routing,
    #[serde(default)]
    auto_discovery: bool,
    #[serde(default)]
    pub image_generation: Option<ImageConfiguration>,
    #[serde(default = "default_image_concurrency")]
    pub image_concurrency: u8,
    #[serde(default)]
    image_state_initialized: bool,
}

fn default_image_concurrency() -> u8 {
    2
}

// Preserve the legacy string representation for a single pinned account.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
enum AccountScope {
    Fixed(String),
    Group(Vec<String>),
}

impl AccountScope {
    fn ids(&self) -> &[String] {
        match self {
            Self::Fixed(id) => std::slice::from_ref(id),
            Self::Group(ids) => ids,
        }
    }

    fn valid(&self) -> bool {
        let ids = self.ids();
        (1..=64).contains(&ids.len())
            && ids.iter().all(|id| valid_id(id) && id.len() <= 64)
            && ids.iter().collect::<HashSet<_>>().len() == ids.len()
    }

    fn stored(&self) -> Result<String> {
        match self {
            Self::Fixed(id) => Ok(id.clone()),
            Self::Group(ids) => serde_json::to_string(ids).map_err(|_| Error::Unavailable),
        }
    }
}

impl Snapshot {
    pub fn is_retired(&self, id: &str) -> bool {
        self.retired.iter().any(|m| m.id == id)
    }

    pub fn route_accounts(&self, model: &str) -> &[String] {
        self.account_for_model
            .get(model)
            .map_or(&[], AccountScope::ids)
    }

    fn set_scope(&mut self, model: &str, value: &Value) -> Result<()> {
        let mut ids: Vec<String> =
            serde_json::from_value(value.clone()).map_err(|_| Error::InvalidCommand)?;
        let scope = match ids.len() {
            0 => {
                self.account_for_model.remove(model);
                return Ok(());
            }
            1 => AccountScope::Fixed(ids.remove(0)),
            _ => AccountScope::Group(ids),
        };
        if !scope.valid() {
            return Err(Error::InvalidCommand);
        }
        self.account_for_model.insert(model.into(), scope);
        Ok(())
    }

    fn set_scopes(&mut self, body: &Map<String, Value>) -> Result<HashSet<String>> {
        let changes = body
            .get("changes")
            .and_then(Value::as_array)
            .filter(|changes| (1..=32).contains(&changes.len()))
            .ok_or(Error::InvalidCommand)?;
        if !fields_only(body, &["revision", "changes"]) {
            return Err(Error::InvalidCommand);
        }
        let mut models = HashSet::new();
        let mut accounts = HashSet::new();
        for change in changes {
            let fields = change.as_object().ok_or(Error::InvalidCommand)?;
            let model = fields
                .get("model")
                .and_then(Value::as_str)
                .ok_or(Error::InvalidCommand)?;
            if !fields_only(fields, &["model", "routeAccounts"])
                || !models.insert(model)
                || !self.active.iter().any(|entry| entry.id == model)
            {
                return Err(Error::InvalidCommand);
            }
            let scope = fields.get("routeAccounts").ok_or(Error::InvalidCommand)?;
            self.set_scope(model, scope)?;
            accounts.extend(self.route_accounts(model).iter().cloned());
        }
        Ok(accounts)
    }

    fn describe_scope(&self, model: &str, row: &mut Value) {
        let ids = self.route_accounts(model);
        row["account"] = json!(if ids.len() == 1 { ids.first() } else { None });
        row["routeAccounts"] = json!(ids);
    }

    fn validate(&self) -> Result<()> {
        if !self.account_for_model.values().all(AccountScope::valid)
            || !self.routing.valid()
            || !valid_models(&self.active)
            || (!self.retired.is_empty() && !valid_models(&self.retired))
            || !(1..=8).contains(&self.image_concurrency)
            || self
                .image_generation
                .as_ref()
                .is_some_and(|images| !images.is_valid(&self.active))
        {
            return Err(Error::InvalidCommand);
        }
        if self.active.len() + self.retired.len() > 32 {
            return Err(Error::Capacity);
        }
        Ok(())
    }
}

struct Discovery {
    account: String,
    account_revision: i64,
    revision: String,
    fetched_at: i64,
    entries: Vec<Value>,
}

impl Discovery {
    fn fresh(&self, now: i64) -> bool {
        (0..DISCOVERY_TTL).contains(&(now - self.fetched_at))
    }

    fn replacement_listed(&self, latest: Option<&ObservedModels>, id: &str) -> bool {
        self.entry(id).is_some()
            && latest.is_none_or(|entry| {
                entry.revision == self.account_revision
                    && (entry.observed_at < self.fetched_at
                        || entry.models.iter().any(|model| model == id))
            })
    }

    fn entry(&self, id: &str) -> Option<&Value> {
        self.entries
            .iter()
            .find(|entry| entry["slug"].as_str() == Some(id))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ObservedModels {
    revision: i64,
    observed_at: i64,
    models: Vec<String>,
}

struct State {
    snapshot: Arc<Snapshot>,
    discovery: Option<Discovery>,
    history: Option<maintenance::Saved>,
    observations_degraded: bool,
    listings: Arc<codexone_execution::ModelListings>,
    capabilities: HashMap<String, ObservedModels>,
}

pub struct Directory {
    writer: GovernanceWriter,
    runtime: IdentityRuntime<GovernanceWriter>,
    state: Arc<Mutex<State>>,
    config: ResponsesConfiguration,
    diagnosing: Semaphore,
    refreshing: Semaphore,
    inherited: Strategy,
}

impl Directory {
    pub async fn open(
        writer: GovernanceWriter,
        runtime: IdentityRuntime<GovernanceWriter>,
        config: &ResponsesConfiguration,
        prefer_reset: bool,
    ) -> Result<Self> {
        let stored = writer.run(Work::Read, |db, _, _| {
            let row = db.connection().query_row(
                "SELECT revision, CASE WHEN length(CAST(document AS BLOB))<=?1 THEN document END
                 FROM model_directory WHERE singleton=1",
                [DIRECTORY_BYTES as i64], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
            ).optional()?;
            row.map(|(revision, raw)| {
                let raw = raw.ok_or(Error::Unavailable)?;
                let snapshot: Snapshot = serde_json::from_str(&raw).map_err(|_| Error::Unavailable)?;
                if revision < 1 || snapshot.revision != revision {
                    return Err(Error::Unavailable);
                }
                Ok(snapshot)
            }).transpose()
        }).await?;
        let snapshot = stored.unwrap_or_else(|| Snapshot {
            revision: 0,
            active: config.models.clone(),
            retired: Vec::new(),
            account_for_model: HashMap::new(),
            routing: Routing::default(),
            auto_discovery: false,
            image_generation: None,
            image_concurrency: default_image_concurrency(),
            image_state_initialized: false,
        });
        let mut snapshot = snapshot;
        if !snapshot.image_state_initialized {
            snapshot.image_generation = config.image_generation.clone();
            snapshot.image_concurrency = config.image_concurrency;
            snapshot.image_state_initialized = true;
        }
        snapshot.validate().map_err(|_| Error::Unavailable)?;
        let (history, capabilities) = writer
            .run(Work::Read, |db, _, _| {
                Ok(maintenance::load(db.connection()))
            })
            .await
            .unwrap_or_default();
        let observations_degraded = capabilities.is_none();
        let capabilities = capabilities.unwrap_or_default();
        Ok(Self {
            writer,
            runtime,
            state: Arc::new(Mutex::new(State {
                snapshot: Arc::new(snapshot),
                discovery: None,
                history,
                observations_degraded,
                listings: maintenance::index(&capabilities),
                capabilities,
            })),
            config: config.clone(),
            diagnosing: Semaphore::new(1),
            refreshing: Semaphore::new(1),
            inherited: if prefer_reset {
                Strategy::SoonestReset
            } else {
                Strategy::Balanced
            },
        })
    }

    pub fn snapshot(&self) -> Arc<Snapshot> {
        self.state.lock().unwrap().snapshot.clone()
    }

    pub fn options(&self) -> KeyOptions {
        let snapshot = self.snapshot();
        KeyOptions::for_models(
            &snapshot.active,
            self.image_models(),
            Some(snapshot.revision),
            self.config.upstream_transport,
        )
    }

    pub fn health_models(&self) -> Vec<String> {
        let mut models = self.image_models();
        models.extend(self.snapshot().active.iter().map(|model| model.id.clone()));
        models
    }

    fn image_models(&self) -> Vec<String> {
        self.snapshot()
            .image_generation
            .iter()
            .flat_map(|images| &images.models)
            .map(|model| model.id.clone())
            .collect()
    }

    pub async fn route(
        &self,
        admin: &AdminRouter,
        request: &Request<Bytes>,
    ) -> Option<Response<Bytes>> {
        let route = Endpoint::recognize(request)?;
        let authorization = match admin.authorize(request.method(), request.headers()) {
            Ok(authorization) => authorization,
            Err(response) => return Some(*response),
        };
        let result = async {
            if request.uri().query().is_some() {
                return Err(Error::InvalidCommand);
            }
            match route {
                Endpoint::Read => {},
                Endpoint::History=>{
                    let (revision,history)={
                        let state=self.state.lock().unwrap();
                        (state.snapshot.revision,state.history.clone().ok_or(Error::Unavailable)?)
                    };
                    return Ok(json!({"revision":revision,"history":maintenance::history(&history)}));
                }
                Endpoint::Refresh(id) => self.refresh(id,true).await?,
                _ => {
                    let content_type = crate::headers::values(request.headers(), "content-type");
                    if !matches!(content_type.as_slice(), [value] if value.to_ascii_lowercase().starts_with("application/json"))
                        || request.headers().contains_key(header::CONTENT_ENCODING) {
                        return Err(Error::InvalidCommand);
                    }
                    let body = if matches!(route, Endpoint::Scopes) {
                        JsonValue::decode_unique(request.body())
                    } else {
                        JsonValue::decode(request.body())
                    }.map_err(|_| Error::InvalidCommand)?;
                    let body = serde_json::from_slice::<Value>(&body.encode(false)).map_err(|_| Error::InvalidCommand)?;
                    let fields = body.as_object().ok_or(Error::InvalidCommand)?;
                    if matches!(route,Endpoint::Preview){return self.preview(fields).await;}
                    if matches!(route, Endpoint::Images) {
                        self.change_images(fields).await?;
                        return Ok(self.document());
                    }
                    if matches!(route, Endpoint::Compatibility) {
                        return self.compatibility(fields).await;
                    }
                    self.change(route, fields).await?
                }
            }
            Ok(self.document())
        }.await;
        let mut response = match result {
            Ok(document) => governance::admin_response(StatusCode::OK, &document),
            Err(Error::AuthorizationUnavailable) => governance::admin_failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "observation_unavailable",
            ),
            Err(error) => governance::admin_error(error),
        };
        authorization.apply(&mut response);
        Some(response)
    }

    async fn compatibility(&self, fields: &Map<String, Value>) -> Result<Value> {
        use codexone_execution::ExecutionError;

        if !fields_only(fields, &["key", "revision"]) {
            return Err(Error::InvalidCommand);
        }
        let id = fields
            .get("key")
            .and_then(Value::as_str)
            .filter(|id| id.len() <= 64 && valid_id(id))
            .ok_or(Error::InvalidCommand)?;
        let revision = fields
            .get("revision")
            .and_then(Value::as_i64)
            .ok_or(Error::InvalidCommand)?;
        let _permit = self.diagnosing.try_acquire().map_err(|_| Error::Capacity)?;
        let key = match self.writer.0.key_for_catalog(id.into()).await {
            Ok(key) => key,
            Err(ExecutionError::Unauthorized | ExecutionError::KeyExpired) => {
                return Ok(json!({"status": "key_unavailable"}));
            }
            Err(ExecutionError::Capacity) => return Err(Error::Capacity),
            Err(_) => return Err(Error::Unavailable),
        };
        let snapshot = self.snapshot();
        if snapshot.revision != revision {
            return Err(Error::Conflict);
        }
        let mut report = crate::catalog::compatibility(&self.config, &snapshot.active, &key)
            .map_err(|_| Error::Unavailable)?;
        report["status"] = json!("measured");
        report["revision"] = json!(snapshot.revision);
        let version = self.config.client_fingerprint.version.as_deref();
        report["discoveryVersion"] = json!(version.unwrap_or(crate::headers::CODEX_VERSION));
        report["discoveryVersionSource"] = json!(if version.is_some() {
            "configuration"
        } else {
            "built_in"
        });
        let synthetic_headers = crate::headers::client(
            &http::HeaderMap::new(),
            &JsonValue::Null,
            &self.config.client_fingerprint,
            &snapshot.active,
            None,
        )
        .map_err(|_| Error::Unavailable)?;
        let data_version = synthetic_headers
            .get("version")
            .and_then(|value| value.to_str().ok());
        report["dataFallbackVersion"] = json!(data_version);
        report["dataFallbackVersionSource"] = json!(if version.is_some() {
            "configuration"
        } else if data_version == Some(crate::headers::CODEX_VERSION) {
            "built_in"
        } else {
            "snapshot"
        });
        report["protocol"] = json!({
            "clientVersion": crate::headers::CODEX_VERSION,
            "upstreamTransport": match self.config.upstream_transport {
                UpstreamTransport::Http => "http",
                UpstreamTransport::WebSocket => "websocket",
            },
            "responses": {
                "http": true,
                "sse": true,
                "websocket": self.config.upstream_transport == UpstreamTransport::WebSocket,
            },
            "continuation": {
                "previousResponseId": true,
                "incrementalTools": true,
                "stickyTurnState": true,
            },
            "compaction": {
                "streamingV2": true,
                "compactEndpoint": true,
                "websocketPrewarm": self.config.upstream_transport == UpstreamTransport::WebSocket,
            },
            "usage": {"usageMe": true},
            "headerPolicy": "bounded",
        });
        Ok(report)
    }

    async fn refresh(&self, id: &str, manual: bool) -> Result<()> {
        let _permit = self.refreshing.try_acquire().map_err(|_| Error::Conflict)?;
        let fingerprint = &self.config.client_fingerprint;
        let version = fingerprint
            .version
            .as_deref()
            .unwrap_or(crate::headers::CODEX_VERSION);
        let agent = format!(
            "codex_cli_rs/{version} ({}; {}) {}",
            fingerprint.os.as_deref().unwrap_or("Mac OS 26.5.0"),
            fingerprint.arch.as_deref().unwrap_or("arm64"),
            fingerprint
                .terminal
                .as_deref()
                .unwrap_or("iTerm.app/3.6.10"),
        );
        let (account_revision, payload) =
            self.runtime.model_candidates(id, version, &agent).await?;
        let entries = payload
            .get("models")
            .and_then(Value::as_array)
            .filter(|entries| entries.len() <= 128)
            .ok_or(Error::AuthorizationUnavailable)?;
        let mut seen = HashSet::new();
        if entries.iter().any(|entry| {
            !entry["slug"]
                .as_str()
                .is_some_and(|slug| valid_id(slug) && seen.insert(slug))
        }) {
            return Err(Error::AuthorizationUnavailable);
        }
        let entries: Vec<_> = entries
            .iter()
            .filter(|entry| {
                entry
                    .get("visibility")
                    .is_none_or(|visibility| visibility == "list")
            })
            .cloned()
            .collect();
        let fetched_at = crate::unix_time();
        let id = id.to_owned();
        let state = self.state.clone();
        let models: Vec<_> = entries
            .iter()
            .filter_map(|v| v["slug"].as_str().map(str::to_owned))
            .collect();
        self.writer
            .run(Work::Optional, move |db, _, _| {
                let tx = db.begin_immediate()?;
                if state.lock().unwrap().observations_degraded {
                    let current: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM accounts
                        WHERE id=?1 AND revision=?2 AND mode='enabled' AND authorization='ready')",
                        params![id, account_revision],
                        |r| r.get(0),
                    )?;
                    if !current {
                        return Err(Error::Conflict);
                    }
                } else {
                    maintenance::save_listing(&tx, &id, account_revision, fetched_at, &models)?;
                }
                let mut state = state.lock().unwrap();
                if !manual && !state.snapshot.auto_discovery {
                    return Err(Error::Conflict);
                }
                tx.commit()?;
                state.capabilities.retain(|_, entry| {
                    (0..DISCOVERY_TTL).contains(&(fetched_at - entry.observed_at))
                });
                if state.capabilities.len() >= 64
                    && !state.capabilities.contains_key(&id)
                    && let Some(oldest) = state
                        .capabilities
                        .iter()
                        .min_by_key(|(_, entry)| entry.observed_at)
                        .map(|(id, _)| id.clone())
                {
                    state.capabilities.remove(&oldest);
                }
                state.capabilities.insert(
                    id.clone(),
                    ObservedModels {
                        revision: account_revision,
                        observed_at: fetched_at,
                        models,
                    },
                );
                state.listings = maintenance::index(&state.capabilities);
                if manual {
                    state.discovery = Some(Discovery {
                        account: id,
                        account_revision,
                        revision: Uuid::new_v4().to_string().to_ascii_uppercase(),
                        fetched_at,
                        entries,
                    });
                }
                Ok(())
            })
            .await
    }

    fn document(&self) -> Value {
        let state = self.state.lock().unwrap();
        let snapshot = &state.snapshot;
        let discovery = state
            .discovery
            .as_ref()
            .filter(|d| d.fresh(crate::unix_time()));
        let active: Vec<_> = snapshot
            .active
            .iter()
            .map(|model| {
                let mut row = metadata(model, "enabled", None, false);
                snapshot.describe_scope(&model.id, &mut row);
                row["inputMicrosPerMillion"] = json!(model.input_micros_per_million);
                row["outputMicrosPerMillion"] = json!(model.output_micros_per_million);
                if let Some(update) = refreshed_profile(model, discovery, crate::unix_time()) {
                    row["profileUpdate"] = metadata(
                        &update,
                        "enabled",
                        Some(model.vision_input == Some(true)),
                        reasoning_reset(&update),
                    );
                }
                row
            })
            .collect();
        let retired: Vec<_> = snapshot
            .retired
            .iter()
            .map(|model| {
                let mut row = metadata(model, "retired", None, false);
                row["inputMicrosPerMillion"] = json!(model.input_micros_per_million);
                row["outputMicrosPerMillion"] = json!(model.output_micros_per_million);
                snapshot.describe_scope(&model.id, &mut row);
                if let Some(mut updated) = refreshed_profile(model, discovery, crate::unix_time()) {
                    let reset = reasoning_reset(&updated);
                    if reset {
                        updated.reasoning_settings = None;
                    }
                    row["profileUpdate"] = metadata(
                        &updated,
                        "retired",
                        Some(model.vision_input == Some(true)),
                        reset,
                    );
                }
                row
            })
            .collect();
        let known: HashSet<_> = snapshot
            .active
            .iter()
            .chain(&snapshot.retired)
            .map(|model| model.id.as_str())
            .collect();
        let candidates: Vec<_> = discovery
            .into_iter()
            .flat_map(|discovery| &discovery.entries)
            .filter_map(|entry| {
                let id = entry["slug"].as_str()?;
                if known.contains(id) {
                    return None;
                }
                let model = from_candidate(id, entry, 0, 0);
                let state = if model.has_usable_instructions()
                    && valid_models(std::slice::from_ref(&model))
                {
                    "candidate"
                } else {
                    "incomplete"
                };
                Some(metadata(&model, state, None, false))
            })
            .collect();
        let now = crate::unix_time();
        let observations: HashMap<_, _> = state
            .capabilities
            .iter()
            .filter(|(_, entry)| (0..DISCOVERY_TTL).contains(&(now - entry.observed_at)))
            .collect();
        let image_models: Vec<_> = snapshot
            .image_generation
            .iter()
            .flat_map(|images| &images.models)
            .map(|model| model.id.clone())
            .collect();
        json!({
            "autoDiscovery":snapshot.auto_discovery,
            "historyCount":state.history.as_ref().map(Vec::len),
            "observationsDegraded":state.observations_degraded,
            "routing":{"strategy":snapshot.routing.strategy,"priority":snapshot.routing.priority,
                "inherited":self.inherited,"effective":snapshot.routing.effective(self.inherited)},
            "observations":observations,"observationTtlSeconds":DISCOVERY_TTL,
            "revision": snapshot.revision, "active": active, "retired": retired, "candidates": candidates,
            "imageModels": image_models,
            "imageGeneration": snapshot.image_generation,
            "imageConcurrency": snapshot.image_concurrency,
            "account": discovery.map(|entry| &entry.account),
            "candidateAccountRevision":discovery.map(|d|d.account_revision),
            "candidateModels":discovery.map(|d|d.entries.iter().filter_map(|e|e["slug"].as_str()).collect::<Vec<_>>()),
            "candidateRevision": discovery.map(|entry| &entry.revision), "fetchedAt": discovery.map(|entry| entry.fetched_at),
        })
    }

    async fn change(&self, route: Endpoint<'_>, body: &Map<String, Value>) -> Result<()> {
        let expected = body
            .get("revision")
            .and_then(Value::as_i64)
            .filter(|revision| (0..i64::MAX).contains(revision))
            .ok_or(Error::InvalidCommand)?;
        let id = if matches!(
            route,
            Endpoint::Routing | Endpoint::Batch | Endpoint::Discovery | Endpoint::Scopes
        ) {
            ""
        } else {
            body.get("model")
                .and_then(Value::as_str)
                .filter(|id| (1..=128).contains(&id.len()))
                .ok_or(Error::InvalidCommand)?
        };
        let (next, expected_account, previous, check_accounts) = {
            let state = self.state.lock().unwrap();
            if state.snapshot.revision != expected {
                return Err(Error::Conflict);
            }
            let mut next = (*state.snapshot).clone();
            next.revision += 1;
            let index = next.active.iter().position(|model| model.id == id);
            let now = crate::unix_time();
            let discovery = state.discovery.as_ref();
            let mut account = None;
            let mut check_accounts = HashSet::new();
            match route {
                Endpoint::Discovery if fields_only(body, &["revision", "enabled"]) => {
                    next.auto_discovery = body
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .ok_or(Error::InvalidCommand)?;
                }
                Endpoint::Discovery => return Err(Error::InvalidCommand),
                Endpoint::Restore => maintenance::restore(&mut next, &state, id, body)?,
                Endpoint::Batch => {
                    account = Some(maintenance::batch(&mut next, body, discovery, now)?)
                }
                Endpoint::Routing => {
                    next.routing = Routing::parse(body)?;
                }
                Endpoint::Scopes => check_accounts = next.set_scopes(body)?,
                Endpoint::Scope => {
                    if !fields_only(body, &["revision", "model", "routeAccounts"])
                        || !body.contains_key("routeAccounts")
                        || (index.is_none() && !next.retired.iter().any(|m| m.id == id))
                    {
                        return Err(Error::InvalidCommand);
                    }
                }
                Endpoint::Change => {
                    account = change_enabled(&mut next, index, id, body, discovery, now)?
                }
                Endpoint::Rates => {
                    if !fields_only(
                        body,
                        &[
                            "revision",
                            "model",
                            "inputMicrosPerMillion",
                            "outputMicrosPerMillion",
                        ],
                    ) {
                        return Err(Error::InvalidCommand);
                    }
                    let model = &mut next.active[index.ok_or(Error::InvalidCommand)?];
                    let (input, output) = rates(body)?;
                    model.input_micros_per_million = input;
                    model.output_micros_per_million = output;
                }
                Endpoint::Reasoning => {
                    if !fields_only(
                        body,
                        &[
                            "revision",
                            "model",
                            "allowedReasoningEfforts",
                            "defaultReasoningEffort",
                        ],
                    ) {
                        return Err(Error::InvalidCommand);
                    }
                    let model = &mut next.active[index.ok_or(Error::InvalidCommand)?];
                    model.reasoning_settings = settings(body, model)?;
                }
                Endpoint::Profile => {
                    if body
                        .get("candidateRevision")
                        .and_then(Value::as_str)
                        .is_none()
                        || !fields_only(
                            body,
                            &[
                                "revision",
                                "model",
                                "candidateRevision",
                                "resetReasoningSettings",
                            ],
                        )
                    {
                        return Err(Error::InvalidCommand);
                    }
                    let reset = reset_requested(body)?;
                    let index = index.ok_or(Error::Conflict)?;
                    let discovery = matching_discovery(discovery, body, now)?;
                    let mut refreshed =
                        refreshed_profile(&next.active[index], Some(discovery), now)
                            .ok_or(Error::Conflict)?;
                    if reset != reasoning_reset(&refreshed) {
                        return Err(Error::Conflict);
                    }
                    if reset {
                        refreshed.reasoning_settings = None;
                    }
                    next.active[index] = refreshed;
                    account = Some((discovery.account.clone(), discovery.account_revision));
                }
                _ => unreachable!("write route"),
            }
            if let Some(scope) = body.get("routeAccounts") {
                next.set_scope(id, scope)?;
            }
            if !next.image_state_initialized {
                next.image_generation = self.config.image_generation.clone();
                next.image_concurrency = self.config.image_concurrency;
                next.image_state_initialized = true;
            }
            if body.contains_key("routeAccounts") || matches!(route, Endpoint::Restore) {
                check_accounts.extend(next.route_accounts(id).iter().cloned());
            }
            next.validate()?;
            (next, account, state.snapshot.clone(), check_accounts)
        };
        let images = self.image_models();
        let replacements =
            if matches!(route, Endpoint::Batch) && body.contains_key("replaceAccount") {
                body["models"]
                    .as_array()
                    .ok_or(Error::InvalidCommand)?
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
        let routing_change = matches!(route, Endpoint::Routing);
        let batch_scopes = matches!(route, Endpoint::Scopes);
        let candidate = body
            .get("candidateRevision")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let record_history = !matches!(route, Endpoint::Routing | Endpoint::Discovery)
            && self.state.lock().unwrap().history.is_some();
        let state = self.state.clone();
        self.writer.run(Work::Optional, move |db, _, _| {
            let serialized = serde_json::to_string(&next).map_err(|_| Error::Unavailable)?;
            if serialized.len() > DIRECTORY_BYTES { return Err(Error::Capacity); }
            let tx = db.begin_immediate()?;
            let actual: i64 = tx.query_row(
                "SELECT coalesce((SELECT revision FROM model_directory WHERE singleton=1),0)", [], |row| row.get(0),
            )?;
            if expected != actual { return Err(Error::Conflict); }
            if let Some((id, revision)) = expected_account {
                let current: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND revision=?2 AND mode='enabled' AND authorization='ready')",
                    params![id, revision], |row| row.get(0),
                )?;
                if !current { return Err(Error::Conflict); }
                maintenance::check_target(&tx, &id, &replacements)?;
            }
            let priority=next.routing.priority.iter().filter(|_|routing_change);
            for id in check_accounts.iter().chain(priority) {
                let exists:bool=tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1)",[id],|row|row.get(0))?;
                if !exists {
                    if batch_scopes {
                        return Err(Error::InvalidCommand);
                    }
                    return Err(Error::UnknownAccount);
                }
            }
            let saved = crate::unix_time();
            if record_history {
                maintenance::save(&tx, &previous, saved)?;
            }
            store(&tx, &next, &serialized, &images)?;
            // The publication belongs to the accepted writer command. A cancelled admin
            // response cannot leave the running directory behind durable state.
            let mut current = state.lock().unwrap();
            if let Some(candidate)=candidate && !current.discovery.as_ref().is_some_and(|d|
                d.revision==candidate && d.fresh(crate::unix_time()) &&
                replacements.iter().all(|model| d.replacement_listed(current.capabilities.get(&d.account),model))) {
                return Err(Error::Conflict);
            }
            tx.commit()?;
            if record_history && let Some(history)=&mut current.history{
                history.insert(0, (saved, previous));
                history.truncate(5);
            }
            current.snapshot = Arc::new(next);
            Ok(())
        }).await
    }

    async fn change_images(&self, body: &Map<String, Value>) -> Result<()> {
        if !fields_only(
            body,
            &[
                "revision",
                "enabled",
                "defaultModel",
                "models",
                "imageConcurrency",
            ],
        ) {
            return Err(Error::InvalidCommand);
        }
        let expected = body
            .get("revision")
            .and_then(Value::as_i64)
            .filter(|revision| (0..i64::MAX).contains(revision))
            .ok_or(Error::InvalidCommand)?;
        let enabled = body
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or(Error::InvalidCommand)?;
        let concurrency = body
            .get("imageConcurrency")
            .and_then(Value::as_i64)
            .and_then(|value| u8::try_from(value).ok())
            .filter(|value| (1..=8).contains(value))
            .ok_or(Error::InvalidCommand)?;
        let image_generation = if enabled {
            let default_model = body
                .get("defaultModel")
                .and_then(Value::as_str)
                .ok_or(Error::InvalidCommand)?;
            let models = body.get("models").ok_or(Error::InvalidCommand)?;
            Some(
                serde_json::from_value(json!({"defaultModel": default_model, "models": models}))
                    .map_err(|_| Error::InvalidCommand)?,
            )
        } else {
            None
        };
        let (next, previous) = {
            let state = self.state.lock().unwrap();
            if state.snapshot.revision != expected {
                return Err(Error::Conflict);
            }
            let mut next = (*state.snapshot).clone();
            next.revision += 1;
            next.image_generation = image_generation;
            next.image_concurrency = concurrency;
            next.image_state_initialized = true;
            next.validate()?;
            (next, state.snapshot.clone())
        };
        let state = self.state.clone();
        self.writer
            .run(Work::Optional, move |db, _, _| {
                let serialized = serde_json::to_string(&next).map_err(|_| Error::Unavailable)?;
                if serialized.len() > DIRECTORY_BYTES {
                    return Err(Error::Capacity);
                }
                let tx = db.begin_immediate()?;
                let actual: i64 = tx.query_row(
                    "SELECT coalesce((SELECT revision FROM model_directory WHERE singleton=1),0)",
                    [],
                    |row| row.get(0),
                )?;
                if actual != expected {
                    return Err(Error::Conflict);
                }
                let saved = crate::unix_time();
                if state.lock().unwrap().history.is_some() {
                    maintenance::save(&tx, &previous, saved)?;
                }
                let images: Vec<String> = next
                    .image_generation
                    .as_ref()
                    .map(|images| images.models.iter().map(|model| model.id.clone()).collect())
                    .unwrap_or_default();
                store(&tx, &next, &serialized, &images)?;
                tx.commit()?;
                let mut current = state.lock().unwrap();
                if let Some(history) = &mut current.history {
                    history.insert(0, (saved, previous));
                    history.truncate(5);
                }
                current.snapshot = Arc::new(next);
                Ok(())
            })
            .await
    }
}

#[derive(Clone, Copy)]
enum Endpoint<'a> {
    Read,
    History,
    Restore,
    Batch,
    Discovery,
    Routing,
    Scope,
    Scopes,
    Preview,
    Compatibility,
    Change,
    Rates,
    Reasoning,
    Profile,
    Images,
    Refresh(&'a str),
}

impl<'a> Endpoint<'a> {
    fn recognize(request: &'a Request<Bytes>) -> Option<Self> {
        Some(match (request.method(), request.uri().path()) {
            (&Method::GET, "/api/models") => Self::Read,
            (&Method::GET, "/api/models/history") => Self::History,
            (&Method::PUT, "/api/models") => Self::Change,
            (&Method::PUT, "/api/models/restore") => Self::Restore,
            (&Method::PUT, "/api/models/batch") => Self::Batch,
            (&Method::PUT, "/api/models/discovery") => Self::Discovery,
            (&Method::PUT, "/api/models/scope") => Self::Scope,
            (&Method::PUT, "/api/models/scopes") => Self::Scopes,
            (&Method::PUT, "/api/models/routing") => Self::Routing,
            (&Method::POST, "/api/models/preview") => Self::Preview,
            (&Method::POST, "/api/models/compatibility") => Self::Compatibility,
            (&Method::PUT, "/api/models/rates") => Self::Rates,
            (&Method::PUT, "/api/models/reasoning") => Self::Reasoning,
            (&Method::PUT, "/api/models/profile") => Self::Profile,
            (&Method::PUT, "/api/models/images") => Self::Images,
            (&Method::POST, path) => {
                let account = path
                    .strip_prefix("/api/accounts/")?
                    .strip_suffix("/model-candidates")?;
                if account.is_empty() || account.contains('/') {
                    return None;
                }
                Self::Refresh(account)
            }
            _ => return None,
        })
    }
}

fn store(tx: &Transaction<'_>, next: &Snapshot, document: &str, images: &[String]) -> Result<()> {
    tx.execute(
        "INSERT INTO model_directory(singleton,revision,document) VALUES(1,?,?)
         ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,document=excluded.document",
        params![next.revision, document],
    )?;
    let ids: HashSet<_> = next
        .active
        .iter()
        .map(|model| &model.id)
        .chain(images)
        .collect();
    let existing = tx
        .prepare("SELECT model FROM health_models")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in existing {
        if !ids.contains(&id) {
            tx.execute("DELETE FROM health_models WHERE model=?1", [&id])?;
        }
    }
    for id in ids {
        tx.execute("INSERT OR IGNORE INTO health_models VALUES(?1)", [id])?;
    }
    tx.execute("DELETE FROM model_directory_routes", [])?;
    for model in &next.active {
        let efforts = model
            .reasoning_settings
            .as_ref()
            .and_then(|settings| settings.allowed.as_ref());
        let efforts = efforts
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| Error::Unavailable)?;
        tx.execute(
            "INSERT INTO model_directory_routes(model,account,reasoning_efforts) VALUES(?,?,?)",
            params![
                model.id,
                next.account_for_model
                    .get(&model.id)
                    .map(AccountScope::stored)
                    .transpose()?,
                efforts
            ],
        )?;
    }
    Ok(())
}

fn change_enabled(
    next: &mut Snapshot,
    active: Option<usize>,
    id: &str,
    body: &Map<String, Value>,
    discovery: Option<&Discovery>,
    now: i64,
) -> Result<Option<(String, i64)>> {
    const BASE: &[&str] = &["model", "revision", "enabled"];
    const CANDIDATE: &[&str] = &[
        "model",
        "revision",
        "enabled",
        "candidateRevision",
        "routeAccounts",
        "inputMicrosPerMillion",
        "outputMicrosPerMillion",
        "allowedReasoningEfforts",
        "defaultReasoningEffort",
    ];
    const RETIRED: &[&str] = &[
        "model",
        "revision",
        "enabled",
        "candidateRevision",
        "routeAccounts",
        "resetReasoningSettings",
        "allowedReasoningEfforts",
        "defaultReasoningEffort",
    ];
    if !valid_id(id) {
        return Err(Error::InvalidCommand);
    }
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or(Error::InvalidCommand)?;
    if !enabled {
        if !fields_only(body, BASE) {
            return Err(Error::InvalidCommand);
        }
        next.retired
            .push(next.active.remove(active.ok_or(Error::InvalidCommand)?));
        return Ok(None);
    }
    let retired = next.retired.iter().position(|model| model.id == id);

    if body
        .get("candidateRevision")
        .is_some_and(|revision| !revision.is_string())
    {
        return Err(Error::InvalidCommand);
    }
    let discovery = if body.contains_key("candidateRevision") || retired.is_none() {
        Some(matching_discovery(discovery, body, now)?)
    } else {
        None
    };
    if active.is_some() {
        return Err(Error::InvalidCommand);
    }
    let mut model = if let Some(index) = retired {
        if !fields_only(body, RETIRED) {
            return Err(Error::InvalidCommand);
        }
        let reset = reset_requested(body)?;
        let original = next.retired.remove(index);
        if let Some(discovery) = discovery {
            let entry = discovery.entry(id).ok_or(Error::Conflict)?;
            let mut updated = from_candidate(
                id,
                entry,
                original.input_micros_per_million,
                original.output_micros_per_million,
            );
            updated.image_generation = original.image_generation;
            updated.reasoning_settings = original.reasoning_settings;
            if reset != reasoning_reset(&updated) {
                return Err(Error::Conflict);
            }
            if reset {
                updated.reasoning_settings = None;
            }
            updated
        } else {
            if reset {
                return Err(Error::InvalidCommand);
            }
            original
        }
    } else {
        if !fields_only(body, CANDIDATE) {
            return Err(Error::InvalidCommand);
        }
        let discovery = discovery.expect("new models require discovery");
        let entry = discovery.entry(id).ok_or(Error::InvalidCommand)?;
        let (input, output) = rates(body)?;

        from_candidate(id, entry, input, output)
    };
    if discovery.is_some() && !model.has_usable_instructions() {
        return Err(Error::InvalidCommand);
    }
    if body.contains_key("allowedReasoningEfforts") || body.contains_key("defaultReasoningEffort") {
        model.reasoning_settings = settings(body, &model)?;
    }
    next.active.push(model);
    Ok(discovery.map(|entry| (entry.account.clone(), entry.account_revision)))
}

// The provider's row validator is replaced on output. A rotation on its own
// should not prompt an administrator to accept an otherwise identical profile.
fn same_profile(saved: &Value, candidate: &Value) -> bool {
    let (Some(a), Some(b)) = (saved.as_object(), candidate.as_object()) else {
        return false;
    };
    a.len() - usize::from(a.contains_key("model_etag"))
        == b.len() - usize::from(b.contains_key("model_etag"))
        && a.iter()
            .all(|(name, value)| name == "model_etag" || b.get(name) == Some(value))
}

#[test]
fn only_the_provider_row_validator_is_ignored_on_refresh() {
    let saved = json!({"slug":"test", "model_etag":"old", "extra":{"model_etag":"nested"}});
    let mut candidate = json!({"extra":{"model_etag":"nested"}, "slug":"test"});
    assert!(same_profile(&saved, &candidate));
    candidate["model_etag"] = json!("new");
    assert!(same_profile(&saved, &candidate));
    candidate["extra"]["model_etag"] = json!("changed");
    assert!(!same_profile(&saved, &candidate));
    assert!(!same_profile(&saved, &json!({"slug":"test"})));
}

fn refreshed_profile(old: &Model, discovery: Option<&Discovery>, now: i64) -> Option<Model> {
    let discovery = discovery.filter(|entry| entry.fresh(now))?;
    let entry = discovery.entry(&old.id)?;
    if old
        .upstream
        .as_ref()
        .is_some_and(|saved| same_profile(saved, entry))
    {
        return None;
    }
    let mut model = from_candidate(
        &old.id,
        entry,
        old.input_micros_per_million,
        old.output_micros_per_million,
    );
    model.image_generation = old.image_generation;
    if !model.has_usable_instructions() || !valid_models(std::slice::from_ref(&model)) {
        return None;
    }
    model.reasoning_settings = old.reasoning_settings.clone();
    Some(model)
}

fn from_candidate(id: &str, entry: &Value, input: i64, output: i64) -> Model {
    Model {
        id: id.into(),
        input_micros_per_million: input,
        output_micros_per_million: output,
        catalog: None,
        vision_input: Some(
            entry["input_modalities"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item == "image")),
        ),
        image_generation: None,
        upstream: Some(entry.clone()),
        profile_provenance: None,
        reasoning_settings: None,
    }
}

fn metadata(model: &Model, state: &str, old_vision: Option<bool>, reset: bool) -> Value {
    let supported = model.supported_reasoning_efforts();
    let number = |name: &str| model.upstream.as_ref()?.get(name)?.as_i64();
    let settings = model.reasoning_settings.as_ref();
    json!({
        "id": model.id, "state": state, "visionInput": model.vision_input == Some(true),
        "imageGeneration": model.image_generation == Some(true),
        "contextWindow": number("context_window").or_else(|| model.catalog.as_ref()?.context_window),
        "maxContextWindow": number("max_context_window").or_else(|| model.catalog.as_ref()?.max_context_window),
        "previousVisionInput": old_vision, "reasoningEfforts": model.effective_reasoning_efforts(),
        "supportedReasoningEfforts": supported,
        "profileDefaultReasoningEffort": model.profile_default_reasoning_effort().filter(|effort| supported.contains(effort)),
        "defaultReasoningEffort": model.effective_default_reasoning_effort(),
        "configuredReasoningEfforts": settings.and_then(|settings| settings.allowed.as_ref()),
        "configuredDefaultReasoningEffort": settings.and_then(|settings| settings.preferred.as_ref()),
        "resetReasoningRequired": reset,
    })
}

#[test]
fn model_metadata_exposes_image_generation_capability() {
    let mut model = from_candidate(
        "image-capable",
        &json!({"input_modalities": ["text", "image"], "base_instructions": "Synthetic"}),
        0,
        0,
    );
    model.image_generation = Some(true);
    assert_eq!(
        metadata(&model, "enabled", None, false)["imageGeneration"],
        true
    );
}

fn fields_only(body: &Map<String, Value>, names: &[&str]) -> bool {
    body.keys().all(|key| names.contains(&key.as_str()))
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(&byte))
}

fn rates(body: &Map<String, Value>) -> Result<(i64, i64)> {
    let read = |name| {
        body.get(name)
            .and_then(Value::as_i64)
            .ok_or(Error::InvalidCommand)
    };
    Ok((
        read("inputMicrosPerMillion")?,
        read("outputMicrosPerMillion")?,
    ))
}

fn matching_discovery<'a>(
    discovery: Option<&'a Discovery>,
    body: &Map<String, Value>,
    now: i64,
) -> Result<&'a Discovery> {
    discovery
        .filter(|entry| {
            entry.fresh(now)
                && body.get("candidateRevision").and_then(Value::as_str) == Some(&entry.revision)
        })
        .ok_or(Error::Conflict)
}

fn reasoning_reset(model: &Model) -> bool {
    model
        .reasoning_settings
        .as_ref()
        .is_some_and(|settings| !settings.valid_for(model))
}

fn reset_requested(body: &Map<String, Value>) -> Result<bool> {
    match body.get("resetReasoningSettings") {
        None => Ok(false),
        Some(Value::Bool(true)) => Ok(true),
        _ => Err(Error::InvalidCommand),
    }
}

fn settings(body: &Map<String, Value>, model: &Model) -> Result<Option<ModelReasoningSettings>> {
    let allowed = match body.get("allowedReasoningEfforts") {
        Some(Value::Null) => None,
        Some(Value::Array(values))
            if (1..=codexone_config::REASONING_EFFORTS.len()).contains(&values.len()) =>
        {
            Some(
                values
                    .iter()
                    .map(|value| {
                        value
                            .as_str()
                            .map(str::to_owned)
                            .ok_or(Error::InvalidCommand)
                    })
                    .collect::<Result<Vec<_>>>()?,
            )
        }
        _ => return Err(Error::InvalidCommand),
    };
    let preferred = match body.get("defaultReasoningEffort") {
        Some(Value::Null) => None,
        Some(Value::String(effort)) => Some(effort.clone()),
        _ => return Err(Error::InvalidCommand),
    };
    let mut settings = ModelReasoningSettings { allowed, preferred };
    if settings.allowed.is_none() && settings.preferred.is_none() {
        return Ok(None);
    }
    if !settings.valid_for(model) {
        return Err(Error::InvalidCommand);
    }
    let previous = model
        .reasoning_settings
        .as_ref()
        .and_then(|previous| previous.allowed.as_ref());
    if let Some(allowed) = &settings.allowed
        && allowed.len() == model.supported_reasoning_efforts().len()
        && !previous.is_some_and(|old| {
            old.len() == allowed.len() && old.iter().all(|effort| allowed.contains(effort))
        })
    {
        settings.allowed = None;
    }
    Ok((settings.allowed.is_some() || settings.preferred.is_some()).then_some(settings))
}
