use codexone_config::{ClientFingerprint, Model};
use codexone_responses::{JsonValue, ProtocolError, request_turn_state};
use http::{HeaderMap, HeaderValue, header};

pub(crate) const CODEX_VERSION: &str = "0.180.0";

fn compatible_version<'a>(versions: impl Iterator<Item = &'a str>) -> &'a str {
    versions
        .chain([CODEX_VERSION])
        .max_by_key(|version| {
            version
                .split('.')
                .map(|field| field.parse::<u64>().unwrap_or(0))
                .collect::<Vec<_>>()
        })
        .unwrap_or(CODEX_VERSION)
}

pub fn values<'a>(headers: &'a HeaderMap, name: &str) -> Vec<&'a str> {
    // Keep invalid or repeated fields visible to validators that require one field.
    headers
        .get_all(name)
        .iter()
        .map(|value| value.to_str().unwrap_or_default())
        .collect()
}

pub(crate) fn hop_by_hop(headers: &HeaderMap, name: &str) -> bool {
    values(headers, "connection")
        .into_iter()
        .flat_map(|value| value.split(','))
        .any(|field| field.trim().eq_ignore_ascii_case(name))
}

pub fn client(
    headers: &HeaderMap,
    document: &JsonValue,
    fingerprint: &ClientFingerprint,
    models: &[Model],
    extensions: Option<&crate::diagnostics::ClientProtocolExtensions>,
) -> Result<HeaderMap, ProtocolError> {
    const ALLOWED: &[&str] = &[
        "user-agent",
        "originator",
        "version",
        "session_id",
        "x-session-id",
        "conversation_id",
        "x-conversation-id",
        "session-id",
        "thread-id",
        "x-codex-turn-metadata",
        "x-codex-beta-features",
        "x-codex-exclude",
        "x-codex-exclude-stream-fields",
        "x-codex-window-id",
        "x-codex-parent-thread-id",
        "x-codex-image-turn-id",
        "x-codex-turn-state",
        "openai-beta",
        "x-openai-subagent",
        "x-openai-memgen-request",
    ];
    // These fields influence provider identity and routing. They are service-owned
    // protocol state and must never be accepted from an untrusted downstream client.
    const CONTROLLED_CODEX_FIELDS: &[&str] = &["x-codex-installation-id", "x-codex-routing-hint"];
    let client = extensions.map(|_| crate::diagnostics::Client::inspect(headers));
    let mut result = HeaderMap::new();
    let turn_states = values(headers, "x-codex-turn-state");
    request_turn_state(&turn_states, &values(headers, "connection"), document)?;
    let mut codex_count = turn_states.len();
    if let Some(state) = headers.get("x-codex-turn-state") {
        result.insert("x-codex-turn-state", state.clone());
    }
    for (name, value) in headers {
        let codex = name.as_str().starts_with("x-codex-");
        if CONTROLLED_CODEX_FIELDS.contains(&name.as_str()) {
            if let Some((extensions, client)) = extensions.zip(client.as_ref()) {
                extensions.client(name.as_str(), "blocked", client);
            }
            continue;
        }
        if name == "x-codex-turn-state"
            || !(codex || ALLOWED.contains(&name.as_str()))
            || value.len() > 8192
            || hop_by_hop(headers, name.as_str())
            || (codex && codex_count >= 32)
        {
            continue;
        }
        codex_count += usize::from(codex);
        result.append(name.clone(), value.clone());
        if codex
            && !ALLOWED.contains(&name.as_str())
            && let Some((extensions, client)) = extensions.zip(client.as_ref())
        {
            extensions.client(name.as_str(), "forwarded", client);
        }
    }

    if !is_native(headers) {
        let version = fingerprint.version.as_deref().unwrap_or_else(|| {
            compatible_version(
                models
                    .iter()
                    .filter_map(|model| model.profile_provenance.as_ref())
                    .flat_map(|profile| profile.client_versions.iter().map(String::as_str)),
            )
        });
        let agent = format!(
            "codex_cli_rs/{version} ({}; {}) {}",
            fingerprint.os.as_deref().unwrap_or("Mac OS 26.5.0"),
            fingerprint.arch.as_deref().unwrap_or("arm64"),
            fingerprint
                .terminal
                .as_deref()
                .unwrap_or("iTerm.app/3.6.10"),
        );
        let bad_fingerprint = |_| ProtocolError::new(503, "execution_indeterminate");
        result.insert(header::USER_AGENT, agent.parse().map_err(bad_fingerprint)?);
        result.insert("originator", HeaderValue::from_static("codex_cli_rs"));
        result.insert("version", version.parse().map_err(bad_fingerprint)?);
    }
    Ok(result)
}

