use crate::cost::PRICE_COLUMNS;
use std::collections::{BTreeMap, HashMap};

use rusqlite::{Connection, params, params_from_iter};
use serde_json::{Value, json};

use crate::{
    BusinessDay, DAY, Result,
    aggregate::{Group, Sample},
    history::required_enum,
    query::{FAILURES, MODES, Query, safe_metadata},
    sql::{
        PRICE, PRICE_INCOMPLETE, Predicate, TEXT_CACHE, TEXT_INPUT, bounded, metric, metrics, rows,
    },
};

pub(crate) fn options(
    db: &Connection,
    day: BusinessDay,
    defaults: &BTreeMap<String, String>,
    include_stealth: bool,
) -> Result<Value> {
    let stealth_filter = if include_stealth {
        ""
    } else {
        " AND COALESCE(json_extract(k.metadata_json,'$.stealth'),0)=0"
    };
    let keys = bounded(rows(db, &format!("
        SELECT ids.id,json_extract(k.metadata_json,'$.principal'),json_extract(k.metadata_json,'$.displayName'),
          json_extract(k.metadata_json,'$.archivedAtUnixSeconds') IS NOT NULL
        FROM (SELECT id FROM managed_keys UNION SELECT key_id FROM attempts UNION SELECT key_id FROM usage_daily
              UNION SELECT key_id FROM request_diagnostics) ids
        LEFT JOIN managed_keys k ON k.id=ids.id WHERE 1=1{stealth_filter} ORDER BY ids.id LIMIT 257"), &[], |row| {
        let id: String = row.get(0)?;
        let details = json!({
            "id": id, "principal": row.get::<_, Option<String>>(1)?,
            "displayName": row.get::<_, Option<String>>(2)?, "archived": row.get::<_, bool>(3)?,
        });
        Ok((id, details))
    })?, 256)?;
    let (ids, key_options): (Vec<_>, Vec<_>) = keys.into_iter().unzip();
    let models = bounded(
        rows(
            db,
            "SELECT model FROM health_models ORDER BY model LIMIT 49",
            &[],
            |row| row.get::<_, String>(0),
        )?,
        48,
    )?;
    let defaults: BTreeMap<_, _> = defaults
        .iter()
        .map(|(id, effort)| (id, safe_metadata(effort)))
        .collect();
    Ok(json!({
        "businessDay": day.document(), "timezone": day.timezone(), "keys": ids,
        "keyOptions": key_options, "models": models, "defaultReasoningEfforts": defaults, "failures": FAILURES,
    }))
}

#[derive(Default)]
struct DayTotals {
    totals: Group,
    failures: BTreeMap<String, i64>,
    unknown: BTreeMap<String, i64>,
}

