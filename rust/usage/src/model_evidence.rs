//! Historical evidence is independent of discovery, authorization and the
//! current routing decision. It never causes a request to be dispatched.
use std::collections::BTreeMap;

use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};

use crate::{DAY, Error, MAX_ATTEMPTS, Query, Result, query::FAULTS, sql::Predicate};

#[derive(Default)]
struct Evidence {
    success: Option<i64>,
    failure: Option<Value>,
}

fn reason<'a>(fault: Option<&'a str>, failure: Option<&'a str>) -> &'a str {
    if let Some(value) = fault.filter(|v| FAULTS.contains(v)) {
        return value;
    }
    match failure {
        Some(
            value @ ("authentication_rejected"
            | "rate_limited"
            | "upstream_unavailable"
            | "upstream_rejected"
            | "invalid_upstream_response"
            | "deadline_exceeded"),
        ) => value,
        _ => "other",
    }
}

pub(crate) fn recent(db: &Connection, key: String, model: String, now: i64) -> Result<Value> {
    let query = Query {
        start: now - DAY,
        end: now,
        key: Some(key),
        model: Some(model),
        mode: Some("generation".into()),
        ..Default::default()
    };
    let predicate = Predicate::usage(&query, false, true, now);
    // Read in admission order, breaking ties as in history. A settled
    // closed_unknown is an administrative closure, not a provider result.
    let mut statement = db.prepare(&format!(
        "SELECT identity,created_at_epoch,json_extract(outcome_json,'$.kind'),
            json_extract(outcome_json,'$.fault'),json_extract(outcome_json,'$.failure'),state='unknown'
         FROM attempts WHERE {} AND state IN ('settled','unknown') AND closed_unknown_at_epoch IS NULL
         AND EXISTS (SELECT 1 FROM accounts a WHERE a.id=attempts.identity
            AND a.namespace=attempts.namespace)
         ORDER BY created_at_epoch DESC,id DESC LIMIT {}",
        predicate.sql(),
        MAX_ATTEMPTS + 1
    ))?;
    let mut rows = statement.query(params_from_iter(&predicate.values))?;
    let mut accounts = BTreeMap::<String, Evidence>::new();
    let mut count = 0;
    while let Some(row) = rows.next()? {
        count += 1;
        if count > MAX_ATTEMPTS {
            return Err(Error::Capacity);
        }
        let kind = row.get_ref(2)?.as_str().ok();
        // A 503 may be an explicit provider error without usage evidence.
        // Keep its diagnostic separate from the still-open accounting state.
        let pending: bool = row.get(5)?;
        let cause = match kind {
            Some("succeeded") if !pending => None,
            Some("failed") => {
                let value = reason(row.get_ref(3)?.as_str().ok(), row.get_ref(4)?.as_str().ok());
                if pending && value == "other" {
                    continue;
                }
                Some(value)
            }
            _ => continue,
        };
        let id = row.get_ref(0)?.as_str().map_err(|_| Error::Unavailable)?;
        if id.is_empty() || id.len() > 64 || (accounts.len() >= 64 && !accounts.contains_key(id)) {
            return Err(Error::Capacity);
        }
        let entry = accounts.entry(id.to_owned()).or_default();
        let at: i64 = row.get(1)?;
        if let Some(reason) = cause {
            entry
                .failure
                .get_or_insert_with(|| json!({"at":at,"reason":reason,"usagePending":pending}));
        } else {
            entry.success.get_or_insert(at);
        }
    }
    let records: Vec<Value> = accounts.into_iter().map(|(id, evidence)| {
        json!({"id":id,"successAt":evidence.success,"failure":evidence.failure})
    }).collect();
    Ok(json!({"asOf":now,"accounts":records}))
}
