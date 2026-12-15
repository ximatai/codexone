use super::*;

const ASTRA: &str = "synth-astra";
const LUNA: &str = "synth-luna";
const TERRA: &str = "synth-terra";
const SOL: &str = "synth-sol";
const MODELS: [&str; 4] = [ASTRA, LUNA, TERRA, SOL];
const KNOWN: [&str; 5] = ["low", "high", "xhigh", "ultra", "persistent"];

fn issue(admin: u16, principal: &str, sol: &[&str], revision: i64) -> Value {
    let (status, response) = request(
        admin,
        "POST",
        "/api/keys",
        Some(ADMIN),
        Some(json!({
            "principal": principal,
            "models": MODELS,
            "limits": {"tokens": null, "active": 4},
            "reasoningEfforts": {(ASTRA): KNOWN, (LUNA): KNOWN, (TERRA): KNOWN, (SOL): sol},
            "catalogRevision": revision
        })),
    );
    assert_eq!(status, 201, "{response}");
    assert_eq!(
        response["key"]["reasoningEfforts"],
        json!({(ASTRA): KNOWN, (LUNA): KNOWN, (TERRA): KNOWN, (SOL): sol})
    );
    response
}

fn narrow_models(admin: u16) -> i64 {
    let (status, directory) = request(admin, "GET", "/api/models", Some(ADMIN), None);
    assert_eq!(status, 200, "{directory}");
    let mut revision = directory["revision"].as_i64().unwrap();
    for (model, allowed) in [
        (ASTRA, &["low", "persistent"][..]),
        (LUNA, &["low", "xhigh"][..]),
        (TERRA, &["low", "high"][..]),
        (SOL, &["low", "xhigh", "ultra"][..]),
    ] {
        let (status, updated) = request(
            admin,
            "PUT",
            "/api/models/reasoning",
            Some(ADMIN),
            Some(json!({
                "revision": revision,
                "model": model,
                "allowedReasoningEfforts": allowed,
                "defaultReasoningEffort": "low",
            })),
        );
        assert_eq!(status, 200, "{updated}");
        assert_eq!(updated["revision"], revision + 1, "{updated}");
        revision += 1;
    }
    revision
}

fn frame(model: &str, lane: &str, history: &[&str], previous: Option<&str>) -> Value {
    let items = if history.is_empty() {
        input(&[])
    } else {
        json!(history
            .iter()
            .flat_map(|effort| {
                [
                    json!({"type": "message", "role": "user", "content": "Synthetic replay turn."}),
                    json!({"type": "configuration_update", "reasoning": {"effort": effort}}),
                ]
            })
            .collect::<Vec<_>>())
    };
    let mut frame = create(items, lane);
    frame["model"] = json!(model);
    if let Some(id) = previous {
        frame["previous_response_id"] = json!(id);
    }
    frame
}

fn reject(socket: &mut WebSocket<TcpStream>, frame: &Value) -> String {
    let event = turn(socket, frame);
    assert_eq!(event["type"], "error", "{event}");
    assert_eq!(event["status"], 403, "{event}");
    assert_eq!(
        event["error"]["code"], "reasoning_effort_not_allowed",
        "{event}"
    );
    event["error"]["request_id"].as_str().unwrap().into()
}

