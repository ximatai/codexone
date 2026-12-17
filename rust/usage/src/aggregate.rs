//! A row is decoded once while SQLite owns the read snapshot. Aggregates keep
//! neither the evidence JSON nor a list of attempts. Null counts stay distinct
//! from observed zeros, including in a merged group.
use rusqlite::{Row, types::ValueRef};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::cost::Equivalent;
use crate::{Error, Result, sql::METRIC_KEYS};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Evidence<'a> {
    completeness: Option<&'a str>,
    price_completeness: Option<&'a str>,
    native_images: Option<bool>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cached_tokens: Option<i64>,
    images: Option<i64>,
    estimated_micros: Option<i64>,
    image_input_tokens: Option<i64>,
    image_output_tokens: Option<i64>,
    image_input_text_tokens: Option<i64>,
    image_input_image_tokens: Option<i64>,
    svg_input_tokens: Option<i64>,
    svg_output_tokens: Option<i64>,
    svg_reasoning_tokens: Option<i64>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome<'a> {
    pub kind: Option<&'a str>,
    pub failure: Option<&'a str>,
    pub first_event_milliseconds: Option<i64>,
    pub total_milliseconds: Option<i64>,
}

type Metrics = [Option<i64>; METRIC_KEYS.len()];

pub(crate) struct Sample<'a> {
    pub outcome: Outcome<'a>,
    pub recorded: bool,
    pub completeness: Option<&'a str>,
    pub price_incomplete: bool,
    api: Equivalent,
    values: Metrics,
}

fn decode<'a, T: Deserialize<'a> + Default>(value: ValueRef<'a>) -> Result<T> {
    match value {
        ValueRef::Text(raw) => serde_json::from_slice(raw).map_err(|_| Error::Unavailable),
        ValueRef::Null => Ok(T::default()),
        _ => Err(Error::Unavailable),
    }
}

impl<'a> Sample<'a> {
    pub fn priced(row: &'a Row<'_>, base: usize, now: i64) -> Result<Self> {
        let mut sample = Self::read(row)?;
        sample.api = Equivalent::read(row, row.get(2)?, base, now)?;
        Ok(sample)
    }

    /// The first two columns are always usage_json and outcome_json.
    pub fn read(row: &'a Row<'_>) -> Result<Self> {
        let raw = row.get_ref(0)?;
        let u: Evidence = decode(raw)?;
        let native = u.native_images == Some(true);
        // Same v19 rules as the individual SQL projections in sql::metric_columns.
        let unpriced = u.price_completeness == Some("unavailable")
            || (native
                && u.image_input_tokens.is_none()
                && u.image_output_tokens.is_none()
                && u.svg_input_tokens.is_none()
                && u.svg_output_tokens.is_none());
        let values = [
            if native { None } else { u.input_tokens },
            if native { None } else { u.output_tokens },
            if native { None } else { u.cached_tokens },
            u.images,
            if unpriced { None } else { u.estimated_micros },
            u.image_input_tokens,
            u.image_output_tokens,
            u.image_input_text_tokens,
            u.image_input_image_tokens,
            u.svg_input_tokens,
            u.svg_output_tokens,
            u.svg_reasoning_tokens,
        ];
        Ok(Self {
            outcome: decode(row.get_ref(1)?)?,
            recorded: !matches!(raw, ValueRef::Null),
            completeness: u.completeness,
            price_incomplete: u.price_completeness.or(u.completeness) != Some("complete"),
            api: Equivalent::default(),
            values,
        })
    }
}

