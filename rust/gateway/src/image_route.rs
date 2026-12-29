use std::sync::{Arc, Mutex};

use bytes::Bytes;
use codexone_config::ResponsesConfiguration;
use codexone_execution::{
    AccountIdentity, AuthenticatedKey, ExecutionError, ExecutionService, Mode,
    StaticAdmissionRequest, StaticAuthorization,
};
use codexone_http_upstream::HttpUpstream;
use codexone_image_service::{
    ExchangeContext, ImageAdmission, ImageDispatch, ImageService, ServiceError, StaticImageTarget,
};
use codexone_images::{ImageCapacity, ImageError, ImageOutput, ImageRoute};
use codexone_responses::{JsonValue, ProtocolError};
use futures_util::StreamExt;
use http::{HeaderMap, HeaderValue, Method, Request, StatusCode, Uri, header};
use http_body::Frame;
use http_body_util::StreamBody;
use hyper::body::Incoming;
use self_cell::self_cell;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    diagnostics::ClientProtocolExtensions,
    headers,
    listener::{DataBodies, ReadError},
    managed::{Affinity, ManagedRoute},
    reply::{self, FlushDeliveries, Reply},
    response::ResponseError,
};

self_cell! {
    struct ConfiguredImages {
        owner: ResponsesConfiguration,
        #[covariant]
        dependent: ImageService,
    }
}

pub struct NativeImages {
    base_configuration: ResponsesConfiguration,
    upstream: HttpUpstream,
    capacity: ImageCapacity,
    configured: Mutex<(i64, Arc<ConfiguredImages>)>,
    base: Uri,
    account_headers: HeaderMap,
    managed: Option<Arc<ManagedRoute>>,
    protocol_extensions: Arc<ClientProtocolExtensions>,
}

enum Authorization {
    Static(StaticAuthorization),
    Managed(AuthenticatedKey),
}

impl NativeImages {
    pub fn new(
        configuration: ResponsesConfiguration,
        base: Uri,
        authorization: Option<&HeaderValue>,
        upstream: HttpUpstream,
        managed: Option<Arc<ManagedRoute>>,
        protocol_extensions: Arc<ClientProtocolExtensions>,
    ) -> Result<Self, ()> {
        let mut account_headers = HeaderMap::new();
        if let Some(authorization) = authorization {
            account_headers.insert(header::AUTHORIZATION, authorization.clone());
        }
        let capacity =
            ImageCapacity::new(configuration.image_concurrency.into()).map_err(|_| ())?;
        let configured = ConfiguredImages::try_new(configuration.clone(), |configuration| {
            ImageService::new_with_capacity(configuration, upstream.clone(), capacity.clone())
        })
        .map_err(|_| ())?;
        Ok(Self {
            base_configuration: configuration,
            upstream,
            capacity,
            configured: Mutex::new((-1, Arc::new(configured))),
            base,
            account_headers,
            managed,
            protocol_extensions,
        })
    }

    pub fn configuration(&self) -> &ResponsesConfiguration {
        &self.base_configuration
    }

    pub fn current_configuration(&self) -> ResponsesConfiguration {
        self.live_configuration()
    }

    fn live_configuration(&self) -> ResponsesConfiguration {
        let mut configuration = self.base_configuration.clone();
        if let Some(snapshot) = self.managed.as_deref().and_then(ManagedRoute::snapshot) {
            configuration.models = snapshot.active.clone();
            configuration.image_generation = snapshot.image_generation.clone();
            configuration.image_concurrency = snapshot.image_concurrency;
        }
        configuration
    }

    fn current_configured(&self) -> Result<Arc<ConfiguredImages>, ()> {
        let revision = self
            .managed
            .as_deref()
            .and_then(ManagedRoute::snapshot)
            .map_or(-1, |snapshot| snapshot.revision);
        let mut configured = self.configured.lock().map_err(|_| ())?;
        if configured.0 != revision {
            let configuration = self.live_configuration();
            self.capacity
                .set_limit(configuration.image_concurrency.into())
                .map_err(|_| ())?;
            let upstream = self.upstream.clone();
            let replacement = ConfiguredImages::try_new(configuration, |configuration| {
                ImageService::new_with_capacity(configuration, upstream, self.capacity.clone())
            })
            .map_err(|_| ())?;
            *configured = (revision, Arc::new(replacement));
        }
        Ok(configured.1.clone())
    }