#[test]
fn four_model_effort_replay_preserves_lane_and_key_boundaries_in_usage() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("state")).unwrap();
    let master = "6f".repeat(32);
    private(&root.join("master"), &master);
    private(&root.join("admin"), ADMIN);
    // The catalog supplies the vocabulary that can be granted to a Key.
    // Model-specific active choices are configured through the management API.
    let models = MODELS.map(|model| {
        json!({
            "id": model, "inputMicrosPerMillion": 1_000_000,
            "outputMicrosPerMillion": 1_000_000,
            "catalog": {"baseInstructions": "Synthetic replay fixture.",
                "reasoningEfforts": KNOWN, "defaultReasoningEffort": "low"}
        })
    });
    private(
        &root.join("pool.json"),
        &json!({"models": models, "reservedMicros": 10, "upstreamTransport": "websocket"})
            .to_string(),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let provider = listener.local_addr().unwrap().port();
    let db_path = root.join("state/core.sqlite");
    let database = Database::open_or_create(&db_path).unwrap();
    let cipher = AccountCredentialCipher::from_hex(&master, &[]).unwrap();
    seed_account(
        &database,
        &cipher,
        provider,
        "account-a",
        ("enabled", "ready", None),
        unix_time(),
    );
    drop(database);
    let (report, reports) = mpsc::channel();
    let (stop, stopping) = mpsc::channel();
    let upstream = thread::spawn(move || serve(listener, report, stopping));
    let (mut gateway, data, admin) = launch(root, provider);
    let revision = narrow_models(admin);
    let issued = issue(admin, "synthetic-replay", &KNOWN, revision);
    let limited = issue(admin, "synthetic-limited", &["low", "ultra"], revision);
    let mut scenario = Scenario {
        secret: issued["secret"].as_str().unwrap(),
        reports,
        accepted: Vec::new(),
        denied: Vec::new(),
    };
    let mut socket = dial_ws(data, scenario.secret);
    let start = unix_time().div_euclid(3600) * 3600;

    let first = scenario.allow_ws(
        &mut socket,
        1,
        &frame(ASTRA, "parent", &["disabled"], None),
        "generation",
    );
    let cross_model = reject(&mut socket, &frame(LUNA, "parent", &[], Some(&first)));
    let cross_lane = reject(&mut socket, &frame(ASTRA, "child", &[], Some(&first)));
    let active_incompatible = reject(&mut socket, &frame(LUNA, "child", &["disabled"], None));

    let child = scenario.allow_ws(
        &mut socket,
        1,
        &frame(LUNA, "child", &["disabled", "xhigh"], None),
        "generation",
    );
    let child_inherited = scenario.allow_ws(
        &mut socket,
        1,
        &frame(LUNA, "child", &[], Some(&child)),
        "generation",
    );
    let parent_inherited = scenario.allow_ws(
        &mut socket,
        1,
        &frame(ASTRA, "parent", &[], Some(&first)),
        "generation",
    );
    let terra = scenario.allow_ws(
        &mut socket,
        1,
        &frame(TERRA, "parent", &["disabled", "xhigh", "high"], None),
        "generation",
    );
    let sol_frame = frame(SOL, "parent", &["disabled", "xhigh", "high", "ultra"], None);
    let sol = scenario.allow_ws(&mut socket, 1, &sol_frame, "generation");
    let back = scenario.allow_ws(
        &mut socket,
        1,
        &frame(
            ASTRA,
            "parent",
            &["disabled", "xhigh", "high", "ultra", "disabled"],
            None,
        ),
        "generation",
    );

    let restricted_key = limited["secret"].as_str().unwrap();
    // A rejected first turn can close the socket before identity is established.
    let denied_history = reject(&mut dial_ws(data, restricted_key), &sol_frame);
    // Authorizing the Ultra label does not authorize an independently sent
    // concrete side-chat effort.
    let denied_concrete = reject(
        &mut dial_ws(data, restricted_key),
        &frame(SOL, "child", &["xhigh"], None),
    );
    assert!(
        scenario.reports.try_recv().is_err(),
        "rejected turn reached upstream"
    );

    let window = format!(
        "/api/usage?start={}&end={}&limit=50",
        start - 3600,
        start + 7200
    );
    let deadline = Instant::now() + WAIT;
    let history = loop {
        let (status, history) = request(admin, "GET", &window, Some(ADMIN), None);
        assert_eq!(status, 200, "{history}");
        if history["rows"].as_array().unwrap().len() >= 12 {
            break history;
        }
        assert!(
            Instant::now() < deadline,
            "usage rows did not arrive: {history}"
        );
        thread::sleep(Duration::from_millis(10));
    };
    let rows = history["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 12);
    let db = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    for (response, model, selected) in [
        (first, ASTRA, "disabled"),
        (child, LUNA, "xhigh"),
        (child_inherited, LUNA, "xhigh"),
        (parent_inherited, ASTRA, "disabled"),
        (terra, TERRA, "high"),
        (sol, SOL, "ultra"),
        (back, ASTRA, "disabled"),
    ] {
        let attempt: String = db
            .query_row(
                "SELECT attempt FROM bindings WHERE raw_id=?1 AND object_type='response'",
                [&response],
                |row| row.get(0),
            )
            .unwrap();
        let row = rows.iter().find(|row| row["id"] == attempt).unwrap();
        assert_eq!(row["kind"], "admitted", "{row}");
        assert_eq!(row["model"], model, "{row}");
        assert_eq!(row["reasoningEffort"], "low", "{row}");
        assert_eq!(row["selectedReasoningEffort"], selected, "{row}");
    }
    for (id, reason) in [
        (cross_model, "reasoning_effort_context_unavailable"),
        (cross_lane, "reasoning_effort_context_unavailable"),
        (active_incompatible, "reasoning_effort_model_not_allowed"),
        (denied_history, "reasoning_effort_key_not_allowed"),
        (denied_concrete, "reasoning_effort_key_not_allowed"),
    ] {
        let row = rows.iter().find(|row| row["requestID"] == id).unwrap();
        assert_eq!(row["kind"], "rejected", "{row}");
        assert_eq!(row["rejectionReason"], reason, "{row}");
        assert!(row["selectedReasoningEffort"].is_null(), "{row}");
    }
    drop(socket);
    gateway.terminate();
    stop.send(()).unwrap();
    upstream.join().unwrap();
}
