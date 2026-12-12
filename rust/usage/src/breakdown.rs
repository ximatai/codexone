//! Full-window aggregates. Rank only grouped records and merge the tail in SQLite
//! so model/version cardinality cannot grow the response or application heap.
use rusqlite::Connection;
use serde_json::{Value, json};

use crate::{
    Error, Result,
    query::Query,
    sql::{METRIC_KEYS, Predicate, metric_columns, metrics, rows},
};

const GROUP_LIMIT: usize = 50;

pub(crate) fn report(db: &Connection, query: &Query, now: i64, by: &str) -> Result<Value> {
    if query.cursor.is_some() || query.rejected_only || query.page_only {
        return Err(Error::Invalid);
    }
    let dimension = match by {
        "model" => "json_extract(admission_json,'$.model')",
        "client" => "json_extract(admission_json,'$.client.kind')",
        "clientVersion" => "json_extract(admission_json,'$.client.version')",
        "transport" => "json_extract(admission_json,'$.client.transport')",
        "key" => "key_id",
        "account" => "identity",
        "fault" => {
            "COALESCE(json_extract(outcome_json,'$.fault'),json_extract(outcome_json,'$.failure'))"
        }
        _ => return Err(Error::Invalid),
    };
    let predicate = Predicate::usage(query, false, true, now);
    let failures = if by == "fault" {
        "AND json_extract(outcome_json,'$.failure') IS NOT NULL"
    } else {
        ""
    };
    let names = (0..=METRIC_KEYS.len())
        .map(|i| format!("m{i}"))
        .collect::<Vec<_>>();
    let sums = names
        .iter()
        .map(|name| format!("SUM({name})"))
        .collect::<Vec<_>>()
        .join(",");
    // Tail and unknown use distinct flags, even if a real label literally says "other".
    let groups=rows(db,&format!(
        "WITH groups(label,n,ok,failed,cancelled,incomplete,last_seen,{}) AS (
         SELECT {dimension},COUNT(*),
          SUM(CASE WHEN json_extract(outcome_json,'$.kind')='succeeded' THEN 1 ELSE 0 END),
          SUM(CASE WHEN json_extract(outcome_json,'$.kind')='failed' THEN 1 ELSE 0 END),
          SUM(CASE WHEN json_extract(outcome_json,'$.kind')='cancelled' THEN 1 ELSE 0 END),
          SUM(CASE WHEN json_extract(usage_json,'$.completeness')='complete' THEN 0 ELSE 1 END),
          MAX(created_at_epoch),{} FROM attempts WHERE {} {failures} GROUP BY 1
        ), ranked AS (
          SELECT *,row_number() OVER (PARTITION BY label IS NULL ORDER BY n DESC,label)>{GROUP_LIMIT} AS tail FROM groups
        )
        SELECT CASE WHEN tail=0 THEN label END,tail,COUNT(*),SUM(n),SUM(ok),SUM(failed),SUM(cancelled),SUM(incomplete),MAX(last_seen),{sums}
        FROM ranked GROUP BY 2,1 ORDER BY tail,4 DESC,1",
        names.join(","),metric_columns(true),predicate.sql()
    ), &predicate.values, |row| Ok(json!({
        "name":row.get::<_,Option<String>>(0)?, "other":row.get::<_,bool>(1)?,
        "groups":row.get::<_,i64>(2)?, "requests":row.get::<_,i64>(3)?,
        "succeeded":row.get::<_,i64>(4)?, "failed":row.get::<_,i64>(5)?,
        "cancelled":row.get::<_,i64>(6)?, "incomplete":row.get::<_,i64>(7)?,
        "lastUnixSeconds":row.get::<_,i64>(8)?, "metrics":metrics(Some(row),9)?,
    })))?;
    Ok(json!({"by":by,"rows":groups}))
}