pub(crate) fn is_native(headers: &HeaderMap) -> bool {
    const NATIVE_AGENTS: &[&str] = &[
        "codex_cli_rs",
        "codex-tui",
        "codex_exec",
        "codex_sdk_ts",
        "codex_vscode",
        "Codex Desktop",
        "Codex ",
        "ccodex-internal/",
    ];
    const NATIVE_ORIGINATORS: &[&str] = &[
        "codex_cli_rs",
        "codex_vscode",
        "codex_sdk_ts",
        "codex_exec",
        "codex_chatgpt_desktop",
        "Codex Desktop",
        "ccodex-internal",
    ];

    values(headers, "user-agent")
        .into_iter()
        .any(|agent| NATIVE_AGENTS.iter().any(|prefix| agent.starts_with(prefix)))
        || values(headers, "originator")
            .into_iter()
            .any(|originator| NATIVE_ORIGINATORS.contains(&originator))
}

pub fn provider(headers: &HeaderMap, include_model: bool) -> HeaderMap {
    let mut result = HeaderMap::new();
    if !hop_by_hop(headers, "x-codex-turn-state")
        && let Some(value) = headers.get("x-codex-turn-state")
        && let Ok(state) = value.to_str()
        && request_turn_state(&[state], &[], &JsonValue::Null).is_ok()
    {
        result.insert("x-codex-turn-state", value.clone());
    }
    if include_model
        && !hop_by_hop(headers, "openai-model")
        && let [model] = values(headers, "openai-model").as_slice()
        && (1..=128).contains(&model.len())
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(&byte))
    {
        result.insert("openai-model", headers["openai-model"].clone());
    }
    result
}

/// Classification is evidence only. Never use it to grant capabilities, or infer
/// the client from fingerprint headers synthesized for a provider.
pub(crate) fn request_client(
    headers: &HeaderMap,
    transport: codexone_execution::Transport,
) -> codexone_execution::RequestClient {
    use codexone_execution::{ClientKind as Kind, RequestClient};
    fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
        let mut fields = headers.get_all(name).iter();
        let Some(first) = fields.next() else {
            return Some("");
        };
        let value = first.to_str().ok()?;
        (fields.next().is_none() && value.len() <= 512 && !hop_by_hop(headers, name))
            .then_some(value)
    }
    fn identify(name: &str) -> Option<Kind> {
        Some(match name {
            "codex_cli_rs" | "codex-tui" => Kind::Cli,
            "codex_exec" => Kind::Exec,
            "codex_sdk_ts" => Kind::Sdk,
            "codex_vscode" => Kind::Vscode,
            "codex_chatgpt_desktop" | "Codex Desktop" => Kind::Desktop,
            "Codex" | "ccodex-internal" => Kind::OtherCodex,
            _ => return None,
        })
    }
    let unknown = || RequestClient::new(Kind::NonCodex, None, transport);
    let (Some(agent), Some(origin)) =
        (single(headers, "user-agent"), single(headers, "originator"))
    else {
        return unknown();
    };
    if !is_native(headers) {
        return unknown();
    }
    let (name, version) = match agent.split_once('/') {
        Some((name, rest)) if identify(name).is_some() => {
            (name, rest.split_ascii_whitespace().next())
        }
        _ => (agent, None),
    };
    let kind = identify(origin)
        .or_else(|| identify(name))
        .unwrap_or(Kind::OtherCodex);
    RequestClient::new(kind, version, transport)
}

#[cfg(test)]
mod tests {
    use super::*;
    use codexone_execution::Transport;
    use serde_json::{json, to_value};

    #[test]
    fn discovery_version_is_a_floor_only_for_implicit_fingerprints() {
        assert_eq!(
            compatible_version(["0.99.9", "0.163.0"].into_iter()),
            CODEX_VERSION
        );
        assert_eq!(
            compatible_version(["0.180.10", "0.180.2"].into_iter()),
            "0.180.10"
        );
        let mut incoming = HeaderMap::new();
        let mut fp = ClientFingerprint::default();
        let forward = |h: &HeaderMap, fp: &ClientFingerprint| {
            client(h, &JsonValue::Null, fp, &[], None).unwrap()
        };
        let ordinary = forward(&incoming, &fp);
        assert_eq!(ordinary["version"], CODEX_VERSION);
        assert!(
            ordinary["user-agent"]
                .to_str()
                .unwrap()
                .starts_with(&format!("codex_cli_rs/{CODEX_VERSION} "))
        );
        fp.version = Some("0.163.0".into());
        assert_eq!(forward(&incoming, &fp)["version"], "0.163.0");
        incoming.insert("user-agent", HeaderValue::from_static("codex_exec/0.170.0"));
        let native = forward(&incoming, &fp);
        assert_eq!(native["user-agent"], "codex_exec/0.170.0");
        assert!(!native.contains_key("version"));
    }

