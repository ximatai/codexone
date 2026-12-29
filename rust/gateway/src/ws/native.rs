use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use codexone_execution::{self as execution, Failure};
use codexone_responses::{self as protocol, JsonValue, ProtocolError};
use codexone_websocket::{
    self as websocket, Admitted, CancellationToken, ConnectFailure, ControlOutcome,
    NativeApplication, NativeEvidence, NativeFinish, NativeOptions, PreparedCreate, Socket,
};
use http::{HeaderMap, HeaderValue, header};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use tokio::time::Instant;

use super::{Connector, Provider, SizePath, attempt::Attempt, ingress::Ingress};
use crate::{
    body_budget::DataBodies,
    data,
    diagnostics::{self, Client, ClientProtocolExtensions},
    headers,
    image_route::NativeImages,
    managed::{Affinity, ManagedRoute},
    management_usage::DataClients,
    response::{self, ResponseError},
};

pub struct Upgrade {
    io: OnUpgrade,
    session: Arc<Session>,
    bodies: Arc<Ingress>,
}

impl Upgrade {
    pub fn new(io: OnUpgrade, session: Session, bodies: DataBodies) -> Self {
        Self {
            io,
            session: Arc::new(session),
            bodies: Arc::new(Ingress(bodies)),
        }
    }

    pub async fn serve(self, draining: &CancellationToken, clients: Option<&Arc<DataClients>>) {
        let session = self.session;
        let trace = |stage| {
            if session.trace_ingress() {
                diagnostics::websocket_ingress(&session.connection_id, stage, None);
            }
        };
        let io = tokio::select! {
            biased;
            _ = draining.cancelled() => {
                trace("upgrade_cancelled");
                return;
            }
            io = self.io => match io {
                Ok(io) => io,
                Err(_) => {
                    trace("upgrade_failed");
                    return;
                }
            },
        };
        trace("upgrade_ready");
        let _client = clients.map(|clients| clients.register(&session.key_id));
        let configuration = session.images.current_configuration();
        let options = NativeOptions {
            budget: super::budget(configuration.budget, false),
        };
        let socket = websocket::downstream_socket(TokioIo::new(io), self.bodies);
        let began = Instant::now();
        let end = websocket::serve_native(socket, session.clone(), options, draining).await;
        diagnostics::websocket_session_end(
            &session.connection_id,
            session.trace_ingress(),
            end,
            began.elapsed(),
        );
    }
}

pub struct Session {
    images: Arc<NativeImages>,
    connector: Connector,
    execution: execution::ExecutionService,
    authorization: Authorization,
    key_id: String,
    forwarded: HeaderMap,
    protocol_extensions: Arc<ClientProtocolExtensions>,
    client: Client,
    request_client: execution::RequestClient,
    connection_id: String,
    trace_ingress: bool,
    traced_prepare: AtomicBool,
    traced_admission: AtomicBool,
    first_attempt: OnceLock<String>,
    previous_turns: Mutex<HashMap<String, TurnSnapshot>>,
}

enum Authorization {
    Static(execution::StaticAuthorization),
    Managed(Arc<ManagedRoute>, HeaderValue),
}

impl Session {
    pub async fn new(
        images: Arc<NativeImages>,
        connector: Connector,
        execution: execution::ExecutionService,
        managed: Option<Arc<ManagedRoute>>,
        protocol_extensions: Arc<ClientProtocolExtensions>,
        headers: &HeaderMap,
        connection_id: &str,
    ) -> Result<(Self, Option<execution::AuthenticatedKey>), ResponseError> {
        let bearer = headers::values(headers, "authorization");
        let (authorization, key_id, key) = match managed {
            Some(route) => {
                let key = execution.authenticate(&bearer).await?;
                let mut value = headers
                    .get(header::AUTHORIZATION)
                    .expect("authenticated bearer")
                    .clone();
                value.set_sensitive(true);
                (
                    Authorization::Managed(route, value),
                    key.id().to_owned(),
                    Some(key),
                )
            }
            None => {
                let auth = execution.authenticate_static(&bearer)?;
                let id = auth.key_id().to_owned();
                (Authorization::Static(auth), id, None)
            }
        };
        let config = images.current_configuration();
        let forwarded = headers::client(
            headers,
            &JsonValue::Null,
            &config.client_fingerprint,
            &config.models,
            Some(&protocol_extensions),
        )?;
        Ok((
            Self {
                images,
                connector,
                execution,
                authorization,
                key_id,
                forwarded,
                protocol_extensions,
                client: Client::inspect(headers),
                request_client: headers::request_client(headers, execution::Transport::Websocket),
                connection_id: connection_id.to_owned(),
                trace_ingress: diagnostics::sample_websocket_ingress(),
                traced_prepare: AtomicBool::new(false),
                traced_admission: AtomicBool::new(false),
                first_attempt: OnceLock::new(),
                previous_turns: Mutex::default(),
            },
            key,
        ))
    }

