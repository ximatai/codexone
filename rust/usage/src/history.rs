use crate::cost::PRICE_COLUMNS;
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BinaryHeap},
};

use rusqlite::{Connection, Row, params_from_iter, types::Value as SqlValue};
use serde_json::{Value, json};

use crate::{
    BusinessDay, Error, Result,
    aggregate::{Group, Hour, Sample, Tokens},
    query::{
        CLIENTS, Cursor, FAILURES, FAULTS, INCOMPLETE, MODES, OUTCOMES, Query, STATES, TRANSPORTS,
        rejection_stage, valid_version,
    },
    sql::{Predicate, metric, metric_columns, metrics, rows, scalar},
};

type Counts = BTreeMap<String, i64>;

pub(crate) fn report(db: &Connection, query: &Query, day: BusinessDay, now: i64) -> Result<Value> {
    let admitted = Predicate::usage(query, false, true, now);
    let rejected = Predicate::usage(query, true, true, now);
    let stealth_filter = if query.include_stealth {
        ""
    } else {
        " AND NOT EXISTS (SELECT 1 FROM managed_keys stealth_key WHERE stealth_key.id=key_id AND COALESCE(json_extract(stealth_key.metadata_json,'$.stealth'),0)=1)"
    };
    if query.page_only {
        let (records, next_cursor) = page(db, query, &admitted, &rejected, now)?;
        return Ok(json!({"rows":records,"nextCursor":next_cursor}));
    }
    let historical = Predicate::usage(query, false, false, now);
    let a = admitted.sql();
    let r = rejected.sql();
    // Each arm can use its v19 partial index even with no time filter.
    let lifetime = db.query_row(
        &format!("SELECT COALESCE(SUM(state='intent'),0), COALESCE(SUM(state='unknown'),0),
                COALESCE(SUM(exposure),0) FROM (
            SELECT state,MAX(reserved,estimated) AS exposure FROM attempts
            WHERE state='intent' AND (?1 IS NULL OR key_id=?1){stealth_filter}
            UNION ALL SELECT state,MAX(reserved,estimated) FROM attempts
             WHERE state='unknown' AND (?1 IS NULL OR key_id=?1){stealth_filter})"),
        [&query.key],
        |row| {
            Ok(json!({
                "keyID": query.key, "inFlight": row.get::<_, i64>(0)?,
                "unknown": row.get::<_, i64>(1)?, "exposureMicros": metric(row, 2)?,
                "scope": "key_only_all_time",
            }))
        },
    )?;
    let historical_count = scalar(
        db,
        &format!(
            "SELECT COUNT(*) FROM attempts WHERE created_at_epoch IS NULL AND {}",
            historical.sql()
        ),
        &historical.values,
    )?;
    let rejection_count = scalar(
        db,
        &format!("SELECT COUNT(*) FROM request_diagnostics WHERE {r}"),
        &rejected.values,
    )?;
    // One pass over the filtered window. Only the hourly buckets, at most 256
    // key summaries and bounded timing values survive a call to Rows::next().
    let mut activity = BTreeMap::<i64, Hour>::new();
    let mut keys =
        (query.key.is_none() && !query.rejected_only).then(BTreeMap::<String, Tokens>::new);
    let mut all = Group::default();
    let mut unknown = Counts::new();
    let (mut in_flight, mut outstanding, mut partial, mut unavailable) =
        (0_i64, 0_i64, 0_i64, 0_i64);
    let mut exposure = 0_i64;
    let mut events = EventTimes::default();
    let mut total = Average::default();
    let mut statement = db.prepare(&format!(
        "SELECT usage_json, outcome_json, created_at_epoch, key_id, state,
         MAX(reserved,estimated), closed_unknown_at_epoch IS NOT NULL, {PRICE_COLUMNS} FROM attempts WHERE {a}"
    ))?;
    let mut cursor = statement.query(params_from_iter(&admitted.values))?;
    while let Some(row) = cursor.next()? {
        let sample = Sample::priced(row, 7, now)?;
        let at: i64 = row.get(2)?;
        let state = row.get_ref(4)?.as_str().map_err(|_| Error::Unavailable)?;
        let settled = state == "settled";
        all.record(at, &sample)?;
        in_flight += i64::from(state == "intent");
        outstanding += i64::from(state == "unknown");
        if !settled {
            exposure = exposure
                .checked_add(row.get(5)?)
                .ok_or(Error::Unavailable)?;
        }
        if state == "unknown" || row.get::<_, bool>(6)? {
            let reason = sample.outcome.failure.unwrap_or("unspecified");
            *unknown.entry(reason.to_owned()).or_default() += 1;
        }
        let is_partial = sample.completeness == Some("partial");
        partial += i64::from(is_partial && !settled);
        unavailable += i64::from(!sample.recorded || (settled && is_partial));
        events.record(sample.outcome.first_event_milliseconds);
        total.record(sample.outcome.total_milliseconds);
        activity
            .entry(at / 3600 * 3600)
            .or_default()
            .record(&sample, settled)?;
        if let Some(map) = keys.as_mut() {
            let name = row.get_ref(3)?.as_str().map_err(|_| Error::Unavailable)?;
            if let Some(key) = map.get_mut(name) {
                key.record(&sample)?;
            } else if map.len() < 256 {
                map.entry(name.to_owned()).or_default().record(&sample)?;
            } else {
                keys = None;
            }
        }
    }
    let key_tokens = keys.map(|map| {
        map.into_iter()
            .map(|(id, tokens)| tokens.document(id))
            .collect::<Vec<_>>()
    });
    let totals = json!({
        "admitted": all.requests, "recordedRejections": rejection_count,
        "inFlight": in_flight, "unknown": outstanding, "complete":all.requests - all.incomplete,
        "partial":partial, "unavailable":unavailable, "failed":all.failed, "cancelled":all.cancelled,
        "unresolvedExposureMicros":exposure.to_string(), "metrics":all.priced_metrics(),
        "historicalWithoutTime":historical_count, "usageUnknown":unknown.values().sum::<i64>(),
        "unknownReasons":unknown, "averageFirstEventMilliseconds":events.average.value(),
        "averageTotalMilliseconds":total.value(), "p95FirstEventMilliseconds":events.p95(db,&admitted)?,
    });
    let refusals: BTreeMap<i64, i64> = rows(
        db,
        &format!(
            "SELECT at_epoch/3600*3600,COUNT(*) FROM request_diagnostics WHERE {r} GROUP BY 1"
        ),
        &rejected.values,
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?
    .into_iter()
    .collect();
    let buckets: Vec<_> = (query.start..query.end)
        .step_by(3600)
        .map(|at| {
            let mut item = activity
                .remove(&at)
                .map(Hour::document)
                .unwrap_or_else(|| json!({"admitted":0,"unresolved":0}));
            item["atUnixSeconds"] = json!(at);
            item["recordedRejections"] = json!(refusals.get(&at).copied().unwrap_or_default());
            item
        })
        .collect();

    let (records, next_cursor) = page(db, query, &admitted, &rejected, now)?;
    let rejection_counts = if query.rejected_only {
        rows(
            db,
            &format!(
                "SELECT failure,reason,COUNT(*) FROM request_diagnostics WHERE {r}
            GROUP BY 1,2 ORDER BY COUNT(*) DESC,1,2"
            ),
            &rejected.values,
            |row| {
                Ok(json!({
                    "failure": required_enum(row, 0, FAILURES)?,
                    "reason": row.get::<_, Option<String>>(1)?.filter(|value| rejection_stage(value).is_some()),
                    "count": row.get::<_, i64>(2)?,
                }))
            },
        )?
    } else {
        Vec::new()
    };
    Ok(json!({
        "startUnixSeconds": query.start, "endUnixSeconds": query.end,
        "businessDay": day.document(), "timezone": day.timezone(),
        "totals": totals, "lifetimeGovernance": lifetime, "detailRetentionDays": 90,
        "diagnosticsPolicy": {"days": 30, "maximum": 10000, "mayOmitUnderLoad": true},
        "buckets": buckets, "rejectionCounts": rejection_counts, "keyTokens": key_tokens,
        "rows": records, "nextCursor": next_cursor,
    }))
}

#[derive(Default)]
struct Average {
    sum: i128,
    count: i64,
}
impl Average {
    fn record(&mut self, v: Option<i64>) {
        if let Some(ms) = v {
            self.count += 1;
            self.sum += i128::from(ms);
        }
    }
    fn value(&self) -> Option<f64> {
        (self.count > 0).then(|| self.sum as f64 / self.count as f64)
    }
}

#[derive(Default)]
struct EventTimes {
    average: Average,
    largest: BinaryHeap<Reverse<i64>>,
}

impl EventTimes {
    // The nearest-rank P95 is floor(n/20) positions from the largest value.
    // Keep only the largest one MiB, including ties. A window can contain
    // more than two million observations before SQLite needs to sort it.
    const LIMIT: usize = 131_072;

    fn record(&mut self, event: Option<i64>) {
        self.average.record(event);
        let Some(ms) = event else { return };
        if self.largest.len() < Self::LIMIT {
            self.largest.push(Reverse(ms));
        } else if let Some(mut smallest) = self.largest.peek_mut()
            && ms > smallest.0
        {
            *smallest = Reverse(ms);
        }
    }

    fn p95(self, db: &Connection, filter: &Predicate) -> Result<Option<i64>> {
        let count = self.average.count;
        if count == 0 {
            return Ok(None);
        }
        let from_top = count / 20;
        if from_top < self.largest.len() as i64 {
            let mut largest = self.largest.into_vec();
            return Ok(Some(largest.select_nth_unstable(from_top as usize).1.0));
        }
        let mut values = filter.values.clone();
        values.push((count - 1 - from_top).into());
        scalar(db, &format!(
            "SELECT json_extract(outcome_json,'$.firstEventMilliseconds') AS first_event
             FROM attempts WHERE {} AND first_event IS NOT NULL ORDER BY first_event LIMIT 1 OFFSET ?",
            filter.sql()
        ), &values).map(Some)
    }
}

fn page(
    db: &Connection,
    query: &Query,
    admitted: &Predicate,
    rejected: &Predicate,
    now: i64,
) -> Result<(Vec<Value>, Option<String>)> {
    // Bound both sources before extracting dozens of JSON fields or joining Key labels.
    // The prefixed cursor preserves deterministic ordering across sources sharing a second.
    let count = query.limit + 1;
    let (older_admissions, older_rejections) = if query.cursor.is_some() {
        (
            "AND (created_at_epoch,'a:'||id)<(?,?)",
            "AND (at_epoch,'r:'||request_id)<(?,?)",
        )
    } else {
        ("", "")
    };
    let mut sql = format!(
        "SELECT h.*,COALESCE(json_extract(k.metadata_json,'$.principal'),CASE WHEN h.mode='priming' THEN 'internal:quota-priming' END),
          json_extract(k.metadata_json,'$.displayName') FROM (
        SELECT 'admitted' kind,'a:'||id cursor_id,id,created_at_epoch at_epoch,key_id,
          json_extract(admission_json,'$.model'),COALESCE(json_extract(admission_json,'$.mode'),'generation') mode,
          identity,request_id,CASE WHEN closed_unknown_at_epoch IS NOT NULL THEN 'closed_unknown' ELSE state END,
          json_extract(outcome_json,'$.kind'),json_extract(outcome_json,'$.failure'),
          CASE WHEN state='settled' AND json_extract(usage_json,'$.completeness')='partial' THEN NULL ELSE json_extract(usage_json,'$.completeness') END,
          {},
          json_extract(outcome_json,'$.firstEventMilliseconds'),json_extract(outcome_json,'$.totalMilliseconds'),
          json_extract(admission_json,'$.reasoningEffort'),json_extract(admission_json,'$.serviceTier'),
          json_extract(outcome_json,'$.actualServiceTier'),COALESCE(json_extract(admission_json,'$.requestMetadataRecorded'),0),
          json_extract(usage_json,'$.svgAuthorModel'),json_extract(usage_json,'$.usageMissingReasons'),
          CASE WHEN json_extract(outcome_json,'$.upstreamIncompleteReason')='unspecified'
                    AND json_type(outcome_json,'$.upstreamInterrupted')='true' THEN 'interrupted'
               ELSE json_extract(outcome_json,'$.upstreamIncompleteReason') END,
          NULL,json_extract(admission_json,'$.routingReason'),
          json_extract(outcome_json,'$.firstTokenMilliseconds'),json_extract(outcome_json,'$.firstTextMilliseconds'),
          json_extract(admission_json,'$.client.kind'),json_extract(admission_json,'$.client.version'),
          json_extract(admission_json,'$.client.transport'),json_extract(outcome_json,'$.fault'),
          json_extract(outcome_json,'$.metrics.queueMilliseconds'),json_extract(outcome_json,'$.metrics.preparationMilliseconds'),
          json_extract(outcome_json,'$.metrics.connectMilliseconds'),json_extract(outcome_json,'$.metrics.connectionReused'),
          json_extract(outcome_json,'$.metrics.dispatchStarted'),json_extract(outcome_json,'$.metrics.httpFallback'),
          json_extract(outcome_json,'$.cooldownSeconds'),
          json_extract(admission_json,'$.selectedReasoningEffort'), {PRICE_COLUMNS}, json_extract(admission_json,'$.sessionChange')
         FROM (SELECT * FROM attempts WHERE {} {older_admissions}
               ORDER BY created_at_epoch DESC,id DESC LIMIT {count})
        UNION ALL
        SELECT 'rejected','r:'||request_id,request_id,at_epoch,key_id,model,mode,NULL,request_id,NULL,'failed',failure,NULL,
          NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
          reasoning_effort,NULL,NULL,0,NULL,NULL,NULL,reason,NULL,NULL,NULL,
          NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL, {}, NULL
         FROM (SELECT * FROM request_diagnostics WHERE {} {older_rejections}
               ORDER BY at_epoch DESC,request_id DESC LIMIT {count})) h
        LEFT JOIN managed_keys k ON k.id=h.key_id",
        metric_columns(false), admitted.sql(), crate::cost::NO_PRICE_COLUMNS, rejected.sql(),
    );
    let mut values: Vec<SqlValue> = Vec::new();
    for predicate in [admitted, rejected] {
        values.extend_from_slice(&predicate.values);
        if let Some(cursor) = &query.cursor {
            values.extend([cursor.at.into(), cursor.id.clone().into()]);
        }
    }
    sql.push_str(" ORDER BY at_epoch DESC,cursor_id DESC LIMIT ?");
    values.push((query.limit as i64 + 1).into());
    let mut records = rows(db, &sql, &values, |row| record(row, now))?;
    let more = records.len() > query.limit;
    if more {
        records.pop();
    }
    let next = if more {
        records.last().map(|(_, cursor)| cursor.encode())
    } else {
        None
    };
    Ok((
        records.into_iter().map(|(record, _)| record).collect(),
        next,
    ))
}

fn record(row: &Row<'_>, now: i64) -> rusqlite::Result<(Value, Cursor)> {
    let text = |index| row.get::<_, Option<String>>(index);
    let count = |index| row.get::<_, Option<i64>>(index);
    let reason = text(35)?.filter(|value| rejection_stage(value).is_some());
    let missing = text(33)?
        .map(|raw| serde_json::from_str::<Vec<String>>(&raw))
        .transpose()
        .map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                33,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?
        .unwrap_or_default();
    let cursor = Cursor {
        at: row.get(3)?,
        id: row.get(1)?,
    };
    if !(3..=260).contains(&cursor.id.len()) || cursor.id.contains('\0') {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let mut details = metrics(Some(row), 13)?;
    crate::cost::Equivalent::read(row, cursor.at, 51, now)?.publish(&mut details);
    let mut value = json!({
        "kind": row.get::<_, String>(0)?, "id": row.get::<_, String>(2)?,
        "atUnixSeconds": cursor.at, "keyID": row.get::<_, String>(4)?, "model": text(5)?,
        "mode": required_enum(row, 6, MODES)?, "accountID": text(7)?, "requestID": text(8)?,
        "state": optional_enum(row, 9, STATES)?, "outcome": optional_enum(row, 10, OUTCOMES)?,
        "failure": optional_enum(row, 11, FAILURES)?,
        "completeness": optional_enum(row, 12, &["complete", "partial"])?,
        "metrics": details, "firstEventMilliseconds": count(26)?,
        "totalMilliseconds": count(27)?, "reasoningEffort": text(28)?, "serviceTier": text(29)?,
        "actualServiceTier": text(30)?, "requestMetadataRecorded": row.get::<_, i64>(31)? == 1,
        "svgAuthorModel": text(32)?, "usageMissingReasons": missing,
        "upstreamIncompleteReason": text(34)?.filter(|value| INCOMPLETE.contains(&value.as_str())),
        "rejectionStage": reason.as_deref().and_then(rejection_stage), "rejectionReason": reason,
        "selectedReasoningEffort": text(50)?,
        "principal": text(61)?, "displayName": text(62)?,
        "clientKind": optional_enum(row,39,CLIENTS)?,
        "clientVersion": text(40)?.filter(|s|valid_version(s)),
        "transport": optional_enum(row,41,TRANSPORTS)?,
        "fault": optional_enum(row,42,FAULTS)?,
        "queueMilliseconds": count(43)?, "preparationMilliseconds": count(44)?,
        "connectMilliseconds": count(45)?, "connectionReused": row.get::<_,Option<bool>>(46)?,
        "dispatchStarted": row.get::<_,Option<bool>>(47)?, "httpFallback": row.get::<_,Option<bool>>(48)?,
        "cooldownSeconds": count(49)?,
        "firstTokenMilliseconds": count(37)?, "firstTextMilliseconds": count(38)?,
        "routingReason": text(36)?.filter(|reason| matches!(reason.as_str(),
            "bound" | "affinity" | "only_ready" | "priority" | "least_active" | "balanced" |
            "model_evidence" | "quota_fallback" | "available_quota" | "soonest_reset" | "quota_progress" | "reset_due")),
    });
    if let Some(cause) = text(60)?.filter(|cause| {
        matches!(
            cause.as_str(),
            "expired"
                | "bound"
                | "history"
                | "history_preferred"
                | "authorization"
                | "rate_limit"
                | "overload"
                | "concurrency"
                | "unavailable"
        )
    }) {
        value["sessionChange"] = Value::String(cause);
    }
    Ok((value, cursor))
}

pub(crate) fn required_enum(
    row: &Row<'_>,
    index: usize,
    valid: &[&str],
) -> rusqlite::Result<String> {
    optional_enum(row, index, valid)?.ok_or(rusqlite::Error::InvalidQuery)
}

fn optional_enum(row: &Row<'_>, index: usize, valid: &[&str]) -> rusqlite::Result<Option<String>> {
    let text: Option<String> = row.get(index)?;
    if text.as_deref().is_some_and(|value| !valid.contains(&value)) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_event_tail_preserves_late_peaks_ties_and_nearest_rank() {
        // No attempts table. These windows must use only the bounded heap.
        let db = Connection::open_in_memory().unwrap();
        for n in [19, 20, 21, EventTimes::LIMIT + 40_000] {
            let mut times = EventTimes::default();
            let mut all = Vec::new();
            for i in 0..n {
                let ms = if i < n / 2 { 3 } else { (i / 4) as i64 };
                all.push(ms);
                times.record(Some(ms));
                times.record(None);
            }
            assert!(times.largest.len() <= EventTimes::LIMIT);
            all.sort_unstable();
            let rank = (95 * n).div_ceil(100) - 1;
            assert_eq!(
                times.p95(&db, &Predicate::default()).unwrap(),
                Some(all[rank])
            );
        }
    }

    #[test]
    fn first_event_p95_never_truncates_the_filtered_window() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE attempts(key_id TEXT, outcome_json TEXT);
             INSERT INTO attempts VALUES
                ('key',json_object('firstEventMilliseconds',3)),
                ('key',json_object('firstEventMilliseconds',9)),
                ('key',NULL), ('other',json_object('firstEventMilliseconds',50));",
        )
        .unwrap();
        let mut filter = Predicate::default();
        filter.bind("key_id=?", "key".to_string());
        for spill in [false, true] {
            let mut samples = EventTimes::default();
            for ms in [Some(3), None, Some(9)] {
                samples.record(ms);
            }
            if spill {
                // Simulate an observation beyond the in-memory budget.
                samples.largest.clear();
            }
            assert_eq!(samples.p95(&db, &filter).unwrap(), Some(9));
        }
    }
}
