//! Optional, bounded comparison on the same filtered attempts as request history.
use std::collections::BTreeMap;

use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};

use crate::{Error, Result, overview::median, query::Query, sql::Predicate};

const SAMPLE_LIMIT: usize = 10_000;
const GROUP_LIMIT: usize = 64;

#[derive(Default)]
struct Group {
    requests: usize,
    succeeded: usize,
    tokens: Vec<f64>,
    text: Vec<f64>,
    total: Vec<f64>,
    rates: Vec<f64>,
}

#[derive(Clone, Copy)]
struct Sample {
    succeeded: bool,
    token: Option<f64>,
    text: Option<f64>,
    total: Option<f64>,
    rate: Option<f64>,
}

impl Group {
    fn add(&mut self, sample: Sample) {
        self.requests += 1;
        if sample.succeeded {
            self.succeeded += 1;
            self.tokens.extend(sample.token);
            self.text.extend(sample.text);
            self.total.extend(sample.total);
            self.rates.extend(sample.rate);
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
            "rateSamples": self.rates.len(), "rateMedian": median(&mut self.rates),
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
    if query.cursor.is_some() || query.rejected_only {
        return Err(Error::Invalid);
    }
    let predicate = Predicate::usage(query, false, true, now);
    let mut statement = db.prepare(&format!(
        "SELECT identity, json_extract(admission_json,'$.model'),
         json_extract(outcome_json,'$.kind')='succeeded',
         json_extract(outcome_json,'$.firstTokenMilliseconds'),
         json_extract(outcome_json,'$.firstTextMilliseconds'),
         json_extract(outcome_json,'$.totalMilliseconds'),output_rate
         FROM attempts WHERE {} AND state!='intent' AND outcome_json IS NOT NULL
         AND COALESCE(json_extract(admission_json,'$.mode'),'generation')='generation'
         AND COALESCE(json_extract(admission_json,'$.requirements.route'),'conversation')!='images'
         AND COALESCE(json_extract(usage_json,'$.nativeImages'),0)=0
         AND COALESCE(json_extract(usage_json,'$.images'),0)=0
         ORDER BY created_at_epoch DESC,rowid DESC LIMIT {}",
        predicate.sql(),
        SAMPLE_LIMIT + 1
    ))?;
    let mut rows = statement.query(params_from_iter(&predicate.values))?;
    let mut all = Group::default();
    let mut models = Groups::new();
    let mut accounts = Groups::new();
    let mut truncated = false;
    while let Some(row) = rows.next()? {
        if all.requests == SAMPLE_LIMIT {
            truncated = true;
            break;
        }
        let sample = Sample {
            succeeded: row.get(2)?,
            token: row.get(3)?,
            text: row.get(4)?,
            total: row.get(5)?,
            rate: row
                .get::<_, Option<String>>(6)?
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|rate| rate.is_finite() && *rate >= 0.0),
        };
        all.add(sample);
        accounts.entry(row.get(0)?).or_default().add(sample);
        models.entry(row.get(1)?).or_default().add(sample);
    }
    Ok(json!({
        "truncated":truncated, "overall":all.document(None),
        "models":breakdown(models), "accounts":breakdown(accounts),
    }))
}