    pub fn trace_ingress(&self) -> bool {
        self.trace_ingress
    }
}

#[derive(Clone)]
pub struct Identity {
    owner: execution::Owner,
    provider: Provider,
    watch: Option<Arc<execution::AccountConnection>>,
}

impl PartialEq for Identity {
    fn eq(&self, other: &Self) -> bool {
        self.owner == other.owner
    }
}

impl Eq for Identity {}

#[derive(Clone)]
struct TurnSnapshot {
    model: String,
    response_id: String,
    uses_lite: bool,
    reasoning: Option<protocol::ReasoningContext>,
}

struct TurnRequest {
    lane: String,
    model: String,
    uses_lite: bool,
}

pub struct TurnAttempt {
    inner: Attempt,
    request: TurnRequest,
    provider: Provider,
    reasoning: Option<protocol::ReasoningContext>,
}

pub struct Input {
    _work: execution::IngressWork,
    request: TurnRequest,
    protocol_request: protocol::Request,
    key: Option<execution::AuthenticatedKey>,
    request_id: String,
    turn_state: Option<String>,
    began: Instant,
    encoded_bytes: usize,
}

impl NativeApplication for Session {
    type Input = Input;
    type Attempt = TurnAttempt;
    type Identity = Identity;

    async fn prepare(
        &self,
        request_id: &str,
        lane: &str,
        document: JsonValue,
    ) -> Result<PreparedCreate<Input>, ProtocolError> {
        if self.trace_ingress && !self.traced_prepare.swap(true, Ordering::Relaxed) {
            diagnostics::websocket_ingress(&self.connection_id, "first_create", Some(request_id));
        }
        let mut rejection = diagnostics::Rejection::default();
        let result = self
            .prepare_turn(request_id, lane, document, &mut rejection)
            .await;
        if let Err(error) = result {
            self.rejected(request_id, &rejection, error).await;
        }
        result
    }

    fn client_rejected(&self, request_id: &str, error: ProtocolError) {
        diagnostics::rejection(request_id, error, None, None);
    }

    async fn admit(
        &self,
        input: Input,
        identity: Option<Identity>,
        deadline: Instant,
    ) -> Result<Admitted<TurnAttempt, Identity>, ProtocolError> {
        let request_id = input.request_id.clone();
        let mut rejection = diagnostics::Rejection::default();
        let result = self
            .admit_turn(input, identity, deadline, &mut rejection)
            .await;
        match result {
            Ok(admitted) => {
                if self.trace_ingress && !self.traced_admission.swap(true, Ordering::Relaxed) {
                    diagnostics::websocket_ingress(
                        &self.connection_id,
                        "first_admitted",
                        Some(&request_id),
                    );
                }
                Ok(admitted)
            }
            Err(error) => {
                self.rejected(&request_id, &rejection, error.protocol).await;
                Err(error.protocol)
            }
        }
    }

    async fn connect(
        &self,
        identity: &Identity,
        deadline: Instant,
    ) -> Result<Socket, ConnectFailure> {
        let stop = self.connection_stop(identity).unwrap_or_default();
        self.connector
            .connect(&self.forwarded, &identity.provider, deadline, &stop)
            .await
            .map(|(socket, _)| socket)
    }

    fn connect_failed(&self, attempt: &TurnAttempt, error: &ConnectFailure) {
        attempt.inner.connection_failed(error);
        if let Some(id) = &attempt.inner.request_id {
            diagnostics::websocket_setup(id, error, attempt.inner.credential_version);
        }
    }

    fn control(&self, kind: &str, outcome: ControlOutcome) {
        let outcome = match outcome {
            ControlOutcome::Forwarded => "forwarded",
            ControlOutcome::RejectedUnbound => "rejected_unbound",
            ControlOutcome::RejectedGeneration => "rejected_generation",
            ControlOutcome::RejectedRate => "rejected_rate",
            ControlOutcome::RejectedSize => "rejected_size",
        };
        self.protocol_extensions.client(kind, outcome, &self.client);
    }