pub(crate) fn daily(
    db: &Connection,
    query: &Query,
    day: BusinessDay,
    now: i64,
    price_days: bool,
) -> Result<Value> {
    // The live overview only plots activity. Avoid repricing seven days on
    // every push when the only monetary column is today's per-Key total.
    let price_columns = if price_days {
        PRICE_COLUMNS
    } else {
        crate::cost::NO_PRICE_COLUMNS
    };
    let offset = day.seconds();
    let detail = Predicate::usage(query, false, true, now);
    // Archive keys are UTC midnight labels, not instants. Map the requested
    // business days to those labels before reading the indexed archive range.
    let mut archive = Predicate::default();
    if !query.include_stealth {
        archive.exclude_stealth("usage_daily.key_id");
    }
    archive.bind("day_epoch>=?", query.start + offset);
    archive.bind("day_epoch<?", query.end + offset);
    if let Some(key) = &query.key {
        archive.bind("key_id=?", key.clone());
    }
    if let Some(model) = &query.model {
        archive.bind("model=?", model.clone());
    }
    let mut statement = db.prepare(&format!("
        SELECT usage_json,outcome_json,created_at_epoch,
               state='unknown' OR closed_unknown_at_epoch IS NOT NULL,1,{price_columns}
        FROM attempts WHERE {}
        UNION ALL
        SELECT json_object('inputTokens',input_tokens,'outputTokens',output_tokens,'cachedTokens',cached_tokens,
              'images',images,'estimatedMicros',estimated_micros,'imageInputTokens',image_input_tokens,
              'imageOutputTokens',image_output_tokens,'imageInputTextTokens',image_input_text_tokens,
              'imageInputImageTokens',image_input_image_tokens,'svgInputTokens',svg_input_tokens,
              'svgOutputTokens',svg_output_tokens,'svgReasoningTokens',svg_reasoning_tokens,
              'completeness',completeness,'priceCompleteness',CASE WHEN price_unknown=0 THEN 'complete' ELSE 'partial' END),
            json_object('kind',NULLIF(outcome,''),'failure',NULLIF(failure,'')),
            day_epoch-?,usage_unknown,requests,{}
        FROM usage_daily WHERE {}",detail.sql(),crate::cost::NO_PRICE_COLUMNS,archive.sql()))?;
    let mut values = detail.values;
    values.push(offset.into());
    values.extend(archive.values);
    let mut daily = BTreeMap::<i64, DayTotals>::new();
    let mut cursor = statement.query(params_from_iter(&values))?;
    while let Some(row) = cursor.next()? {
        let at = day.start(row.get(2)?);
        let bucket = daily.entry(at).or_default();
        let sample = if price_days {
            Sample::priced(row, 5, now)?
        } else {
            Sample::read(row)?
        };
        let requests = row.get(4)?;
        bucket.totals.record_totals(at, &sample, requests)?;
        if let Some(reason) = sample.outcome.failure {
            *bucket.failures.entry(reason.to_owned()).or_default() += requests;
        }
        if row.get::<_, bool>(3)? {
            let reason = sample.outcome.failure.unwrap_or("unspecified");
            *bucket.unknown.entry(reason.to_owned()).or_default() += requests;
        }
    }
    let rejected = Predicate::usage(query, true, true, now);
    let mut values = vec![offset.into()];
    let sql = rejected.sql();
    values.extend(rejected.values);
    let rejections: BTreeMap<i64, i64> = rows(db, &format!(
        "SELECT ((at_epoch+?1)/86400*86400-?1),COUNT(*) FROM request_diagnostics WHERE {sql} GROUP BY 1"),
        &values, |row| Ok((row.get(0)?, row.get(1)?)))?.into_iter().collect();
    let empty = metrics(None, 0)?;
    let buckets: Vec<_> = (query.start..query.end)
        .step_by(DAY as usize)
        .map(|at| {
            let bucket = daily.remove(&at).unwrap_or_default();
            let totals = bucket.totals;
            json!({
                "atUnixSeconds": at, "requests": totals.requests, "succeeded": totals.succeeded,
                "failed": totals.failed, "cancelled": totals.cancelled,
                "metrics": if totals.requests==0 {empty.clone()} else if price_days {totals.priced_metrics()} else {totals.metrics()},
                "failures": bucket.failures, "unknownReasons": bucket.unknown,
                "usageUnknown": bucket.unknown.values().sum::<i64>(),
                "recordedRejections": rejections.get(&at).copied().unwrap_or(0)
            })
        })
        .collect();
    // A quiet day is a valid zero only when we have evidence the gateway
    // already had history at the start of the forecast window.
    let forecast_history = price_days
        && query.end == day.start(now)
        && query.end - query.start == 7 * DAY
        && query.key.is_none()
        && query.model.is_none()
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM attempts WHERE created_at_epoch<=?1)
            AND NOT EXISTS(SELECT 1 FROM attempts WHERE created_at_epoch IS NULL)
            AND NOT EXISTS(SELECT 1 FROM usage_daily WHERE day_epoch>=?2 AND day_epoch<?3)",
            params![query.start, query.start + offset, query.end + offset],
            |row| row.get::<_, bool>(0),
        )?;
    Ok(json!({
        "businessDay": day.document(), "timezone": day.timezone(),
        "forecastHistory":forecast_history,
        "days": (query.end - query.start) / DAY, "buckets": buckets,
        "lastDayFirstToken":crate::performance::latest_tokens(db,query,now)?,
    }))
}

