use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

use bytes::Bytes;
use codexone_storage::Database;
use codexone_usage::{BusinessDay, Context, Error, OverviewSource, OverviewState, Reader, Usage};
use http::{Request, StatusCode};
use rusqlite::params;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::oneshot;

const DAY: i64 = 86_400;
const UTC: i64 = 20_000 * DAY;
const START: i64 = UTC - 8 * 3600;
const NOW: i64 = START + 1800;

struct Fixture {
    db: Database,
    _temp: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let temp = TempDir::new().unwrap();
        let db = Database::open_or_create(temp.path().join("core.sqlite")).unwrap();
        Self { db, _temp: temp }
    }

    fn seed(&self) {
        let db = self.db.connection();
        for (id, archived) in [("key", None), ("archived", Some(START))] {
            let key = json!({"id": id, "principal": "synthetic", "displayName": "Test key",
                "enabled": archived.is_none(), "archivedAtUnixSeconds": archived});
            db.execute(
                "INSERT INTO managed_keys VALUES (?,?,?)",
                params![id, id, key.to_string()],
            )
            .unwrap();
        }
        db.execute("INSERT INTO health_models VALUES ('model')", [])
            .unwrap();
        for (id, at, state, closed, usage, outcome, rate) in [
            (
                "complete",
                Some(START),
                "settled",
                None,
                Some(
                    json!({"inputTokens": 18, "outputTokens": 8, "cachedTokens": 4,
                     "estimatedMicros": 11, "completeness": "complete"}),
                ),
                Some(
                    json!({"kind": "succeeded", "firstEventMilliseconds": 200, "totalMilliseconds": 500}),
                ),
                Some("16"),
            ),
            (
                "closed",
                Some(START + 5),
                "settled",
                Some(START + 100),
                Some(json!({"inputTokens": 12, "estimatedMicros": 5,
                    "completeness": "partial", "priceCompleteness": "partial",
                    "usageMissingReasons": ["output_tokens"]})),
                Some(
                    json!({"kind": "failed", "failure": "indeterminate", "firstEventMilliseconds": 100}),
                ),
                None,
            ),
            (
                "cancel",
                Some(START + 5),
                "unknown",
                None,
                None,
                Some(json!({"kind": "cancelled", "failure": "client_cancelled"})),
                None,
            ),
            (
                "inflight",
                Some(START + 6),
                "intent",
                None,
                None,
                None,
                None,
            ),
            ("old", None, "settled", None, None, None, None),
            (
                "image",
                Some(START + 9),
                "settled",
                None,
                Some(
                    json!({"nativeImages": true, "inputTokens": 10, "outputTokens": 10, "images": 2,
                    "completeness":"complete", "estimatedMicros": 99}),
                ),
                Some(json!({"kind": "succeeded"})),
                Some("901"),
            ),
            (
                "price-unavailable",
                Some(START + 10),
                "settled",
                None,
                Some(
                    json!({"inputTokens": 2, "outputTokens": 3, "estimatedMicros": 99,
                    "completeness": "complete", "priceCompleteness": "unavailable"}),
                ),
                Some(json!({"kind":"succeeded"})),
                Some("24"),
            ),
            (
                "outside",
                Some(START + DAY),
                "settled",
                None,
                None,
                None,
                None,
            ),
        ] {
            db.execute("INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,pricing_version,
                    reserved,state,admission_json,created_at_epoch,outcome_json,usage_json,request_id,
                    closed_unknown_at_epoch,output_rate_settled_at,output_rate)
                    VALUES (?1,'synthetic','key','namespace','account','window','policy','pricing',
                    50,?2,?3,?4,?5,?6,?1,?7,?8,?9)",
                params![id, state, r#"{"model":"model","mode":"generation","reasoningEffort":"low","requestMetadataRecorded":true}"#,
                    at, outcome.map(|v| v.to_string()), usage.map(|v| v.to_string()),
                    closed, rate.map(|_| NOW - if id == "complete" { 5 } else { 2 }), rate]).unwrap();
        }
        for (id, at, reason) in [
            ("reject", START + 5, Some("reasoning_effort_not_allowed")),
            ("legacy", START + 5, None),
            ("expired", NOW - 30 * DAY - 1, None),
        ] {
            db.execute("INSERT INTO request_diagnostics(request_id,at_epoch,key_id,model,mode,failure,reason,reasoning_effort)
               VALUES (?1,?2,'key','model','generation','model_not_allowed',?3,'high')",
                params![id, at, reason]).unwrap();
        }
        db.execute("INSERT INTO usage_daily(day_epoch,key_id,model,mode,outcome,failure,completeness,usage_unknown,
                requests,last_used_epoch,input_tokens,output_tokens,estimated_micros,price_unknown) VALUES
                (?1,'key','model','generation','succeeded','','complete',0,3,?2,20,10,7,0)",
            params![UTC - DAY, START - 10]).unwrap();
    }

    fn reader(&self) -> Reader {
        Reader::open(self.db.path(), Duration::from_secs(1), || true).unwrap()
    }
}

fn request(path: &str) -> Request<Bytes> {
    Request::builder().uri(path).body(Bytes::new()).unwrap()
}

async fn fetch(usage: &Usage, path: &str, context: Arc<Context>) -> (StatusCode, Value) {
    let response = usage.route(&request(path), NOW, context).await.unwrap();
    assert_eq!(response.headers()["cache-control"], "no-store");
    (
        response.status(),
        serde_json::from_slice(response.body()).unwrap(),
    )
}

async fn get(usage: &Usage, path: &str) -> Value {
    let (status, result) = fetch(usage, path, Arc::default()).await;
    assert_eq!(status, StatusCode::OK, "{path}: {result}");
    result
}

#[tokio::test]
async fn history_projects_only_explicit_interruption_details() {
    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    for (attempt, reason, interrupted) in [
        ("complete", "unspecified", Some(true)),
        ("closed", "unspecified", None),
        ("cancel", "steered", None),
    ] {
        let mut outcome = json!({
            "kind": "failed", "failure": "indeterminate", "upstreamIncompleteReason": reason
        });
        if let Some(interrupted) = interrupted {
            outcome["upstreamInterrupted"] = json!(interrupted);
        }
        db.execute(
            "UPDATE attempts SET outcome_json=?2 WHERE id=?1",
            params![attempt, outcome.to_string()],
        )
        .unwrap();
    }
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let page = get(
        &usage,
        &format!("/api/usage?start={START}&end={}", START + DAY),
    )
    .await;
    let rows = page["rows"].as_array().unwrap();
    for (attempt, reason) in [
        ("complete", "interrupted"),
        ("closed", "unspecified"),
        ("cancel", "steered"),
    ] {
        let row = rows.iter().find(|row| row["requestID"] == attempt).unwrap();
        assert_eq!(row["upstreamIncompleteReason"], reason);
    }
}

