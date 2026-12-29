use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    num::NonZeroU16,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use codexone_config::{Configuration, RuntimeConfiguration};
use codexone_storage::{
    AccountCredential, AccountCredentialCipher, AccountCredentialContext, Database,
};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tungstenite::{
    Message, WebSocket, accept_hdr, client, client::IntoClientRequest, handshake::server,
};

use crate::{gateway, managed::SubscriptionTarget, unix_time};

const ADMIN: &str = "synthetic-admin-secret-123456789";
const CLIENT: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const WAIT: Duration = Duration::from_secs(5);

#[test]
fn child() {
    let Ok(port) = std::env::var("CODEXONE_MANAGED_TEST_PORT") else {
        return;
    };
    let subscription = NonZeroU16::new(port.parse().unwrap())
        .map(|port| SubscriptionTarget::synthetic_loopback(port, port));
    let config =
        Configuration::load(RuntimeConfiguration::from_process().unwrap(), unix_time()).unwrap();
    let result = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(gateway::run_with_target(config, subscription));
    assert!(result.is_ok());
}

#[test]
fn storage_only_recovers_refresh_intent_once() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let path = state.join("core.sqlite");
    let cipher = AccountCredentialCipher::from_hex(&"66".repeat(32), &[]).unwrap();
    private(&path, "");
    Connection::open(&path)
        .unwrap()
        .execute_batch(include_str!("../../execution/tests/swift_v19.sql"))
        .unwrap();
    let database = Database::open_existing(&path).unwrap();
    let records = |db: &Connection| {
        db.prepare(
            "SELECT id,revision,credential_version,mode,authorization,sealed_credential,refresh_intent
             FROM accounts ORDER BY id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                Sha256::digest(row.get::<_, String>(5)?),
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    };
    for (id, auth, intent) in [
        ("pending", "refreshing", Some("synthetic-pending")),
        ("ready", "ready", None),
        ("settled", "auth_uncertain", Some("synthetic-settled")),
    ] {
        seed_account(
            &database,
            &cipher,
            1,
            id,
            ("enabled", auth, intent),
            unix_time(),
        );
    }
    let mut expected = records(database.connection());
    assert_eq!(expected[0].0, "pending");
    expected[0].1 += 1;
    expected[0].4 = "auth_uncertain".into();
    drop(database);
    drop(cipher);

    for _ in 0..2 {
        let (mut process, data, _) = launch_with_stderr(root, None, Stdio::inherit());
        assert_eq!(request(data, "GET", "/health/ready", None, None).0, 503);
        let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(records(&db), expected);
        let events = db
            .prepare("SELECT account_id,revision,action FROM account_events")
            .unwrap()
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            events,
            [(
                "pending".into(),
                expected[0].1,
                "refresh_restart_uncertain".into()
            )]
        );
        drop(db);
        process.terminate();
    }
}

#[test]
fn durable_pool_and_governance() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let master = "66".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        &json!({
            "models": (["synth-text", "synth-other"].map(|id| json!({
                "id": id, "inputMicrosPerMillion": 1, "outputMicrosPerMillion": 1,
            }))),
            "reservedMicros": 10, "upstreamTransport": "http", "preferSoonestReset": true,
            "imageGeneration": {"defaultModel":"synth-image", "models":[
                {"id":"synth-image", "inputMicrosPerMillion": 1, "outputMicrosPerMillion": 1}
            ]}
        })
        .to_string(),
    );
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    upstream.set_nonblocking(true).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let path = state.join("core.sqlite");
    let now = unix_time();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    let database = Database::open_or_create(&path).unwrap();
    for (id, mode, auth, intent) in [
        ("account-a", "enabled", "ready", None),
        ("account-b", "disabled", "ready", None),
        (
            "account-c",
            "disabled",
            "refreshing",
            Some("synthetic-refresh"),
        ),
    ] {
        seed_account(&database, &cipher, port, id, (mode, auth, intent), now);
    }
    drop(database);

    let recorded = Arc::new(Mutex::new(Vec::new()));
    let capture = recorded.clone();
    let (stop, stopping) = mpsc::channel::<()>();
    let worker = thread::spawn(move || {
        while matches!(stopping.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            match upstream.accept() {
                Ok((socket, _)) => serve(socket, &capture),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(error) => panic!("synthetic upstream: {error}"),
            }
        }
    });
    let (mut process, data, admin) = launch(root, port);
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 200);
    assert_eq!(request(admin, "GET", "/health/ready", None, None).0, 200);
    assert_eq!(request(admin, "GET", "/api/accounts", None, None).0, 401);
    let (status, accounts) = request(admin, "GET", "/api/accounts", Some(ADMIN), None);
    assert_eq!(status, 200);
    assert!(
        accounts["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|account| {
                account["id"] == "account-c" && account["authorization"] == "auth_uncertain"
            })
    );
    assert_eq!(request(admin, "GET", "/api/attention", None, None).0, 401);
    let (status, attention) = request(admin, "GET", "/api/attention", Some(ADMIN), None);
    assert_eq!(status, 200, "{attention}");
    let items = attention["items"].as_array().unwrap();
    assert!(
        items.iter().any(
            |item| item["kind"] == "account_auth_uncertain" && item["subjectID"] == "account-c"
        )
    );
    assert!(items.iter().any(|item| item["kind"] == "quota_stale"
        && item["subjectID"] == "account-a"
        && item["detail"]["reason"] == "unavailable"));
    assert!(items.iter().any(|item| item["kind"] == "backup_disabled"));
    let (status, issued) = request(
        admin,
        "POST",
        "/api/keys",
        Some(ADMIN),
        Some(json!({
            "principal": "synthetic-client", "models": ["synth-text"], "limits": {"tokens": null, "active": 2},
            "imageGeneration": true, "imageModels": ["synth-image"]
        })),
    );
    assert_eq!(status, 201, "{issued}");
    let key = issued["secret"].as_str().unwrap();
    let key_id = issued["key"]["id"].as_str().unwrap();
    let (status, models) = request(data, "GET", "/v1/models", Some(key), None);
    assert_eq!(status, 200);
    assert_eq!(models["data"].as_array().unwrap().len(), 2);
    let denied = json!({"model": "synth-other", "input": "synthetic"});
    assert_eq!(
        request(data, "POST", "/v1/responses", Some(key), Some(denied)).0,
        403
    );
    let query = json!({"model": "synth-text", "input": "synthetic", "service_tier": "flex"});
    let (status, first) = request(
        data,
        "POST",
        "/v1/responses",
        Some(key),
        Some(query.clone()),
    );
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["id"], "resp_synth_1");

    if std::env::var_os("CODEXONE_TEST_MANAGED_SPA").is_some() {
        let script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/scripts/managed-overview-smoke.mjs");
        let result = Command::new("node")
            .arg(script)
            .arg(format!("http://127.0.0.1:{admin}"))
            .arg(root.join("admin"))
            .status()
            .expect("launch production SPA smoke");
        assert!(result.success(), "managed SPA smoke failed");
    }
    let continuation =
        json!({"model": "synth-text", "input": [{"type": "item_reference", "id": "msg_synth_1"}]});
    let (status, refused) = request(
        data,
        "POST",
        "/backend-api/codex/responses",
        Some(key),
        Some(continuation),
    );
    assert_eq!(status, 502, "{refused}");
    assert_eq!(refused["error"]["code"], "upstream_authentication_rejected");
    wait_for_health(data, 503);

    let (status, enabled) = request(
        admin,
        "PUT",
        "/api/accounts/account-b",
        Some(ADMIN),
        Some(json!({
            "mode": "enabled", "revision": 1,
        })),
    );
    assert_eq!(status, 200, "{enabled}");
    assert_eq!(request(admin, "GET", "/health/ready", None, None).0, 200);
    let (status, fast) = request(
        admin,
        "PUT",
        &format!("/api/keys/{key_id}/fast-mode"),
        Some(ADMIN),
        Some(json!({"revision": issued["key"]["revision"], "fastMode":true})),
    );
    assert_eq!(status, 200, "{fast}");
    let mut stream = query;
    stream["stream"] = json!(true);
    let (status, headers, second) =
        request_with_headers(data, "POST", "/v1/responses", Some(key), Some(stream));
    assert_eq!(status, 200, "{second}");
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("content-type: text/event-stream")
    );
    let sse = second.as_str().unwrap();
    assert!(sse.contains("response.completed"));
    assert!(sse.contains("resp_synth_3"));

    let (status, image) = request(
        data,
        "POST",
        "/v1/images/generations",
        Some(key),
        Some(json!({"prompt": "synthetic"})),
    );
    assert_eq!(status, 200, "{image}");
    assert_eq!(image["data"].as_array().unwrap().len(), 1);

    let mut revision = enabled["account"]["revision"].as_i64().unwrap();
    for (index, (path, body)) in [
        (
            "/v1/responses",
            json!({"model": "synth-text", "input": "synthetic-hold"}),
        ),
        (
            "/backend-api/codex/images/edits",
            json!({"prompt": "synthetic-hold"}),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        thread::scope(|scope| {
            let pending = scope.spawn(move || request(data, "POST", path, Some(key), Some(body)));
            let deadline = Instant::now() + WAIT;
            while recorded.lock().unwrap().len() < index + 5 {
                assert!(
                    Instant::now() < deadline,
                    "waiting for held loopback request"
                );
                thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(active(admin), 1);
            let force = || {
                request(
                    admin,
                    "POST",
                    "/api/accounts/account-b/force-stop",
                    Some(ADMIN),
                    Some(json!({"revision": revision})),
                )
            };
            assert_eq!(force().0, 409);
            revision = mode(admin, "disabled", revision);
            let force = || {
                request(
                    admin,
                    "POST",
                    "/api/accounts/account-b/force-stop",
                    Some(ADMIN),
                    Some(json!({"revision": revision})),
                )
            };
            let (status, cancellation) = force();
            assert_eq!(status, 200, "{cancellation}");
            assert_eq!(cancellation["cancellationRequested"], 1);
            let (status, stopped) = pending.join().unwrap();
            assert_eq!(status, 503, "{stopped}");
            assert_eq!(stopped["error"]["code"], "account_force_stopped");
            let deadline = Instant::now() + WAIT;
            while active(admin) != 0 {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(force().1["cancellationRequested"], 0);
            revision = mode(admin, "enabled", revision);
        });
    }

    let session_request = |port, input: &str| {
        raw_request(
            port,
            "POST",
            "/v1/responses",
            &format!("Authorization: Bearer {key}\r\nSession-Id: synthetic-session\r\n"),
            &json!({"model":"synth-text","input":input}).to_string(),
        )
    };
    let (status, headers, first) = session_request(data, "metadata-first");
    assert_eq!(status, 200, "{first}");
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("\r\nx-codex-turn-state: state-first"),
        "{headers}"
    );
    let continuation = json!({
        "model": "synth-text",
        "input": "metadata-continuation",
        "client_metadata": {"x-codex-turn-state": "state-later"}
    });
    let submit = |port, body| {
        request(
            port,
            "POST",
            "/backend-api/codex/responses",
            Some(key),
            Some(body),
        )
    };
    let (status, second) = submit(data, continuation.clone());
    assert_eq!(status, 200, "{second}");

    // Preserve the known owner across an orderly stop of the gateway.
    process.terminate();
    let (mut process, data, admin) = launch(root, port);
    let (status, continued) = submit(data, continuation.clone());
    assert_eq!(status, 200, "{continued}");
    // A fresh HTTP request carries only a session label, no continuation proof.
    let (status, _, fresh) = session_request(data, "after-restart");
    assert_eq!(status, 200, "{fresh}");
    let mut unknown = continuation.clone();
    unknown["client_metadata"]["x-codex-turn-state"] = json!("never-observed");
    let (status, refused) = submit(data, unknown);
    assert_eq!(status, 503, "{refused}");
    assert_eq!(refused["error"]["code"], "continuation_owner_unavailable");
    {
        let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let reason: String = db
            .query_row(
                "SELECT json_extract(admission_json,'$.routingReason')
             FROM attempts ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(reason, "affinity");
        let id = refused["error"]["request_id"].as_str().unwrap();
        let (reason, dispatched): (String, bool) = db
            .query_row(
                "SELECT reason, EXISTS(SELECT 1 FROM attempts WHERE request_id=?1)
                 FROM request_diagnostics WHERE request_id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(reason, "continuation_state_unknown");
        assert!(!dispatched);
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('turn_state_handoff','session_affinity_handoff')",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            0
        );
    }

    mode(admin, "disabled", revision);
    let (status, refused) = submit(data, continuation);
    assert_eq!(status, 503, "{refused}");
    assert_eq!(refused["error"]["code"], "continuation_owner_unavailable");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("once the account is available")
    );

    let (status, revoked) = request(
        admin,
        "PUT",
        &format!("/api/keys/{key_id}"),
        Some(ADMIN),
        Some(
            json!({"revision": fast["key"]["revision"], "enabled": false, "models": ["synth-text"],
             "limits": {"tokens": null, "active": 2}}),
        ),
    );
    assert_eq!(status, 200, "{revoked}");
    assert_eq!(request(data, "GET", "/v1/models", Some(key), None).0, 401);

    process.terminate();
    stop.send(()).unwrap();
    worker.join().unwrap();
    assert_eq!(
        *recorded.lock().unwrap(),
        [
            "account-a",
            "account-a",
            "account-b",
            "account-b",
            "account-b",
            "account-b",
            "account-b",
            "account-b",
            "account-b",
            "account-b"
        ]
    );

    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        19
    );
    let reasons: Vec<String> = db.prepare("SELECT json_extract(admission_json,'$.routingReason') FROM attempts ORDER BY rowid LIMIT 2").unwrap()
        .query_map([], |row| row.get(0)).unwrap().collect::<Result<_,_>>().unwrap();
    assert_eq!(reasons, ["only_ready", "bound"]);
    let first: String = db
        .query_row(
            "SELECT outcome_json FROM attempts ORDER BY rowid LIMIT 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let first: Value = serde_json::from_str(&first).unwrap();
    assert!(first["metrics"]["preparationMilliseconds"].is_number());
    assert!(first["metrics"]["queueMilliseconds"].is_number());
    assert!(first["metrics"]["connectMilliseconds"].is_number());
    assert_eq!(first["metrics"]["connectionReused"], false);
    let sources: Vec<(String, String)> = db.prepare("SELECT json_extract(admission_json,'$.client.kind'),json_extract(admission_json,'$.client.transport') FROM attempts ORDER BY rowid").unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().collect::<Result<_,_>>().unwrap();
    assert_eq!(sources[0], ("non_codex".into(), "http".into()));
    assert_eq!(sources[3].1, "images");
    assert!(first["firstTokenMilliseconds"].is_number());
    assert_eq!(
        first["firstTokenMilliseconds"],
        first["firstTextMilliseconds"]
    );
    let mut query = db
        .prepare(
            "SELECT identity,key_id,state,usage_json,outcome_json FROM attempts ORDER BY rowid",
        )
        .unwrap();
    let rows: Vec<_> = query
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(rows.len(), 10);
    for (index, (account, ledger_key, state, usage, outcome)) in rows.iter().enumerate() {
        assert_eq!(
            account,
            [
                "account-a",
                "account-a",
                "account-b",
                "account-b",
                "account-b",
                "account-b",
                "account-b",
                "account-b",
                "account-b",
                "account-b"
            ][index]
        );
        assert_eq!(ledger_key, key_id);
        let outcome: Value = serde_json::from_str(outcome).unwrap();
        if index == 1 {
            assert_eq!(outcome["failure"], "authentication_rejected");
        } else if (4..6).contains(&index) {
            assert_eq!(state, "unknown");
            assert_eq!(outcome["failure"], "account_unavailable");
        } else if index == 3 {
            assert_eq!(state, "settled");
            assert_eq!(outcome["kind"], "succeeded");
            let usage: Value = serde_json::from_str(usage.as_ref().unwrap()).unwrap();
            assert_eq!(usage["imageInputTokens"], 2);
            assert_eq!(usage["imageOutputTokens"], 3);
        } else {
            assert_eq!(state, "settled");
            assert_eq!(outcome["kind"], "succeeded");
            let usage: Value = serde_json::from_str(usage.as_ref().unwrap()).unwrap();
            assert_eq!(usage["inputTokens"], 5);
            assert_eq!(usage["outputTokens"], 3);
        }
    }
    assert_eq!(
        db.query_row(
            "SELECT auth_rejected_version FROM account_health WHERE account_id='account-a'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        1
    );
    let key_events = db
        .prepare("SELECT action FROM key_events WHERE key_id=? ORDER BY revision")
        .unwrap()
        .query_map([key_id], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(key_events, ["create", "fast_mode", "disable"]);
}

fn seed_account(
    database: &Database,
    cipher: &AccountCredentialCipher,
    port: u16,
    id: &str,
    (mode, auth, intent): (&str, &str, Option<&str>),
    now: i64,
) {
    let namespace = namespace(id, port);
    let token = token(id, now + 7200);
    let credential = AccountCredential::new(
        token.clone(),
        "synthetic-refresh-token".into(),
        Some(token),
        now + 7200,
    )
    .unwrap();
    let context = AccountCredentialContext::new(id, &namespace, 1).unwrap();
    let sealed = cipher.seal(&credential, &context).unwrap();
    database
        .connection()
        .execute(
            "INSERT INTO accounts VALUES(?,?,1,1,?,?,?,?,?,NULL)",
            params![id, namespace, mode, auth, sealed, intent, now],
        )
        .unwrap();
}

fn active(admin: u16) -> u64 {
    let (status, accounts) = request(admin, "GET", "/api/accounts", Some(ADMIN), None);
    assert_eq!(status, 200, "{accounts}");
    accounts["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|account| account["id"] == "account-b")
        .unwrap()["inFlight"]
        .as_u64()
        .unwrap()
}

fn mode(admin: u16, mode: &str, revision: i64) -> i64 {
    mode_for(admin, "account-b", mode, revision)
}

fn mode_for(admin: u16, account: &str, mode: &str, revision: i64) -> i64 {
    let (status, response) = request(
        admin,
        "PUT",
        &format!("/api/accounts/{account}"),
        Some(ADMIN),
        Some(json!({"revision": revision, "mode": mode})),
    );
    assert_eq!(status, 200, "{response}");
    response["account"]["revision"].as_i64().unwrap()
}

fn private(path: &Path, value: &str) {
    fs::write(path, value).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
}

fn namespace(id: &str, port: u16) -> String {
    let realm = format!("http://127.0.0.1:{port}");
    let scope = [
        "https://chatgpt.com/backend-api/codex",
        "codex-subscription",
        &realm,
        CLIENT,
        id,
        id,
    ];
    let encoded = serde_json::to_string(&scope).unwrap().replace('/', "\\/");
    format!("subscription-{:x}", Sha256::digest(encoded))
}

fn token(id: &str, expires: i64) -> String {
    let claims = json!({
        "iss": "https://auth.openai.com", "aud": CLIENT, "sub": id, "exp": expires,
        "https://api.openai.com/auth": {"chatgpt_account_id": id},
    });
    format!(
        "{}.{}.{}",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#),
        URL_SAFE_NO_PAD.encode(claims.to_string()),
        URL_SAFE_NO_PAD.encode(b"synthetic")
    )
}

struct Gateway(Child);

impl Gateway {
    fn terminate(&mut self) {
        assert!(
            Command::new("/bin/kill")
                .args(["-TERM", &self.0.id().to_string()])
                .status()
                .unwrap()
                .success()
        );
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                assert!(status.success());
                break;
            }
            assert!(Instant::now() < deadline, "gateway did not shut down");
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn launch(root: &Path, upstream: u16) -> (Gateway, u16, u16) {
    launch_with_stderr(root, Some(upstream), Stdio::inherit())
}

fn launch_with_stderr(root: &Path, upstream: Option<u16>, stderr: Stdio) -> (Gateway, u16, u16) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "managed_process::child", "--nocapture"])
        .env_clear()
        .env(
            "CODEXONE_MANAGED_TEST_PORT",
            upstream.unwrap_or(0).to_string(),
        )
        .env("CODEXONE_LOCAL_CONTROL", root.join("control"))
        .env("CODEXONE_DATA_DIRECTORY", root.join("state"))
        .env("CODEXONE_DATA_PORT", "0")
        .env("CODEXONE_ADMIN_PORT", "0")
        .stdout(Stdio::piped())
        .stderr(stderr);
    if upstream.is_some() {
        command
            .env("CODEXONE_ACCOUNT_POOL_CONFIG", root.join("pool.json"))
            .env("CODEXONE_ACCOUNT_MASTER_KEY_FILE", root.join("master"))
            .env("CODEXONE_ADMIN_TOKEN_FILE", root.join("admin"));
    }
    if std::env::var_os("CODEXONE_TEST_MANAGED_SPA").is_some() {
        let bundle = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/dist")
            .canonicalize()
            .unwrap();
        command.env("CODEXONE_WEB_DIRECTORY", bundle);
    }
    let mut gateway = Gateway(command.spawn().unwrap());
    let stdout = gateway.0.stdout.take().unwrap();
    let (report, lines) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some((_, listening)) = line.split_once("LISTENING ") {
                let (plane, address) = listening.split_once(' ').unwrap();
                let (_, port) = address.rsplit_once(':').unwrap();
                if report
                    .send((plane.to_owned(), port.parse::<u16>().unwrap()))
                    .is_err()
                {
                    break;
                }
            }
        }
    });
    let mut ports = std::collections::HashMap::new();
    for _ in 0..2 {
        let (plane, port) = lines.recv_timeout(WAIT).unwrap();
        ports.insert(plane, port);
    }
    (gateway, ports["data"], ports["admin"])
}