    fn upstream_event(&self, document: &JsonValue) {
        self.protocol_extensions.upstream_event(document);
    }

    fn detached_event(&self, identity: &Identity, document: &JsonValue) {
        identity.provider.observe_event(document);
    }

    fn upstream_closed(&self, attempt: &TurnAttempt, socket: websocket::SocketEnd) {
        if let Some(id) = &attempt.inner.request_id {
            diagnostics::websocket_close(
                id,
                socket,
                attempt.inner.has_first_event(),
                attempt.inner.credential_version,
            );
        }
    }

    fn connection_stop(&self, identity: &Identity) -> Option<CancellationToken> {
        identity
            .watch
            .as_ref()
            .map(|watch| watch.stop_token().clone())
    }

    fn first_response_timeout(&self, attempt: &TurnAttempt) -> Option<std::time::Duration> {
        Some(
            super::budget(
                self.images.current_configuration().budget,
                attempt.inner.images(),
            )
            .first_response,
        )
    }

    fn begin_dispatch(
        &self,
        attempt: &mut TurnAttempt,
        setup: Option<std::time::Duration>,
    ) -> Result<(), ProtocolError> {
        attempt.inner.dispatch(setup)?;
        if let Some(previous) = self
            .previous_turns
            .lock()
            .unwrap()
            .get_mut(&attempt.request.lane)
        {
            previous.reasoning = None;
        }
        self.first_attempt
            .get_or_init(|| attempt.inner.id().to_owned());
        Ok(())
    }

    fn upstream_reset(&self) {
        // Tool inheritance retains its existing behavior. Effort facts only apply
        // to continuations on the upstream connection that established them.
        for previous in self.previous_turns.lock().unwrap().values_mut() {
            previous.reasoning = None;
        }
    }

    async fn record_unadmitted(&self) {
        let Some(first) = self.first_attempt.get() else {
            return;
        };
        let id = || {
            uuid::Uuid::new_v4()
                .hyphenated()
                .to_string()
                .to_ascii_uppercase()
        };
        match self
            .execution
            .record_unadmitted(first.clone(), id(), id())
            .await
        {
            Ok(()) => {
                self.protocol_extensions
                    .log("upstream.lifecycle", "recorded_unknown", &self.client)
            }
            Err(_) => self.protocol_extensions.log(
                "upstream.lifecycle",
                "unknown_record_failed",
                &self.client,
            ),
        }
    }

    fn evidence(&self, attempt: &TurnAttempt, evidence: NativeEvidence<'_>) {
        match evidence {
            NativeEvidence::Event(event) => {
                attempt.provider.observe_event(event);
                attempt.inner.event(event);
            }
            NativeEvidence::PossibleProcessing => attempt.inner.possible_processing(),
        }
    }

    async fn before_output(
        &self,
        attempt: &TurnAttempt,
        document: &JsonValue,
    ) -> Result<(), ProtocolError> {
        attempt.inner.bind(document, false).await
    }

