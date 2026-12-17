//! Full-window aggregates with bounded memory. Common dimensions need only
//! one pass, even when the response includes a merged tail.
use crate::cost::PRICE_COLUMNS;
use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};
use std::collections::BTreeMap;

use crate::{
    Error, Result,
    aggregate::{Group, Sample},
    query::Query,
    sql::{Predicate, rows},
};

const GROUP_LIMIT: usize = 50;
const MAP_LIMIT: usize = 256;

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
    let filter = format!("{} {failures}", predicate.sql());
    let mut known = BTreeMap::<String, Group>::new();
    let mut missing = Group::default();
    let mut other = Group::default();
    let mut tail_count = None;
    let mut statement = db.prepare(&format!(
        "SELECT usage_json, outcome_json, created_at_epoch, {dimension}, {PRICE_COLUMNS} FROM attempts WHERE {filter}"
    ))?;
    let mut records = statement.query(params_from_iter(&predicate.values))?;
    while let Some(row) = records.next()? {
        let name = row
            .get_ref(3)?
            .as_str_or_null()
            .map_err(|_| Error::Unavailable)?;
        let Some(name) = name else {
            missing.record(row.get(2)?, &Sample::priced(row, 4, now)?)?;
            continue;
        };
        // Usually all labels fit in the bounded map. If a new label would
        // overflow it, rank labels once in this snapshot (including future
        // rows), then keep accumulating into just the winners and the tail.
        if tail_count.is_none() && known.len() == MAP_LIMIT && !known.contains_key(name) {
            let ranked = rows(
                db,
                &format!(
                    "SELECT {dimension} AS label, COUNT(*) AS n, COUNT(*) OVER ()
                     FROM attempts WHERE {filter} GROUP BY 1 HAVING label IS NOT NULL
                     ORDER BY n DESC, label LIMIT {GROUP_LIMIT}"
                ),
                &predicate.values,
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(2)?)),
            )?;
            let mut old = std::mem::take(&mut known);
            let total = ranked.first().ok_or(Error::Unavailable)?.1;
            for (winner, _) in ranked {
                let kept = old.remove(&winner).unwrap_or_default();
                known.insert(winner, kept);
            }
            for group in old.into_values() {
                other.merge(group)?;
            }
            tail_count = Some(total - known.len() as i64);
        }
        let group = if let Some(group) = known.get_mut(name) {
            group
        } else if tail_count.is_some() {
            &mut other
        } else {
            known.entry(name.to_owned()).or_default()
        };
        group.record(row.get(2)?, &Sample::priced(row, 4, now)?)?;
    }
    let mut groups: Vec<_> = known.into_iter().map(|(name, g)| (Some(name), g)).collect();
    groups.sort_by_key(|(_, g)| std::cmp::Reverse(g.requests));
    let tail = tail_count.unwrap_or_else(|| groups.len().saturating_sub(GROUP_LIMIT) as i64);
    if groups.len() > GROUP_LIMIT {
        for (_, group) in groups.drain(GROUP_LIMIT..) {
            other.merge(group)?;
        }
    }
    if missing.requests > 0 {
        groups.insert(0, (None, missing));
        groups.sort_by_key(|(_, g)| std::cmp::Reverse(g.requests));
    }
    let mut output: Vec<_> = groups
        .into_iter()
        .map(|(name, g)| document(name.as_deref(), g, false, 1))
        .collect();
    if tail > 0 {
        output.push(document(None, other, true, tail));
    }
    Ok(json!({"by":by, "rows":output}))
}

fn document(name: Option<&str>, group: Group, other: bool, groups: i64) -> Value {
    json!({
        "name":name, "other":other, "groups":groups, "requests":group.requests,
        "succeeded":group.succeeded, "failed":group.failed, "cancelled":group.cancelled,
        "incomplete":group.incomplete, "lastUnixSeconds":group.last, "metrics":group.priced_metrics(),
    })
}