fn request(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (u16, Value) {
    let (status, _, value) = request_with_headers(port, method, path, token, body);
    (status, value)
}

fn request_with_headers(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (u16, String, Value) {
    let body = body.map_or_else(String::new, |body| body.to_string());
    let authorization = token.map_or_else(String::new, |token| {
        format!("Authorization: Bearer {token}\r\n")
    });
    raw_request(port, method, path, &authorization, &body)
}

fn raw_request(
    port: u16,
    method: &str,
    path: &str,
    headers: &str,
    body: &str,
) -> (u16, String, Value) {
    let mut socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    write!(socket, "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    let header_lower = head.to_ascii_lowercase();
    let parse = |bytes: &[u8]| {
        if header_lower.contains("content-type: text/event-stream") {
            Value::String(String::from_utf8(bytes.to_vec()).unwrap())
        } else {
            serde_json::from_slice(bytes).unwrap()
        }
    };
    let value = if header_lower.contains("transfer-encoding: chunked") {
        let mut remaining = body;
        let mut bytes = Vec::new();
        loop {
            let (size, chunk) = remaining.split_once("\r\n").unwrap();
            let size = usize::from_str_radix(size, 16).unwrap();
            if size == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk.as_bytes()[..size]);
            remaining = &chunk[size + 2..];
        }
        parse(&bytes)
    } else if header_lower.contains("content-type: text/event-stream") {
        parse(body.as_bytes())
    } else {
        serde_json::from_str(body).unwrap_or(Value::Null)
    };
    (status, head.to_owned(), value)
}

fn wait_for_health(port: u16, wanted: u16) {
    let deadline = Instant::now() + WAIT;
    while request(port, "GET", "/health/ready", None, None).0 != wanted {
        assert!(
            Instant::now() < deadline,
            "pool readiness failed to converge"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

fn serve(mut socket: TcpStream, capture: &Mutex<Vec<String>>) {
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    let mut reader = BufReader::new(&mut socket);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut head).unwrap(), 0);
    }
    let fields: std::collections::HashMap<_, _> = head
        .lines()
        .filter_map(|line| line.split_once(": "))
        .map(|(name, value)| (name.to_ascii_lowercase(), value))
        .collect();
    if head.starts_with("GET /backend-api/wham/usage ") {
        write_response(&mut socket, "200 OK", "application/json", "{}");
        return;
    }
    let image = head.starts_with("POST /backend-api/codex/images/");
    assert!(image || head.starts_with("POST /backend-api/codex/responses "));
    let account = fields["chatgpt-account-id"];
    assert!(fields["authorization"].starts_with("Bearer ey"));
    let mut body = vec![0; fields["content-length"].parse().unwrap()];
    reader.read_exact(&mut body).unwrap();
    let request: Value = serde_json::from_slice(&body).unwrap();
    let index = {
        let mut capture = capture.lock().unwrap();
        capture.push(account.to_owned());
        capture.len()
    };
    if (5..=6).contains(&index) {
        assert!(if image {
            request["prompt"] == "synthetic-hold"
        } else {
            request["input"][0]["content"] == "synthetic-hold"
        });
        let mut end = [0];
        assert_eq!(
            reader.read(&mut end).unwrap(),
            0,
            "upstream did not close after force-stop"
        );
        return;
    }
    if image {
        assert_eq!(request["model"], "synth-image");
        let body = json!({"created": 1, "data": [
            {"b64_json":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQUDBgAAABBQBh3ab18QAAAABJRU5ErkJggg=="}
        ], "usage": {"input_tokens": 2, "output_tokens": 3, "input_tokens_details": {"text_tokens":1,"image_tokens":1}}});
        write_response(&mut socket, "200 OK", "application/json", &body.to_string());
        return;
    }
    assert_eq!(request["stream"], true);
    assert_eq!(request["store"], false);
    assert_eq!(request["model"], "synth-text");
    if index == 1 {
        assert_eq!(request["service_tier"], "flex");
    }
    if index == 3 {
        assert_eq!(request["service_tier"], "priority");
    }
    if index == 2 {
        assert_eq!(request["input"][0]["id"], "msg_synth_1");
        write_response(
            &mut socket,
            "401 Unauthorized",
            "application/json",
            r#"{"error":{"code":"synthetic"}}"#,
        );
        return;
    }
    let response = json!({
        "id": format!("resp_synth_{index}"), "object": "response", "status": "completed",
        "model": "synth-text", "output": [{"type": "message", "id": format!("msg_synth_{index}"), "role": "assistant", "content": []}],
        "usage": {"input_tokens": 5, "output_tokens": 3, "input_tokens_details": {"cached_tokens": 0}}
    });
    let created = json!({"type": "response.created", "response": {
        "id": response["id"], "status": "in_progress", "output": []
    }});
    let event = json!({"type": "response.completed", "response": response});
    let (before_created, after_created) = if request["input"][0]["content"] == "metadata-first" {
        let first = json!({"type": "response.metadata",
            "headers": {"x-codex-turn-state": "state-first"}});
        let later = json!({"type": "codex.response.metadata",
            "headers": {"x-codex-turn-state": ["state-later"]}});
        (format!("data: {first}\n\n"), format!("data: {later}\n\n"))
    } else {
        (String::new(), String::new())
    };
    let delta = json!({"type":"response.output_text.delta","response_id":response["id"],"delta":"synthetic"});
    let sse = format!(
        "{before_created}data: {created}\n\n{after_created}data: {delta}\n\ndata: {event}\n\n"
    );
    write_response(&mut socket, "200 OK", "text/event-stream", &sse);
}

fn write_response(socket: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    write!(socket, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
}

#[test]
fn websocket_pool_keeps_connection_owner_and_force_stops_active_and_idle_work() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let master = "66".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        &json!({
            "models": [{"id": "synth-text", "inputMicrosPerMillion": 1000000,
                "outputMicrosPerMillion": 1000000}],
            "reservedMicros": 10, "upstreamTransport": "websocket",
        })
        .to_string(),
    );
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    upstream.set_nonblocking(true).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let path = state.join("core.sqlite");
    let database = Database::open_or_create(&path).unwrap();
    let now = unix_time();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    for (id, mode) in [("account-a", "enabled"), ("account-b", "disabled")] {
        seed_account(&database, &cipher, port, id, (mode, "ready", None), now);
    }
    drop(database);

    let (report, requests) = mpsc::channel();
    let (stop, stopping) = mpsc::channel::<()>();
    let worker = thread::spawn(move || {
        let mut connections = Vec::new();
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        while matches!(stopping.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            match upstream.accept() {
                Ok((socket, _)) => {
                    let report = report.clone();
                    let count = count.clone();
                    connections.push(thread::spawn(move || {
                        serve_ws(socket, &count, report, None)
                    }));
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("synthetic WebSocket upstream: {error}"),
            }
        }
        for connection in connections {
            connection.join().unwrap();
        }
    });
    let (mut process, data, admin) = launch(root, port);
    let (status, issued) = request(
        admin,
        "POST",
        "/api/keys",
        Some(ADMIN),
        Some(
            json!({"principal": "synthetic-client", "models": ["synth-text"],
            "limits": {"tokens": null, "active": 4}}),
        ),
    );
    assert_eq!(status, 201, "{issued}");
    let key = issued["secret"].as_str().unwrap();
    let set_scope = |revision, ids: &[&str]| {
        let (status, result) = request(
            admin,
            "PUT",
            "/api/models/scopes",
            Some(ADMIN),
            Some(
                json!({"revision":revision,"changes":[{"model":"synth-text","routeAccounts":ids}]}),
            ),
        );
        assert_eq!(status, 200, "{result}");
        assert_eq!(result["active"][0]["routeAccounts"], json!(ids));
    };
    set_scope(0, &["account-a"]);
    let mut active_socket = dial_ws(data, key);
    assert!(
        requests.try_recv().is_err(),
        "upgrade dispatched before a create"
    );
    ws_create(&mut active_socket, "initial", None);
    let first_event = ws_event(&mut active_socket);
    let initial = requests.recv_timeout(WAIT);
    assert_eq!(
        first_event["type"], "response.completed",
        "{first_event}, provider {initial:?}"
    );
    let initial = initial.unwrap();
    assert_eq!(initial, ("account-a".into(), "initial".into(), 1));
    let late_metadata = ws_event(&mut active_socket);
    assert_eq!(late_metadata["type"], "response.metadata");
    assert_eq!(
        late_metadata["headers"]["x-codex-turn-state"],
        "state-late-ws"
    );
    assert_pool_admission_retry_after(&path, data, key, &mut active_socket);
    assert!(
        requests.try_recv().is_err(),
        "a rejected turn reached the provider"
    );
    let mut idle = dial_ws(data, key);
    ws_create(&mut idle, "idle", None);
    assert_eq!(ws_event(&mut idle)["type"], "response.completed");
    assert_eq!(
        requests.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "idle".into(), 2)
    );

    let revision_a = mode_for(admin, "account-a", "draining", 1);
    let revision_b = mode_for(admin, "account-b", "enabled", 1);
    // A drains existing work. Only the expanded range lets a new request reach B.
    let bridge = || {
        request(
            data,
            "POST",
            "/v1/responses",
            Some(key),
            Some(json!({"model": "synth-text", "input": "bridge"})),
        )
    };
    assert_eq!(bridge().0, 503);
    assert!(requests.try_recv().is_err());
    set_scope(1, &["account-a", "account-b"]);
    let (status, bridged) = bridge();
    assert_eq!(status, 200, "{bridged}");
    assert_eq!(
        requests.recv_timeout(WAIT).unwrap(),
        ("account-b".into(), "bridge".into(), 3)
    );

    let continued = json!({
        "type": "response.create", "model": "synth-text", "input": "pinned",
        "stream_id": "additional-lane",
        "client_metadata": {"x-codex-turn-state": "state-late-ws"}
    });
    active_socket
        .send(Message::text(continued.to_string()))
        .unwrap();
    assert_eq!(ws_event(&mut active_socket)["stream_id"], "additional-lane");
    assert_eq!(
        requests.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "pinned".into(), initial.2)
    );

    // This state came from a different pool account. A socket fixed to A cannot use it.
    let misrouted = json!({"type": "response.create", "model": "synth-text", "input": "misrouted",
        "client_metadata": {"x-codex-turn-state": "state-account-b"}});
    active_socket
        .send(Message::text(misrouted.to_string()))
        .unwrap();
    assert_eq!(
        ws_event(&mut active_socket)["error"]["code"],
        "continuation_owner_unavailable"
    );
    assert!(requests.try_recv().is_err());

    ws_create(&mut active_socket, "hold-native", None);
    assert_eq!(ws_event(&mut active_socket)["type"], "response.created");
    assert_eq!(
        requests.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "hold-native".into(), 1)
    );
    let revision_a = mode_for(admin, "account-a", "disabled", revision_a);
    assert_eq!(force(admin, "account-a", revision_a), 1);
    assert_eq!(
        ws_event(&mut active_socket)["error"]["code"],
        "account_force_stopped"
    );
    assert!(active_socket.read().unwrap().is_close());
    assert!(
        idle.read().unwrap().is_close(),
        "an idle fixed socket survived force-stop"
    );

    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            request(
                data,
                "POST",
                "/v1/responses",
                Some(key),
                Some(json!({"model": "synth-text", "input": "hold-bridge"})),
            )
        });
        assert_eq!(
            requests.recv_timeout(WAIT).unwrap(),
            ("account-b".into(), "hold-bridge".into(), 4)
        );
        let disabled = mode_for(admin, "account-b", "disabled", revision_b);
        assert_eq!(force(admin, "account-b", disabled), 1);
        let (status, stopped) = pending.join().unwrap();
        assert_eq!(status, 503, "{stopped}");
        assert_eq!(stopped["error"]["code"], "account_force_stopped");
    });

    let mut unavailable = dial_ws(data, key);
    ws_create(&mut unavailable, "disabled pool", None);
    let event = ws_event(&mut unavailable);
    assert_eq!(event["status"], 503);
    assert_eq!(event["error"]["code"], "account_unavailable");
    assert!(event.get("headers").is_none(), "{event}");
    drop(unavailable);

    process.terminate();
    let (mut process, data, _) = launch(root, port);
    for state in ["state-late-ws", "state-account-b"] {
        let (status, refused) = request(
            data,
            "POST",
            "/backend-api/codex/responses",
            Some(key),
            Some(json!({
                "model": "synth-text",
                "input": "synthetic-restart",
                "client_metadata": {"x-codex-turn-state": state}
            })),
        );
        assert_eq!(status, 503, "{refused}");
        assert_eq!(refused["error"]["code"], "continuation_owner_unavailable");
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("once the account is available"),
            "{refused}"
        );
    }
    process.terminate();
    stop.send(()).unwrap();
    worker.join().unwrap();
    assert!(
        requests.try_recv().is_err(),
        "a stopped request was replayed"
    );
    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let late_bindings: i64 = db
        .query_row(
            "SELECT count(*) FROM bindings WHERE raw_id IN
                ('item_late_terminal', 'call_late_terminal', 'item_late_event', 'call_late_event')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(late_bindings, 0);
    let mut rows = db
        .prepare("SELECT identity, state, json_extract(outcome_json, '$.failure') FROM attempts ORDER BY rowid")
        .unwrap();
    assert_eq!(
        rows.query_map([], |row| Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?
        )))
        .unwrap()
        .map(Result::unwrap)
        .collect::<Vec<_>>(),
        [
            ("account-a".into(), "settled".into(), None),
            ("account-a".into(), "settled".into(), None),
            ("account-b".into(), "settled".into(), None),
            ("account-a".into(), "settled".into(), None),
            (
                "account-a".into(),
                "unknown".into(),
                Some("account_unavailable".into())
            ),
            (
                "account-b".into(),
                "unknown".into(),
                Some("account_unavailable".into())
            ),
        ]
    );
}

