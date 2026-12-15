//! Optional, bounded comparison on the same filtered attempts as request history.
use std::collections::BTreeMap;

use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};

use crate::{Error, Result, overview::median, query::Query, sql::Predicate};

const SAMPLE_LIMIT: usize = 10_000;
const GROUP_LIMIT: usize = 64;

const ELIGIBLE: &str = "state!='intent' AND outcome_json IS NOT NULL
         AND COALESCE(json_extract(admission_json,'$.mode'),'generation')='generation'
         AND COALESCE(json_extract(admission_json,'$.requirements.route'),'conversation')!='images'
         AND COALESCE(json_extract(usage_json,'$.nativeImages'),0)=0
         AND COALESCE(json_extract(usage_json,'$.images'),0)=0";

/// The last business day of the daily chart, using the same sample boundary as
/// the detailed report without allocating the account/model breakdowns.
pub(crate) fn latest_tokens(db: &Connection, query: &Query, now: i64) -> Result<Value> {
    let window = Query::window(
        query.end - crate::DAY,
        query.end,
        query.key.clone(),
        query.model.clone(),
    )?;
    let filter = Predicate::usage(&window, false, true, now);
    let mut stmt = db.prepare(&format!(
        "SELECT CASE WHEN json_extract(outcome_json,'$.kind')='succeeded'
          THEN json_extract(outcome_json,'$.firstTokenMilliseconds') END
         FROM attempts WHERE {} AND {ELIGIBLE}
         ORDER BY created_at_epoch DESC,rowid DESC LIMIT {}",
        filter.sql(),
        SAMPLE_LIMIT + 1
    ))?;
    let mut values = stmt
        .query_map(params_from_iter(&filter.values), |row| {
            row.get::<_, Option<i64>>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let truncated = values.len() > SAMPLE_LIMIT;
    values.truncate(SAMPLE_LIMIT);
    let mut tokens: Vec<_> = values.into_iter().flatten().collect();
    let count = tokens.len();
    let p95 = (count > 0).then(|| *tokens.select_nth_unstable((count * 95).div_ceil(100) - 1).1);
    Ok(json!({"samples":count,"p95Milliseconds":p95,"truncated":truncated}))
}

#[derive(Default)]
struct Group {
    requests: usize,
    succeeded: usize,
    tokens: Vec<f64>,
    text: Vec<f64>,
    total: Vec<f64>,
    rates: Vec<f64>,
    generation_rates: Vec<f64>,
    cache_samples: usize,
    cache_input: u128,
    cache_hit: u128,
}

#[derive(Clone, Copy)]
struct Sample {
    succeeded: bool,
    token: Option<f64>,
    text: Option<f64>,
    total: Option<f64>,
    rate: Option<f64>,
    generation_rate: Option<f64>,
    cache: Option<(u64, u64)>,
}

impl Group {
    fn add(&mut self, sample: Sample) {
        self.requests += 1;
        if let Some((input, hit)) = sample.cache {
            self.cache_samples += 1;
            self.cache_input += u128::from(input);
            self.cache_hit += u128::from(hit);
        }
        if sample.succeeded {
            self.succeeded += 1;
            self.tokens.extend(sample.token);
            self.text.extend(sample.text);
            self.total.extend(sample.total);
            self.rates.extend(sample.rate);
            self.generation_rates.extend(sample.generation_rate);
        }
    }

    fn document(mut self, name: Option<String>) -> Value {
        let token = median(&mut self.tokens);
        // median sorts the observations. P95 uses the nearest rank.
        let p95 = token.map(|_| self.tokens[(self.tokens.len() * 95).div_ceil(100) - 1]);
        json!({
            "name": name, "requests": self.requests, "succeeded": self.succeeded,
            "tokenSamples": self.tokens.len(), "tokenMedian": token, "tokenP95": p95,
            "textSamples": self.text.len(), "textMedian": median(&mut self.text),
            "totalSamples": self.total.len(), "totalMedian": median(&mut self.total),
            "generationSamples":self.generation_rates.len(),"generationMedian":median(&mut self.generation_rates),
            "rateSamples": self.rates.len(), "rateMedian": median(&mut self.rates),
            "cacheSamples": self.cache_samples,
            "cacheHitPercent": (self.cache_input > 0)
                .then(|| 100.0 * self.cache_hit as f64 / self.cache_input as f64),
        })
    }
}

type Groups = BTreeMap<Option<String>, Group>;

fn breakdown(groups: Groups) -> Value {
    let mut grouped: Vec<_> = groups.into_iter().collect();
    grouped.sort_by_key(|(_, group)| std::cmp::Reverse(group.requests));
    let count = grouped.len();
    let rows: Vec<_> = grouped
        .into_iter()
        .take(GROUP_LIMIT)
        .map(|(name, group)| group.document(name))
        .collect();
    json!({"count":count, "rows":rows})
}

pub(crate) fn report(db: &Connection, query: &Query, now: i64) -> Result<Value> {
    if query.cursor.is_some() || query.rejected_only || query.page_only {
        return Err(Error::Invalid);
    }
    let predicate = Predicate::usage(query, false, true, now);
    let mut statement = db.prepare(&format!(
        "SELECT identity, json_extract(admission_json,'$.model'),
         json_extract(outcome_json,'$.kind')='succeeded',
         json_extract(outcome_json,'$.firstTokenMilliseconds'),
         json_extract(outcome_json,'$.firstTextMilliseconds'),
         json_extract(outcome_json,'$.totalMilliseconds'),output_rate,created_at_epoch,
         CASE WHEN json_extract(usage_json,'$.completeness')='complete' THEN json_extract(usage_json,'$.outputTokens') END,
         key_id,
         CASE WHEN json_type(usage_json,'$.inputTokens')='integer' THEN json_extract(usage_json,'$.inputTokens') END,
         CASE WHEN json_type(usage_json,'$.cachedTokens')='integer' THEN json_extract(usage_json,'$.cachedTokens') END
         FROM attempts WHERE {} AND {ELIGIBLE}
         ORDER BY created_at_epoch DESC,rowid DESC LIMIT {}",
        predicate.sql(),
        SAMPLE_LIMIT + 1
    ))?;
    let mut rows = statement.query(params_from_iter(&predicate.values))?;
    let mut all = Group::default();
    let mut models = Groups::new();
    let mut accounts = Groups::new();
    let mut keys = Groups::new();
    let interval = if query.end - query.start <= 2 * crate::DAY {
        3600
    } else {
        crate::DAY
    };
    let mut trend = BTreeMap::<i64, Group>::new();
    let mut truncated = false;
    while let Some(row) = rows.next()? {
        if all.requests == SAMPLE_LIMIT {
            truncated = true;
            break;
        }
        let token: Option<f64> = row.get(3)?;
        let total: Option<f64> = row.get(5)?;
        let output: Option<f64> = row.get(8)?;
        let generation_rate = token
            .zip(total)
            .zip(output)
            .and_then(|((start, end), tokens)| {
                (end > start && tokens > 0.0).then(|| tokens * 1000.0 / (end - start))
            });
        let input: Option<i64> = row.get(10)?;
        let hit: Option<i64> = row.get(11)?;
        let cache = input.zip(hit).and_then(|(input, hit)| {
            (input > 0 && hit >= 0 && hit <= input).then_some((input as u64, hit as u64))
        });
        let sample = Sample {
            cache,
            generation_rate,
            succeeded: row.get(2)?,
            token,
            text: row.get(4)?,
            total,
            rate: row
                .get::<_, Option<String>>(6)?
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|rate| rate.is_finite() && *rate >= 0.0),
        };
        let at: i64 = row.get(7)?;
        let bucket = query.start + (at - query.start) / interval * interval;
        trend.entry(bucket).or_default().add(sample);
        all.add(sample);
        accounts.entry(row.get(0)?).or_default().add(sample);
        keys.entry(row.get(9)?).or_default().add(sample);
        models.entry(row.get(1)?).or_default().add(sample);
    }
    let series: Vec<_> = trend
        .into_iter()
        .map(|(at, group)| json!({"atUnixSeconds":at,"values":group.document(None)}))
        .collect();
    Ok(json!({
        "truncated":truncated, "overall":all.document(None), "intervalSeconds":interval,"trend":series,
        "models":breakdown(models), "accounts":breakdown(accounts), "keys":breakdown(keys),
    }))
}
