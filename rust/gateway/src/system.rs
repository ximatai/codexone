//! Administrator-only lifecycle controls. No database files, credentials, host
//! paths or installation commands are exposed through these endpoints.
use bytes::Bytes;
use codexone_execution::{DrainOwner, ExecutionService};
use codexone_governance::{admin_failure, admin_response};
use codexone_http_upstream::{ExchangeOptions, HttpUpstream, RequestBody};
use http::{Method, Request, Response, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

const STATUS: &str = "/api/runtime/maintenance";
const UPDATE: &str = "/api/runtime/check-update";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Build {
    version: String,
    revision: String,
    schema_version: i64,
}

fn stable_version(version: &str) -> bool {
    let fields: Vec<_> = version.split('.').collect();
    fields.len() == 3
        && fields
            .iter()
            .all(|v| v.parse::<u32>().is_ok_and(|n| n.to_string() == *v))
}

fn build() -> Option<Build> {
    // Installed by the official image. A local/source build has no release identity.
    let path = std::path::Path::new("/opt/release.json");
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 512 {
        return None;
    }
    let info: Build = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if info.schema_version != codexone_storage::SCHEMA_VERSION
        || info.revision.len() != 40
        || !info.revision.bytes().all(|b| b.is_ascii_hexdigit())
        || info.version.len() > 64
        || info.version.is_empty()
        || !info
            .version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
    {
        return None;
    }
    Some(info)
}

pub struct System {
    build: Option<Build>,
    started: Instant,
    last_check: Mutex<Option<Instant>>,
}

impl System {
    pub fn new() -> Self {
        Self {
            build: build(),
            started: Instant::now(),
            last_check: Mutex::new(None),
        }
    }

    pub fn matches(method: &Method, path: &str) -> bool {
        matches!(
            (method, path),
            (&Method::GET | &Method::PUT, STATUS) | (&Method::POST, UPDATE)
        )
    }

    pub async fn route(
        &self,
        request: &Request<Bytes>,
        execution: &ExecutionService,
    ) -> Response<Bytes> {
        let invalid = || admin_failure(StatusCode::BAD_REQUEST, "invalid_request");
        if request.uri().query().is_some() {
            return invalid();
        }
        if request.method() != Method::GET {
            let content_type = crate::headers::values(request.headers(), "content-type");
            if !matches!(content_type.as_slice(),[v] if v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
                || request.headers().contains_key(header::CONTENT_ENCODING)
                || request.body().len() > 256
            {
                return invalid();
            }
        }
        if request.uri().path() == UPDATE {
            if serde_json::from_slice::<Value>(request.body()).ok() != Some(json!({})) {
                return invalid();
            }
            return self.update().await;
        }
        let drain = if request.method() == Method::PUT {
            let Ok(change) = serde_json::from_slice::<Change>(request.body()) else {
                return invalid();
            };
            let Ok(result) = execution.set_drain(DrainOwner::Admin, change.enabled).await else {
                return admin_failure(StatusCode::SERVICE_UNAVAILABLE, "maintenance_unavailable");
            };
            result
        } else {
            execution.drain_status()
        };
        admin_response(
            StatusCode::OK,
            &json!({
                "version":self.build.as_ref().map(|b|&b.version),
                "revision":self.build.as_ref().map(|b|&b.revision),
                "schemaVersion":codexone_storage::SCHEMA_VERSION,
                "uptimeSeconds":self.started.elapsed().as_secs(),
                "drain":drain,
            }),
        )
    }

    async fn update(&self) -> Response<Bytes> {
        {
            let mut last = self.last_check.lock().unwrap();
            if last.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) {
                return admin_failure(StatusCode::TOO_MANY_REQUESTS, "check_rate_limited");
            }
            *last = Some(Instant::now());
        }
        match latest().await {
            Some(tag) => admin_response(StatusCode::OK, &json!({"tag":tag})),
            None => admin_failure(StatusCode::BAD_GATEWAY, "update_unavailable"),
        }
    }
}

/// One fixed public destination, no auth, request metadata, follow-up URLs or redirects.
/// Dropping the admin request also drops the exchange and its connection driver.
async fn latest() -> Option<String> {
    let request = Request::get("https://api.github.com/repos/ximatai/codexone/releases/latest")
        .header(header::USER_AGENT, "CodexOne-Release-Check")
        .header(header::ACCEPT, "application/vnd.github+json")
        .body(RequestBody::bytes(Bytes::new()))
        .ok()?;
    let timeout = Duration::from_secs(8);
    let response = HttpUpstream::new(None)
        .send_buffered(
            request,
            ExchangeOptions::new(tokio::time::Instant::now() + timeout, timeout, 512 * 1024),
            |status, _| status == StatusCode::OK,
        )
        .await
        .ok()?;
    release_tag(&response.body.ok()??)
}

fn release_tag(bytes: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    if value["prerelease"] != false || value["draft"] != false {
        return None;
    }
    let tag = value["tag_name"].as_str()?;
    (tag.len() <= 48 && stable_version(tag.strip_prefix('v')?)).then(|| tag.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_stable_tag_can_leave_the_release_check() {
        let encode = |tag: &str, draft: bool, prerelease: bool| {
            json!({"tag_name":tag,"draft":draft,"prerelease":prerelease,"body":"synthetic"})
                .to_string()
        };
        for tag in [
            "v1.2.3-rc.1",
            "/other",
            "v1.1",
            "v1.2.3/asset",
            "v1.2.03",
            "v+1.2.3",
        ] {
            assert_eq!(release_tag(encode(tag, false, false).as_bytes()), None);
        }
        assert_eq!(release_tag(encode("v1.2.3", true, false).as_bytes()), None);
        assert_eq!(release_tag(encode("v1.2.3", false, true).as_bytes()), None);
        assert_eq!(
            release_tag(encode("v1.2.3", false, false).as_bytes()).as_deref(),
            Some("v1.2.3")
        );
    }
}