fn assert_pool_admission_retry_after(
    path: &Path,
    data: u16,
    key: &str,
    pinned: &mut WebSocket<TcpStream>,
) {
    let db = Connection::open(path).unwrap();
    db.busy_timeout(WAIT).unwrap();
    let until = unix_time() + 30;
    let deadline = Instant::now() + WAIT;
    while db
        .execute(
            "INSERT INTO account_model_health (account_id,model,until_epoch,failure)
             SELECT 'account-a','synth-text',?1,'upstream_unavailable'
             WHERE EXISTS(SELECT 1 FROM attempts WHERE state='settled')",
            [until],
        )
        .unwrap()
        == 0
    {
        assert!(
            Instant::now() < deadline,
            "waiting for the initial turn to settle"
        );
        thread::sleep(Duration::from_millis(5));
    }
    let assert_remaining = |retry: &str, before| {
        let after = unix_time();
        assert!(until - after > 15);
        // ceil(integer deadline - fractional wall time) is deadline - floor(wall time).
        // Allow crossing a wall-clock second during the socket round trip.
        let remaining = retry.parse::<i64>().unwrap();
        assert!((until - after..=until - before).contains(&remaining));
    };
    let http = || {
        request_with_headers(
            data,
            "POST",
            "/v1/responses",
            Some(key),
            Some(json!({"model": "synth-text", "input": "synthetic denied"})),
        )
    };
    let retry_header = |headers: &str| {
        headers
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("retry-after"))
            .map(|(_, value)| value.trim().to_owned())
    };
    let before = unix_time();
    let (status, headers, error) = http();
    assert_eq!(
        (status, error["error"]["code"].as_str()),
        (503, Some("account_unavailable"))
    );
    assert_remaining(&retry_header(&headers).expect("HTTP Retry-After"), before);

    let mut fresh = dial_ws(data, key);
    for socket in [&mut fresh, pinned] {
        let before = unix_time();
        ws_create(socket, "synthetic denied", Some("cooldown"));
        let event = ws_event(socket);
        assert_eq!(event["type"], "error");
        assert_eq!(event["status"], 503);
        assert_eq!(event["stream_id"], "cooldown");
        assert_eq!(event["error"]["code"], "account_unavailable");
        assert!(event["error"].get("headers").is_none(), "{event}");
        assert_remaining(
            event["headers"]["retry-after"]
                .as_str()
                .expect("WS Retry-After"),
            before,
        );
    }

    db.execute(
        "UPDATE account_model_health SET failure='rate_limited'
         WHERE account_id='account-a' AND model='synth-text'",
        [],
    )
    .unwrap();
    let (status, headers, error) = http();
    assert_eq!(
        (status, error["error"]["code"].as_str()),
        (503, Some("account_unavailable"))
    );
    assert_eq!(retry_header(&headers), None);
    let mut fresh = dial_ws(data, key);
    ws_create(&mut fresh, "synthetic denied", None);
    let event = ws_event(&mut fresh);
    assert_eq!(event["status"], 503);
    assert_eq!(event["error"]["code"], "account_unavailable");
    assert!(event.get("headers").is_none(), "{event}");
    db.execute(
        "DELETE FROM account_model_health WHERE account_id='account-a' AND model='synth-text'",
        [],
    )
    .unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM attempts", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

fn force(admin: u16, account: &str, revision: i64) -> u64 {
    let (status, response) = request(
        admin,
        "POST",
        &format!("/api/accounts/{account}/force-stop"),
        Some(ADMIN),
        Some(json!({"revision": revision})),
    );
    assert_eq!(status, 200, "{response}");
    response["cancellationRequested"].as_u64().unwrap()
}

fn dial_ws(port: u16, key: &str) -> WebSocket<TcpStream> {
    let socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    let mut request = format!("ws://127.0.0.1:{port}/backend-api/codex/responses")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {key}").parse().unwrap());
    client(request, socket).unwrap().0
}

fn ws_create(socket: &mut WebSocket<TcpStream>, prompt: &str, lane: Option<&str>) {
    let mut event = json!({"type": "response.create", "model": "synth-text", "input": prompt});
    if let Some(lane) = lane {
        event["stream_id"] = json!(lane);
    }
    socket.send(Message::text(event.to_string())).unwrap();
}

fn ws_event(socket: &mut WebSocket<TcpStream>) -> Value {
    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap()
}