    fn finish(&self, attempt: TurnAttempt, result: NativeFinish) {
        let TurnAttempt {
            inner: mut attempt,
            request,
            reasoning,
            ..
        } = attempt;
        if matches!(
            result,
            NativeFinish::Terminal {
                client_cancelled: false
            }
        ) && let Some(response_id) = attempt.completed_id()
        {
            let mut previous = self.previous_turns.lock().unwrap();
            if request.uses_lite || reasoning.is_some() {
                previous.insert(
                    request.lane,
                    TurnSnapshot {
                        model: request.model,
                        response_id,
                        uses_lite: request.uses_lite,
                        reasoning,
                    },
                );
            } else {
                previous.remove(&request.lane);
            }
        }
        match &result {
            NativeFinish::UnprocessedSizeRefusal => {
                super::record_size(SizePath::Native1009, attempt.encoded_bytes)
            }
            NativeFinish::Indeterminate {
                socket: Some(websocket::SocketEnd::Close(1009)),
                ..
            } => super::record_size(SizePath::Indeterminate1009, attempt.encoded_bytes),
            _ => {}
        }
        if let Some(id) = &attempt.request_id {
            match &result {
                NativeFinish::Provider { failure, .. } => {
                    diagnostics::rejection(id, failure.protocol, Some(failure), None)
                }
                NativeFinish::BeforeDispatch { protocol, provider } => {
                    diagnostics::rejection(id, *protocol, provider.as_deref(), None)
                }
                NativeFinish::Indeterminate {
                    protocol,
                    socket: None,
                    client_cancelled: false,
                } => diagnostics::rejection(id, *protocol, None, None),
                _ => {}
            }
        }
        let provider;
        let (failure, source, size_refusal) = match result {
            NativeFinish::Terminal { client_cancelled } => (
                client_cancelled.then_some(Failure::ClientCancelled),
                None,
                false,
            ),
            NativeFinish::Provider {
                failure,
                client_cancelled,
            } => {
                let category = if client_cancelled {
                    Failure::ClientCancelled
                } else {
                    ResponseError::from(failure.protocol).failure()
                };
                provider = Some(failure);
                (Some(category), provider.as_deref(), false)
            }
            NativeFinish::BeforeDispatch {
                protocol,
                provider: refusal,
            } => {
                if let Some(refusal) = refusal.as_deref() {
                    attempt.handshake_rejection(refusal);
                }
                provider = refusal;
                (
                    Some(ResponseError::from(protocol).failure()),
                    provider.as_deref(),
                    false,
                )
            }
            NativeFinish::UnprocessedSizeRefusal => (Some(Failure::InvalidRequest), None, true),
            NativeFinish::Indeterminate {
                protocol,
                client_cancelled,
                ..
            } => (
                Some(if client_cancelled {
                    Failure::ClientCancelled
                } else {
                    ResponseError::from(protocol).failure()
                }),
                None,
                false,
            ),
        };
        let (lease, outcome) = attempt.finish(failure, source, size_refusal);
        let _ = lease.finish(Some(outcome));
    }
}

impl Session {
    async fn rejected(
        &self,
        request_id: &str,
        rejection: &diagnostics::Rejection,
        error: ProtocolError,
    ) {
        rejection
            .record(&self.execution, request_id, &self.key_id, error)
            .await;
        diagnostics::rejection_with_selection(
            request_id,
            error,
            None,
            None,
            rejection.selection.as_ref(),
        );
    }

    async fn prepare_turn(
        &self,
        request_id: &str,
        lane: &str,
        document: JsonValue,
        rejection: &mut diagnostics::Rejection,
    ) -> Result<PreparedCreate<Input>, ProtocolError> {
        let work = self
            .execution
            .track_ingress()
            .map_err(|error| ResponseError::from(error).protocol)?;
        let began = Instant::now();
        let turn_states = if self.first_attempt.get().is_none() {
            headers::values(&self.forwarded, "x-codex-turn-state")
        } else {
            Vec::new()
        };
        let turn_state =
            protocol::request_turn_state(&turn_states, &[], &document)?.map(str::to_owned);
        let previous = self.previous_turns.lock().unwrap().get(lane).cloned();
        let previous = previous.as_ref().map(|snapshot| protocol::PreviousTools {
            model: &snapshot.model,
            response_id: &snapshot.response_id,
            uses_responses_lite: snapshot.uses_lite,
        });
        let config = self.images.current_configuration();
        let ids = data::image_ids(&config);
        let mut request =
            websocket::parse_create(document, data::image_models(&config, &ids), previous)?;
        let snapshot = match &self.authorization {
            Authorization::Managed(route, _) => route.snapshot(),
            Authorization::Static(_) => None,
        };
        let models = snapshot
            .as_ref()
            .map_or(config.models.as_slice(), |directory| &directory.active);
        rejection.inspect(&request, models, snapshot.as_deref(), None);
        // Keep the authentication snapshot used for encoding until transactional admission.
        // A changed revision then rejects the turn before these bytes can be sent.
        let key = match &self.authorization {
            Authorization::Static(_) => None,
            Authorization::Managed(_, bearer) => Some(
                self.execution
                    .authenticate(&[bearer.to_str().unwrap_or_default()])
                    .await
                    .map_err(|error| ResponseError::from(error).protocol)?,
            ),
        };
        if key
            .as_ref()
            .is_some_and(execution::AuthenticatedKey::fast_mode)
        {
            request.apply_fast_mode();
        }
        let turn = TurnRequest {
            lane: lane.to_owned(),
            model: request.model.clone(),
            uses_lite: request.uses_responses_lite,
        };
        let warmup = request.mode == protocol::Mode::Warmup;

        let frame = websocket::create_frame(
            request.clone(),
            self.connector.contract,
            lane,
            turn_state.as_deref(),
        )?;
        let encoded_bytes = frame.len();
        diagnostics::request_shape(request_id, "websocket", encoded_bytes, &request);
        if encoded_bytes > websocket::WS_ROUTING_BYTES {
            super::record_size(SizePath::Native, encoded_bytes);
            return Err(ProtocolError::new(413, "conversation_too_large"));
        }
        Ok(PreparedCreate {
            admission: Input {
                _work: work,
                request: turn,
                protocol_request: request,
                key,
                request_id: request_id.to_owned(),
                turn_state,
                began,
                encoded_bytes,
            },
            frame,
            warmup,
        })
    }