    pub async fn handle(
        self: &Arc<Self>,
        route: ImageRoute,
        incoming: Request<Incoming>,
        execution: &ExecutionService,
        bodies: &DataBodies,
        request_id: &str,
        pending: FlushDeliveries,
    ) -> Result<Reply, ResponseError> {
        let authorization = if self.managed.is_some() {
            let bearer = headers::values(incoming.headers(), "authorization");
            Authorization::Managed(execution.authenticate(&bearer).await?)
        } else {
            Authorization::Static(StaticImageTarget::authenticate(
                execution,
                incoming.headers(),
            )?)
        };
        if *incoming.method() != Method::POST {
            return Err(ProtocolError::new(405, "method_not_allowed").into());
        }
        let key_id = match &authorization {
            Authorization::Static(key) => key.key_id(),
            Authorization::Managed(key) => key.id(),
        };
        let (parts, incoming) = incoming.into_parts();
        let (body, ingress_permit) = match bodies.read(incoming, Some(key_id), request_id).await {
            Ok(body) => body,
            Err(ReadError::Capacity) => return Err(ResponseError::body_capacity()),
            Err(error) => {
                return Err(match error {
                    ReadError::TooLarge => ProtocolError::new(413, "request_too_large"),
                    ReadError::Timeout => ProtocolError::new(408, "request_body_timeout"),
                    ReadError::Interrupted => ProtocolError::new(400, "invalid_request"),
                    ReadError::Capacity => unreachable!(),
                }
                .into());
            }
        };

        let cancellation = CancellationToken::new();
        let configured = self.current_configured().map_err(|_| {
            ResponseError::from(ProtocolError::new(503, "image_configuration_unavailable"))
        })?;
        let request = match configured.borrow_dependent().parse(
            route,
            &parts.method,
            &parts.headers,
            body,
            &cancellation,
        ) {
            Ok(request) => request,
            Err(error) => return Ok(image_error(error, HeaderMap::new(), request_id)),
        };
        if let Authorization::Managed(key) = &authorization
            && !key.allows_image_model(request.model())
        {
            return Err(ProtocolError::new(403, "model_not_allowed").into());
        }
        let configuration = configured.borrow_owner();
        let client = headers::request_client(&parts.headers, codexone_execution::Transport::Images);
        let client_metadata = headers::client(
            &parts.headers,
            &JsonValue::Null,
            &configuration.client_fingerprint,
            &configuration.models,
            Some(&self.protocol_extensions),
        )?;
        let execution = execution.clone();
        let images = self.clone();
        let id = request_id.to_owned();
        let mut output = Box::pin(async_stream::stream! {
            let _ingress_permit = ingress_permit;
            let _cancel_on_drop = cancellation.clone().drop_guard();
            let service = configured.borrow_dependent();
            let mut selected = None;
            let result = service
                .start_authorized(
                    request,
                    ExchangeContext {
                        attempt: Uuid::new_v4().hyphenated().to_string().to_ascii_uppercase(),
                        request_id: id.clone(),
                        client_metadata: &client_metadata,
                        cancellation: &cancellation,
                    },
                    |request| async {
                        let configuration = configured.borrow_owner().clone();
                        let dispatch = images.admit(&execution, &authorization, request, &client_metadata, client, &configuration).await?;
                        if let Authorization::Managed(key) = &authorization {
                            let owner = &dispatch.execution.admission().owner;
                            selected = Some((key.id(), AccountIdentity {
                                id: owner.identity.clone(),
                                namespace: owner.namespace.clone(),
                            }));
                        }
                        Ok(dispatch)
                    },
                )
                .await;
            let mut session = match result {
                Ok(session) => session,
                Err(error) => {
                    yield Output::Rejected(start_error(error, &id));
                    return;
                }
            };

            let (status, mut headers, mut first_error) = match session.next().await {
                Ok(Some(ImageOutput::Begin(headers))) => (StatusCode::OK, headers, None),
                Err(error) if !error.cancelled => {
                    let (status, headers, bytes) =
                        error_parts(error, session.response_headers().clone(), &id);
                    (status, headers, Some(bytes))
                }
                _ => {
                    let _ = session.cancel().await;
                    return;
                }
            };
            if status == StatusCode::OK
                && let (Some(pool), Some((key, identity))) = (
                    images.managed.as_ref().and_then(|route| route.pool.as_ref()),
                    selected,
                )
            {
                pool.observe_turn_state(key, &identity, &headers);
            }
            let streaming = is_sse(&headers);
            if streaming {
                headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
            }
            // A pre-commit upstream timeout gets a JSON error, subject to the write-idle bound.
            let deadline = session.deadline();
            let deadline = Some(deadline).filter(|&deadline| first_error.is_none() || deadline > Instant::now());
            let delivery = pending.limit_image_write(deadline, session.delivery_abort());
            let flushed = delivery.flush_ticket();
            yield Output::Head(status, headers);
            if flushed.await.is_err() {
                let _ = session.cancel().await;
                return;
            }
            loop {
                let (bytes, terminal_error) = match first_error.take() {
                    Some(bytes) => (bytes, true),
                    None => match session.next().await {
                        Ok(Some(ImageOutput::Body(bytes))) => (bytes, false),
                        Ok(None) => break,
                        Err(error) if error.cancelled => {
                            let _ = session.cancel().await;
                            return;
                        }
                        Err(error) if streaming => (Bytes::from(error.sse(&id)), true),
                        Err(_) => break,
                        Ok(Some(ImageOutput::Begin(_))) => unreachable!("Images head was already sent"),
                    },
                };
                if !bytes.is_empty() {
                    let flushed = delivery.flush_ticket();
                    yield Output::Data(bytes);
                    if flushed.await.is_err() {
                        let _ = session.cancel().await;
                        return;
                    }
                }
                if terminal_error {
                    break;
                }
            }
            let _ = session.finish().await;
        });
        match output.next().await {
            Some(Output::Rejected(reply)) => Ok(reply),
            Some(Output::Head(status, headers)) => {
                let frames = output.map(|item| match item {
                    Output::Data(bytes) => Ok(Frame::data(bytes)),
                    _ => unreachable!("Images response head was already sent"),
                });
                Ok(reply::response(
                    status,
                    headers,
                    request_id,
                    Box::pin(StreamBody::new(frames)),
                ))
            }
            None => Err(ProtocolError::new(502, "execution_indeterminate").into()),
            Some(Output::Data(_)) => unreachable!("Images body preceded the head"),
        }
    }