// Tungstenite fixes the callback's rejection type to an HTTP response.
#[allow(clippy::result_large_err)]
fn serve_ws(
    mut socket: TcpStream,
    counter: &std::sync::atomic::AtomicUsize,
    report: mpsc::Sender<(String, String, usize)>,
    rates_gate: Option<Arc<(Mutex<bool>, std::sync::Condvar)>>,
) {
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    let request_line = peek_request_line(&socket);
    if request_line.starts_with("GET /backend-api/wham/") {
        let mut reader = BufReader::new(&mut socket);
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") {
            if reader.read_line(&mut head).unwrap() == 0 {
                return;
            }
        }
        write_response(&mut socket, "200 OK", "application/json", "{}");
        return;
    }
    let index = counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let mut account = String::new();
    let mut socket = accept_hdr(
        socket,
        |request: &server::Request, mut response: server::Response| {
            account = request.headers()["chatgpt-account-id"]
                .to_str()
                .unwrap()
                .to_owned();
            assert!(matches!(account.as_str(), "account-a" | "account-b"));
            assert!(
                request.headers()["authorization"]
                    .to_str()
                    .unwrap()
                    .starts_with("Bearer ey")
            );
            response.headers_mut().insert(
                "x-codex-turn-state",
                format!("state-{account}").parse().unwrap(),
            );
            Ok(response)
        },
    )
    .unwrap();
    let mut turn = 0;
    while let Ok(Message::Text(input)) = socket.read() {
        let event: Value = serde_json::from_str(input.as_str()).unwrap();
        assert_eq!(event["type"], "response.create");
        let prompt = event["input"][0]["content"].as_str().unwrap();
        match prompt {
            "hold-rate" => assert_eq!(event["service_tier"], "flex"),
            "new-rate-native" => {
                assert_eq!(
                    event["previous_response_id"],
                    format!("resp_pool_{index}_{turn}")
                );
                assert_eq!(event["service_tier"], "priority");
            }
            "rate-native-fast-off" => {
                assert_eq!(
                    event["previous_response_id"],
                    format!("resp_pool_{index}_{turn}")
                );
                assert_eq!(event["service_tier"], "flex");
            }
            "new-rate-bridge" => assert_eq!(event["service_tier"], "priority"),
            _ => {}
        }
        report
            .send((account.clone(), prompt.into(), index))
            .unwrap();
        turn += 1;
        if prompt == "hold-bridge" {
            continue;
        }
        if prompt == "hold-rate" {
            let id = format!("resp_pool_{index}_{turn}");
            let created = json!({"type":"response.created", "response":{"id":id,"status":"in_progress","output":[]}});
            socket.send(Message::text(created.to_string())).unwrap();
            let (ready, changed) = rates_gate.as_ref().expect("rate gate").as_ref();
            let (released, _) = changed
                .wait_timeout_while(ready.lock().unwrap(), WAIT, |ready| !*ready)
                .unwrap();
            assert!(*released, "rate update did not release held turn");
        }
        let held = prompt == "hold-native";
        let mut reply = json!({
            "type": if held { "response.created" } else { "response.completed" },
            "response": {
                "id": format!("resp_pool_{index}_{turn}"),
                "status": if held { "in_progress" } else { "completed" },
                "output": [],
                "usage": if held { Value::Null } else {
                    json!({"input_tokens": 5, "output_tokens": 3, "input_tokens_details": {"cached_tokens": 0}})
                }
            }
        });
        if prompt == "hold-rate" {
            reply["response"]["service_tier"] = json!("default");
        }
        if prompt == "new-rate-native" || prompt == "new-rate-bridge" {
            let created = json!({"type":"response.created","response":{"id":reply["response"]["id"],"status":"in_progress","output":[]}});
            socket.send(Message::text(created.to_string())).unwrap();
            for kind in [
                "response.reasoning_text.delta",
                "response.output_text.delta",
            ] {
                let delta =
                    json!({"type":kind,"delta":"synthetic","response_id":reply["response"]["id"]});
                socket.send(Message::text(delta.to_string())).unwrap();
            }
        }
        if prompt == "new-rate-native" {
            reply["response"]["service_tier"] = json!("fast");
        }
        if let Some(lane) = event.get("stream_id") {
            reply["stream_id"] = lane.clone();
        }
        socket.send(Message::text(reply.to_string())).unwrap();
        if prompt == "initial" {
            let late_item = json!({"type": "function_call", "id": "item_late_terminal",
                "call_id": "call_late_terminal", "name": "synthetic", "arguments": "{}"});
            let mut late_terminal = reply.clone();
            late_terminal["response"]["output"] = json!([late_item]);
            socket
                .send(Message::text(late_terminal.to_string()))
                .unwrap();
            let late_output = json!({"type": "response.output_item.done",
                "response_id": reply["response"]["id"], "item": {"type": "function_call",
                    "id": "item_late_event", "call_id": "call_late_event",
                    "name": "synthetic", "arguments": "{}"}});
            socket.send(Message::text(late_output.to_string())).unwrap();

            let metadata = json!({"type": "response.metadata",
                "response_id": reply["response"]["id"],
                "headers": {"x-codex-turn-state": "state-late-ws"}});
            socket.send(Message::text(metadata.to_string())).unwrap();
        }
    }
}

#[test]
fn account_history_uses_bounded_swift_compatible_reads_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let master = "57".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        r#"{"models":[{"id":"synth-text","inputMicrosPerMillion":0,"outputMicrosPerMillion":0}],"reservedMicros":10}"#,
    );
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let now = unix_time();
    let bucket = now / 300 * 300;
    let db_path = state.join("core.sqlite");
    let db = Database::open_or_create(&db_path).unwrap();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    for id in [
        "synth-history",
        "synth-empty",
        "synth-overflow",
        "synth-gaps",
    ] {
        seed_account(&db, &cipher, port, id, ("disabled", "ready", None), now);
    }
    let quota = json!({"trend":{
        "secondary":{"reset":bucket+300,"duration":3600,"samples":[[bucket-300,75]]}
    }});
    db.connection()
        .execute(
            "INSERT INTO account_quota VALUES('synth-history',?)",
            [quota.to_string()],
        )
        .unwrap();
    let tx = db.connection().unchecked_transaction().unwrap();
    let old = (now - 172_800) / 3600 * 3600;
    // Three adjacent five-minute samples in the same hour and quota chart bucket.
    let old = (0..12)
        .map(|n| old + n * 300)
        .find(|at| at / 1182 == (at + 600) / 1182 && at / 3600 == (at + 600) / 3600)
        .unwrap();
    let reset = bucket + 300;
    for (at, remaining) in [
        (old, 90),
        (old + 300, 85),
        (old + 600, 80),
        (bucket - 300, 74),
        (bucket, 73),
    ] {
        tx.execute(
            "INSERT INTO account_quota_cycle_samples VALUES('synth-history',0,?,?,?, ?,604800)",
            params![at / 300, at, remaining.to_string(), reset],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO account_credit_samples VALUES('synth-history',?,?,?)",
            params![at / 300, at, "12.500"],
        )
        .unwrap();
    }
    tx.execute(
        "WITH RECURSIVE buckets(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM buckets WHERE n<105123)
         INSERT INTO account_quota_cycle_samples
         SELECT 'synth-overflow',0,n,n*300,'10',31537500,31536000 FROM buckets",
        [],
    )
    .unwrap();
    tx.execute(
        "WITH RECURSIVE buckets(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM buckets WHERE n<1025)
         INSERT INTO account_quota_cycle_samples
         SELECT 'synth-gaps',0,n*4,n*1200,'10',1231200,1231200 FROM buckets",
        [],
    )
    .unwrap();
    tx.commit().unwrap();
    drop(db);

    let trend = "/api/accounts/synth-history/quota-trend";
    let week = "/api/accounts/synth-history/usage-credit-history?range=7d";
    let day = "/api/accounts/synth-history/usage-credit-history?range=24h";
    for _ in 0..2 {
        let (mut gateway, data, admin) = launch(root, port);
        let get = |path| request(admin, "GET", path, Some(ADMIN), None);
        assert_eq!(request(admin, "GET", trend, None, None).0, 401);
        assert_eq!(request(data, "GET", trend, Some(ADMIN), None).0, 404);
        let (status, history) = get(trend);
        assert_eq!(status, 200, "{history}");
        assert_eq!(history["primary"]["reset"], reset);
        assert_eq!(
            history["primary"]["samples"],
            json!([[bucket - 300, 74.0], [bucket, 73.0]])
        );
        assert_eq!(history["primary"]["historySampled"], true);
        assert_eq!(
            history["primary"]["historySegments"],
            json!([
                [[old, 90.0], [old + 600, 80.0]],
                [[bucket - 300, 74.0], [bucket, 73.0]]
            ])
        );
        assert_eq!(
            history["secondary"]["samples"],
            json!([[bucket - 300, 75.0]])
        );
        assert_eq!(
            get("/api/accounts/synth-empty/quota-trend"),
            (200, json!({}))
        );
        assert_eq!(
            get("/api/accounts/synth-empty/usage-credit-history?range=7d").1["segments"],
            json!([])
        );
        let (status, credits) = get(week);
        assert_eq!(status, 200, "{credits}");
        assert_eq!(
            credits["through"].as_i64().unwrap() - credits["from"].as_i64().unwrap(),
            604800
        );
        assert_eq!(
            credits["segments"],
            json!([
                [{"at":old,"balance":"12.500"},{"at":old+600,"balance":"12.500"}],
                [{"at":bucket-300,"balance":"12.500"},{"at":bucket,"balance":"12.500"}]
            ])
        );
        assert_eq!(get(day).1["segments"].as_array().unwrap().len(), 1);
        assert_eq!(get("/api/accounts/synth-history/quota-trend?").0, 400);
        assert_eq!(
            get("/api/accounts/synth-history/observation?unexpected=1").0,
            400
        );
        assert_eq!(
            get("/api/accounts/synth-history/usage-credit-history?range=7d&range=24h").0,
            400
        );
        assert_eq!(
            request(
                admin,
                "POST",
                "/api/accounts/synth-history/observe",
                Some(ADMIN),
                Some(json!({"model":"forbidden"}))
            )
            .0,
            400
        );
        let (status, capacity) = get("/api/accounts/synth-overflow/quota-trend");
        assert_eq!(status, 429, "{capacity}");
        assert_eq!(capacity["error"]["code"], "quota_trend_capacity");
        let (status, gaps) = get("/api/accounts/synth-gaps/quota-trend");
        assert_eq!(status, 200);
        let gaps = &gaps["primary"];
        assert_eq!(gaps["historyOmitted"], true);
        assert_eq!(gaps["historySampled"], false);
        let segments = gaps["historySegments"].as_array().unwrap();
        assert_eq!(segments.len(), 1024);
        assert_eq!(segments.first().unwrap(), &json!([[1200, 10.0]]));
        assert_eq!(segments.last().unwrap(), &json!([[1230000, 10.0]]));
        gateway.terminate();
    }
}

#[test]
fn quota_management_and_http_priming_survive_gateway_restart() {
    quota_management_and_priming_survive_gateway_restart("http");
}

#[test]
fn quota_management_and_websocket_priming_survive_gateway_restart() {
    quota_management_and_priming_survive_gateway_restart("websocket");
}

fn quota_management_and_priming_survive_gateway_restart(transport: &'static str) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let master = "55".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        &json!({
            "models": [{"id":"synth-text", "inputMicrosPerMillion":1, "outputMicrosPerMillion":1}],
            "reservedMicros":10, "upstreamTransport":transport
        })
        .to_string(),
    );
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    upstream.set_nonblocking(true).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let path = state.join("core.sqlite");
    let now = unix_time();
    let account = "synth-quota";
    let namespace = namespace(account, port);
    let access = token(account, now + 7200);
    let credential = AccountCredential::new(
        access.clone(),
        "synthetic-refresh".into(),
        Some(access),
        now + 7200,
    )
    .unwrap();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    let sealed = cipher
        .seal(
            &credential,
            &AccountCredentialContext::new(account, &namespace, 1).unwrap(),
        )
        .unwrap();
    let db = Database::open_or_create(&path).unwrap();
    db.connection()
        .execute(
            "INSERT INTO accounts VALUES(?,?,1,1,'enabled','ready',?,NULL,?,NULL)",
            params![account, namespace, sealed, now],
        )
        .unwrap();
    drop(db);

    let (stop, stopping) = mpsc::channel::<()>();
    let (records, observed) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut consumed = Vec::new();
        while matches!(stopping.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            match upstream.accept() {
                Ok((socket, _)) => quota_upstream(socket, &mut consumed, &records, transport),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(error) => panic!("synthetic quota upstream: {error}"),
            }
        }
        consumed
    });
    let priming = "/api/accounts/synth-quota/quota-priming";
    let reset = "/api/accounts/synth-quota/reset-credits";
    let reset_status = format!("{reset}/state");
    let reset_consume = format!("{reset}/consume");
    let reset_settings = format!("{reset}/settings");
    let (mut gateway, data, admin) = launch(root, port);
    assert_eq!(request(admin, "GET", priming, None, None).0, 401);
    assert_eq!(request(data, "GET", priming, Some(ADMIN), None).0, 404);
    assert_eq!(
        request(
            admin,
            "GET",
            &format!("{priming}?unexpected=1"),
            Some(ADMIN),
            None
        )
        .0,
        400
    );
    let (status, list) = reset_when_idle(|| request(admin, "GET", reset, Some(ADMIN), None));
    assert_eq!(status, 200, "{list}");
    assert_eq!(list["credits"][0]["id"], "synth-card");
    let (status, saved) = request(
        admin,
        "PUT",
        &reset_settings,
        Some(ADMIN),
        Some(json!({
            "revision":list["state"]["revision"], "autoUseBeforeExpiry":false, "leadMinutes":10,"retryCount":2
        })),
    );
    assert_eq!(status, 200, "{saved}");
    assert_eq!(saved["settings"]["leadHours"], 1);
    let (status, result) = reset_when_idle(|| {
        request(
            admin,
            "POST",
            &reset_consume,
            Some(ADMIN),
            Some(json!({"creditID":"synth-card"})),
        )
    });
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["code"], "unknown");
    assert_eq!(
        request(admin, "GET", &reset_status, Some(ADMIN), None).1["pending"],
        true
    );
    assert_eq!(request(admin, "PUT", "/api/models/rates", Some(ADMIN), Some(json!({
        "revision":0, "model":"synth-text", "inputMicrosPerMillion":2_000_000, "outputMicrosPerMillion":3_000_000,
    }))).0, 200);
    let (status, configured) = request(
        admin,
        "PUT",
        priming,
        Some(ADMIN),
        Some(json!({
            "revision":saved["revision"],"enabled":true,"model":null,"message":"start window"
        })),
    );
    assert_eq!(status, 200, "{configured}");
    assert_eq!(configured["defaultModel"], "synth-text");
    observed.recv_timeout(WAIT).unwrap();
    let deadline = Instant::now() + WAIT;
    loop {
        let (status, saved) = request(admin, "GET", priming, Some(ADMIN), None);
        assert_eq!(status, 200, "{saved}");
        if saved["lastResult"] == "success" {
            break;
        }
        assert!(Instant::now() < deadline, "priming did not settle: {saved}");
        thread::sleep(Duration::from_millis(10));
    }
    gateway.terminate();

    let (mut gateway, _, admin) = launch(root, port);
    assert_eq!(
        request(admin, "GET", priming, Some(ADMIN), None).1["lastResult"],
        "success"
    );
    let pending = request(admin, "GET", &reset_status, Some(ADMIN), None).1;
    assert_eq!(pending["pending"], true);
    assert_eq!(pending["pendingCreditID"], "synth-card");
    assert!(pending.get("requestID").is_none());
    assert_eq!(
        request(
            admin,
            "POST",
            &reset_consume,
            Some(ADMIN),
            Some(json!({"creditID":"synth-other"}))
        )
        .0,
        409
    );
    let (status, recovered) =
        reset_when_idle(|| request(admin, "POST", &reset_consume, Some(ADMIN), Some(json!({}))));
    assert_eq!(status, 200, "{recovered}");
    assert_eq!(recovered["code"], "already_redeemed");
    gateway.terminate();
    stop.send(()).unwrap();
    let consumed = worker.join().unwrap();
    assert_eq!(consumed.len(), 2);
    assert_eq!(consumed[0], consumed[1]);
    assert!(
        observed.try_recv().is_err(),
        "priming crossed the window barrier"
    );
    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let (mode, state, input, cost): (String, String, i64, i64) = db.query_row(
        "SELECT json_extract(admission_json,'$.mode'),state,json_extract(usage_json,'$.inputTokens'), estimated FROM attempts WHERE principal='internal:quota-priming'",
        [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).unwrap();
    assert_eq!(
        (mode.as_str(), state.as_str(), input, cost),
        ("priming", "settled", 5, 19)
    );
}