#[tokio::test]
async fn history_window_pagination_and_rejections_preserve_public_semantics() {
    let fixture = Fixture::new();
    fixture.seed();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let path = format!("/api/usage?start={START}&end={}&limit=5", START + DAY);
    fixture.db.connection().execute(
        "UPDATE attempts SET admission_json=json_set(admission_json,'$.routingReason','soonest_reset') WHERE id='closed'", [],
    ).unwrap();
    fixture.db.connection().execute(
        "UPDATE attempts SET admission_json=json_set(admission_json,'$.routingReason','quota_progress') WHERE id='complete'", [],
    ).unwrap();
    fixture.db.connection().execute(
        "UPDATE attempts SET admission_json=json_set(admission_json,'$.routingReason','reset_due','$.sessionChange','rate_limit') WHERE id='cancel'", [],
    ).unwrap();
    let page = get(&usage, &path).await;
    assert_eq!(page["timezone"], "UTC+08:00");
    assert_eq!(page["totals"]["admitted"], 6);
    assert_eq!(page["totals"]["recordedRejections"], 2);
    assert_eq!(page["totals"]["cancelled"], 1);
    assert_eq!(page["totals"]["historicalWithoutTime"], 1);
    assert_eq!(page["totals"]["usageUnknown"], 2);
    assert_eq!(
        page["totals"]["unknownReasons"],
        json!({"client_cancelled":1,"indeterminate":1})
    );
    assert_eq!(page["totals"]["p95FirstEventMilliseconds"], 200);
    assert_eq!(page["totals"]["metrics"]["inputTokens"], "32");
    assert_eq!(page["totals"]["metrics"]["images"], "2");
    assert_eq!(page["totals"]["metrics"]["estimatedMicros"], "16");
    assert_eq!(page["totals"]["metrics"]["priceCompleteness"], "partial");
    assert_eq!(page["keyTokens"][0]["outputTokens"], "11");
    assert_eq!(page["buckets"].as_array().unwrap().len(), 24);
    assert_eq!(
        page["rows"][0]["metrics"]["priceCompleteness"],
        "unavailable"
    );
    assert_eq!(page["rows"][1]["metrics"]["inputTokens"], Value::Null);
    assert_eq!(page["rows"][3]["rejectionStage"], "validation");

    let cursor = page["nextCursor"].as_str().unwrap();
    let next = get(&usage, &format!("{path}&after={cursor}")).await;
    let ids: Vec<_> = next["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["closed", "cancel", "complete"]);
    assert_eq!(page["rows"][3]["routingReason"], Value::Null);
    assert_eq!(next["rows"][0]["routingReason"], "soonest_reset");
    assert_eq!(next["rows"][1]["routingReason"], "reset_due");
    assert_eq!(next["rows"][1]["sessionChange"], "rate_limit");
    assert_eq!(next["rows"][0]["sessionChange"], Value::Null);
    assert_eq!(next["rows"][2]["routingReason"], "quota_progress");
    assert_eq!(next["rows"][0]["state"], "closed_unknown");
    assert_eq!(next["rows"][0]["completeness"], Value::Null);
    assert_eq!(next["rows"][0]["metrics"]["inputTokens"], "12");
    assert_eq!(next["nextCursor"], Value::Null);

    let rejected = get(
        &usage,
        &format!("{path}&rejectedOnly=true&rejectionGroup=model_not_allowed:unrecorded"),
    )
    .await;
    assert_eq!(rejected["totals"]["admitted"], 0);
    assert_eq!(rejected["totals"]["recordedRejections"], 1);
    assert_eq!(rejected["lifetimeGovernance"]["exposureMicros"], "100");
    assert_eq!(
        rejected["rejectionCounts"],
        json!([{"failure":"model_not_allowed","reason":null,"count":1}])
    );

    for query in [
        "&key=a&key=b",
        "&nope=1",
        "&failedOnly=1",
        "&after=abc",
        "&rejectionGroup=model_not_allowed:unrecorded",
    ] {
        let (status, body) = fetch(&usage, &format!("{path}{query}"), Arc::default()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], "invalid_command");
    }
}