pub(crate) fn in_flight(
    db: &Connection,
    now: i64,
    limit: i64,
    first_events: &HashMap<String, bool>,
    include_stealth: bool,
) -> Result<Value> {
    let stealth_filter = if include_stealth { "" } else { "
          AND NOT EXISTS (SELECT 1 FROM managed_keys stealth_key
              WHERE stealth_key.id=a.key_id
                AND COALESCE(json_extract(stealth_key.metadata_json,'$.stealth'),0)=1)" };
    let rows = rows(db, &format!("
        SELECT a.id,a.key_id,COALESCE(json_extract(k.metadata_json,'$.principal'),
            CASE WHEN json_extract(a.admission_json,'$.mode')='priming' THEN a.principal END),
          json_extract(a.admission_json,'$.model'),COALESCE(json_extract(a.admission_json,'$.mode'),'generation'),
          a.identity,c.display_name,a.created_at_epoch,json_extract(k.metadata_json,'$.displayName'),
          json_extract(a.admission_json,'$.reasoningEffort'),json_extract(a.admission_json,'$.requestMetadataRecorded'),
          json_extract(a.admission_json,'$.serviceTier')
        FROM attempts a LEFT JOIN managed_keys k ON k.id=a.key_id LEFT JOIN accounts c ON c.id=a.identity
        WHERE a.state='intent'{stealth_filter}
        ORDER BY a.created_at_epoch DESC,a.id DESC LIMIT ?"), &[limit.into()], |row| {
        let id: String = row.get(0)?;
        let start: Option<i64> = row.get(7)?;
        let mut record = json!({
            "id": id, "keyID": row.get::<_, String>(1)?, "mode": required_enum(row, 4, MODES)?,
            "accountID": row.get::<_, String>(5)?, "displayName": row.get::<_, Option<String>>(8)?,
        });
        if let Some(start) = start {
            record["startedAtUnixSeconds"] = json!(start);
            record["elapsedSeconds"] = json!(now.saturating_sub(start).max(0));
        }
        if let Some(first_event) = first_events.get(&id) {
            record["hasFirstEvent"] = json!(first_event);
        }
        for (index, field) in [(2, "principal"), (3, "model"), (6, "accountDisplayName")] {
            if let Some(value) = row.get::<_, Option<String>>(index)? {
                record[field] = json!(value);
            }
        }
        if let Some(effort) = row.get::<_, Option<String>>(9)? {
            record["reasoningEffort"] = json!(safe_metadata(&effort));
        }
        if let Some(recorded) = row.get::<_, Option<bool>>(10)? {
            record["requestMetadataRecorded"] = json!(recorded);
        }
        if let Some(tier) = row.get::<_, Option<String>>(11)? {
            record["serviceTier"] = json!(safe_metadata(&tier));
        }
        Ok(record)
    })?;
    Ok(json!({"rows": rows}))
}

pub(crate) fn key_token_usages(
    db: &Connection,
    start: i64,
    day: BusinessDay,
    include_stealth: bool,
) -> Result<BTreeMap<String, Value>> {
    let end = start + DAY;
    let mapped_day = start + day.seconds();
    let covering_day = start.div_euclid(DAY) * DAY;
    let filter = if include_stealth {
        ""
    } else {
        " AND NOT EXISTS (SELECT 1 FROM managed_keys stealth_key WHERE stealth_key.id=key_id AND COALESCE(json_extract(stealth_key.metadata_json,'$.stealth'),0)=1)"
    };
    Ok(rows(db, &format!("
        SELECT key_id,COALESCE(SUM(input_count),0)+COALESCE(SUM(output_count),0),SUM(missing),
          SUM(input_count),SUM(output_count)
        FROM (
          SELECT key_id,
            COALESCE((CASE WHEN json_extract(usage_json,'$.nativeImages')=1 THEN json_extract(usage_json,'$.imageInputTokens')
                ELSE json_extract(usage_json,'$.inputTokens') END)+COALESCE(json_extract(usage_json,'$.svgInputTokens'),0),
                json_extract(usage_json,'$.svgInputTokens')) AS input_count,
            COALESCE((CASE WHEN json_extract(usage_json,'$.nativeImages')=1 THEN json_extract(usage_json,'$.imageOutputTokens')
                ELSE json_extract(usage_json,'$.outputTokens') END)+COALESCE(json_extract(usage_json,'$.svgOutputTokens'),0),
                json_extract(usage_json,'$.svgOutputTokens')) AS output_count,
            CASE WHEN usage_json IS NULL OR json_extract(usage_json,'$.completeness')!='complete'
              OR (json_extract(usage_json,'$.nativeImages')=1 AND (json_extract(usage_json,'$.imageInputTokens') IS NULL
              OR json_extract(usage_json,'$.imageOutputTokens') IS NULL)) THEN 1 ELSE 0 END AS missing
          FROM attempts WHERE created_at_epoch>=?1 AND created_at_epoch<?2{filter}
          UNION ALL
          SELECT key_id,COALESCE(COALESCE(input_tokens,image_input_tokens)+COALESCE(svg_input_tokens,0),svg_input_tokens),
            COALESCE(COALESCE(output_tokens,image_output_tokens)+COALESCE(svg_output_tokens,0),svg_output_tokens),
            CASE WHEN completeness!='complete' OR usage_unknown=1 OR COALESCE(input_tokens,image_input_tokens) IS NULL
              OR COALESCE(output_tokens,image_output_tokens) IS NULL THEN 1 ELSE 0 END
          FROM usage_daily WHERE (day_epoch=?3 OR day_epoch=?4){filter}
        ) GROUP BY key_id"), &[start.into(), end.into(), mapped_day.into(), covering_day.into()], |row| {
        Ok((row.get(0)?, json!({"tokens": metric(row, 1)?, "incomplete": row.get::<_, i64>(2)? > 0,
            "breakdown": {"input": metric(row, 3)?, "output": metric(row, 4)?}})))
    })?.into_iter().collect())
}

pub(crate) fn keys(
    db: &Connection,
    now: i64,
    day: BusinessDay,
    include_archived: bool,
    include_stealth: bool,
) -> Result<Value> {
    let start = day.start(now);
    let end = start + DAY;
    let token_usages = key_token_usages(db, start, day, include_stealth)?;
    // Aggregate the time range first. Joining every retained row to its key
    // before the date checks makes a one-day overview scale with all history.
    let stealth_filter = if include_stealth { "" } else { " AND COALESCE(json_extract(k.metadata_json,'$.stealth'),0)=0" };
    let query = format!("
        WITH today AS (
          SELECT key_id,COUNT(*) admitted,
            COUNT(*) FILTER (WHERE json_extract(outcome_json,'$.kind')='failed') failed,
            COUNT(*) FILTER (WHERE json_extract(outcome_json,'$.kind')='succeeded') succeeded,
            COUNT(*) FILTER (WHERE json_extract(outcome_json,'$.kind')='cancelled') cancelled,
            COUNT(*) FILTER (WHERE state!='settled') pending,
            COUNT(*) FILTER (WHERE state='intent') active,
            SUM({PRICE}) estimated,
            COUNT({PRICE}) FILTER (WHERE {PRICE_INCOMPLETE}=0) priced,
            SUM({TEXT_INPUT}) input,SUM({TEXT_CACHE}) cached,
            COUNT(*) FILTER (WHERE usage_json IS NULL OR json_extract(usage_json,'$.nativeImages')=1
                OR json_extract(usage_json,'$.completeness')!='complete') missing,
            SUM(json_extract(usage_json,'$.images')) images,
            MIN(created_at_epoch) first, MAX(created_at_epoch) last
          FROM attempts INDEXED BY attempts_created
          WHERE created_at_epoch>=?1 AND created_at_epoch<?2 GROUP BY key_id
        )
        SELECT k.id,json_extract(k.metadata_json,'$.principal'),json_extract(k.metadata_json,'$.displayName'),
          json_extract(k.metadata_json,'$.enabled'),
          COALESCE(t.admitted,0),COALESCE(t.failed,0),COALESCE(t.succeeded,0),COALESCE(t.cancelled,0),
          COALESCE(t.pending,0),COALESCE(t.active,0),t.estimated,COALESCE(t.priced,0),
          t.input,t.cached,COALESCE(t.missing,0),t.images,t.first,t.last,
          (SELECT MAX(last_used_epoch) FROM usage_daily d WHERE d.key_id=k.id),
          json_extract(k.metadata_json,'$.revision'),COALESCE(json_extract(k.metadata_json,'$.fastMode'),0),
          EXISTS(SELECT 1 FROM attempts a WHERE a.key_id=k.id)
        FROM managed_keys k LEFT JOIN today t ON t.key_id=k.id
        WHERE (?3 OR json_extract(k.metadata_json,'$.archivedAtUnixSeconds') IS NULL){stealth_filter}
        ORDER BY k.id LIMIT 257");
    let usage = rows(
        db,
        &query,
        &[start.into(), end.into(), i64::from(include_archived).into()],
        |row| {
            let id: String = row.get(0)?;
            let token = token_usages.get(&id);
            let admitted = row.get::<_, i64>(4)?;
            let estimated = metric(row, 10)?;
            let complete_prices = row.get::<_, i64>(11)?;
            let document = json!({
                "keyID": id, "principal": row.get::<_, Option<String>>(1)?, "displayName": row.get::<_, Option<String>>(2)?,
                "enabled": row.get::<_, bool>(3)?, "admitted": admitted, "failed": row.get::<_, i64>(5)?,
                "succeeded": row.get::<_, i64>(6)?, "cancelled": row.get::<_, i64>(7)?,
                "pending": row.get::<_, i64>(8)?, "inFlight": row.get::<_, i64>(9)?,
                "tokens": token.and_then(|v| v["tokens"].as_str()).unwrap_or("0"),
                "tokenBreakdown": token.map(|v| v["breakdown"].clone()).unwrap_or_else(|| json!({"input": null, "output": null})),
                "tokenUsageIncomplete": token.and_then(|v| v["incomplete"].as_bool()).unwrap_or(false),
                "estimatedMicros": estimated, "priceUsageIncomplete": estimated.as_ref().map(|_| complete_prices < admitted),
                "inputTokens": metric(row, 12)?, "cachedTokens": metric(row, 13)?,
                "cacheUsageIncomplete": row.get::<_, i64>(14)? > 0, "images": metric(row, 15)?,
                "firstUsedTodayAtUnixSeconds": row.get::<_, Option<i64>>(16)?,
                "lastUsedTodayAtUnixSeconds": row.get::<_, Option<i64>>(17)?,
                "revision": row.get::<_, Option<i64>>(19)?, "fastMode": row.get::<_, bool>(20)?,
            });
            let with_attempts = row.get::<_, bool>(21)?.then_some(id);
            Ok((with_attempts, row.get::<_, Option<i64>>(18)?, document))
        },
    )?;
    let mut usage = bounded(usage, 256)?;
    if let Some(prices) = crate::cost::key_prices(
        db,
        start,
        end.min(now),
        usage
            .iter()
            .filter_map(|(id, _, _)| Some((id.clone()?, Default::default())))
            .collect(),
    )? {
        for (id, _, doc) in &mut usage {
            id.as_ref()
                .and_then(|name| prices.get(name))
                .copied()
                .unwrap_or_default()
                .publish(doc);
        }
    }
    // Visit the time/key covering index once, newest first. Skip never-used
    // keys and stop as soon as every retained last use is known. Keep the
    // later of this timestamp and the archive, including out-of-day activity.
    let mut pending: HashMap<_, _> = usage
        .iter_mut()
        .filter_map(|(id, last, _)| Some((id.as_deref()?, last)))
        .collect();
    let mut latest = db.prepare(
        "SELECT key_id,created_at_epoch FROM attempts WHERE created_at_epoch IS NOT NULL
         ORDER BY created_at_epoch DESC",
    )?;
    let mut cursor = latest.query([])?;
    while !pending.is_empty()
        && let Some(row) = cursor.next()?
    {
        let id = row
            .get_ref(0)?
            .as_str()
            .map_err(|_| crate::Error::Unavailable)?;
        if let Some(last) = pending.remove(id) {
            *last = (*last).max(Some(row.get(1)?));
        }
    }
    let document: Vec<_> = usage
        .into_iter()
        .map(|(_, last, mut doc)| {
            doc["lastUsedAtUnixSeconds"] = json!(last);
            doc
        })
        .collect();
    Ok(json!({
        "startUnixSeconds": start, "endUnixSeconds": end, "businessDay": day.document(),
        "timezone": day.timezone(), "keys": document,
    }))
}

pub(crate) fn headroom(
    db: &Connection,
    now: i64,
    day: BusinessDay,
    context: &crate::Context,
) -> Result<Value> {
    let start = day.start(now);
    let mut capacities = Vec::new();
    if context.daily_requests.is_some() || context.daily_budget_micros.is_some() {
        let (requests, estimated) = db.query_row(
            &format!("SELECT COUNT(*),SUM({PRICE}) FROM attempts WHERE created_at_epoch>=? AND created_at_epoch<?"),
            params![start, start + DAY], |row| Ok((metric(row, 0)?, metric(row, 1)?)),
        )?;
        for (name, current, limit) in [
            ("daily_requests", requests, context.daily_requests),
            (
                "daily_estimated_micros",
                estimated,
                context.daily_budget_micros,
            ),
        ] {
            if let Some(limit) = limit {
                capacities.push(json!({"name": name, "current": current, "limit": limit.to_string(), "blocking": false}));
            }
        }
    }
    let detail: i64 = db.query_row("SELECT COUNT(*) FROM attempts", [], |row| row.get(0))?;
    capacities.push(json!({"name": "detail_rows", "current": detail.to_string(), "limit": "100000", "blocking": false}));
    let accounts = bounded(rows(db, "
        SELECT ids.id,
          (SELECT COUNT(*) FROM attempts a WHERE a.identity=ids.id AND a.namespace=ids.namespace AND a.state='intent'),
          (SELECT COALESCE(MAX(peak),0) FROM account_concurrency c WHERE c.identity=ids.id AND c.namespace=ids.namespace
            AND c.at_epoch>=? AND c.at_epoch<=?)
        FROM (SELECT id,namespace FROM accounts UNION SELECT DISTINCT identity,namespace FROM attempts) ids
        ORDER BY ids.id LIMIT 65", &[(now - DAY).into(), now.into()], |row| {
        let current: i64 = row.get(1)?;
        Ok(json!({"id": row.get::<_, String>(0)?, "current": current,
            "peak24Hours": current.max(row.get(2)?), "limit": 16, "blocking": true}))
    })?, 64)?;
    let unknown: i64 = db.query_row(
        "SELECT COUNT(*) FROM attempts INDEXED BY attempts_unknown_since WHERE state='unknown' AND created_at_epoch<?",
        [now],
        |row| row.get(0),
    )?;
    Ok(json!({
        "generatedAtUnixSeconds": now, "unknownReconciliation": {
            "count": unknown, "beforeUnixSeconds": now, "periodSeconds": DAY,
        }, "capacities": capacities, "accounts": accounts,
        "storage": context.storage, "storageLimits": {
            "stopAvailableBytes": context.stop_available_bytes, "stopWALBytes": context.stop_wal_bytes,
        },
    }))
}