// Tungstenite fixes the callback's rejection type to an HTTP response.
#[allow(clippy::result_large_err)]
fn quota_upstream(
    mut socket: TcpStream,
    consumed: &mut Vec<Value>,
    observed: &mpsc::Sender<()>,
    transport: &str,
) {
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    if peek_request_line(&socket).starts_with("GET /backend-api/codex/responses ") {
        assert_eq!(transport, "websocket");
        let mut socket = accept_hdr(
            socket,
            |request: &server::Request, response: server::Response| {
                assert_eq!(request.headers()["chatgpt-account-id"], "synth-quota");
                assert!(
                    request.headers()["user-agent"]
                        .to_str()
                        .unwrap()
                        .starts_with("codex_cli_rs/")
                );
                assert!(request.headers().contains_key("authorization"));
                Ok(response)
            },
        )
        .unwrap();
        let body = ws_event(&mut socket);
        assert_eq!(body["type"], "response.create");
        assert!(
            body.get("generate").is_none(),
            "priming must run generation"
        );
        validate_priming_body(&body);
        observed.send(()).unwrap();
        socket
            .send(Message::text(priming_completed().to_string()))
            .unwrap();
        return;
    }
    let mut reader = BufReader::new(&mut socket);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        if reader.read_line(&mut head).unwrap() == 0 {
            return;
        }
    }
    let fields: std::collections::HashMap<_, _> = head
        .lines()
        .filter_map(|line| line.split_once(": "))
        .map(|(name, value)| (name.to_ascii_lowercase(), value))
        .collect();
    assert_eq!(fields["chatgpt-account-id"], "synth-quota");
    let path = head.split_ascii_whitespace().nth(1).unwrap();
    match path {
        "/backend-api/wham/usage" => {
            write_response(&mut socket, "200 OK", "application/json", &json!({
                "rate_limit":{"allowed":true,"limit_reached":false,"primary_window":{
                    "used_percent":0,"limit_window_seconds":18000,"reset_after_seconds":18000,"reset_at":unix_time()+18000
                }}
            }).to_string());
        }
        "/backend-api/wham/rate-limit-reset-credits" => {
            write_response(&mut socket, "200 OK", "application/json", &json!({
                "available_count":1,"credits":[{"id":"synth-card","status":"available","reset_type":"quota","granted_at":"2026-01-01T00:00:00Z"}]
            }).to_string());
        }
        "/backend-api/wham/rate-limit-reset-credits/consume" | "/backend-api/codex/responses" => {
            let mut bytes = vec![0; fields["content-length"].parse().unwrap()];
            reader.read_exact(&mut bytes).unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            if path.ends_with("/consume") {
                assert_eq!(body["credit_id"], "synth-card");
                assert!(uuid::Uuid::parse_str(body["redeem_request_id"].as_str().unwrap()).is_ok());
                consumed.push(body);
                if consumed.len() > 1 {
                    write_response(
                        &mut socket,
                        "200 OK",
                        "application/json",
                        r#"{"code":"already_redeemed","windows_reset":0}"#,
                    );
                }
                return;
            }
            assert_eq!(transport, "http");
            validate_priming_body(&body);
            assert!(fields["user-agent"].starts_with("codex_cli_rs/"));
            let completed = priming_completed();
            observed.send(()).unwrap();
            write_response(
                &mut socket,
                "200 OK",
                "text/event-stream",
                &format!("data: {completed}\n\n"),
            );
        }
        _ => panic!("unexpected synthetic route {path}"),
    }
}

// The startup scan and settings updates can briefly take the same reset slot
// used by the manual endpoints. Recheck only the API's bounded conflict result.
fn reset_when_idle(mut request: impl FnMut() -> (u16, Value)) -> (u16, Value) {
    let deadline = Instant::now() + WAIT;
    loop {
        let response = request();
        if response.0 != 409
            || response.1["error"]["code"] != "account_conflict"
            || Instant::now() >= deadline
        {
            return response;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn peek_request_line(socket: &TcpStream) -> String {
    let deadline = Instant::now() + WAIT;
    let mut bytes = [0; 1024];
    loop {
        let count = socket.peek(&mut bytes).unwrap();
        if let Some(newline) = bytes[..count].iter().position(|&byte| byte == b'\n') {
            return String::from_utf8(bytes[..newline].to_vec()).unwrap();
        }
        assert!(count > 0 && count < bytes.len() && Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    }
}

fn validate_priming_body(body: &Value) {
    assert_eq!(body["input"][0]["content"], "start window");
    assert_eq!(body["tools"], json!([]));
    assert_eq!(body["store"], false);
    assert_eq!(body["stream"], true);
}

fn priming_completed() -> Value {
    json!({"type":"response.completed","response":{
        "id":"resp_synth_priming","status":"completed","model":"synth-text","output":[],
        "usage":{"input_tokens":5,"output_tokens":3,"input_tokens_details":{"cached_tokens":0}}
    }})
}

#[test]
fn model_scopes_commit_once_and_reject_the_entire_batch_on_failure() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("state")).unwrap();
    let master = "6e".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        &json!({
            "models": (["synth-a", "synth-b"].map(|id| json!({
                "id": id, "inputMicrosPerMillion": 0, "outputMicrosPerMillion": 0
            }))),
            "reservedMicros": 10
        })
        .to_string(),
    );
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let path = root.join("state/core.sqlite");
    let db = Database::open_or_create(&path).unwrap();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    for id in ["account-a", "account-b"] {
        seed_account(
            &db,
            &cipher,
            port,
            id,
            ("disabled", "ready", None),
            unix_time(),
        );
    }
    drop(db);

    let (mut gateway, _, admin) = launch(root, port);
    let scopes = "/api/models/scopes";
    let put = |body| request(admin, "PUT", scopes, Some(ADMIN), Some(body));
    let get = |path| request(admin, "GET", path, Some(ADMIN), None).1;
    let first = json!({"model":"synth-a","routeAccounts":["account-a","account-b"]});
    let second = json!({"model":"synth-b","routeAccounts":["account-b"]});
    let batch = json!({"revision":0,"changes":[first,second]});
    assert_eq!(
        request(admin, "PUT", scopes, None, Some(batch.clone())).0,
        403
    );
    let origin = format!("Origin: http://127.0.0.1:{admin}\r\n");
    let (status, head, session) = raw_request(
        admin,
        "POST",
        "/api/session",
        &origin,
        &json!({"username":"admin","secret":ADMIN}).to_string(),
    );
    assert_eq!(status, 200);
    let cookie = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("set-cookie")
                .then(|| value.trim().split(';').next().unwrap())
        })
        .unwrap();
    let headers = format!("{origin}Cookie: {cookie}\r\n");
    let write = |headers: &str, body: &str| raw_request(admin, "PUT", scopes, headers, body);
    assert_eq!(
        write(&headers, &batch.to_string()).2["error"]["code"],
        "invalid_csrf"
    );
    let headers = format!(
        "{headers}X-Codexone-CSRF: {}\r\n",
        session["csrf"].as_str().unwrap()
    );
    let (status, _, saved) = write(&headers, &batch.to_string());
    assert_eq!(status, 200);
    assert_eq!(saved["revision"], 1);
    assert_eq!(saved["active"][0]["routeAccounts"], first["routeAccounts"]);
    assert_eq!(saved["active"][1]["account"], "account-b");
    assert_eq!(saved, get("/api/models"));
    let history = get("/api/models/history");
    assert_eq!(history["history"].as_array().unwrap().len(), 1);
    assert_eq!(history["history"][0]["revision"], 0);
    assert_eq!(put(batch).0, 409);
    let clear = json!({"model":"synth-a","routeAccounts":[]});
    for invalid in [
        clear.clone(),
        json!({"model":"missing","routeAccounts":[]}),
        json!({"model":"synth-b"}),
        json!({"model":"synth-b","routeAccounts":null}),
        json!({"model":"synth-b","routeAccounts":[],"extra":true}),
        json!({"model":"synth-b","routeAccounts":vec!["account-b";65]}),
        json!({"model":"synth-b","routeAccounts":["account-b","account-b"]}),
        json!({"model":"synth-b","routeAccounts":["missing"]}),
    ] {
        assert_eq!(put(json!({"revision":1,"changes":[clear,invalid]})).0, 400);
    }
    for invalid in [
        json!({"revision":1,"changes":[]}),
        json!({"revision":1,"changes":vec![clear.clone();33]}),
        json!({"revision":1,"changes":[clear],"extra":true}),
    ] {
        assert_eq!(put(invalid).0, 400);
    }
    let duplicate =
        r#"{"revision":1,"changes":[{"model":"synth-a","routeAccounts":[],"routeAccounts":[]}]}"#;
    assert_eq!(write(&headers, duplicate).0, 400);
    assert_eq!(write(&headers, &" ".repeat(8193)).0, 413);
    assert_eq!(get("/api/models"), saved);
    assert_eq!(get("/api/models/history"), history);
    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let stored: String = db
        .query_row(
            "SELECT account FROM model_directory_routes WHERE model='synth-a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&stored).unwrap(),
        first["routeAccounts"]
    );
    drop(db);
    // Race two different complete drafts against the same revision.
    let drafts = [
        json!({"revision":1,"changes":[clear,second]}),
        json!({"revision":1,"changes":[
            {"model":"synth-a","routeAccounts":["account-b"]},
            {"model":"synth-b","routeAccounts":[]}
        ]}),
    ];
    let barrier = std::sync::Barrier::new(2);
    let race = |i: usize| {
        barrier.wait();
        put(drafts[i].clone())
    };
    let results = thread::scope(|scope| {
        let other = scope.spawn(|| race(1));
        [race(0), other.join().unwrap()]
    });
    let winner = usize::from(results[0].0 != 200);
    assert_eq!(results[winner].0, 200);
    assert_eq!(results[1 - winner].0, 409);
    let updated = &results[winner].1;
    for i in 0..2 {
        assert_eq!(
            updated["active"][i]["routeAccounts"],
            drafts[winner]["changes"][i]["routeAccounts"]
        );
    }
    assert_eq!(&get("/api/models"), updated);
    assert_eq!(updated["revision"], 2);

    gateway.terminate();

    let (mut gateway, _, admin) = launch(root, port);
    let get = |path| request(admin, "GET", path, Some(ADMIN), None).1;
    assert_eq!(get("/api/models")["active"], updated["active"]);
    let history = get("/api/models/history");
    assert_eq!(history["history"].as_array().unwrap().len(), 2);
    assert_eq!(
        history["history"][0]["models"][0]["routeAccounts"],
        first["routeAccounts"]
    );
    let retire = json!({"revision":2,"model":"synth-b","enabled":false});
    let (status, retired) = request(admin, "PUT", "/api/models", Some(ADMIN), Some(retire));
    assert_eq!(status, 200);
    let invalid = json!({"revision":3,"changes":[first,second]});
    assert_eq!(
        request(admin, "PUT", scopes, Some(ADMIN), Some(invalid)).0,
        400
    );
    assert_eq!(get("/api/models"), retired);
    gateway.terminate();
}