    #[test]
    fn ccodex_fingerprint_preserves_only_allowed_headers() {
        let fingerprint = ClientFingerprint {
            version: Some("0.163.0".into()),
            ..Default::default()
        };
        let mut headers = HeaderMap::new();
        headers.insert("originator", HeaderValue::from_static("ccodex-internal"));
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer synthetic"),
        );
        headers.insert("chatgpt-account-id", HeaderValue::from_static("synthetic"));
        headers.insert(
            "user-agent",
            HeaderValue::from_static("ccodex-internal/0.159.3 (synthetic)"),
        );
        let result = client(&headers, &JsonValue::Null, &fingerprint, &[], None).unwrap();
        assert_eq!(result["originator"], "ccodex-internal");
        assert_eq!(result["user-agent"], headers["user-agent"]);
        assert!(!result.contains_key("authorization"));
        assert!(!result.contains_key("chatgpt-account-id"));
        headers.remove("originator");
        assert!(is_native(&headers));
        headers.insert(
            "user-agent",
            HeaderValue::from_static("ccodex-internal-extra/0.159.3"),
        );
        assert!(!is_native(&headers));

        let document =
            JsonValue::decode(br#"{"client_metadata":{"originator":"ccodex-internal"}}"#).unwrap();
        let result = client(&HeaderMap::new(), &document, &fingerprint, &[], None).unwrap();
        assert_eq!(result["originator"], "codex_cli_rs");
        assert_eq!(result["version"], "0.163.0");
    }

    #[test]
    fn client_tags_are_bounded_and_not_copied_from_forwarded_headers() {
        for (agent, kind) in [
            ("codex_cli_rs", "cli"),
            ("codex-tui", "cli"),
            ("codex_exec", "exec"),
            ("codex_sdk_ts", "sdk"),
            ("codex_vscode", "vscode"),
            ("Codex Desktop", "desktop"),
        ] {
            let mut h = HeaderMap::new();
            h.insert(
                "user-agent",
                format!("{agent}/0.177.3 (synthetic)").parse().unwrap(),
            );
            assert_eq!(
                to_value(request_client(&h, Transport::Http)).unwrap(),
                json!({"kind":kind,"version":"0.177.3","transport":"http"})
            );
        }
        let mut h = HeaderMap::new();
        for agent in [
            "codex_cli_rs/a.b",
            "codex_cli_rs/1..2",
            "codex_cli_rs/1.2-dev",
            "other/1.2",
            "codex_cli_rs/123456789012345678901234567890123.4",
        ] {
            h.insert("user-agent", agent.parse().unwrap());
            assert!(
                to_value(request_client(&h, Transport::Bridge))
                    .unwrap()
                    .get("version")
                    .is_none()
            );
        }
        h.insert(
            "user-agent",
            format!("codex_cli_rs/0.1 {}", "x".repeat(500))
                .parse()
                .unwrap(),
        );
        assert_eq!(
            to_value(request_client(&h, Transport::Images)).unwrap()["kind"],
            "non_codex"
        );
        h.insert("user-agent", "codex_cli_rs/1.2".parse().unwrap());
        h.insert("originator", "codex_chatgpt_desktop".parse().unwrap());
        assert_eq!(
            to_value(request_client(&h, Transport::Websocket)).unwrap()["kind"],
            "desktop"
        );
        h.append("user-agent", "codex_exec/1.0".parse().unwrap());
        assert_eq!(
            to_value(request_client(&h, Transport::Http)).unwrap()["kind"],
            "non_codex"
        );
    }

    #[test]
    fn controlled_codex_fields_are_not_forwarded() {
        let mut headers = HeaderMap::new();
        headers.insert("x-codex-installation-id", HeaderValue::from_static("client-owned"));
        headers.insert("x-codex-routing-hint", HeaderValue::from_static("account-b"));
        headers.insert("x-codex-window-id", HeaderValue::from_static("window-1"));
        headers.insert("x-codex-parent-thread-id", HeaderValue::from_static("thread-1"));
        let result = client(
            &headers,
            &JsonValue::Null,
            &ClientFingerprint::default(),
            &[],
            None,
        )
        .unwrap();
        assert!(!result.contains_key("x-codex-installation-id"));
        assert!(!result.contains_key("x-codex-routing-hint"));
        assert_eq!(result["x-codex-window-id"], "window-1");
        assert_eq!(result["x-codex-parent-thread-id"], "thread-1");
    }
}