#[tokio::test]
async fn api_prices_match_across_views_without_rewriting_ledger_estimates() {
    let fixture = Fixture::new();
    fixture.seed();
    fixture
        .db
        .connection()
        .execute(
            "UPDATE attempts SET admission_json=json_set(admission_json,'$.model','gpt-6.2-sol'),
        outcome_json=json_set(outcome_json,'$.actualServiceTier','fast'),
        usage_json=json_set(usage_json,'$.cacheWriteTokens',json('[2,0]')) WHERE id='complete'",
            [],
        )
        .unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let span = format!("start={START}&end={}", START + DAY);
    let cost = get(&usage, &format!("/api/usage/cost?{span}")).await;
    let history = get(&usage, &format!("/api/usage?{span}")).await;
    let keys = get(&usage, "/api/usage/keys?includeArchived=false").await;
    let daily = get(&usage, "/api/usage/daily?days=1").await;
    let groups = get(&usage, &format!("/api/usage/breakdown?{span}&by=key")).await;
    let detail = history["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "complete")
        .unwrap();
    // Fast × (12 ordinary + 2 short writes + 4 cached + 8 output).
    assert_eq!(cost["totals"]["apiPicos"], "218800000");
    for metrics in [
        &history["totals"]["metrics"],
        &history["buckets"][0],
        &keys["keys"][0],
        &daily["buckets"][0]["metrics"],
        &groups["rows"][0]["metrics"],
        &detail["metrics"],
    ] {
        assert_eq!(metrics["apiPicos"], cost["totals"]["apiPicos"]);
        assert_eq!(metrics["apiPriced"], 1);
    }
    assert_eq!(keys["keys"][0]["estimatedMicros"], "16");
    assert_eq!(detail["metrics"]["estimatedMicros"], "11");
    assert_eq!(keys["keys"][0]["admitted"], cost["totals"]["admitted"]);
    fixture
        .db
        .connection()
        .execute(
            "UPDATE attempts SET created_at_epoch=?1 WHERE id='complete'",
            [NOW],
        )
        .unwrap();
    let live = get(&usage, "/api/usage/keys?includeArchived=false").await;
    let current = get(&usage, &format!("/api/usage?{span}")).await;
    let cost = get(&usage, &format!("/api/usage/cost?{span}")).await;
    assert_eq!(live["keys"][0]["admitted"], keys["keys"][0]["admitted"]);
    assert_eq!(cost["totals"]["priced"], 0);
    assert_eq!(live["keys"][0]["apiPriced"], 0);
    assert_eq!(current["totals"]["metrics"]["apiPriced"], 0);
    assert!(current["rows"][0]["metrics"]["apiPicos"].is_null());
}

#[tokio::test]
async fn forecast_needs_prior_history_and_excludes_today_even_at_the_business_day_boundary() {
    let fixture = Fixture::new();
    fixture.seed();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let path = format!("/api/usage/daily?days=7&end={START}&forecast=true");
    let db = fixture.db.connection();
    db.execute("UPDATE usage_daily SET day_epoch=?1", [UTC - 10 * DAY])
        .unwrap();
    db.execute(
        "UPDATE attempts SET created_at_epoch=?1 WHERE id='old'",
        [START - 1],
    )
    .unwrap();
    assert_eq!(get(&usage, &path).await["forecastHistory"], false);
    db.execute("UPDATE attempts SET created_at_epoch=?1,usage_json=json_object('completeness','complete','inputTokens',0,'cachedTokens',0,'outputTokens',0) WHERE id='old'",[START-7*DAY]).unwrap();
    db.execute("UPDATE usage_daily SET day_epoch=?1", [UTC - DAY])
        .unwrap();
    assert_eq!(get(&usage, &path).await["forecastHistory"], false);
    db.execute("UPDATE usage_daily SET day_epoch=?1", [UTC - 10 * DAY])
        .unwrap();
    let week = get(&usage, &path).await;
    assert_eq!(week["forecastHistory"], true);
    assert_eq!(week["buckets"][0]["metrics"]["apiPicos"], "0");
    assert_eq!(week["buckets"][0]["metrics"]["apiPriced"], 1);
    assert_eq!(week["buckets"][6]["requests"], 0);
}

#[tokio::test]
async fn daily_capacity_counts_the_same_known_prices_as_history_and_keys() {
    let fixture = Fixture::new();
    fixture.seed();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    // Legacy native records may have no renderer tokens but a priced SVG author.
    fixture.db.connection().execute(
        "UPDATE attempts SET usage_json=json_set(usage_json,'$.svgInputTokens',3,'$.estimatedMicros',7) WHERE id='image'",
        [],
    ).unwrap();
    let history = get(
        &usage,
        &format!("/api/usage?start={START}&end={}", START + DAY),
    )
    .await;
    let price = &history["totals"]["metrics"]["estimatedMicros"];
    // 11 complete + 5 partial + 7 SVG. The unavailable estimate of 99 is excluded.
    assert_eq!(price, "23");
    let daily = get(&usage, "/api/usage/daily?days=1").await;
    assert_eq!(&daily["buckets"][0]["metrics"]["estimatedMicros"], price);
    let keys = get(&usage, "/api/usage/keys?includeArchived=false").await;
    assert_eq!(&keys["keys"][0]["estimatedMicros"], price);
    let context = Arc::new(Context {
        daily_budget_micros: Some(100),
        ..Context::default()
    });
    let (status, headroom) = fetch(&usage, "/api/usage/headroom", context).await;
    assert_eq!(status, StatusCode::OK);
    let capacity = headroom["capacities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["name"] == "daily_estimated_micros")
        .unwrap();
    assert_eq!(&capacity["current"], price);
}

#[tokio::test]
async fn daily_merges_retained_attempts_and_archive_counts_without_scaling_charges() {
    let fixture = Fixture::new();
    fixture.seed();
    fixture.db.connection().execute(
        "INSERT INTO usage_daily(day_epoch,key_id,model,mode,outcome,failure,completeness,usage_unknown,
                requests,last_used_epoch,input_tokens,svg_output_tokens,estimated_micros,price_unknown) VALUES
                (?1,'key','model','generation','failed','indeterminate','partial',1,12,?2,27,6,9,2),
                (?1,'key','else','generation','failed','indeterminate','partial',1,23,?2,90,7,35,1),
                (?1,'archived','model','generation','failed','indeterminate','partial',1,42,?2,30,8,24,1)",
        params![UTC,START+11],
    ).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let daily = get(&usage, "/api/usage/daily?days=1&key=key&model=model").await;
    let bucket = &daily["buckets"][0];
    assert_eq!(bucket["requests"], 18);
    assert_eq!(bucket["failed"], 13);
    assert_eq!(bucket["usageUnknown"], 14);
    assert_eq!(bucket["failures"]["indeterminate"], 13);
    assert_eq!(bucket["unknownReasons"]["indeterminate"], 13);
    assert_eq!(bucket["metrics"]["inputTokens"], "59");
    assert_eq!(bucket["metrics"]["svgOutputTokens"], "6");
    assert_eq!(bucket["metrics"]["estimatedMicros"], "25");
    assert_eq!(bucket["metrics"]["priceCompleteness"], "partial");
}

#[tokio::test]
async fn last_use_survives_archival_and_empty_days_without_inventing_activity() {
    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    db.execute("UPDATE attempts SET created_at_epoch=?1 WHERE key_id='key' AND created_at_epoch IS NOT NULL",
        [START-100]).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let all = get(&usage, "/api/usage/keys").await;
    let never = &all["keys"][0];
    assert_eq!(never["keyID"], "archived");
    assert!(never["lastUsedAtUnixSeconds"].is_null());
    let rolled = &all["keys"][1];
    assert_eq!(rolled["admitted"], 0);
    assert_eq!(rolled["failed"], 0);
    assert!(rolled["estimatedMicros"].is_null());
    assert!(rolled["firstUsedTodayAtUnixSeconds"].is_null());
    assert!(rolled["lastUsedTodayAtUnixSeconds"].is_null());
    assert_eq!(rolled["lastUsedAtUnixSeconds"], START - 10);
    db.execute("DELETE FROM attempts", []).unwrap();
    let archived_only = get(&usage, "/api/usage/keys?includeArchived=false").await;
    assert_eq!(
        archived_only["keys"][0]["lastUsedAtUnixSeconds"],
        START - 10
    );
}

#[tokio::test]
async fn summaries_include_rollups_and_publish_live_sections_with_freshness() {
    let fixture = Fixture::new();
    fixture.seed();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let daily = get(&usage, "/api/usage/daily?days=3&key=key&model=model").await;
    assert_eq!(
        daily["buckets"][0]["metrics"]["priceCompleteness"],
        Value::Null
    );
    assert_eq!(daily["buckets"][1]["requests"], 3);
    assert_eq!(daily["buckets"][1]["metrics"]["estimatedMicros"], "7");
    assert_eq!(daily["buckets"][2]["atUnixSeconds"], START);
    assert_eq!(daily["buckets"][2]["requests"], 6);
    assert_eq!(daily["buckets"][2]["succeeded"], 3);
    assert_eq!(daily["buckets"][2]["cancelled"], 1);
    assert_eq!(daily["buckets"][2]["failures"]["client_cancelled"], 1);
    assert_eq!(daily["buckets"][2]["unknownReasons"]["client_cancelled"], 1);
    assert_eq!(daily["buckets"][2]["recordedRejections"], 2);
    assert_eq!(daily["buckets"][2]["metrics"]["estimatedMicros"], "16");
    assert_eq!(
        fetch(&usage, "/api/usage/daily?end=86400", Arc::default())
            .await
            .0,
        StatusCode::BAD_REQUEST
    );

    let keys = get(&usage, "/api/usage/keys?includeArchived=false").await;
    assert_eq!(keys["keys"].as_array().unwrap().len(), 1);
    let key = &keys["keys"][0];
    assert_eq!(key["tokens"], "73");
    assert_eq!(key["fastMode"], false);
    fixture.db.connection().execute(
        "UPDATE managed_keys SET metadata_json=json_set(metadata_json,'$.revision',2,'$.fastMode',json('true')) WHERE id='key'", [],
    ).unwrap();
    fixture.db.connection().execute(
        "UPDATE attempts SET admission_json=json_set(admission_json,'$.serviceTier','priority') WHERE id='inflight'", [],
    ).unwrap();
    let updated_keys = get(&usage, "/api/usage/keys?includeArchived=false").await;
    assert_eq!(updated_keys["keys"][0]["revision"], 2);
    assert_eq!(updated_keys["keys"][0]["fastMode"], true);
    let current = get(&usage, "/api/usage/in-flight").await;
    assert_eq!(current["rows"][0]["serviceTier"], "priority");
    assert_eq!(key["tokenBreakdown"], json!({"input":"52","output":"21"}));
    assert_eq!(key["firstUsedTodayAtUnixSeconds"], START);
    assert_eq!(key["lastUsedTodayAtUnixSeconds"], START + 10);
    assert_eq!(key["lastUsedAtUnixSeconds"], START + DAY);
    assert_eq!(key["estimatedMicros"], "16");
    assert_eq!(key["priceUsageIncomplete"], true);
    assert_eq!(key["tokenUsageIncomplete"], true);

    let clients = Arc::new(codexone_usage::DataClients::default());
    let mut revisions = clients.revision();
    let first = clients.register("key");
    let second = clients.register("key");
    revisions.changed().await.unwrap();
    let context = Arc::new(Context {
        clients: clients.snapshot(),
        live_output_after: Some(NOW - 3),
        first_events: [("inflight".into(), false)].into(),
        default_reasoning_efforts: [("model".into(), "low".into())].into(),
        ..Context::default()
    });
    let (status, options) = fetch(&usage, "/api/usage/options", context.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(options["keyOptions"][0]["archived"], true);
    assert_eq!(options["models"], json!(["model"]));
    assert_eq!(options["defaultReasoningEfforts"], json!({"model":"low"}));
    let headroom = get(&usage, "/api/usage/headroom").await;
    assert_eq!(headroom["accounts"][0]["current"], 1);
    assert_eq!(headroom["unknownReconciliation"]["count"], 1);

    let mut state = OverviewState::new(NOW);
    let sample = usage.sample_overview(NOW, context.clone()).await;
    let updates = state.update_usage(NOW, sample).unwrap();
    let flight = &updates[&OverviewSource::InFlight]["data"];
    assert_eq!(flight["clients"][0]["keyID"], "key");
    assert_eq!(flight["clients"][0]["displayName"], "Test key");
    assert_eq!(flight["clients"][0]["count"], 2);
    drop(first);
    revisions.changed().await.unwrap();
    assert_eq!(clients.snapshot()[0].count, 1);
    drop(second);
    revisions.changed().await.unwrap();
    assert!(clients.snapshot().is_empty());
    assert_eq!(flight["rows"][0]["hasFirstEvent"], false);
    assert_eq!(flight["rows"][0]["serviceTier"], "priority");
    assert_eq!(
        updates[&OverviewSource::Keys]["data"]["keys"][0]["fastMode"],
        true
    );
    assert_eq!(flight["recentRequestOutputRateMedian"], 24.0);
    let mut shared_second = (*context).clone();
    shared_second.live_output_after = Some(NOW - 2);
    let historical = usage
        .sample_activity(NOW, Arc::new(shared_second.clone()))
        .await
        .unwrap();
    assert!(historical["recentRequestOutputRateMedian"].is_null());
    shared_second
        .live_output_attempts
        .insert("price-unavailable".into());
    let observed = usage
        .sample_activity(NOW, Arc::new(shared_second))
        .await
        .unwrap();
    assert_eq!(observed["recentRequestOutputRateMedian"], 24.0);
    assert_eq!(
        observed["requestOutputRateMediansByDay"],
        historical["requestOutputRateMediansByDay"]
    );
    assert_eq!(
        flight["requestOutputRateMediansByDay"][START.to_string()],
        20.0
    );
    assert_eq!(
        flight["requestOutputRateByHour"]["points"][START.to_string()],
        json!({"median":20.0,"count":2})
    );
    let snapshot = serde_json::to_value(state.snapshot()).unwrap();
    assert_eq!(snapshot.as_object().unwrap().len(), 8);
    assert_eq!(snapshot["system"]["freshness"], "unavailable");
    assert_eq!(snapshot["system"]["data"], Value::Null);

    let sample = usage.sample_overview(NOW, context).await.unwrap();
    let data = sample[&OverviewSource::Daily].clone();
    let metadata_only = state
        .update(NOW + 1, [(OverviewSource::Daily, data)].into())
        .unwrap();
    assert_eq!(metadata_only[&OverviewSource::Daily]["version"], 1);
    assert!(metadata_only[&OverviewSource::Daily].get("data").is_none());
    let failure = state.update_usage(NOW + 2, Err(Error::Capacity)).unwrap();
    assert_eq!(failure[&OverviewSource::Daily]["freshness"], "stale");
    assert_eq!(failure[&OverviewSource::Daily]["lastSuccessAt"], NOW + 1);
    assert_eq!(
        serde_json::to_value(state.snapshot()).unwrap()["daily"]["data"],
        snapshot["daily"]["data"]
    );
}

#[tokio::test]
async fn one_reader_keeps_a_snapshot_while_the_writer_commits() {
    let fixture = Fixture::new();
    let reader = fixture.reader();
    let (started_tx, started_rx) = oneshot::channel();
    let (resume_tx, resume_rx) = mpsc::channel();
    let task = tokio::spawn({
        let reader = reader.clone();
        async move {
            reader
                .read(move |tx| {
                    let before: i64 =
                        tx.query_row("SELECT COUNT(*) FROM health_models", [], |row| row.get(0))?;
                    assert!(
                        tx.execute("INSERT INTO health_models VALUES ('forbidden')", [])
                            .is_err()
                    );
                    started_tx.send(()).unwrap();
                    resume_rx.recv_timeout(Duration::from_secs(1)).unwrap();
                    let after: i64 =
                        tx.query_row("SELECT COUNT(*) FROM health_models", [], |row| row.get(0))?;
                    Ok((before, after))
                })
                .await
        }
    });
    started_rx.await.unwrap();
    assert_eq!(reader.read(|_| Ok(())).await, Err(Error::Capacity));
    fixture
        .db
        .connection()
        .execute("INSERT INTO health_models VALUES ('written')", [])
        .unwrap();
    resume_tx.send(()).unwrap();
    assert_eq!(task.await.unwrap(), Ok((0, 0)));
    assert_eq!(
        reader
            .read(|tx| Ok(
                tx.query_row("SELECT COUNT(*) FROM health_models", [], |row| row
                    .get::<_, i64>(0))?
            ))
            .await,
        Ok(1)
    );
}

#[tokio::test]
async fn sqlite_cancellation_budget_and_storage_gate_release_the_reader() {
    const LONG: &str = "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000000) SELECT sum(x) FROM n";
    let fixture = Fixture::new();
    let timed = Reader::open(fixture.db.path(), Duration::from_millis(20), || true).unwrap();
    assert_eq!(
        timed
            .read(|tx| Ok(tx.query_row(LONG, [], |row| row.get::<_, i64>(0))?))
            .await,
        Err(Error::Capacity)
    );
    assert_eq!(timed.read(|_| Ok(())).await, Ok(()));

    let allowed = Arc::new(AtomicBool::new(true));
    let reader = Reader::open(fixture.db.path(), Duration::from_secs(5), {
        let allowed = allowed.clone();
        move || allowed.load(Ordering::Relaxed)
    })
    .unwrap();
    let (start_tx, start_rx) = oneshot::channel();
    let running = tokio::spawn({
        let reader = reader.clone();
        async move {
            reader
                .read(move |tx| {
                    start_tx.send(()).unwrap();
                    Ok(tx.query_row(LONG, [], |row| row.get::<_, i64>(0))?)
                })
                .await
        }
    });
    start_rx.await.unwrap();
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());
    // Cancellation has to drain the blocking job before capacity is released.
    tokio::time::timeout(Duration::from_secs(1), async {
        while reader.read(|_| Ok(())).await == Err(Error::Capacity) {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();
    allowed.store(false, Ordering::Relaxed);
    assert_eq!(reader.read(|_| Ok(())).await, Err(Error::Capacity));
    allowed.store(true, Ordering::Relaxed);
    assert_eq!(reader.read(|_| Ok(())).await, Ok(()));
}

#[tokio::test]
async fn attention_preserves_missing_and_independently_unavailable_sources() {
    use codexone_usage::ProtocolExtensions;

    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    db.execute(
        "INSERT INTO accounts VALUES ('account','namespace',1,1,'enabled',
         'auth_uncertain','synthetic-unused',NULL,?,'Synthetic account')",
        [NOW],
    )
    .unwrap();
    db.execute(
        "UPDATE managed_keys SET metadata_json=json_set(metadata_json,
          '$.expiresAtUnixSeconds',?,'$.policy.limits.tokens',50) WHERE id='key'",
        [NOW + DAY],
    )
    .unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let storage = json!({
        "pressure": "normal", "coreAvailable": true, "optionalWorkAllowed": true,
        "sampledUnixSeconds": NOW,
        "backup": {"enabled": true, "enabledUnixSeconds": NOW - 73 * 3600,
            "totalBytes": 0, "largestBundleBytes": 800 * 1024 * 1024},
    });
    let context = Arc::new(Context {
        storage,
        daily_requests: Some(5),
        protocol_extensions: ProtocolExtensions {
            names: [("x-codex-synthetic".to_owned(), NOW)].into(),
            overflow: false,
        },
        ..Context::default()
    });
    let (status, report) = fetch(&usage, "/api/attention", context.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let items = report["items"].as_array().unwrap();
    let item = |kind: &str| items.iter().find(|entry| entry["kind"] == kind).unwrap();
    assert_eq!(
        item("account_auth_uncertain")["subjectName"],
        "Synthetic account"
    );
    assert_eq!(item("quota_stale")["detail"]["reason"], "unavailable");
    assert_eq!(item("quota_stale")["sinceUnixSeconds"], Value::Null);
    assert_eq!(item("key_expiring")["sinceUnixSeconds"], NOW + DAY);
    assert_eq!(item("key_limit_near")["detail"]["usedPercent"], 146.0);
    assert_eq!(item("capacity_reference")["detail"]["exceeded"], true);
    assert_eq!(item("backup_stale")["severity"], "critical");
    assert_eq!(
        item("backup_size")["detail"]["largestBundleBytes"],
        800 * 1024 * 1024
    );
    assert_eq!(
        item("client_protocol_extension")["subjectName"],
        "x-codex-synthetic"
    );
    assert!(!items.iter().any(|entry| entry["kind"] == "quota_high"));

    db.execute(
        "INSERT INTO account_quota VALUES ('account',?)",
        [
            json!({"attemptedAtUnixSeconds": NOW, "observedAtUnixSeconds": NOW, "quota": {
                "limits": [{"id":"codex","primary":{"usedPercent":99.0}}],
            }})
            .to_string(),
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO account_quota_priming VALUES ('account',?)",
        [json!({"attention":"model_removed","lastAttemptAt":NOW}).to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO account_reset_credits VALUES ('account',?)",
        [json!({"failures":4,"settings":{"retryCount":3},"lastFailureAt":NOW}).to_string()],
    )
    .unwrap();
    let (_, report) = fetch(&usage, "/api/attention", context.clone()).await;
    let items = report["items"].as_array().unwrap();
    let item = |kind: &str| items.iter().find(|entry| entry["kind"] == kind).unwrap();
    assert_eq!(item("quota_high")["detail"]["usedPercent"], 99.0);
    assert!(
        item("quota_high")["detail"]["keyRanking"]
            .as_str()
            .unwrap()
            .contains("$0.000016")
    );
    assert_eq!(item("quota_priming")["detail"]["code"], "model_removed");
    assert_eq!(item("reset_credits")["detail"]["code"], "repeated_failure");

    db.execute("UPDATE account_quota SET record_json='not-json'", [])
        .unwrap();
    let (_, report) = fetch(&usage, "/api/attention", context.clone()).await;
    let items = report["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|entry| entry["kind"] == "attention_source_unavailable"
                && entry["detail"]["source"] == "accounts")
    );
    assert!(items.iter().any(|entry| entry["kind"] == "key_expiring"));

    let blocked = Arc::new(Context {
        storage: json!({"pressure":"blocked","coreAvailable":true,"optionalWorkAllowed":false}),
        ..Context::default()
    });
    let (_, report) = fetch(&usage, "/api/attention", blocked).await;
    let items = report["items"].as_array().unwrap();
    assert_eq!(items[0]["kind"], "storage_pressure");
    assert_eq!(
        items
            .iter()
            .filter(|entry| entry["kind"] == "attention_source_unavailable")
            .count(),
        3
    );
    assert!(items.iter().any(|entry| entry["kind"] == "backup_disabled"));
    assert_eq!(
        fetch(&usage, "/api/attention?unexpected=1", context)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn performance_uses_filtered_success_samples_without_imputing_missing_deltas() {
    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    db.execute("UPDATE attempts SET outcome_json=json_set(outcome_json,
        '$.firstEventMilliseconds',0,'$.firstTokenMilliseconds',0,'$.firstTextMilliseconds',350) WHERE id='complete'",[]).unwrap();
    db.execute("UPDATE attempts SET identity='second',key_id='archived',admission_json=json_set(admission_json,'$.model','other'),
        outcome_json=json_set(outcome_json,'$.firstTokenMilliseconds',200),
        usage_json=json_set(usage_json,'$.cachedTokens',0) WHERE id='price-unavailable'",[]).unwrap();
    db.execute(
        "UPDATE attempts SET admission_json=json_set(admission_json,'$.selectedReasoningEffort','disabled')
        WHERE id='complete'",
        [],
    ).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let path = format!("/api/usage/performance?start={START}&end={}", START + DAY);
    let result = get(&usage, &path).await;
    let total = &result["overall"];
    assert_eq!(total["requests"], 4);
    assert_eq!(total["cacheSamples"], 2);
    assert_eq!(total["cacheHitPercent"], 20.0);
    assert_eq!(result["trend"][0]["values"]["cacheSamples"], 2);
    assert_eq!(result["trend"][0]["values"]["cacheHitPercent"], 20.0);
    for dimension in ["accounts", "models", "keys"] {
        assert_eq!(result[dimension]["count"], 2);
        assert!(
            result[dimension]["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["cacheHitPercent"] == 0.0 && row["cacheSamples"] == 1)
        );
    }
    assert_eq!(total["succeeded"], 2);
    assert_eq!(total["tokenMedian"], 100.0);
    assert_eq!(total["tokenP95"], 200.0);
    assert_eq!(total["textSamples"], 1);
    assert_eq!(total["textMedian"], 350.0);
    assert_eq!(total["rateMedian"], 20.0);
    assert_eq!(result["accounts"]["count"], 2);
    assert_eq!(result["models"]["count"], 2);
    let filtered = get(&usage, &format!("{path}&model=other")).await;
    assert_eq!(filtered["overall"]["requests"], 1);
    assert!(filtered["overall"]["textMedian"].is_null());
    assert_eq!(filtered["accounts"]["rows"][0]["name"], "second");
    let page = get(&usage, &path.replace("/performance", "")).await;
    let row = page["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "complete")
        .unwrap();
    assert_eq!(row["firstTokenMilliseconds"], 0);
    assert_eq!(row["firstTextMilliseconds"], 350);
    assert_eq!(row["reasoningEffort"], "low");
    assert_eq!(row["selectedReasoningEffort"], "disabled");
    let rows = page["rows"].as_array().unwrap();
    for id in ["price-unavailable", "reject"] {
        let row = rows.iter().find(|row| row["id"] == id).unwrap();
        assert!(row["selectedReasoningEffort"].is_null());
    }
}

#[tokio::test]
async fn performance_bounds_latest_attempts_before_ranking_groups() {
    let fixture = Fixture::new();
    fixture.db.connection().execute(
        "WITH RECURSIVE series(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM series WHERE i<10000)
         INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,pricing_version,
            reserved,state,admission_json,created_at_epoch,outcome_json,request_id)
         SELECT 'sample-'||i,'synthetic','key','namespace','account-'||(i%65),'window','policy','pricing',
            50,'settled',json_object('model','synthetic'),?1,
            json_object('kind',CASE WHEN i=0 THEN 'failed' ELSE 'succeeded' END),'sample-'||i FROM series",
        [START],
    ).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let path = format!("/api/usage/performance?start={START}&end={}", START + DAY);
    let report = get(&usage, &path).await;
    assert_eq!(report["truncated"], true);
    assert_eq!(report["overall"]["requests"], 10000);
    assert_eq!(report["overall"]["succeeded"], 10000);
    assert!(report["overall"]["tokenP95"].is_null());
    let daily = get(
        &usage,
        &format!("/api/usage/daily?days=1&end={}", START + DAY),
    )
    .await;
    assert_eq!(daily["lastDayFirstToken"]["truncated"], true);
    assert_eq!(daily["lastDayFirstToken"]["samples"], 0);
    assert!(daily["lastDayFirstToken"]["p95Milliseconds"].is_null());
    assert_eq!(report["accounts"]["count"], 65);
    assert_eq!(report["accounts"]["rows"].as_array().unwrap().len(), 64);
    assert_eq!(report["accounts"]["rows"][0]["requests"], 154);
    assert_eq!(report["models"]["rows"][0]["requests"], 10000);
    let all = get(
        &usage,
        &format!("{}&by=account", path.replace("performance", "breakdown")),
    )
    .await;
    let rows = all["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 51);
    assert_eq!(rows[50]["other"], true);
    assert_eq!(rows[50]["groups"], 15);
    assert_eq!(
        rows.iter()
            .map(|g| g["requests"].as_u64().unwrap())
            .sum::<u64>(),
        10001
    );
    assert_eq!(
        rows.iter()
            .map(|g| g["failed"].as_u64().unwrap())
            .sum::<u64>(),
        1
    );
}

#[tokio::test]
async fn client_and_fault_dimensions_follow_history_filters_without_imputing_old_records() {
    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    db.execute("UPDATE attempts SET admission_json=json_set(admission_json,'$.client',json_object('kind','desktop','version','1.2.3','transport','bridge')),
        outcome_json=json_set(outcome_json,'$.metrics',json_object('queueMilliseconds',0,'connectionReused',0,'dispatchStarted',1)) WHERE id='complete'",[]).unwrap();
    db.execute("UPDATE attempts SET outcome_json=json_set(outcome_json,'$.fault','quota_exhausted','$.failure','rate_limited') WHERE id='closed'",[]).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let span = format!("start={START}&end={}", START + DAY);
    let groups = get(&usage, &format!("/api/usage/breakdown?{span}&by=client")).await;
    let rows = groups["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows[0]["name"].is_null());
    assert_eq!(rows[0]["requests"], 5);
    assert_eq!(rows[1]["name"], "desktop");
    assert_eq!(
        rows.iter()
            .map(|g| g["metrics"]["inputTokens"]
                .as_str()
                .unwrap()
                .parse::<u64>()
                .unwrap())
            .sum::<u64>(),
        32
    );
    let filtered = get(
        &usage,
        &format!(
            "/api/usage?{span}&client=desktop&transport=bridge&clientVersion=1.2.3&account=account"
        ),
    )
    .await;
    let detail = get(
        &usage,
        &format!("/api/usage?{span}&client=desktop&pageOnly=true"),
    )
    .await;
    assert_eq!(detail["rows"], filtered["rows"]);
    assert!(detail.get("totals").is_none());
    assert_eq!(filtered["totals"]["admitted"], 1);
    assert_eq!(filtered["totals"]["recordedRejections"], 0);
    let row = &filtered["rows"][0];
    assert_eq!(row["clientVersion"], "1.2.3");
    assert_eq!(row["queueMilliseconds"], 0);
    assert_eq!(row["connectionReused"], false);
    let faults = get(
        &usage,
        &format!("/api/usage/breakdown?{span}&by=fault&fault=quota_exhausted"),
    )
    .await;
    assert_eq!(faults["rows"][0]["name"], "quota_exhausted");
    assert_eq!(faults["rows"][0]["requests"], 1);
    for tail in [
        "&by=unknown",
        "&by=model&rejectedOnly=true",
        "&by=key&clientVersion=x",
        "&by=key&transport=bad",
        "&by=key&client=bad",
        "",
    ] {
        assert_eq!(
            fetch(
                &usage,
                &format!("/api/usage/breakdown?{span}{tail}"),
                Arc::new(Context::default())
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
    }
}

#[tokio::test]
async fn breakdown_ranks_late_groups_and_keeps_unrecorded_rows_out_of_the_tail() {
    let fixture = Fixture::new();
    // The most common version appears only after the bounded map fills. A
    // separate missing label must not take a slot from the 50 named groups.
    fixture.db.connection().execute(
        "WITH RECURSIVE series(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM series WHERE i<268)
         INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,pricing_version,
            reserved,state,admission_json,created_at_epoch,usage_json,outcome_json)
         SELECT 'record-'||i,'synthetic','key-'||i,'ns','account','window','policy','pricing',0,'settled',
            CASE WHEN i=0 THEN '{}' ELSE json_object('client',json_object('version','1.'||min(i,260))) END,
            ?1+i,json_object('inputTokens',1,'estimatedMicros',3,'completeness','complete'),
            json_object('kind','succeeded') FROM series",
        [START],
    ).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::new(480).unwrap());
    let window = format!("start={START}&end={}", START + DAY);
    let history = get(&usage, &format!("/api/usage?{window}")).await;
    assert!(history["keyTokens"].is_null());
    let report = get(
        &usage,
        &format!("/api/usage/breakdown?{window}&by=clientVersion"),
    )
    .await;
    let rows = report["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 52);
    assert_eq!(rows[0]["name"], "1.260");
    assert_eq!(rows[0]["requests"], 9);
    assert_eq!(rows[1]["name"], Value::Null);
    assert_eq!(rows[1]["other"], false);
    assert_eq!(rows[1]["requests"], 1);
    assert_eq!(rows[51]["other"], true);
    assert_eq!(rows[51]["groups"], 210);
    assert_eq!(rows[51]["metrics"]["estimatedMicros"], "630");
    let total: i64 = rows
        .iter()
        .map(|row| {
            row["metrics"]["estimatedMicros"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
        })
        .sum();
    assert_eq!(
        history["totals"]["metrics"]["estimatedMicros"],
        total.to_string()
    );
}

#[tokio::test]
async fn cost_report_scans_complete_month_and_rejects_an_over_limit_window() {
    let fixture = Fixture::new();
    let db = fixture.db.connection();
    let end = UTC - DAY;
    let start = end - 31 * DAY;
    let insert = |offset: i64, end: i64, keys: i64| {
        db.execute(
            "WITH RECURSIVE seq(i) AS (SELECT ?1 UNION ALL SELECT i+1 FROM seq WHERE i<?2)
             INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,
             pricing_version,reserved,state,admission_json,created_at_epoch,outcome_json,usage_json)
             SELECT 'cost-'||i,'synthetic','key-'||(i%?4),'ns','account','window','policy','pricing',
             0,'settled','{\"model\":\"gpt-6.2-sol\",\"serviceTier\":\"priority\"}',
             ?3+(i*113)%2678400,'{\"kind\":\"succeeded\",\"actualServiceTier\":\"default\"}',
             '{\"inputTokens\":12000,\"cachedTokens\":4000,\"cacheWriteTokens\":[3000,4000],
               \"outputTokens\":1000,\"completeness\":\"complete\",\"estimatedMicros\":987654}'
             FROM seq",
            params![offset, end, start, keys],
        ).unwrap();
    };
    insert(1, 31_000, 4);
    let usage = Usage::new(fixture.reader(), BusinessDay::default());
    let path = format!("/api/usage/cost?start={start}&end={end}");
    let started = std::time::Instant::now();
    let report = get(&usage, &path).await;
    eprintln!(
        "31,000 retained attempts in a 31-day window: {:?}",
        started.elapsed()
    );
    assert_eq!(report["endUnixSeconds"], end);
    assert_eq!(report["totals"]["admitted"], 31_000);
    assert_eq!(report["totals"]["priced"], 31_000);
    assert_eq!(report["totals"]["fast"], 0);
    assert_eq!(report["totals"]["apiPicos"], "1236900000000000");
    assert_eq!(report["totals"]["cacheReadSavingsPicos"], "235600000000000");
    assert_eq!(report["totals"]["cacheWritePicos"], "852500000000000");
    assert_eq!(report["byModel"].as_array().unwrap().len(), 1);
    assert_eq!(report["byKey"].as_array().unwrap().len(), 4);
    let key_report = get(&usage, &format!("{path}&key=key-0")).await;
    assert_eq!(key_report["totals"]["admitted"], 7_750);

    insert(31_001, 31_200, 200);
    let (status, failure) = fetch(&usage, &path, Arc::default()).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(failure["error"]["code"], "usage_query_capacity");
    db.execute(
        "DELETE FROM attempts WHERE key_id NOT IN ('key-0','key-1','key-2','key-3') OR CAST(substr(id,6) AS INTEGER)>31000",
        [],
    )
    .unwrap();

    insert(31_001, 100_001, 4);
    let (status, failure) = fetch(&usage, &path, Arc::default()).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(failure.get("totals").is_none());
    let unchanged: i64 = db
        .query_row(
            "SELECT SUM(json_extract(usage_json,'$.estimatedMicros')) FROM attempts",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unchanged, 100_001 * 987_654);
    db.execute("UPDATE attempts SET created_at_epoch=?1", [UTC - 2 * DAY])
        .unwrap();
    let forecast = get(
        &usage,
        &format!("/api/usage/daily?days=7&end={}&forecast=true", UTC - DAY),
    )
    .await;
    assert_eq!(forecast["forecastOverLimit"], true);
    assert!(forecast.get("buckets").is_none());
}

#[tokio::test]
async fn cost_report_keeps_legacy_gaps_visible() {
    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    db.execute("UPDATE attempts SET admission_json=json_set(admission_json,'$.model','gpt-6.2-sol') WHERE id='complete'", []).unwrap();
    let usage = Usage::new(fixture.reader(), BusinessDay::default());
    let path = format!("/api/usage/cost?start={}&end={}", START - DAY, START + DAY);
    let report = get(&usage, &path).await;
    assert_eq!(report["archived"], true);
    assert_eq!(report["endUnixSeconds"], NOW);
    assert_eq!(report["totals"]["unreportedTier"], 1);
    assert_eq!(report["totals"]["missingWrites"], 1);
    assert_eq!(report["historicalWithoutTime"], true);
    assert_eq!(report["totals"]["missingUsage"], 4);
    assert_eq!(report["totals"]["apiPicos"], "108400000");
}

#[tokio::test]
async fn cli_spend_uses_only_one_key_and_utc_calendar_month_with_explicit_nullable_limit() {
    let fixture = Fixture::new();
    let db = fixture.db.connection();
    let start = 1_832_976_000i64; // 2028-02-01 UTC
    let end = start + 29 * DAY;
    let insert = |id: &str, key: &str, at: Option<i64>, tokens: i64| {
        db.execute("INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,pricing_version,reserved,state,admission_json,created_at_epoch,outcome_json,usage_json)
            VALUES(?1,'synthetic',?2,'ns','account','window','policy','pricing',0,'settled',?3,?4,?5,?6)",
            params![id,key,json!({"model":"gpt-6.2-sol"}).to_string(),at,json!({"kind":"succeeded","actualServiceTier":"default"}).to_string(),json!({"inputTokens":tokens,"cachedTokens":0,"outputTokens":0,"completeness":"complete"}).to_string()]
        ).unwrap();
    };
    insert("prior", "a", Some(start - 1), 100);
    insert("first", "a", Some(start), 5000);
    insert("last", "a", Some(end - 10), 1);
    insert("next", "a", Some(end), 10000);
    insert("unrelated", "b", Some(start + 60), 500);
    insert("untimed", "c", None, 500);
    let cli = codexone_usage::CliSpend::new(fixture.reader());
    let parse = |body: Bytes| serde_json::from_slice::<Value>(&body).unwrap();
    let doc = parse(cli.read("a", 2, Some(1), end - 1).await.unwrap().unwrap());
    assert_eq!(
        doc,
        json!({"reached":true,"usage_periods":[{
          "period":"month","period_start":start,"period_end":end,
          "current_usage_amount":{"amount":"0.010002","unit":"usd"},
          "effective_usage_limit":{"amount":"0.01","unit":"usd"}
        }]})
    );
    let other = parse(cli.read("b", 2, None, end - 1).await.unwrap().unwrap());
    assert_eq!(
        other["usage_periods"][0]["current_usage_amount"]["amount"],
        "0.001"
    );
    assert_eq!(
        other["usage_periods"][0].get("effective_usage_limit"),
        Some(&Value::Null)
    );
    assert!(!other["reached"].as_bool().unwrap());
    assert!(cli.read("c", 1, None, end - 1).await.unwrap().is_none());
    let new_month = parse(cli.read("a", 2, Some(1), end + 1).await.unwrap().unwrap());
    assert_eq!(
        new_month["usage_periods"][0]["current_usage_amount"]["amount"],
        "0.02"
    );
    let revised = parse(cli.read("a", 3, Some(3), end + 2).await.unwrap().unwrap());
    assert_eq!(revised["reached"], false);
    db.execute("INSERT INTO usage_daily(day_epoch,key_id,model,mode,outcome,failure,completeness,usage_unknown,requests,last_used_epoch,price_unknown)
    VALUES(?1,'a','model','generation','failed','indeterminate','partial',1,1,?1,1)",[end]).unwrap();
    assert!(cli.read("a", 3, Some(3), end + 32).await.unwrap().is_none());
}

#[tokio::test]
async fn cli_spend_does_not_cache_a_busy_reader_or_report_a_truncated_total() {
    let fixture = Fixture::new();
    let allowed = Arc::new(AtomicBool::new(true));
    let reader = Reader::open(fixture.db.path(), Duration::from_secs(5), {
        let allowed = allowed.clone();
        move || allowed.load(Ordering::Relaxed)
    })
    .unwrap();
    let cli = codexone_usage::CliSpend::new(reader);
    let empty = cli.read("a", 1, None, NOW).await.unwrap().unwrap();
    let doc: Value = serde_json::from_slice(&empty).unwrap();
    assert_eq!(
        doc["usage_periods"][0]["current_usage_amount"]["amount"],
        "0.00"
    );
    allowed.store(false, Ordering::Relaxed);
    assert_eq!(cli.read("a", 1, None, NOW + 29).await, Ok(Some(empty)));
    for (key, revision, at) in [("a", 1, NOW + 30), ("a", 2, NOW + 1), ("b", 1, NOW + 1)] {
        assert_eq!(
            cli.read(key, revision, None, at).await,
            Err(Error::Capacity)
        );
    }
    allowed.store(true, Ordering::Relaxed);
    let db = fixture.db.connection();
    db.execute(
        "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<129)
         INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,
             pricing_version,reserved,state,admission_json,created_at_epoch,outcome_json,usage_json)
         SELECT 'cli-'||i,'synthetic','a','ns','account','window','policy','pricing',0,'settled',
             json_object('model','unpriced-'||i),?1,json_object('kind','succeeded'),
             json_object('inputTokens',10,'cachedTokens',0,'outputTokens',0,'completeness','complete')
         FROM seq",
        [NOW],
    ).unwrap();
    assert_eq!(cli.read("a", 2, None, NOW + 2).await, Err(Error::Capacity));
    db.execute("DELETE FROM attempts WHERE id='cli-129'", [])
        .unwrap();
    assert_eq!(cli.read("a", 2, None, NOW + 3).await, Ok(None));
}

#[tokio::test]
async fn efficiency_uses_matching_account_and_anchors_and_rejects_ambiguous_comparisons() {
    let fixture = Fixture::new();
    let db = fixture.db.connection();
    let usage = Usage::new(fixture.reader(), BusinessDay::default());
    let path = "/api/usage/efficiency?account=account&hours=1";
    let at = NOW - 17;
    db.execute("INSERT INTO accounts VALUES ('account','namespace',1,1,'enabled','ready','unused',NULL,?,NULL)",[at-86400]).unwrap();
    db.execute(
        "INSERT INTO account_quota VALUES('account',?)",
        [json!({"observedAtUnixSeconds":at,"attemptedAtUnixSeconds":at}).to_string()],
    )
    .unwrap();
    assert_eq!(get(&usage, path).await["state"], "no_window");
    for i in 0..=24 {
        let timestamp = at - 7200 + 300 * i;
        for (kind, duration) in [(0, 18000), (1, 604800)] {
            db.execute(
                "INSERT INTO account_quota_cycle_samples VALUES ('account',?,?,?,?,?,?)",
                params![
                    kind,
                    timestamp / 300,
                    timestamp,
                    (90 - i * (2 - kind)).to_string(),
                    at + 1800,
                    duration
                ],
            )
            .unwrap();
        }
    }
    assert_eq!(get(&usage, path).await["state"], "no_activity");
    for (id, account, when, tokens) in [
        ("before", "account", at - 7201, 300),
        ("old", "account", at - 7200, 50),
        ("new", "account", at - 3600, 75),
        ("after", "account", at, 1000),
        ("other", "else", at - 300, 1200),
    ] {
        db.execute("INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,pricing_version,reserved,state,admission_json,created_at_epoch,outcome_json,usage_json)
         VALUES(?1,'device','key','namespace',?2,'window','policy','pricing',0,'settled',?3,?4,?5,?6)",
         params![id,account,json!({"model":"gpt-6.2-sol"}).to_string(),when,json!({"kind":"succeeded","actualServiceTier":"standard"}).to_string(),
            json!({"inputTokens":tokens,"cachedTokens":0,"outputTokens":0,"completeness":"complete","cacheWriteTokens":[0,0]}).to_string()]).unwrap();
    }
    let doc = get(&usage, path).await;
    assert_eq!(doc["state"], "ready", "{doc}");
    assert_eq!(doc["durationSeconds"], 604800);
    assert_eq!(doc["previous"]["apiPicos"], "100000000");
    assert_eq!(doc["current"]["apiPicos"], "150000000");
    assert_eq!(doc["current"]["dropPoints"], 12.0);
    assert_eq!(doc["current"]["start"], at - 3600);
    assert_eq!(doc["current"]["end"], at);
    // A one-point change can straddle a binary exponent boundary.
    db.execute(
        "UPDATE account_quota_cycle_samples SET remaining=CASE
            WHEN at_epoch=?1 THEN '64.6' WHEN at_epoch=?2 THEN '63.6' ELSE '64.1' END
         WHERE kind=1 AND at_epoch>=?1",
        params![at - 3600, at],
    )
    .unwrap();
    let exact = get(&usage, path).await;
    assert_eq!(exact["state"], "ready", "{exact}");
    assert_eq!(exact["current"]["dropPoints"], 1.0);
    db.execute(
        "UPDATE account_quota_cycle_samples SET remaining='63.600001' WHERE kind=1 AND at_epoch=?",
        [at],
    )
    .unwrap();
    assert_eq!(get(&usage, path).await["state"], "low_signal");
    db.execute(
        "UPDATE account_quota_cycle_samples SET remaining=CASE WHEN at_epoch=? THEN '66' ELSE '78' END
         WHERE kind=1 AND at_epoch>=?",
        params![at, at - 3600],
    )
    .unwrap();
    // A solitary percentage jump does not establish a rate, even when a
    // shorter, overlapping window has more observations.
    assert_eq!(get(&usage, path).await["state"], "low_signal");
    db.execute(
        "UPDATE account_quota_cycle_samples SET remaining=cast(66+(?-at_epoch)/300 as text)
         WHERE kind=1 AND at_epoch>?",
        params![at, at - 3600],
    )
    .unwrap();
    db.execute("UPDATE attempts SET admission_json=json_set(admission_json,'$.model','gpt-6-luna') WHERE id='new'",[]).unwrap();
    assert_eq!(get(&usage, path).await["state"], "mixed_models");
    db.execute("UPDATE attempts SET usage_json=NULL WHERE id='new'", [])
        .unwrap();
    assert_eq!(get(&usage, path).await["state"], "usage_gap");
    db.execute(
        "UPDATE account_quota_cycle_samples SET reset_epoch=reset_epoch+120 WHERE at_epoch=?",
        [at - 300],
    )
    .unwrap();
    assert_eq!(get(&usage, path).await["state"], "reset");
    db.execute(
        "DELETE FROM account_quota_cycle_samples WHERE at_epoch BETWEEN ? AND ?",
        [at - 1500, at - 300],
    )
    .unwrap();
    assert_eq!(get(&usage, path).await["state"], "coverage");
    db.execute(
        "UPDATE account_quota SET record_json=json_set(record_json,'$.failure','unavailable')",
        [],
    )
    .unwrap();
    assert_eq!(get(&usage, path).await["state"], "stale");
    assert_eq!(
        fetch(
            &usage,
            "/api/usage/efficiency?account=account&hours=3",
            Arc::default()
        )
        .await
        .0,
        400
    );
}

#[tokio::test]
async fn idle_models_need_prior_use_and_no_recent_admission() {
    let fixture = Fixture::new();
    fixture.seed();
    let db = fixture.db.connection();
    let usage = Usage::new(fixture.reader(), BusinessDay::default());
    db.execute("INSERT INTO health_models VALUES ('unused')", [])
        .unwrap();
    let path = "/api/usage/model-idle";
    assert_eq!(get(&usage, path).await["models"], json!([]));
    db.execute("UPDATE attempts SET created_at_epoch=?1", [NOW - 30 * DAY])
        .unwrap();
    assert_eq!(get(&usage, path).await["models"], json!(["model"]));
    db.execute(
        "UPDATE attempts SET created_at_epoch=?1 WHERE id='complete'",
        [NOW - 30 * DAY + 1],
    )
    .unwrap();
    assert_eq!(get(&usage, path).await["models"], json!([]));
}

#[tokio::test]
async fn model_evidence_requires_the_same_key_model_and_identity_and_final_generation() {
    let fixture = Fixture::new();
    let db = fixture.db.connection();
    let usage = Usage::new(fixture.reader(), BusinessDay::default());
    let path = "/api/usage/model-evidence?key=tablet&model=sol";
    for account in ["a", "b", "c"] {
        db.execute(
            "INSERT INTO accounts VALUES (?1,?1,1,1,'enabled','ready','unused',NULL,?2,NULL)",
            params![account, NOW - 2 * DAY],
        )
        .unwrap();
    }
    for (id, age, account, kind, fault) in [
        ("too_old", DAY + 1, "c", "succeeded", ""),
        ("boundary", DAY, "b", "succeeded", ""),
        ("failed", 7200, "a", "failed", "overloaded"),
        ("recovered", 60, "a", "succeeded", ""),
        ("compact", 59, "a", "succeeded", ""),
        ("warmup", 58, "a", "succeeded", ""),
        ("priming", 57, "a", "failed", "rate_limited"),
        ("other_key", 56, "a", "succeeded", ""),
        ("other_model", 55, "a", "failed", "model_unavailable"),
        ("untrusted", 54, "b", "failed", "synthetic_untrusted_code"),
        ("cancelled", 53, "c", "cancelled", ""),
        ("closed", 52, "a", "failed", "overloaded"),
        ("not_settled", 51, "a", "succeeded", ""),
        ("no_result", 48, "c", "failed", ""),
        ("overload", 47, "c", "failed", "overloaded"),
        ("wrong_identity", 50, "a", "succeeded", ""),
        ("at_end", 0, "a", "succeeded", ""),
    ] {
        let key = if id == "other_key" {
            "desktop"
        } else {
            "tablet"
        };
        let model = if id == "other_model" { "terra" } else { "sol" };
        let mode = match id {
            "compact" | "warmup" | "priming" => id,
            _ => "generation",
        };
        let namespace = if id == "wrong_identity" { "b" } else { account };
        let state = if matches!(id, "not_settled" | "no_result" | "overload") {
            "unknown"
        } else {
            "settled"
        };
        let admission = json!({"model":model,"mode":mode});
        let outcome = json!({"kind":kind,"fault":fault,"firstTokenMilliseconds":125,"message":"synthetic upstream message"});
        db.execute(
            "INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,pricing_version,
                reserved,state,admission_json,created_at_epoch,outcome_json,closed_unknown_at_epoch)
             VALUES (?1,'device',?2,?3,?4,'window','policy','pricing',0,?5,?6,?7,?8,?9)",
            params![id, key, namespace, account, state, admission.to_string(), NOW-age,
                outcome.to_string(), (id=="closed").then_some(NOW-1)],
        ).unwrap();
    }
    db.execute(
        "UPDATE attempts SET output_rate='62.4' WHERE id='recovered'",
        [],
    )
    .unwrap();
    assert_eq!(
        get(&usage, path).await,
        json!({"asOf":NOW, "accounts":[
            {"id":"a","performance":{"requests":2,"succeeded":1,"rateLimited":0,"tokenP95":125,"rateMedian":62.4},"successAt":NOW-60,"failure":{"at":NOW-7200,"reason":"overloaded","usagePending":false}},
            {"id":"b","performance":{"requests":2,"succeeded":1,"rateLimited":0,"tokenP95":125,"rateMedian":null},"successAt":NOW-DAY,"failure":{"at":NOW-54,"reason":"other","usagePending":false}},
            {"id":"c","performance":{"requests":0,"succeeded":0,"rateLimited":0,"tokenP95":null,"rateMedian":null},"successAt":null,"failure":{"at":NOW-47,"reason":"overloaded","usagePending":true}}
        ]})
    );
    assert_eq!(
        get(&usage, "/api/usage/model-evidence?key=unused&model=sol").await["accounts"],
        json!([])
    );
    for invalid in [
        "model=sol",
        "key=tablet&model=",
        "key=tablet&key=a&model=sol",
        "key=a&model=b&start=10",
    ] {
        let path = format!("/api/usage/model-evidence?{invalid}");
        assert_eq!(fetch(&usage, &path, Arc::default()).await.0, 400);
    }
}