#[test]
fn directory_rates_and_control_health_survive_normal_entry_points() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("state")).unwrap();
    let master = "6d".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(&root.join("pool.json"), &json!({
        "models": [{"id": "synth-text", "inputMicrosPerMillion": 0, "outputMicrosPerMillion": 0,
            "catalog": {"baseInstructions": "Synthetic guidance", "reasoningEfforts": ["low", "high"],
                "defaultReasoningEffort": "low"}}],
        "reservedMicros": 10, "upstreamTransport": "http",
    }).to_string());

    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let path = root.join("state/core.sqlite");
    let db = Database::open_or_create(&path).unwrap();
    let now = unix_time();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    for (account, mode) in [("account-a", "enabled"), ("account-b", "disabled")] {
        let namespace = namespace(account, port);
        let token = token(account, now + 7200);
        let credential = AccountCredential::new(
            token.clone(),
            "synthetic-refresh-token".into(),
            Some(token),
            now + 7200,
        )
        .unwrap();
        let context = AccountCredentialContext::new(account, &namespace, 1).unwrap();
        db.connection()
            .execute(
                "INSERT INTO accounts VALUES(?,?,1,1,?,'ready',?,NULL,?,NULL)",
                params![
                    account,
                    namespace,
                    mode,
                    cipher.seal(&credential, &context).unwrap(),
                    now
                ],
            )
            .unwrap();
    }
    drop(db);
    upstream.set_nonblocking(true).unwrap();
    let discoveries = Arc::new(AtomicUsize::new(0));
    let controls = Arc::new(AtomicUsize::new(0));
    let (stop, stopping) = mpsc::channel::<()>();
    let worker = {
        let discoveries = discoveries.clone();
        let controls = controls.clone();
        thread::spawn(move || {
            while matches!(stopping.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                match upstream.accept() {
                    Ok((socket, _)) => serve_directory(socket, &discoveries, &controls),
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("synthetic upstream: {error}"),
                }
            }
        })
    };

    let (mut gateway, data, admin) = launch(root, port);
    let manage = |method, path, body| request(admin, method, path, Some(ADMIN), body);
    assert_eq!(request(admin, "GET", "/api/models", None, None).0, 401);
    assert_eq!(manage("GET", "/api/models", None).1["revision"], 0);
    let (status, initial_usage) = manage("GET", "/api/usage/options", None);
    assert_eq!(status, 200);
    assert_eq!(
        initial_usage["defaultReasoningEfforts"]["synth-text"],
        "low"
    );

    let (status, issued) = manage(
        "POST",
        "/api/keys",
        Some(json!({
            "principal": "synthetic-directory-client", "models": null,
            "limits": {"tokens": null, "active": 2}, "catalogRevision": 0,
        })),
    );
    assert_eq!(status, 201, "{issued}");
    let key = issued["secret"].as_str().unwrap();
    let (status, found) = manage("POST", "/api/accounts/account-a/model-candidates", None);
    assert_eq!(status, 200, "{found}");
    assert_eq!(found["candidates"][0]["state"], "candidate");
    assert_eq!(found["candidates"][1]["state"], "incomplete");
    assert_eq!(found["candidates"].as_array().unwrap().len(), 2);
    let (status, _) = manage(
        "PUT",
        "/api/models",
        Some(json!({
            "revision": 0, "model": "synth-incomplete", "enabled": true,
            "candidateRevision": found["candidateRevision"],
            "inputMicrosPerMillion": 1, "outputMicrosPerMillion": 1,
        })),
    );
    assert_eq!(status, 400);
    let (status, enabled) = manage(
        "PUT",
        "/api/models",
        Some(json!({
            "revision": 0, "model": "synth-next", "enabled": true, "candidateRevision": found["candidateRevision"],
            "inputMicrosPerMillion": 1, "outputMicrosPerMillion": 1,
            "allowedReasoningEfforts": ["persistent"], "defaultReasoningEffort": "persistent",
        })),
    );
    assert_eq!(status, 200, "{enabled}");
    assert_eq!(
        enabled["active"][1]["reasoningEfforts"],
        json!(["persistent"])
    );
    let (status, enabled_usage) = manage("GET", "/api/usage/options", None);
    assert_eq!(status, 200);
    assert_eq!(
        enabled_usage["defaultReasoningEfforts"]["synth-next"],
        "persistent"
    );

    let (status, full_headers, listed) = request_with_headers(
        data,
        "GET",
        "/backend-api/codex/models?client_version=0.177.3",
        Some(key),
        None,
    );
    assert_eq!(status, 200);
    let report_path = "/api/models/compatibility";
    let full_request = json!({"key": issued["key"]["id"], "revision": 1});
    let (status, origin_denied) =
        request(admin, "POST", report_path, None, Some(full_request.clone()));
    assert_eq!(status, 403);
    assert_eq!(origin_denied["error"]["code"], "invalid_management_origin");
    let (status, credential_denied) = request(
        admin,
        "POST",
        report_path,
        Some("synthetic-invalid-admin-secret-123456789"),
        Some(full_request.clone()),
    );
    assert_eq!(status, 401);
    assert_eq!(
        credential_denied["error"]["code"],
        "invalid_admin_credential"
    );
    let (status, full) = manage("POST", report_path, Some(full_request));
    assert_eq!(status, 200);
    assert_eq!(full["sizeStatus"], "within_limit");
    assert_eq!(full["catalogBytes"], listed.to_string().len());
    assert_eq!(full["models"][1]["defaultEffort"], "persistent");
    assert_eq!(full["models"][1]["defaultValid"], true);
    assert_eq!(full["protocol"]["clientVersion"], "0.180.0");
    assert_eq!(full["protocol"]["upstreamTransport"], "http");
    assert_eq!(full["protocol"]["responses"]["websocket"], false);
    assert_eq!(full["protocol"]["continuation"]["previousResponseId"], true);
    assert_eq!(full["protocol"]["continuation"]["incrementalTools"], true);
    assert_eq!(full["protocol"]["compaction"]["compactEndpoint"], true);
    assert_eq!(full["protocol"]["headerPolicy"], "bounded");
    assert!(!full.to_string().contains("Synthetic guidance"));
    assert_eq!(
        manage(
            "POST",
            report_path,
            Some(json!({"key":"no-such-key","revision":1}))
        )
        .1["status"],
        "key_unavailable"
    );
    assert_eq!(
        manage(
            "POST",
            report_path,
            Some(json!({"key":issued["key"]["id"],"revision":0}))
        )
        .0,
        409
    );
    let (status, restricted) = manage(
        "POST",
        "/api/keys",
        Some(json!({
            "principal": "synthetic-catalog-restricted", "models": ["synth-text"],
            "reasoningEfforts": {"synth-text": ["high"]},
            "limits": {"tokens": null, "active": 1}, "catalogRevision": 1,
        })),
    );
    assert_eq!(status, 201, "{restricted}");
    let (status, restricted_headers, restricted_list) = request_with_headers(
        data,
        "GET",
        "/v1/models?client_version=0.180.0",
        restricted["secret"].as_str(),
        None,
    );
    assert_eq!(status, 200);
    let tag = |headers: &str| {
        headers
            .lines()
            .find(|line| line.starts_with("etag: "))
            .unwrap()
            .to_owned()
    };
    assert_ne!(tag(&full_headers), tag(&restricted_headers));
    assert_ne!(
        listed["models"][0]["model_etag"],
        restricted_list["models"][0]["model_etag"]
    );
    let (status, scoped) = manage(
        "POST",
        report_path,
        Some(json!({
            "revision": 1, "key": restricted["key"]["id"],
        })),
    );
    assert_eq!(status, 200);
    assert_eq!(scoped["models"].as_array().unwrap().len(), 1);
    assert_eq!(scoped["models"][0]["id"], "synth-text");
    assert_eq!(scoped["models"][0]["reasoningEfforts"], json!(["high"]));
    assert_eq!(scoped["models"][0]["defaultEffort"], "high");
    assert!(scoped["catalogBytes"].as_u64() < full["catalogBytes"].as_u64());
    let entry = &listed["models"][1];
    assert_eq!(entry["input_modalities"], json!(["text"]));
    assert_eq!(
        entry["model_messages"]["instructions_template"],
        "Synthetic provider guidance"
    );
    assert!(entry.get("base_instructions").is_none());
    assert_ne!(entry["model_etag"], "provider-only");
    assert_eq!(
        entry["supported_reasoning_levels"],
        json!([{"effort":"persistent"}])
    );
    assert_eq!(entry["default_reasoning_level"], "persistent");
    assert_eq!(
        entry["model_messages"]["persistent_turn_budget"]["budget_seconds"],
        900
    );
    assert_eq!(
        entry["model_messages"]["persistent_turn_budget"]["refresh_interval_seconds"],
        60
    );
    assert_eq!(
        entry["model_messages"]["persistent_instructions"],
        "Synthetic guidance"
    );

    let (status, revised) = manage(
        "PUT",
        "/api/models/rates",
        Some(json!({
            "revision": 1, "model": "synth-text", "inputMicrosPerMillion": 1_000_000,
            "outputMicrosPerMillion": 2_000_000,
        })),
    );
    assert_eq!(status, 200, "{revised}");
    assert_eq!(revised["active"][0]["inputMicrosPerMillion"], 1_000_000);
    assert_eq!(manage("PUT", "/api/models/rates", Some(json!({
        "revision": 1, "model": "synth-text", "inputMicrosPerMillion": 1, "outputMicrosPerMillion": 1,
    }))).0, 409);
    assert_eq!(
        manage("GET", "/api/keys/options", None).1["catalogRevision"],
        2
    );

    let (status, refreshed) = manage("POST", "/api/accounts/account-a/model-candidates", None);
    assert_eq!(status, 200, "{refreshed}");
    assert_eq!(
        refreshed["active"][1]["profileUpdate"]["resetReasoningRequired"],
        true
    );
    assert_eq!(
        manage("POST", "/api/accounts/account-a/model-candidates", None).0,
        503
    );
    assert_eq!(
        manage("GET", "/api/models", None).1["candidateRevision"],
        refreshed["candidateRevision"]
    );
    let update = json!({"revision": 2, "model": "synth-next", "candidateRevision": refreshed["candidateRevision"]});
    assert_eq!(
        manage("PUT", "/api/models/profile", Some(update.clone())).0,
        409
    );
    let mut update = update;
    update["resetReasoningSettings"] = true.into();
    assert_eq!(manage("PUT", "/api/models/profile", Some(update)).0, 200);
    let socket = root.join("control");
    let control =
        |op| crate::local_control::send::<codexone_execution::DrainStatus>(&socket, &[op]).unwrap();
    let revision = crate::local_control::send::<Option<u64>>(&socket, b"i")
        .unwrap()
        .unwrap();
    let mut claim = b"!0123456789abcdef0123456789abcdef".to_vec();
    claim.extend_from_slice(&revision.to_be_bytes());
    let idle = || crate::local_control::send::<bool>(&socket, &claim).unwrap();
    assert!(!control(b'?').paused());
    assert!(idle());
    assert!(control(b'?').host_paused);
    assert!(!idle());
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 503);
    assert!(control(b'-').paused());
    assert!(
        crate::local_control::send::<bool>(&socket, b"~0123456789abcdef0123456789abcdef").unwrap()
    );
    assert!(!control(b'?').paused());
    let maintenance = "/api/runtime/maintenance";
    assert_eq!(request(admin, "GET", maintenance, None, None).0, 401);
    assert_eq!(manage("GET", maintenance, None).1["schemaVersion"], 19);
    assert_eq!(
        manage(
            "PUT",
            maintenance,
            Some(json!({"enabled":true,"unknown":true}))
        )
        .0,
        400
    );
    assert_eq!(
        manage("PUT", maintenance, Some(json!({"enabled":true}))).1["drain"]["adminPaused"],
        true
    );
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 503);
    assert_eq!(request(data, "GET", "/health/live", None, None).0, 200);
    let (status, blocked) = request(
        data,
        "POST",
        "/v1/responses",
        Some(key),
        Some(json!({"model":"synth-text","input":"synthetic"})),
    );
    assert_eq!(status, 503, "{blocked}");
    assert_eq!(blocked["error"]["code"], "maintenance_required");
    assert_eq!(manage("GET", maintenance, None).1["drain"]["pending"], 0);
    assert_eq!(
        manage("PUT", maintenance, Some(json!({"enabled":false}))).1["drain"]["adminPaused"],
        false
    );
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 200);
    let routing = "/api/models/routing";
    let policy = json!({"revision":3,"strategy":"priority","priority":["account-b","account-a"]});
    let mut invalid = policy.clone();
    invalid["priority"] = json!(["account-a", "account-a"]);
    assert_eq!(manage("PUT", routing, Some(invalid)).0, 400);
    let (status, configured) = manage("PUT", routing, Some(policy.clone()));
    assert_eq!(status, 200, "{configured}");
    assert_eq!(configured["routing"]["effective"], "priority");
    assert_eq!(configured["active"][1]["routeAccounts"], json!([]));
    assert!(configured["observations"]["account-a"]["models"].is_array());
    assert_eq!(manage("PUT", routing, Some(policy)).0, 409);
    let preview = "/api/models/preview";
    let input = json!({"revision":4,"key":issued["key"]["id"],"model":"synth-text","kind":"text"});
    assert_eq!(
        request(admin, "POST", preview, None, Some(input.clone())).0,
        403
    );
    let (status, decision) = manage("POST", preview, Some(input.clone()));
    assert_eq!(status, 200, "{decision}");
    assert_eq!(decision["selected"], "account-a", "{decision}");
    assert_eq!(decision["candidates"][1]["reason"], "disabled");
    let mut unknown = input.clone();
    unknown["key"] = "unknown".into();
    assert_eq!(
        manage("POST", preview, Some(unknown)).1["reason"],
        "key_denied"
    );
    let read = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        read.query_row("SELECT COUNT(*) FROM attempts", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    drop(read);
    let (status, catalog) = request(
        data,
        "GET",
        "/backend-api/codex/models?client_version=0.177.3",
        Some(key),
        None,
    );
    assert_eq!(status, 200, "{catalog}");
    assert_eq!(catalog["models"][1]["context_window"], 65_536);
    assert_eq!(catalog["models"][1]["default_reasoning_level"], "low");
    // Exercise a real provider overload. A fresh request can recover after
    // pacing without dropping the model or replaying the original request.
    let (status, _, _) = request_with_headers(
        data,
        "POST",
        "/v1/responses",
        Some(key),
        Some(json!({"model":"synth-text","input":"synthetic-overload"})),
    );
    assert_eq!(status, 503);
    let (status, paced) = manage("POST", preview, Some(input.clone()));
    assert_eq!(status, 200);
    assert_eq!(paced["selected"], Value::Null);
    assert_eq!(paced["candidates"][0]["reason"], "pacing", "{paced}");
    let (status, unchanged) = request(
        data,
        "GET",
        "/backend-api/codex/models?client_version=0.177.3",
        Some(key),
        None,
    );
    assert_eq!(status, 200);
    assert_eq!(catalog, unchanged);
    let until = paced["candidates"][0]["until"].as_i64().unwrap();
    assert!(until <= unix_time() + 3);
    let deadline = Instant::now() + WAIT;
    while unix_time() < until {
        assert!(
            Instant::now() < deadline,
            "waiting for the advertised deadline"
        );
        thread::sleep(Duration::from_millis(25));
    }
    let (_, recovered) = manage("POST", preview, Some(input));
    assert_eq!(recovered["selected"], "account-a", "{recovered}");
    let evidence_path = format!(
        "/api/usage/model-evidence?key={}&model=synth-text",
        issued["key"]["id"].as_str().unwrap()
    );
    assert_eq!(
        request(admin, "GET", &evidence_path, Some(key), None).0,
        401
    );
    assert_eq!(request(data, "GET", &evidence_path, Some(key), None).0, 404);
    let (status, evidence) = manage("GET", &evidence_path, None);
    assert_eq!(status, 200);
    assert_eq!(evidence["accounts"][0]["id"], "account-a");
    assert_eq!(
        evidence["accounts"][0]["failure"]["reason"], "overloaded",
        "{evidence}"
    );
    assert_eq!(evidence["accounts"][0]["failure"]["usagePending"], true);
    assert_eq!(evidence["accounts"][0]["successAt"], Value::Null);
    assert_eq!(
        request(
            data,
            "POST",
            "/v1/responses",
            Some(key),
            Some(json!({
                "model": "synth-text", "input": "synthetic",
            }))
        )
        .0,
        200
    );
    assert_eq!(
        manage(
            "PUT",
            "/api/models/scope",
            Some(
                json!({"revision":4,"model":"synth-next","routeAccounts":["account-a","account-b"]})
            )
        )
        .0,
        200
    );
    let batch = json!({"revision":5,"replaceAccount":"account-b","models":["synth-next"],"candidateRevision":refreshed["candidateRevision"]});
    let (status, replaced) = manage("PUT", "/api/models/batch", Some(batch));
    assert_eq!(status, 200, "{replaced}");
    assert_eq!(replaced["active"][1]["routeAccounts"], json!(["account-a"]));
    assert_eq!(
        replaced["routing"]["priority"],
        configured["routing"]["priority"]
    );
    let undo = json!({"revision":6,"sourceRevision":5,"model":"synth-next"});
    assert_eq!(manage("PUT", "/api/models/restore", Some(undo)).0, 200);
    gateway.terminate();

    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let estimated: i64 = db
        .query_row(
            "SELECT estimated FROM attempts WHERE json_extract(outcome_json,'$.kind')='succeeded'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(estimated, 11);
    drop(db);

    let stderr = tempfile::NamedTempFile::new_in(root).unwrap();
    let (mut gateway, data, admin) =
        launch_with_stderr(root, Some(port), stderr.reopen().unwrap().into());
    let (status, stored) = request(admin, "GET", "/api/models", Some(ADMIN), None);
    assert_eq!(status, 200, "{stored}");
    assert_eq!(stored["revision"], 7);
    assert_eq!(
        stored["active"][1]["routeAccounts"],
        json!(["account-a", "account-b"])
    );
    assert_eq!(
        stored["routing"]["priority"],
        json!(["account-b", "account-a"])
    );
    assert!(stored["observations"]["account-a"]["models"].is_array());
    assert_eq!(stored["active"][0]["inputMicrosPerMillion"], 1_000_000);
    assert_eq!(stored["active"][1]["contextWindow"], 65_536);
    assert_eq!(stored["candidateRevision"], Value::Null);
    assert_eq!(
        request(
            admin,
            "PUT",
            "/api/models/reasoning",
            Some(ADMIN),
            Some(json!({
                "revision": 7, "model": "synth-text", "allowedReasoningEfforts": ["high"],
                "defaultReasoningEffort": "high",
            }))
        )
        .0,
        200
    );
    assert_eq!(
        request(
            data,
            "POST",
            "/v1/responses",
            Some(key),
            Some(json!({
                "model": "synth-text", "input": "synthetic", "reasoning": {"effort": "low"},
            }))
        )
        .0,
        403
    );

    // Reproduce a model pinned to a stopped account after the discovery cache was lost.
    let put = |path, body| request(admin, "PUT", path, Some(ADMIN), Some(body));
    let scope = |revision, ids: Value| {
        put(
            "/api/models/scope",
            json!({"revision":revision,"model":"synth-text","routeAccounts":ids}),
        )
    };
    assert_eq!(scope(8, json!(["account-b", "account-b"])).0, 400);
    assert_eq!(scope(8, json!(["account-b"])).0, 200);
    assert_eq!(scope(8, json!([])).0, 409);
    let (status, catalog) = request(
        data,
        "GET",
        "/backend-api/codex/models?client_version=0.180.0",
        Some(key),
        None,
    );
    assert_eq!(status, 200, "{catalog}");
    assert!(
        catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["slug"] == "synth-text"),
        "{catalog}"
    );
    let check = |revision| {
        request(
            admin,
            "POST",
            "/api/models/preview",
            Some(ADMIN),
            Some(
                json!({"revision":revision,"key":issued["key"]["id"],"model":"synth-text","kind":"text","effort":"high"}),
            ),
        )
    };
    let denied = check(9);
    assert_eq!(denied.0, 200);
    assert_eq!(denied.1["selected"], Value::Null);
    assert_eq!(denied.1["reason"], "unavailable");
    let candidates = denied.1["candidates"].as_array().unwrap();
    assert!(
        candidates
            .iter()
            .any(|row| row["id"] == "account-b" && row["reason"] == "disabled"),
        "{denied:?}"
    );
    assert!(
        candidates
            .iter()
            .any(|row| row["id"] == "account-a" && row["reason"] == "catalog"),
        "{denied:?}"
    );
    let verify_denial = |status, reason: &str| {
        let (actual, body) = request(
            data,
            "POST",
            "/v1/responses",
            Some(key),
            Some(json!({"model":"synth-text","input":"synthetic","reasoning":{"effort":"high"}})),
        );
        assert_eq!(actual, status, "{body}");
        let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let recorded: String = db
            .query_row(
                "SELECT reason FROM request_diagnostics WHERE request_id=?1 AND model='synth-text'",
                [body["error"]["request_id"].as_str().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(recorded, reason);
    };
    verify_denial(503, "model_account_disabled");
    let retired = put(
        "/api/models",
        json!({"revision":9,"model":"synth-text","enabled":false}),
    );
    assert_eq!(retired.1["retired"][0]["account"], "account-b");
    verify_denial(403, "model_retired");
    let restored = put(
        "/api/models",
        json!({"revision":10,"model":"synth-text","enabled":true,"routeAccounts":["account-b","account-a"]}),
    );
    assert_eq!(restored.0, 200, "{restored:?}");
    assert_eq!(restored.1["active"][1]["inputMicrosPerMillion"], 1_000_000);
    assert_eq!(restored.1["active"][1]["reasoningEfforts"], json!(["high"]));
    assert_eq!(check(11).1["selected"], "account-a");
    assert_eq!(scope(11, json!([])).0, 200);
    assert_eq!(check(12).1["selected"], "account-a");
    let progress = json!({"revision":12,"strategy":"quota_progress","priority":[]});
    let mut invalid = progress.clone();
    invalid["priority"] = json!(["account-a"]);
    assert_eq!(put(routing, invalid).0, 400);
    let (status, updated) = put(routing, progress);
    assert_eq!(status, 200, "{updated}");
    assert_eq!(updated["routing"]["effective"], "quota_progress");
    assert_eq!(check(13).1["reason"], "only_ready");

    let search = "/backend-api/codex/alpha/search";
    let safety = "/backend-api/codex/safety/arc";
    let realtime = "/backend-api/codex/realtime/calls";
    let control =
        |path, fault| request(data, "POST", path, Some(key), Some(json!({"fault": fault})));
    let (status, error) = control(search, "500");
    assert_eq!(status, 502);
    assert_eq!(error["error"]["code"], "upstream_unavailable");
    let (status, error) = control(search, "500");
    assert_eq!(status, 503);
    assert_eq!(error["error"]["code"], "account_unavailable");
    assert_eq!(control(safety, "200"), (200, json!({})));
    assert_eq!(control(realtime, "200"), (200, json!({})));
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 200);
    assert_eq!(control(safety, "429").0, 429);
    assert_eq!(control(safety, "200").0, 503);
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 503);
    assert_eq!(
        request(
            admin,
            "PUT",
            "/api/accounts/account-b",
            Some(ADMIN),
            Some(json!({
                "revision": 1, "mode": "enabled",
            }))
        )
        .0,
        200
    );
    assert_eq!(control(safety, "401").0, 502);
    assert_eq!(control(safety, "200").0, 503);
    assert_eq!(request(data, "GET", "/health/ready", None, None).0, 503);
    assert_eq!(controls.load(Ordering::Relaxed), 5);
    gateway.terminate();
    stop.send(()).unwrap();
    worker.join().unwrap();
    let key_id = issued["key"]["id"].as_str().unwrap();
    let control_fields: Vec<_> = fs::read_to_string(stderr.path())
        .unwrap()
        .lines()
        .filter_map(|line| line.strip_prefix("Control request ended "))
        .map(|fields| {
            let (fields, elapsed) = fields.rsplit_once(" elapsed_ms=").unwrap();
            assert!(elapsed.parse::<u128>().is_ok(), "{elapsed}");
            fields.to_owned()
        })
        .collect();
    assert_eq!(
        control_fields,
        [
            format!(
                "path_category=codex/alpha/search key_id={key_id} account_id=account-a status=502"
            ),
            format!("path_category=codex/alpha/search key_id={key_id} status=503"),
            format!(
                "path_category=codex/safety/arc key_id={key_id} account_id=account-a status=200"
            ),
            "status=200".to_owned(),
            format!(
                "path_category=codex/safety/arc key_id={key_id} account_id=account-a status=429"
            ),
            format!("path_category=codex/safety/arc key_id={key_id} status=503"),
            format!(
                "path_category=codex/safety/arc key_id={key_id} account_id=account-b status=502"
            ),
            format!("path_category=codex/safety/arc key_id={key_id} status=503"),
        ]
    );
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM attempts", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM account_model_health WHERE failure='rate_limited'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    assert_eq!(
        db.query_row(
            "SELECT auth_rejected_version FROM account_health WHERE account_id='account-b'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}

fn serve_directory(
    mut socket: TcpStream,
    discoveries: &std::sync::atomic::AtomicUsize,
    controls: &std::sync::atomic::AtomicUsize,
) {
    use std::sync::atomic::Ordering;
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    let mut reader = BufReader::new(&mut socket);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut head).unwrap(), 0);
    }
    let lower = head.to_ascii_lowercase();
    assert!(
        ["account-a", "account-b"]
            .iter()
            .any(|account| lower.contains(&format!("\r\nchatgpt-account-id: {account}\r\n")))
    );
    if head.starts_with("GET /backend-api/wham/usage ") {
        write_response(&mut socket, "200 OK", "application/json", "{}");
    } else if head.starts_with("GET /backend-api/codex/models?client_version=0.180.0 ") {
        assert!(lower.contains("\r\nuser-agent: codex_cli_rs/0.180.0"));
        let index = discoveries.fetch_add(1, Ordering::Relaxed);
        if index >= 2 {
            write_response(
                &mut socket,
                "200 OK",
                "application/json",
                r#"{"models":[{"slug":"synth-duplicate"},{"slug":"synth-duplicate"}]}"#,
            );
            return;
        }
        let levels = if index == 0 {
            json!([{"effort": "low"}, {"effort": "high"}, {"effort":"persistent"}])
        } else {
            json!([{"effort": "low"}])
        };
        let body = json!({"models":[
            {"slug":"synth-next","model_etag":"provider-only",
              "context_window": if index == 0 { 32_768 } else { 65_536 },
              "model_messages": {"instructions_template":"Synthetic provider guidance","persistent_instructions":"Synthetic guidance",
                "persistent_turn_budget":{"instructions":"Synthetic","deadline_template":"{{ deadline }}","budget_seconds":900,"refresh_interval_seconds":60}},
              "supported_reasoning_levels": levels, "default_reasoning_level": "low"},
            {"slug":"synth-incomplete", "base_instructions":"Legacy", "model_messages":{"instructions_template":" "}}, {"slug":"synth-hidden","visibility":"hide"}
        ]});
        write_response(&mut socket, "200 OK", "application/json", &body.to_string());
    } else if head.starts_with("POST /backend-api/codex/responses ") {
        let event = json!({"type":"response.completed", "response": {
            "id":"resp_catalog_rates", "object":"response", "status":"completed",
            "model":"synth-text", "output":[], "usage":{"input_tokens":5,"output_tokens":3}
        }});
        let length: usize = lower
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "))
            .unwrap()
            .parse()
            .unwrap();
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes).unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        if body["input"][0]["content"] == "synthetic-overload" {
            let error = r#"{"error":{"code":"server_is_overloaded","message":"synthetic"}}"#;
            write!(socket,"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{error}",error.len()).unwrap();
            return;
        }
        write_response(
            &mut socket,
            "200 OK",
            "text/event-stream",
            &format!("data: {event}\n\n"),
        );
    } else {
        assert!(
            head.starts_with("POST /backend-api/codex/alpha/search ")
                || head.starts_with("POST /backend-api/codex/safety/arc ")
                || head.starts_with("POST /backend-api/codex/realtime/calls ")
        );
        controls.fetch_add(1, Ordering::Relaxed);
        let length: usize = lower
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "))
            .unwrap()
            .parse()
            .unwrap();
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes).unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let status = match body["fault"].as_str().unwrap() {
            "500" => "500 Unavailable",
            "429" => "429 Rate limited",
            "401" => "401 Unauthorized",
            _ => "200 OK",
        };
        write_response(&mut socket, status, "application/json", "{}");
    }
}

