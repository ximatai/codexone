use serde::{Deserialize, Serialize};

use crate::{ExecutionError, Result};

pub(crate) const MAX_AMOUNT: i64 = 1_000_000_000_000;
pub(crate) const DAY: i64 = 86_400;
pub(crate) const BINDING_TTL: i64 = 30 * DAY;
pub(crate) const MAX_REFERENCES: usize = 32;

pub(crate) fn valid_string(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.as_bytes().contains(&0)
}

pub(crate) fn valid_id(value: &str) -> bool {
    valid_string(value, 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}

pub(crate) fn valid_model(value: &str) -> bool {
    valid_string(value, 128)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-./:_".contains(&b))
}

pub(crate) fn check_time(now: i64) -> Result<i64> {
    (1..=MAX_AMOUNT)
        .contains(&now)
        .then_some(now)
        .ok_or(ExecutionError::InvalidCommand)
}

pub(crate) fn sanitize_metadata(value: String) -> String {
    if valid_string(&value, 32)
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
    {
        value
    } else {
        "other".into()
    }
}

/// A verified Key revision. The raw bearer never enters the worker queue.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthenticatedKey {
    pub(crate) id: String,
    pub(crate) principal: String,
    pub(crate) revision: i64,
    pub(crate) fast_mode: bool,
    pub(crate) cli_usage: Option<codexone_governance::CliUsage>,
    pub(crate) scope: KeyScope,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct KeyScope {
    pub(crate) models: Option<Vec<String>>,
    pub(crate) vision_input: bool,
    pub(crate) image_generation: bool,
    pub(crate) image_models: Option<Vec<String>>,
    pub(crate) reasoning_efforts: Option<std::collections::HashMap<String, Vec<String>>>,
}

impl AuthenticatedKey {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn principal(&self) -> &str {
        &self.principal
    }
    pub fn revision(&self) -> i64 {
        self.revision
    }

    pub fn cli_usage(&self) -> Option<codexone_governance::CliUsage> {
        self.cli_usage
    }

    pub fn fast_mode(&self) -> bool {
        self.fast_mode
    }

    pub fn allows_model(&self, model: &str) -> bool {
        self.scope
            .models
            .as_ref()
            .is_none_or(|models| models.iter().any(|id| id == model))
    }

    pub fn allows_vision(&self) -> bool {
        self.scope.vision_input
    }

    pub fn allows_images(&self) -> bool {
        self.scope.image_generation
    }

    pub fn allows_image_model(&self, model: &str) -> bool {
        self.allows_images()
            && self
                .scope
                .image_models
                .as_ref()
                .is_none_or(|models| models.iter().any(|id| id == model))
    }

    pub fn reasoning_efforts(&self, model: &str) -> Option<&[String]> {
        self.scope
            .reasoning_efforts
            .as_ref()?
            .get(model)
            .map(Vec::as_slice)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Owner {
    pub principal: String,
    pub key: String,
    pub namespace: String,
    pub identity: String,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Generation,
    Warmup,
    Compact,
    Priming,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Route {
    #[default]
    Conversation,
    Images,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirements {
    pub route: Route,
    pub vision_input: bool,
    pub image_model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
pub struct ObjectBinding {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "rawID")]
    pub raw_id: String,
}

impl ObjectBinding {
    pub(crate) fn validate(&self) -> Result<()> {
        if valid_string(&self.kind, 256) && valid_string(&self.raw_id, 256) {
            Ok(())
        } else {
            Err(ExecutionError::InvalidCommand)
        }
    }
}

/// Captured from the credential selected and verified by the provider adapter.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDispatchSnapshot {
    pub revision: i64,
    pub credential_version: i64,
    pub access_expires_at_unix_seconds: i64,
    /// For pool routing, true only for a confirmed hard object or connection owner.
    pub continuation: bool,
}

/// Proof of which stored account supplied the credential metadata used at admission.
#[derive(Clone, Debug)]
pub struct AccountDispatch {
    pub(crate) id: String,
    pub(crate) namespace: String,
    pub(crate) snapshot: AccountDispatchSnapshot,
}

impl AccountDispatch {
    pub fn from_snapshot(
        identity: crate::AccountIdentity,
        snapshot: AccountDispatchSnapshot,
    ) -> Self {
        Self {
            id: identity.id,
            namespace: identity.namespace,
            snapshot,
        }
    }
}

/// Encrypted material for a stored account. Decrypt through codexone-storage.
pub struct AccountCredentialRecord {
    pub(crate) id: String,
    pub(crate) namespace: String,
    pub(crate) revision: i64,
    pub(crate) credential_version: i64,
    pub(crate) envelope: String,
}

impl AccountCredentialRecord {
    pub fn sealed_credential(&self) -> &str {
        &self.envelope
    }

    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn namespace(&self) -> &str {
        &self.namespace
    }
    pub fn identity(&self) -> crate::AccountIdentity {
        crate::AccountIdentity {
            id: self.id.clone(),
            namespace: self.namespace.clone(),
        }
    }

    pub fn credential_version(&self) -> i64 {
        self.credential_version
    }

    pub fn dispatch_snapshot(&self, expires_at: i64, continuation: bool) -> AccountDispatch {
        AccountDispatch {
            id: self.id.clone(),
            namespace: self.namespace.clone(),
            snapshot: AccountDispatchSnapshot {
                revision: self.revision,
                credential_version: self.credential_version,
                access_expires_at_unix_seconds: expires_at,
                continuation,
            },
        }
    }
}

/// Trusted transport classification and selected account snapshot, prepared before admission.
#[derive(Clone, Debug)]
pub struct AdmissionRequest {
    pub attempt: String,
    pub request_id: Option<String>,
    pub key: AuthenticatedKey,
    pub account: AccountDispatch,
    pub model: String,
    pub mode: Mode,
    pub requirements: Requirements,
    pub references: Vec<ObjectBinding>,
    pub reasoning_effort: Option<String>,
    pub selected_reasoning_effort: Option<String>,
    /// Validated, complete effort set for this context. Admission only, never persisted.
    pub reasoning_context: Option<Vec<&'static str>>,
    pub service_tier: Option<String>,
    pub policy_version: String,
    pub pricing_version: String,
    pub reserved_micros: i64,
}

impl AdmissionRequest {
    pub(crate) fn into_parts(self) -> (ManagedAdmissionRequest, AccountDispatch) {
        let Self {
            attempt,
            request_id,
            key,
            account,
            model,
            mode,
            requirements,
            references,
            reasoning_effort,
            selected_reasoning_effort,
            reasoning_context,
            service_tier,
            policy_version,
            pricing_version,
            reserved_micros,
        } = self;
        (
            ManagedAdmissionRequest {
                client: None,
                attempt,
                request_id,
                key,
                model,
                mode,
                requirements,
                references,
                reasoning_effort,
                selected_reasoning_effort,
                reasoning_context,
                service_tier,
                policy_version,
                pricing_version,
                reserved_micros,
            },
            account,
        )
    }
}

/// Trusted account-specific operation submitted only by the quota worker.
#[derive(Clone, Debug)]
pub struct PrimingAdmission {
    pub attempt: String,
    pub account: AccountDispatch,
    pub model: String,
    pub catalog_revision: Option<i64>,
    pub settings: codexone_identity_runtime::priming::PrimingSettings,
    pub reasoning_effort: String,
    pub pricing_version: String,
    pub reserved_micros: i64,
}

impl PrimingAdmission {
    pub(crate) fn validate(&self) -> Result<()> {
        self.account.validate()?;
        if !valid_id(&self.account.id)
            || self.account.snapshot.continuation
            || !valid_string(&self.attempt, 256)
            || !valid_model(&self.model)
            || !valid_string(&self.reasoning_effort, 32)
            || !valid_string(&self.pricing_version, 128)
            || !(0..=MAX_AMOUNT).contains(&self.reserved_micros)
            || !self.settings.enabled
            || self.settings.validate().is_err()
            || self
                .settings
                .model
                .as_ref()
                .is_some_and(|model| *model != self.model)
        {
            return Err(ExecutionError::InvalidCommand);
        }
        Ok(())
    }
}

/// Only coarse client facts from the original request cross the storage boundary.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientKind {
    Cli,
    Exec,
    Desktop,
    Vscode,
    Sdk,
    OtherCodex,
    NonCodex,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    Http,
    Websocket,
    Bridge,
    Images,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RequestClient {
    kind: ClientKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    transport: Transport,
}

impl RequestClient {
    pub fn new(kind: ClientKind, version: Option<&str>, transport: Transport) -> Self {
        let version = version
            .filter(|s| {
                kind != ClientKind::NonCodex
                    && s.len() <= 32
                    && s.contains('.')
                    && s.split('.')
                        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
            })
            .map(str::to_owned);
        Self {
            kind,
            version,
            transport,
        }
    }
}

/// Trusted operation classification shared by managed admission paths.
#[derive(Clone, Debug)]
pub struct ManagedAdmissionRequest {
    pub client: Option<RequestClient>,
    pub attempt: String,
    pub request_id: Option<String>,
    pub key: AuthenticatedKey,
    pub model: String,
    pub mode: Mode,
    pub requirements: Requirements,
    pub references: Vec<ObjectBinding>,
    pub reasoning_effort: Option<String>,
    pub selected_reasoning_effort: Option<String>,
    /// Validated, complete effort set for this context. Admission only, never persisted.
    pub reasoning_context: Option<Vec<&'static str>>,
    pub service_tier: Option<String>,
    pub policy_version: String,
    pub pricing_version: String,
    pub reserved_micros: i64,
}

/// Affinity supplied by the request transport on each preparation pass.
#[derive(Clone, Debug, Default)]
pub struct PoolRouting {
    pub listings: std::sync::Arc<crate::ModelListings>,
    pub quota_order: Option<crate::QuotaOrder>,
    pub reset_plans: Option<std::sync::Arc<codexone_identity_runtime::ResetPlans>>,
    pub priority: Vec<String>,
    /// Directory snapshot used to validate and price this turn.
    pub catalog_revision: Option<i64>,
    /// Verified owner of the current upstream connection.
    pub connection: Option<crate::AccountIdentity>,
    /// Verified turn-state owner. This alone does not grant draining access.
    pub required: Option<crate::AccountIdentity>,
    /// Key-scoped lookup resolved after preparation and any pacing wait.
    pub session: Option<crate::SessionLookup>,
    /// Soft preference from object history, ahead of the session.
    pub preferred: Option<crate::AccountIdentity>,
}

/// Administrative, fresh-request forecast. No bearer, body or continuity inputs.
pub struct RoutePreview {
    pub key_id: String,
    pub model: String,
    pub effort: Option<String>,
    pub requirements: Requirements,
    pub routing: PoolRouting,
}

/// Credential-dependent transport work stays outside the SQLite worker.
pub struct PreparedPool<T> {
    pub routing: PoolRouting,
    pub candidates: Vec<(AccountDispatch, T)>,
}

/// Current credential record and the continuation bit required for its snapshot.
pub struct PoolCredential {
    pub record: AccountCredentialRecord,
    pub continuation: bool,
}

impl ManagedAdmissionRequest {
    pub(crate) fn validate(&self) -> Result<()> {
        validate_operation(
            &self.attempt,
            self.request_id.as_deref(),
            &self.model,
            self.mode,
            &self.requirements,
            &self.references,
            [
                self.reasoning_effort.as_deref(),
                self.service_tier.as_deref(),
            ],
        )?;
        if self.reasoning_context.as_ref().is_some_and(|context| {
            context.len() > codexone_wire::reasoning::EFFORTS.len()
                || context.iter().any(|effort| !valid_string(effort, 32))
        }) || self
            .selected_reasoning_effort
            .as_deref()
            .is_some_and(|selected| {
                let policy = codexone_wire::reasoning::policy_effort(selected);
                !codexone_wire::reasoning::EFFORTS.contains(&policy)
                    || codexone_wire::reasoning::wire_effort(policy) != selected
                    || !self
                        .reasoning_context
                        .as_ref()
                        .is_some_and(|context| context.contains(&policy))
            })
            || !valid_model(&self.model)
            || self
                .requirements
                .image_model
                .as_deref()
                .is_some_and(|model| !valid_model(model))
            || !valid_string(&self.policy_version, 128)
            || !valid_string(&self.pricing_version, 128)
            || !(0..=MAX_AMOUNT).contains(&self.reserved_micros)
        {
            return Err(ExecutionError::InvalidCommand);
        }
        Ok(())
    }
}

impl AccountDispatch {
    /// Capture the account metadata paired with verified subscription headers.
    pub fn from_subscription(credential: &codexone_identity_runtime::DispatchCredential) -> Self {
        Self {
            id: credential.account.id.clone(),
            namespace: credential.account.namespace.clone(),
            snapshot: AccountDispatchSnapshot {
                revision: credential.account.revision,
                credential_version: credential.account.credential_version,
                access_expires_at_unix_seconds: credential.expires_at_unix_seconds,
                continuation: false,
            },
        }
    }

    pub(crate) fn validate(&self) -> Result<()> {
        let snapshot = &self.snapshot;
        if !(1..=1_000_000).contains(&snapshot.revision)
            || !(1..=1_000_000).contains(&snapshot.credential_version)
            || !(1..=MAX_AMOUNT).contains(&snapshot.access_expires_at_unix_seconds)
        {
            return Err(ExecutionError::InvalidCommand);
        }
        Ok(())
    }
}

pub(crate) fn validate_operation(
    attempt: &str,
    request_id: Option<&str>,
    model: &str,
    mode: Mode,
    requirements: &Requirements,
    references: &[ObjectBinding],
    metadata: [Option<&str>; 2],
) -> Result<()> {
    if !valid_string(attempt, 256)
        || request_id.is_some_and(|id| !valid_string(id, 256))
        || !valid_string(model, 128)
        || requirements
            .image_model
            .as_deref()
            .is_some_and(|model| !valid_string(model, 128))
        || (requirements.route == Route::Images
            && (requirements.vision_input || requirements.image_model.as_deref() != Some(model)))
        || references.len() > MAX_REFERENCES
        || mode == Mode::Priming
        || metadata
            .into_iter()
            .flatten()
            .any(|value| !valid_string(value, 32))
    {
        return Err(ExecutionError::InvalidCommand);
    }
    references.iter().try_for_each(ObjectBinding::validate)
}

/// Optional fields preserve the shape of historical Swift admissions.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Admission {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<RequestClient>,
    pub attempt: String,
    pub owner: Owner,
    pub window: String,
    pub policy_version: String,
    pub pricing_version: String,
    pub reserved_micros: i64,
    #[serde(rename = "requestID", skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<Mode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_snapshot: Option<AccountDispatchSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requirements: Option<Requirements>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<ObjectBinding>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_metadata_recorded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_change: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Completeness {
    #[default]
    Partial,
    Complete,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PriceCompleteness {
    Unavailable,
    Partial,
    Complete,
}

/// Trusted cumulative evidence. The adapter calculates the estimate with the rate
/// snapshot from admission. Missing usage is represented by the absence of evidence.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvidence {
    pub revision: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_tokens: i64,
    // Optional comparison metadata, excluded from quota and settlement counters.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<[i64; 2]>,
    pub images: i64,
    pub estimated_micros: i64,
    pub completeness: Completeness,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_completeness: Option<PriceCompleteness>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_input_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_output_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_input_text_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_input_image_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_images: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_rejected_before_output: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svg_input_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svg_output_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svg_reasoning_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svg_author_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_missing_reasons: Option<Vec<String>>,
}

impl UsageEvidence {
    fn counts(&self) -> [Option<i64>; 12] {
        [
            Some(self.input_tokens),
            Some(self.output_tokens),
            Some(self.cached_tokens),
            Some(self.estimated_micros),
            Some(self.images),
            self.image_input_tokens,
            self.image_output_tokens,
            self.image_input_text_tokens,
            self.image_input_image_tokens,
            self.svg_input_tokens,
            self.svg_output_tokens,
            self.svg_reasoning_tokens,
        ]
    }

    pub(crate) fn validate(&self) -> Result<()> {
        let valid_reasons = self.usage_missing_reasons.as_ref().is_none_or(|reasons| {
            reasons.len() <= 8
                && reasons.iter().enumerate().all(|(index, reason)| {
                    valid_string(reason, 64)
                        && reason.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                        && !reasons[..index].contains(reason)
                })
        });
        if !(0..=MAX_AMOUNT).contains(&self.revision)
            || self
                .counts()
                .into_iter()
                .flatten()
                .any(|count| !(0..=MAX_AMOUNT).contains(&count))
            || self.cached_tokens > self.input_tokens
            || self.svg_reasoning_tokens.unwrap_or(0) > self.svg_output_tokens.unwrap_or(0)
            || self
                .svg_author_model
                .as_ref()
                .is_some_and(|model| !valid_model(model))
            || !valid_reasons
        {
            return Err(ExecutionError::InvalidCommand);
        }
        Ok(())
    }

    pub(crate) fn validate_for(&self, admission: &Admission) -> Result<()> {
        self.validate()?;
        if admission.requirements.as_ref().is_some_and(|requirements| {
            (requirements.route == Route::Images) != (self.native_images == Some(true))
        }) || (self.provider_rejected_before_output == Some(true)
            && (self.completeness != Completeness::Complete
                || self.counts().into_iter().flatten().any(|count| count != 0)))
        {
            return Err(ExecutionError::InvalidCommand);
        }
        Ok(())
    }

    pub(crate) fn same_revision(&self, other: &Self) -> bool {
        if self.cache_write_tokens == other.cache_write_tokens {
            return self == other;
        }
        let mut comparable = self.clone();
        comparable.cache_write_tokens = other.cache_write_tokens;
        &comparable == other
    }

    pub(crate) fn dominates(&self, older: &Self) -> bool {
        self.counts()
            .into_iter()
            .zip(older.counts())
            .all(|(new, old)| new >= old)
            && (older.completeness != Completeness::Complete
                || self.completeness == Completeness::Complete)
            && (older.price_completeness != Some(PriceCompleteness::Complete)
                || self.price_completeness == Some(PriceCompleteness::Complete))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    AuthenticationRejected,
    RateLimited,
    UpstreamUnavailable,
    UpstreamRejected,
    InvalidUpstreamResponse,
    DeadlineExceeded,
    ClientCancelled,
    KeyRejected,
    ModelNotAllowed,
    ObjectUnavailable,
    ObjectAmbiguous,
    LocalCapacity,
    AccountUnavailable,
    StorageUnavailable,
    InvalidRequest,
    Indeterminate,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IncompleteReason {
    MaxOutputTokens,
    MaxMessages,
    ContentFilter,
    Steered,
    Unspecified,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OutcomeKind {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Fault {
    QuotaExhausted,
    Overloaded,
    ModelUnavailable,
    ConnectionFailed,
}

impl Fault {
    /// Refine existing failure classes only from matching, explicit provider codes.
    pub fn provider(classification: &str, code: Option<&str>, kind: Option<&str>) -> Option<Self> {
        match classification {
            "upstream_rate_limited"
                if [code, kind].into_iter().any(|v| {
                    matches!(
                        v,
                        Some(
                            "usage_limit_reached"
                                | "insufficient_quota"
                                | "subscription_sharing_usage_limit_exceeded"
                        )
                    )
                }) =>
            {
                Some(Self::QuotaExhausted)
            }
            "upstream_unavailable" if code == Some("server_is_overloaded") => {
                Some(Self::Overloaded)
            }
            "upstream_rejected" | "upstream_compact_rejected"
                if code == Some("model_not_found") =>
            {
                Some(Self::ModelUnavailable)
            }
            _ => None,
        }
    }
}

/// Milliseconds accumulated across preparation passes. No transport handles.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionMetrics {
    pub queue_milliseconds: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preparation_milliseconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connect_milliseconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_reused: Option<bool>,
    pub dispatch_started: bool,
    pub http_fallback: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<ExecutionMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fault: Option<Fault>,
    pub kind: OutcomeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    pub at_unix_seconds: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_event_milliseconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_token_milliseconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_text_milliseconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_milliseconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_service_tier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_seconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_incomplete_reason: Option<IncompleteReason>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    upstream_interrupted: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) suppress_provider_health: bool,
}

impl Outcome {
    pub fn new(failure: Option<Failure>, at_unix_seconds: i64) -> Self {
        Self {
            metrics: None,
            fault: None,
            kind: match failure {
                None => OutcomeKind::Succeeded,
                Some(Failure::ClientCancelled) => OutcomeKind::Cancelled,
                Some(_) => OutcomeKind::Failed,
            },
            failure,
            at_unix_seconds,
            first_event_milliseconds: None,
            first_token_milliseconds: None,
            first_text_milliseconds: None,
            total_milliseconds: None,
            actual_service_tier: None,
            cooldown_seconds: None,
            upstream_incomplete_reason: None,
            upstream_interrupted: false,
            suppress_provider_health: false,
        }
    }

    /// Record the failure classification without treating it as account health evidence.
    pub fn suppress_provider_health(&mut self) {
        self.suppress_provider_health = true;
    }

    /// Keep the persisted reason readable by versions that predate the interruption detail.
    pub fn mark_upstream_interrupted(&mut self) {
        self.upstream_incomplete_reason = Some(IncompleteReason::Unspecified);
        self.upstream_interrupted = true;
    }

    pub(crate) fn validate(&self) -> Result<()> {
        check_time(self.at_unix_seconds)?;
        if self.kind != Self::new(self.failure, self.at_unix_seconds).kind
            || self.first_event_milliseconds.is_some_and(|value| value < 0)
            || self.first_token_milliseconds.is_some_and(|token| {
                self.first_event_milliseconds
                    .is_none_or(|event| token < event)
                    || self.total_milliseconds.is_some_and(|total| token > total)
            })
            || self.first_text_milliseconds.is_some_and(|text| {
                self.first_token_milliseconds
                    .is_none_or(|token| text < token)
                    || self.total_milliseconds.is_some_and(|total| text > total)
            })
            || self.total_milliseconds.is_some_and(|value| value < 0)
            || self
                .actual_service_tier
                .as_ref()
                .is_some_and(|tier| !valid_string(tier, 32))
            || self.cooldown_seconds.is_some_and(|seconds| {
                !(1..=3600).contains(&seconds)
                    || !matches!(
                        self.failure,
                        Some(Failure::RateLimited | Failure::UpstreamUnavailable)
                    )
            })
            || (self.upstream_incomplete_reason.is_some()
                && self.failure != Some(Failure::Indeterminate))
            || (self.upstream_interrupted
                && self.upstream_incomplete_reason != Some(IncompleteReason::Unspecified))
        {
            return Err(ExecutionError::InvalidCommand);
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn interruption_round_trips_without_a_new_persisted_reason_value() {
    let legacy = serde_json::json!({
        "kind": "failed",
        "failure": "indeterminate",
        "atUnixSeconds": 1_728_000_000,
        "upstreamIncompleteReason": "unspecified",
    });
    let mut outcome: Outcome = serde_json::from_value(legacy.clone()).unwrap();
    outcome.validate().unwrap();
    assert_eq!(serde_json::to_value(&outcome).unwrap(), legacy);

    outcome.mark_upstream_interrupted();
    outcome.validate().unwrap();
    let mut expected = legacy;
    expected["upstreamInterrupted"] = true.into();
    assert_eq!(serde_json::to_value(&outcome).unwrap(), expected);
    assert_eq!(
        serde_json::from_value::<Outcome>(expected).unwrap(),
        outcome
    );
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum State {
    Intent,
    Unknown,
    Settled,
    ClosedUnknown,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Snapshot {
    pub admission: Admission,
    pub state: State,
    pub usage: Option<UsageEvidence>,
    pub outcome: Option<Outcome>,
    pub created_at: Option<i64>,
    pub unknown_since: Option<i64>,
    pub closed_unknown_at: Option<i64>,
}