    async fn admit(
        &self,
        execution: &ExecutionService,
        authorization: &Authorization,
        request: ImageAdmission,
        headers: &HeaderMap,
        client: codexone_execution::RequestClient,
        configuration: &ResponsesConfiguration,
    ) -> Result<ImageDispatch, ExecutionError> {
        let admission = StaticAdmissionRequest {
            client: Some(client),
            requirements: request.requirements(),
            attempt: request.attempt,
            request_id: Some(request.request_id),
            model: request.model,
            mode: Mode::Generation,
            references: Vec::new(),
            reasoning_effort: None,
            selected_reasoning_effort: None,
            service_tier: request.service_tier,
        };
        let (execution, routed_headers) = match authorization {
            Authorization::Static(authorization) => (
                execution.admit_static(authorization, admission).await?,
                HeaderMap::new(),
            ),
            Authorization::Managed(key) => {
                let managed = self.managed.as_ref().ok_or(ExecutionError::Unauthorized)?;
                let updated;
                let managed = if let Some(snapshot) = managed.snapshot() {
                    updated = managed.versioned(configuration, &snapshot)?;
                    &updated
                } else {
                    managed.as_ref()
                };
                let turn_state = request
                    .turn_state
                    .as_ref()
                    .and_then(|value| value.to_str().ok());
                managed
                    .admit(
                        execution,
                        key.clone(),
                        admission,
                        None,
                        request.deadline,
                        Some(Affinity {
                            connection: None,
                            hints: &[],
                            turn_state,
                            headers,
                        }),
                    )
                    .await?
            }
        };
        let mut account_headers = self.account_headers.clone();
        account_headers.extend(routed_headers);
        Ok(ImageDispatch {
            execution,
            base: self.base.clone(),
            account_headers,
        })
    }
}

enum Output {
    Head(StatusCode, HeaderMap),
    Data(Bytes),
    Rejected(Reply),
}

fn is_sse(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|media| media.eq_ignore_ascii_case("text/event-stream"))
}

fn error_parts(
    error: ImageError,
    mut headers: HeaderMap,
    request_id: &str,
) -> (StatusCode, HeaderMap, Bytes) {
    if let Some(retry) = error.retry_header().and_then(|value| value.parse().ok()) {
        headers.insert(header::RETRY_AFTER, retry);
    }
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    let status = StatusCode::from_u16(error.status).expect("valid Images status");
    (status, headers, reply::encode(&error.json(request_id)))
}

fn image_error(error: ImageError, headers: HeaderMap, request_id: &str) -> Reply {
    let (status, headers, bytes) = error_parts(error, headers, request_id);
    reply::json(status, bytes, headers, request_id, None)
}

fn start_error(error: ServiceError, request_id: &str) -> Reply {
    let protocol = match error {
        ServiceError::Image(error) => return image_error(error, HeaderMap::new(), request_id),
        ServiceError::Execution(error) => {
            return ResponseError::from(error).reply(request_id, HeaderMap::new());
        }
        ServiceError::Deadline => ProtocolError::new(504, "execution_deadline_exceeded"),
        ServiceError::NotFound => ProtocolError::new(404, "not_found"),
        ServiceError::Cancelled | ServiceError::InvalidConfiguration => {
            ProtocolError::new(503, "execution_indeterminate")
        }
    };
    reply::error(protocol, None, request_id, HeaderMap::new())
}