#[test]
fn directory_updates_apply_to_native_ws_and_http_bridge_without_repricing_admitted_turns() {
    use std::sync::{Condvar, atomic::AtomicUsize};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("state")).unwrap();
    let master = "6f".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        &json!({
            "models": (["synth-text", "synth-alt"].map(|id| json!({
                "id":id, "inputMicrosPerMillion":1_000_000, "outputMicrosPerMillion":1_000_000,
            }))),
            "reservedMicros":10, "upstreamTransport":"websocket",
        })
        .to_string(),
    );

    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    upstream.set_nonblocking(true).unwrap();
    let port = upstream.local_addr().unwrap().port();
    let path = root.join("state/core.sqlite");
    let database = Database::open_or_create(&path).unwrap();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    seed_account(
        &database,
        &cipher,
        port,
        "account-a",
        ("enabled", "ready", None),
        unix_time(),
    );
    drop(database);

    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let (report, reports) = mpsc::channel();
    let (stop, stopping) = mpsc::channel::<()>();
    let worker_gate = gate.clone();
    let worker = thread::spawn(move || {
        let mut connections = Vec::new();
        let count = Arc::new(AtomicUsize::new(0));
        while matches!(stopping.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            match upstream.accept() {
                Ok((socket, _)) => {
                    let report = report.clone();
                    let count = count.clone();
                    let gate = worker_gate.clone();
                    connections.push(thread::spawn(move || {
                        serve_ws(socket, &count, report, Some(gate))
                    }));
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(error) => panic!("synthetic WebSocket upstream: {error}"),
            }
        }
        for connection in connections {
            connection.join().unwrap();
        }
    });
    let (mut process, data, admin) = launch(root, port);
    let (_, issued) = request(
        admin,
        "POST",
        "/api/keys",
        Some(ADMIN),
        Some(json!({
            "principal":"synthetic-client", "models":["synth-text"], "limits":{"tokens":null,"active":2}
        })),
    );
    let key = issued["secret"].as_str().unwrap();
    let manage = |method, path, body| request(admin, method, path, Some(ADMIN), body);
    let http = |path, prompt| {
        request(
            data,
            "POST",
            path,
            Some(key),
            Some(json!({"model":"synth-text","input":prompt})),
        )
    };

    let mut native = dial_ws(data, key);
    native.send(Message::text(json!({
        "type":"response.create", "model":"synth-text", "input":"hold-rate", "service_tier":"flex",
    }).to_string())).unwrap();
    assert_eq!(ws_event(&mut native)["type"], "response.created");
    assert_eq!(
        reports.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "hold-rate".into(), 1)
    );
    let (status, changed) = manage(
        "PUT",
        "/api/models/rates",
        Some(json!({
            "revision":0, "model":"synth-text", "inputMicrosPerMillion":2_000_000, "outputMicrosPerMillion":3_000_000,
        })),
    );
    assert_eq!(status, 200, "{changed}");
    assert_eq!(changed["revision"], 1);
    let key_id = issued["key"]["id"].as_str().unwrap();
    let fast_path = format!("/api/keys/{key_id}/fast-mode");
    let fast = manage(
        "PUT",
        &fast_path,
        Some(json!({"revision":1,"fastMode":true})),
    );
    assert_eq!(fast.0, 200, "{fast:?}");
    let (_, flight) = manage("GET", "/api/usage/in-flight", None);
    assert_eq!(flight["rows"][0]["serviceTier"], "flex");
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    let first = ws_event(&mut native);
    assert_eq!(first["type"], "response.completed");

    let mut turn = json!({
        "type":"response.create", "model":"synth-text", "input":"new-rate-native",
        "previous_response_id": first["response"]["id"], "service_tier":"flex",
    });
    native.send(Message::text(turn.to_string())).unwrap();
    assert_eq!(ws_event(&mut native)["type"], "response.created");
    assert_eq!(
        ws_event(&mut native)["type"],
        "response.reasoning_text.delta"
    );
    assert_eq!(ws_event(&mut native)["type"], "response.output_text.delta");
    let second = ws_event(&mut native);
    assert_eq!(second["type"], "response.completed");
    assert_eq!(
        reports.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "new-rate-native".into(), 1)
    );
    assert_eq!(http("/v1/responses", "new-rate-bridge").0, 200);
    assert_eq!(
        reports.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "new-rate-bridge".into(), 2)
    );

    let (status, disabled) = manage(
        "PUT",
        &fast_path,
        Some(json!({"revision":fast.1["key"]["revision"],"fastMode":false})),
    );
    assert_eq!(status, 200, "{disabled}");
    turn["input"] = json!("rate-native-fast-off");
    turn["previous_response_id"] = second["response"]["id"].clone();
    native.send(Message::text(turn.to_string())).unwrap();
    assert_eq!(ws_event(&mut native)["type"], "response.completed");
    assert_eq!(
        reports.recv_timeout(WAIT).unwrap(),
        ("account-a".into(), "rate-native-fast-off".into(), 1)
    );

    assert_eq!(
        manage(
            "PUT",
            "/api/models",
            Some(json!({
                "revision":1, "model":"synth-text", "enabled":false,
            }))
        )
        .0,
        200
    );
    let options = manage("GET", "/api/keys/options", None).1;
    assert_eq!(options["supportsWebsockets"], true);
    assert_eq!(options["catalogRevision"], 2);
    assert_eq!(options["models"], json!(["synth-alt"]));
    let (status, enabled_images) = manage(
        "PUT",
        "/api/models/images",
        Some(json!({
            "revision": 2,
            "enabled": true,
            "defaultModel": "synth-image",
            "models": [{"id": "synth-image", "inputMicrosPerMillion": 7, "outputMicrosPerMillion": 11}],
            "imageConcurrency": 1,
        })),
    );
    assert_eq!(status, 200, "{enabled_images}");
    assert_eq!(enabled_images["imageModels"], json!(["synth-image"]));
    assert_eq!(enabled_images["imageConcurrency"], 1);
    assert_eq!(
        manage("GET", "/api/keys/options", None).1["imageModels"],
        json!(["synth-image"])
    );
    assert_eq!(
        manage(
            "PUT",
            "/api/models/images",
            Some(json!({
                "revision": 2,
                "enabled": true,
                "defaultModel": "synth-image",
                "models": [{"id": "synth-image", "inputMicrosPerMillion": 7, "outputMicrosPerMillion": 11}],
                "imageConcurrency": 1,
            })),
        )
        .0,
        409
    );
    assert_eq!(
        request(data, "GET", "/v1/models", Some(key), None).1["data"],
        json!([])
    );
    ws_create(&mut native, "retired-native", None);
    assert_eq!(ws_event(&mut native)["error"]["code"], "model_not_allowed");
    native.send(Message::text(json!({
        "type":"response.create", "model":"synth-text", "input":"retired-warmup", "generate":false,
    }).to_string())).unwrap();
    assert_eq!(ws_event(&mut native)["error"]["code"], "model_not_allowed");
    for path in ["/v1/responses", "/v1/responses/compact"] {
        let (status, denied) = http(path, "retired-http");
        assert_eq!(status, 403, "{denied}");
        assert_eq!(denied["error"]["code"], "model_not_allowed");
    }
    drop(native);
    process.terminate();
    stop.send(()).unwrap();
    worker.join().unwrap();
    assert!(
        reports.try_recv().is_err(),
        "retired model reached provider"
    );

    let database = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let rows: Vec<(String, i64, String)> = database
        .prepare("SELECT state,estimated,pricing_version FROM attempts ORDER BY rowid")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        rows.iter()
            .map(|(state, estimate, _)| (state.as_str(), *estimate))
            .collect::<Vec<_>>(),
        [
            ("settled", 8),
            ("settled", 19),
            ("settled", 19),
            ("settled", 19)
        ]
    );
    assert_ne!(rows[0].2, rows[1].2);
    assert_eq!(rows[1].2, rows[2].2);
    let connections: Vec<(String,bool,Option<i64>)> = database.prepare("SELECT json_extract(admission_json,'$.client.transport'),json_extract(outcome_json,'$.metrics.connectionReused'),json_extract(outcome_json,'$.metrics.connectMilliseconds') FROM attempts ORDER BY rowid").unwrap()
        .query_map([], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap().collect::<Result<_,_>>().unwrap();
    assert_eq!(
        connections
            .iter()
            .map(|(t, r, d)| (t.as_str(), *r, d.is_some()))
            .collect::<Vec<_>>(),
        [
            ("websocket", false, true),
            ("websocket", true, false),
            ("bridge", false, true),
            ("websocket", true, false)
        ]
    );
    let measured: i64 = database.query_row("SELECT COUNT(*) FROM attempts WHERE
        json_extract(outcome_json,'$.firstTokenMilliseconds') <= json_extract(outcome_json,'$.firstTextMilliseconds')",
        [],|r| r.get(0)).unwrap();
    assert_eq!(measured, 2);
    let tiers: Vec<(i64, String, Option<String>)> = database
        .prepare(
            "SELECT json_extract(admission_json,'$.keyRevision'),
                json_extract(admission_json,'$.serviceTier'),
                json_extract(outcome_json,'$.actualServiceTier') FROM attempts ORDER BY rowid",
        )
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        tiers,
        [
            (1, "flex".into(), Some("default".into())),
            (2, "priority".into(), Some("fast".into())),
            (2, "priority".into(), None),
            (3, "flex".into(), None),
        ]
    );
}