fn add(sum: &mut Option<i64>, value: Option<i64>) -> Result<()> {
    if let Some(n) = value {
        if n < 0 {
            return Err(Error::Unavailable);
        }
        *sum = Some(
            sum.unwrap_or_default()
                .checked_add(n)
                .ok_or(Error::Unavailable)?,
        );
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Group {
    pub requests: i64,
    pub succeeded: i64,
    pub failed: i64,
    pub cancelled: i64,
    pub incomplete: i64,
    pub last: i64,
    price_incomplete: bool,
    api: Equivalent,
    values: Metrics,
}

impl Group {
    pub fn record(&mut self, at: i64, sample: &Sample<'_>) -> Result<()> {
        self.record_totals(at, sample, 1)
    }

    /// Each archive row already stores summed metrics for a single outcome
    /// and completeness class. Only its request counts need the weight.
    pub fn record_totals(&mut self, at: i64, sample: &Sample<'_>, count: i64) -> Result<()> {
        if count <= 0 {
            return Err(Error::Unavailable);
        }
        self.requests = self.requests.checked_add(count).ok_or(Error::Unavailable)?;
        self.last = self.last.max(at);
        match sample.outcome.kind {
            Some("succeeded") => self.succeeded += count,
            Some("failed") => self.failed += count,
            Some("cancelled") => self.cancelled += count,
            _ => {}
        }
        if sample.completeness != Some("complete") {
            self.incomplete += count;
        }
        self.api.add(sample.api);
        self.price_incomplete |= sample.price_incomplete;
        for (sum, value) in self.values.iter_mut().zip(sample.values) {
            add(sum, value)?;
        }
        Ok(())
    }

    pub fn merge(&mut self, group: Self) -> Result<()> {
        self.requests += group.requests;
        self.last = self.last.max(group.last);
        self.succeeded += group.succeeded;
        self.failed += group.failed;
        self.cancelled += group.cancelled;
        self.incomplete += group.incomplete;
        self.api.add(group.api);
        self.price_incomplete |= group.price_incomplete;
        for (sum, value) in self.values.iter_mut().zip(group.values) {
            add(sum, value)?;
        }
        Ok(())
    }

    pub fn priced_metrics(&self) -> Value {
        let mut result = self.metrics();
        self.api.publish(&mut result);
        result
    }

    pub fn metrics(&self) -> Value {
        let mut result: Value = METRIC_KEYS
            .iter()
            .zip(self.values)
            .map(|(k, v)| ((*k).to_string(), json!(v.map(|n| n.to_string()))))
            .collect::<serde_json::Map<_, _>>()
            .into();
        result["priceCompleteness"] = json!(if self.values[4].is_none() {
            "unavailable"
        } else if self.price_incomplete {
            "partial"
        } else {
            "complete"
        });
        result
    }
}

#[derive(Default)]
pub(crate) struct Tokens {
    input: Option<i64>,
    output: Option<i64>,
    incomplete: bool,
}

impl Tokens {
    pub fn record(&mut self, sample: &Sample<'_>) -> Result<()> {
        self.incomplete |= sample.completeness != Some("complete");
        add(&mut self.input, sample.values[0])?;
        add(&mut self.output, sample.values[1])
    }

    pub fn document(self, key: String) -> Value {
        json!({"keyID":key,"inputTokens":self.input.map(|v|v.to_string()),
               "outputTokens":self.output.map(|v|v.to_string()), "incomplete":self.incomplete})
    }
}

#[derive(Default)]
pub(crate) struct Hour {
    api: Equivalent,
    requests: i64,
    unresolved: i64,
    tokens: Tokens,
    price: Option<i64>,
    price_incomplete: bool,
}

impl Hour {
    pub fn record(&mut self, sample: &Sample<'_>, settled: bool) -> Result<()> {
        self.requests += 1;
        self.unresolved += i64::from(!settled);
        self.tokens.record(sample)?;
        self.api.add(sample.api);
        self.price_incomplete |= sample.price_incomplete;
        add(&mut self.price, sample.values[4])
    }

    pub fn document(self) -> Value {
        let mut result = json!({"admitted":self.requests, "unresolved":self.unresolved,
            "inputTokens":self.tokens.input.map(|v|v.to_string()),
            "outputTokens":self.tokens.output.map(|v|v.to_string()),
            "estimatedMicros":self.price.map(|v|v.to_string()), "priceIncomplete":self.price_incomplete});
        self.api.publish(&mut result);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql::{metric_columns, metrics};
    use rusqlite::Connection;

    #[test]
    fn streaming_totals_match_detail_projection_for_mixed_v19_evidence() {
        let db = Connection::open_in_memory().unwrap();
        db.execute("CREATE TABLE samples(usage_json TEXT)", [])
            .unwrap();
        for evidence in [
            None,
            Some(json!({"completeness":"partial","inputTokens":0})),
            Some(
                json!({"completeness":"complete","inputTokens":10,"outputTokens":5,
                "cachedTokens":3,"estimatedMicros":9007199254740993_i64}),
            ),
            Some(
                json!({"nativeImages":true,"images":1,"inputTokens":12,"outputTokens":8,
                "estimatedMicros":9,"completeness":"complete"}),
            ),
            Some(
                json!({"nativeImages":true,"completeness":"complete","priceCompleteness":"partial",
                "images":2,"imageInputTokens":3,"imageInputTextTokens":2,"imageInputImageTokens":1,
                "imageOutputTokens":4,"estimatedMicros":7}),
            ),
            Some(
                json!({"nativeImages":true,"svgInputTokens":2,"svgOutputTokens":3,
                "svgReasoningTokens":2,"estimatedMicros":8,"completeness":"complete"}),
            ),
            Some(
                json!({"completeness":"complete","priceCompleteness":"unavailable","estimatedMicros":12}),
            ),
        ] {
            db.execute(
                "INSERT INTO samples VALUES (?)",
                [evidence.map(|e| e.to_string())],
            )
            .unwrap();
        }
        let mut all = Group::default();
        let mut statement = db
            .prepare(&format!(
                "SELECT usage_json, NULL, {} FROM samples",
                metric_columns(false)
            ))
            .unwrap();
        let mut cursor = statement.query([]).unwrap();
        while let Some(row) = cursor.next().unwrap() {
            let sample = Sample::read(row).unwrap();
            let mut single = Group::default();
            single.record(1, &sample).unwrap();
            assert_eq!(single.metrics(), metrics(Some(row), 2).unwrap());
            all.record(1, &sample).unwrap();
        }
        let sql = format!("SELECT {} FROM samples", metric_columns(true));
        assert_eq!(
            all.metrics(),
            db.query_row(&sql, [], |row| metrics(Some(row), 0)).unwrap()
        );
        assert_eq!(all.metrics()["estimatedMicros"], "9007199254741008");
        assert_eq!(add(&mut Some(i64::MAX), Some(1)), Err(Error::Unavailable));
    }
}
