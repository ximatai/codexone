//! Pair the two most recent comparable intervals inside one observed Codex
//! quota cycle. Never join across a reset or substitute device-local history.
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use super::{MAX_ATTEMPTS, Query, Report, scan};
use crate::{Error, Result};

const BUCKET: i64 = 300;
const MAX_GAP: i64 = 900;

struct Sample {
    at: i64,
    remaining: f64,
    reset: i64,
    duration: i64,
}

fn drop_points(start: &Sample, end: &Sample) -> f64 {
    let drop = start.remaining - end.remaining;
    // Values come from 100 - used_percent. Absorb only rounding at that
    // scale when testing and reporting the one-point minimum.
    if (drop - 1.0).abs() <= 100.0 * f64::EPSILON {
        1.0
    } else {
        drop
    }
}

fn windows(
    samples: &[Sample],
    span: i64,
    now: i64,
) -> std::result::Result<[usize; 3], &'static str> {
    let last = samples.last().ok_or("no_window")?;
    if !(0..BUCKET).contains(&(now - last.at)) {
        return Err("stale");
    }
    if last.reset <= now || last.duration < 2 * span {
        return Err("short_cycle");
    }
    let anchor = |target: i64| {
        samples
            .iter()
            .enumerate()
            .min_by_key(|(_, point)| point.at.abs_diff(target))
            .filter(|(_, point)| point.at.abs_diff(target) <= BUCKET as u64)
            .map(|(i, _)| i)
            .ok_or("coverage")
    };
    let start = anchor(last.at - 2 * span)?;
    let mid = anchor(last.at - span)?;
    let end = samples.len() - 1;
    for point in &samples[start..] {
        if point.reset != last.reset
            || point.duration != last.duration
            || point.at < last.reset - last.duration - 60
        {
            return Err("reset");
        }
        if !(0.0..=100.0).contains(&point.remaining) {
            return Err("coverage");
        }
    }
    for pair in samples[start..].windows(2) {
        if !(1..=MAX_GAP).contains(&(pair[1].at - pair[0].at)) {
            return Err("coverage");
        }
        if pair[1].remaining > pair[0].remaining {
            return Err("reset");
        }
    }
    for range in [&samples[start..=mid], &samples[mid..=end]] {
        let changes = range
            .windows(2)
            .filter(|pair| pair[1].remaining < pair[0].remaining)
            .count();
        if changes < 2 || drop_points(&range[0], range.last().unwrap()) < 1.0 {
            return Err("low_signal");
        }
    }
    Ok([start, mid, end])
}

fn single_model(report: &Report) -> std::result::Result<&str, &'static str> {
    let t = &report.totals;
    if report.archived || report.historical_without_time || t.admitted != t.priced {
        return Err("usage_gap");
    }
    if t.api_picos == 0 {
        return Err("no_activity");
    }
    let mut models = report.models.keys();
    let name = models
        .next()
        .and_then(|name| name.as_deref())
        .ok_or("usage_gap")?;
    if models.next().is_some() {
        return Err("mixed_models");
    }
    Ok(name)
}

fn interval(a: &Sample, b: &Sample, r: &Report) -> Value {
    json!({"start":a.at,"end":b.at,"dropPoints":drop_points(a,b),
        "apiPicos":r.totals.api_picos.to_string(),"requests":r.totals.admitted,
        "estimatedWrites":r.totals.missing_writes,"estimatedTier":r.totals.unreported_tier})
}

pub(crate) fn compare(db: &Connection, account: &str, span: i64, now: i64) -> Result<Value> {
    // A failed refresh leaves the previous samples intact. Reject it even
    // when the last success is still inside the normal freshness interval.
    let observed: Option<i64> = db.query_row(
        "SELECT json_extract(record_json,'$.observedAtUnixSeconds') FROM account_quota
         WHERE account_id=? AND json_extract(record_json,'$.failure') IS NULL
         AND json_extract(record_json,'$.attemptedAtUnixSeconds')=json_extract(record_json,'$.observedAtUnixSeconds')",
        [account],
        |r| r.get(0),
    ).optional()?;
    let Some(at) = observed.filter(|&at| at > 0 && at <= now && now - at < BUCKET) else {
        return Ok(json!({"state":"stale"}));
    };
    // Both windows measure overlapping usage. Pick exactly one, preferring
    // the longest current window, and project at most 48h plus one bucket.
    let mut stmt = db.prepare(
        "SELECT at_epoch,remaining,reset_epoch,duration_seconds FROM account_quota_cycle_samples
         WHERE account_id=?1 AND kind=(SELECT kind FROM account_quota_cycle_samples
             WHERE account_id=?1 AND bucket_epoch=?2 AND at_epoch=?3
             ORDER BY duration_seconds DESC,kind LIMIT 1)
         AND bucket_epoch BETWEEN ?4 AND ?2 ORDER BY bucket_epoch LIMIT 580",
    )?;
    let samples = stmt
        .query_map(
            params![account, at / BUCKET, at, (at - 2 * span - BUCKET) / BUCKET],
            |r| {
                Ok(Sample {
                    at: r.get(0)?,
                    remaining: r.get::<_, String>(1)?.parse().unwrap_or(f64::NAN),
                    reset: r.get(2)?,
                    duration: r.get(3)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let [i, j, k] = match windows(&samples, span, now) {
        Ok(indices) => indices,
        Err(state) => return Ok(json!({"state":state})),
    };
    let (a, b, c) = (&samples[i], &samples[j], &samples[k]);
    let read = |start, end, limit| {
        let query = Query {
            account: Some(account.to_owned()),
            start,
            end,
            ..Default::default()
        };
        scan(db, &query, now, false, limit)
    };
    let previous = read(a.at, b.at, MAX_ATTEMPTS)?;
    let current = read(
        b.at,
        c.at,
        MAX_ATTEMPTS
            .checked_sub(previous.totals.admitted)
            .ok_or(Error::Capacity)?,
    )?;
    let model = match (single_model(&previous), single_model(&current)) {
        (Ok(left), Ok(right)) if left == right => left,
        (Err(state), _) | (_, Err(state)) => return Ok(json!({"state":state})),
        _ => return Ok(json!({"state":"mixed_models"})),
    };
    Ok(
        json!({"state":"ready","model":model,"durationSeconds":c.duration,"resetAt":c.reset,
        "previous": interval(a,b,&previous),"current":interval(b,c,&current)}),
    )
}