mod cli_effort;

#[test]
fn cli_spend_requires_current_data_bearer_without_upstream_or_admission() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("state")).unwrap();
    private(&root.join("master"), &"88".repeat(32));
    private(&root.join("admin"), ADMIN);
    private(
        &root.join("pool.json"),
        &json!({
            "models":[{"id":"synth-text","inputMicrosPerMillion":1,"outputMicrosPerMillion":1}],
            "reservedMicros":10,"upstreamTransport":"http"
        })
        .to_string(),
    );
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    upstream.set_nonblocking(true).unwrap();
    let (mut gateway, data, admin) = launch(root, upstream.local_addr().unwrap().port());
    assert_eq!(
        request(admin, "GET", "/api/keys/options", Some(ADMIN), None).1["supportsWebsockets"],
        false
    );
    let (s, issued) = request(
        admin,
        "POST",
        "/api/keys",
        Some(ADMIN),
        Some(json!({
            "principal":"synthetic-cli","models":["synth-text"],"limits":{"tokens":1,"active":1}
        })),
    );
    assert_eq!(s, 201);
    let key = issued["secret"].as_str().unwrap();
    let uri = format!("/api/keys/{}", issued["key"]["id"].as_str().unwrap());
    let usage = "/v1/usage/me";
    let read = |credential| request(data, "GET", usage, Some(credential), None).0;
    assert_eq!(read(key), 404);
    assert_eq!(read(ADMIN), 401);
    assert_eq!(request(data, "GET", usage, None, None).0, 401);
    let change = |revision, enabled| {
        request(
            admin,
            "PUT",
            &format!("{uri}/cli-usage"),
            Some(ADMIN),
            Some(json!({
                "revision":revision,"enabled":enabled,"monthlyBudgetCents":null
            })),
        )
    };
    assert_eq!(change(1, true).0, 200);
    let (s, headers, doc) = request_with_headers(data, "GET", usage, Some(key), None);
    assert_eq!(s, 200, "{doc}");
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store")
    );
    assert_eq!(
        doc["usage_periods"][0]["current_usage_amount"]["amount"],
        "0.00"
    );
    assert_eq!(
        request(data, "GET", "/v1/usage/me?key=other", Some(key), None).0,
        400
    );
    assert_eq!(request(data, "POST", usage, Some(key), None).0, 405);
    assert_eq!(
        request(data, "GET", "/backend-api/codex/usage/me", Some(key), None).0,
        404
    );
    let (s, rotated) = request(
        admin,
        "POST",
        &format!("{uri}/rotate"),
        Some(ADMIN),
        Some(json!({"revision":2})),
    );
    assert_eq!(s, 201);
    let new_key = rotated["secret"].as_str().unwrap();
    assert_eq!(read(key), 401);
    assert_eq!(read(new_key), 200);
    assert_eq!(change(3, false).0, 200);
    assert_eq!(read(new_key), 404);
    gateway.terminate();
    assert_eq!(
        upstream.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    let db = Connection::open(root.join("state/core.sqlite")).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM attempts", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
