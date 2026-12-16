//! Key-scoped UTC month estimates for Codex. No client-supplied filters or rates.
use std::{collections::HashMap, sync::Mutex};

use bytes::Bytes;
use rusqlite::Connection;
use serde_json::json;

use super::{Query, scan};
use crate::{Error, Reader, Result};

const CACHE_SECONDS: i64 = 30;
const MAX_KEYS: usize = 256;

pub struct CliSpend {
    reader: Reader,
    snapshots: Mutex<HashMap<String, Snapshot>>,
}

struct Snapshot {
    at: i64,
    revision: i64,
    month_end: i64,
    body: Option<Bytes>,
}

impl CliSpend {
    pub fn new(reader: Reader) -> Self {
        Self {
            reader,
            snapshots: Mutex::default(),
        }
    }

    /// The caller reauthenticates every read. Revisions include opt-out, budget and rotation.
    pub async fn read(
        &self,
        key: &str,
        revision: i64,
        budget_cents: Option<i64>,
        now: i64,
    ) -> Result<Option<Bytes>> {
        if let Some(snapshot) = self
            .snapshots
            .lock()
            .map_err(|_| Error::Unavailable)?
            .get(key)
            && snapshot.revision == revision
            && (snapshot.at..snapshot.month_end.min(snapshot.at + CACHE_SECONDS)).contains(&now)
        {
            return Ok(snapshot.body.clone());
        }
        let id = key.to_owned();
        let snapshot = self
            .reader
            .read(move |db| monthly(db, id, revision, budget_cents, now))
            .await?;
        let result = snapshot.body.clone();
        let mut cache = self.snapshots.lock().map_err(|_| Error::Unavailable)?;
        if cache.len() >= MAX_KEYS {
            cache.retain(|_, entry| entry.at + CACHE_SECONDS > now && entry.month_end > now);
        }
        if cache.len() < MAX_KEYS || cache.contains_key(key) {
            cache.insert(key.to_owned(), snapshot);
        }
        Ok(result)
    }
}

// CLI 0.178 accepts 2..=9 fractional digits. The current price table produces
// whole nanodollars. Round once at the end if a future rate is finer.
fn usd(nanos: i128) -> Result<String> {
    let dollars = u64::try_from(nanos / 1_000_000_000).map_err(|_| Error::Capacity)?;
    let fractional = format!("{:09}", nanos % 1_000_000_000);
    let digits = fractional.trim_end_matches('0').len().max(2);
    Ok(format!("{dollars}.{}", &fractional[..digits]))
}

fn monthly(
    db: &Connection,
    key: String,
    revision: i64,
    budget_cents: Option<i64>,
    now: i64,
) -> Result<Snapshot> {
    let (start,end):(i64,i64)=db.query_row(
        "SELECT unixepoch(?1,'unixepoch','start of month'),unixepoch(?1,'unixepoch','start of month','+1 month')",
        [now],|row|Ok((row.get(0)?,row.get(1)?))
    )?;
    let query = Query::window(start, end, Some(key), None)?;
    let report = scan(db, &query, now, false, super::MAX_ATTEMPTS)?;
    let totals = report.totals;
    let body = if report.archived
        || report.historical_without_time
        || (totals.admitted > totals.priced && totals.api_picos == 0)
    {
        // The protocol has no representation for unknown spend. A 404 tells
        // the CLI to omit the card instead of showing a fictitious zero.
        None
    } else {
        let used = (totals.api_picos + 500) / 1000;
        let limit = budget_cents.map(|cents| i128::from(cents) * 10_000_000);
        let budget = limit
            .map(usd)
            .transpose()?
            .map(|amount| json!({"amount":amount,"unit":"usd"}));
        let response = json!({
            "reached":limit.is_some_and(|threshold|used>=threshold),
            "usage_periods":[{
                "period":"month","period_start":start,"period_end":end,
                "current_usage_amount":{"amount":usd(used)?,"unit":"usd"},
                "effective_usage_limit":budget
            }]
        });
        Some(Bytes::from(response.to_string()))
    };
    Ok(Snapshot {
        at: now,
        revision,
        month_end: end,
        body,
    })
}