    async fn admit_turn(
        &self,
        input: Input,
        identity: Option<Identity>,
        deadline: Instant,
        rejection: &mut diagnostics::Rejection,
    ) -> Result<Admitted<TurnAttempt, Identity>, ResponseError> {
        let config = self.images.current_configuration();
        let ids = data::image_ids(&config);
        if let (Some(fixed), Some(key)) = (&identity, &input.key)
            && (fixed.owner.key != key.id() || fixed.owner.principal != key.principal())
        {
            return Err(execution::ExecutionError::Unauthorized.into());
        }
        let snapshot = match &self.authorization {
            Authorization::Managed(route, _) => route.snapshot(),
            Authorization::Static(_) => None,
        };
        let models = snapshot
            .as_ref()
            .map_or(config.models.as_slice(), |directory| &directory.active);
        rejection.inspect(
            &input.protocol_request,
            models,
            snapshot.as_deref(),
            input.key.as_ref(),
        );
        let previous_reasoning = identity.as_ref().and_then(|_| {
            let previous = self.previous_turns.lock().unwrap();
            let snapshot = previous.get(&input.request.lane)?;
            if input.protocol_request.previous_response_id() == Some(snapshot.response_id.as_str())
                && input.request.model == snapshot.model
            {
                snapshot.reasoning
            } else {
                None
            }
        });
        let (mut admission, usage, reasoning_context) = data::prepare_admission(
            &config,
            models,
            &ids,
            &input.protocol_request,
            &input.request_id,
            input.key.as_ref(),
            previous_reasoning,
        )?;
        admission.client = Some(self.request_client.clone());
        let admission_mode = input.protocol_request.mode;
        let (lease, provider) = match (&self.authorization, input.key) {
            (Authorization::Static(auth), _) => (
                self.execution.admit_static(auth, admission).await?,
                Provider::default(),
            ),
            (Authorization::Managed(route, _), Some(key)) => {
                let key_id = key.id().to_owned();
                let connection = identity.as_ref().map(|fixed| execution::AccountIdentity {
                    id: fixed.owner.identity.clone(),
                    namespace: fixed.owner.namespace.clone(),
                });
                let hints = response::bindings(input.protocol_request.affinity_hints);
                let updated;
                let admitted_route = if let Some(snapshot) = &snapshot {
                    updated = route.versioned(&config, snapshot)?;
                    &updated
                } else {
                    route.as_ref()
                };
                let (lease, credentials) = admitted_route
                    .admit(
                        &self.execution,
                        key,
                        admission,
                        reasoning_context,
                        deadline,
                        Some(Affinity {
                            connection: connection.as_ref(),
                            hints: &hints,
                            turn_state: input.turn_state.as_deref(),
                            headers: &self.forwarded,
                        }),
                    )
                    .await?;
                let provider = Provider::selected(route.pool.as_ref(), key_id, &lease, credentials);
                (lease, provider)
            }
            _ => return Err(execution::ExecutionError::Unauthorized.into()),
        };
        rejection.admitted = true;
        let watch = match identity {
            Some(fixed) => fixed.watch,
            None => lease.watch_account_connection()?.map(Arc::new),
        };
        let owner = lease.admission().owner.clone();
        Ok(Admitted {
            identity: Identity {
                owner,
                provider: provider.clone(),
                watch,
            },
            attempt: TurnAttempt {
                inner: Attempt::new(lease, usage, input.began, input.encoded_bytes),
                request: input.request,
                provider,
                reasoning: if admission_mode == protocol::Mode::Compact {
                    None
                } else {
                    reasoning_context
                },
            },
        })
    }
}
