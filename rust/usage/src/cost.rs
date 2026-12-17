use std::collections::BTreeMap;

mod cli;
pub(crate) mod efficiency;
pub use cli::CliSpend;

use rusqlite::{Connection, Row, params_from_iter};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{DAY, Error, MAX_ATTEMPTS, Result, query::Query, sql::Predicate};

const MAX_GROUPS: usize = 128;
const PRICE_VERSION: &str = "openai-api-usd-2026-12-15";
const LONG_CONTEXT: i64 = 272_000;
// 2027-03-01 00:00 PST.
const ULTRA_LIST_FROM: i64 = 1_803_888_000;

struct Price {
    input: i128,
    cached: i128,
    output: i128,
    ultrafast: Option<i128>,
}

fn price(model: &str, at: i64) -> Option<Price> {
    let sol_ultra = if at < ULTRA_LIST_FROM { 3 } else { 6 };
    // USD millionths per million tokens, so a per-token multiplication yields USD
    // trillionths. All arithmetic stays integer until the client formats display.
    let (input, cached, output, ultrafast) = match model {
        "gpt-6.3-astra" => (8_000_000, 400_000, 40_000_000, None),
        "gpt-6.2-astra" => (8_000_000, 400_000, 40_000_000, Some(sol_ultra)),
        "gpt-6.2-sol" => (2_000_000, 100_000, 10_000_000, Some(sol_ultra)),
        "gpt-6.1-sol" => (2_000_000, 100_000, 10_000_000, Some(6)),
        "gpt-6.1-terra" => (1_000_000, 50_000, 5_000_000, None),
        "gpt-6-luna" => (100_000, 10_000, 500_000, None),
        _ => return None,
    };
    Some(Price {
        input,
        cached,
        output,
        ultrafast,
    })
}

#[derive(Clone, Copy)]
enum Tier {
    Standard,
    Fast,
    Ultrafast,
    Unreported,
    Unsupported,
}

impl Tier {
    fn reported(tier: Option<&str>) -> Self {
        match tier {
            Some("standard" | "default" | "auto") => Self::Standard,
            Some("fast" | "priority") => Self::Fast,
            Some("ultrafast") => Self::Ultrafast,
            None => Self::Unreported,
            _ => Self::Unsupported,
        }
    }

    fn multiplier(self, price: Option<&Price>) -> Option<i128> {
        match self {
            Self::Standard | Self::Unreported => Some(1),
            Self::Fast => Some(2),
            Self::Ultrafast => price.and_then(|price| price.ultrafast),
            Self::Unsupported => None,
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Totals {
    admitted: u32,
    priced: u32,
    missing_usage: u32,
    media: u32,
    missing_price: u32,
    unsupported_tier: u32,
    unreported_tier: u32,
    missing_writes: u32,
    long_context: u32,
    standard: u32,
    fast: u32,
    ultrafast: u32,
    #[serde(serialize_with = "decimal")]
    ordinary_picos: i128,
    #[serde(serialize_with = "decimal")]
    cache_read_picos: i128,
    #[serde(serialize_with = "decimal")]
    cache_write_picos: i128,
    #[serde(serialize_with = "decimal")]
    output_picos: i128,
    #[serde(serialize_with = "decimal")]
    api_picos: i128,
    #[serde(serialize_with = "decimal")]
    cache_read_savings_picos: i128,
    #[serde(serialize_with = "decimal")]
    cache_write_premium_picos: i128,
    #[serde(serialize_with = "decimal")]
    long_context_premium_picos: i128,
    #[serde(skip)]
    repricing: Repricing,
    #[serde(serialize_with = "decimal")]
    cached_tokens: i128,
    #[serde(serialize_with = "decimal")]
    write_30m_tokens: i128,
    #[serde(serialize_with = "decimal")]
    write_12h_tokens: i128,
}

fn decimal<S: serde::Serializer>(
    value: &i128,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.collect_str(value)
}

#[derive(Default)]
struct Repricing {
    requests: u32,
    weights: [i128; 4],
    long_context_weights: [i128; 4],
}

impl Repricing {
    fn document(&self, price: Option<Price>) -> Value {
        json!({
            "requests": self.requests,
            "weights": self.weights.map(|value| value.to_string()),
            "longContextWeights": self.long_context_weights.map(|value| value.to_string()),
            "defaultRates": price.map(|price| [price.input, price.cached, price.output].map(|rate| rate.to_string())),
        })
    }
}

// Ordinary input, cached reads, retention-weighted writes, output. Represent
// fractional equivalent tokens in quarters so both pricing paths stay exact.
fn charge(weights: [i128; 4], price: &Price) -> [i128; 4] {
    let [ordinary, cached, write, output] = weights;
    [
        ordinary * price.input / 4,
        cached * price.cached / 4,
        write * price.input / 4,
        output * price.output / 4,
    ]
}

struct Attempt<'a> {
    at: i64,
    model: Option<&'a str>,
    tier: Tier,
    media: bool,
    tokens: Option<[i64; 3]>,
    writes: Option<[i64; 2]>,
}

fn optional_count(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<i64>> {
    // Old or malformed evidence must leave a coverage gap rather than failing a report.
    Ok(row
        .get_ref(column)?
        .as_i64()
        .ok()
        .filter(|value| *value >= 0))
}

impl Totals {
    fn add(&mut self, attempt: &Attempt<'_>) {
        self.admitted += 1;
        if attempt.media {
            self.media += 1;
            return;
        }
        let Some([input, cached, output]) = attempt.tokens else {
            self.missing_usage += 1;
            return;
        };
        let long = input > LONG_CONTEXT;
        self.long_context += u32::from(long);
        match attempt.tier {
            Tier::Standard => self.standard += 1,
            Tier::Fast => self.fast += 1,
            Tier::Ultrafast => self.ultrafast += 1,
            Tier::Unreported if input != 0 || output != 0 => self.unreported_tier += 1,
            Tier::Unreported | Tier::Unsupported => {}
        }
        let uncached = input - cached;
        let writes = attempt.writes.filter(|[short, extended]| {
            short
                .checked_add(*extended)
                .is_some_and(|sum| sum <= uncached)
        });
        self.cached_tokens += i128::from(cached);
        self.missing_writes += u32::from(writes.is_none() && uncached > 0);
        let [short, extended] = writes.unwrap_or_default().map(i128::from);
        self.write_30m_tokens += short;
        self.write_12h_tokens += extended;
        if input == 0 && output == 0 {
            self.priced += 1;
            self.repricing.requests += 1;
            return;
        }
        let price = attempt.model.and_then(|model| price(model, attempt.at));
        let speed = attempt.tier.multiplier(price.as_ref());
        if let Some(speed) = speed {
            let input_factor = speed * if long { 2 } else { 1 };
            let short_weights = [
                (i128::from(uncached) - short - extended) * speed * 4,
                i128::from(cached) * speed * 4,
                (short + extended * 2) * speed * 5,
                i128::from(output) * speed * 4,
            ];
            let extra = if long {
                [
                    short_weights[0],
                    short_weights[1],
                    short_weights[2],
                    short_weights[3] / 2,
                ]
            } else {
                [0; 4]
            };
            let weights = std::array::from_fn(|index| short_weights[index] + extra[index]);
            self.repricing.requests += 1;
            for (index, value) in weights.into_iter().enumerate() {
                self.repricing.weights[index] += value;
                self.repricing.long_context_weights[index] += extra[index];
            }
            if let Some(price) = price {
                let [ordinary, cache_read, cache_write, output] = charge(weights, &price);
                self.priced += 1;
                self.ordinary_picos += ordinary;
                self.cache_read_picos += cache_read;
                self.cache_write_picos += cache_write;
                self.output_picos += output;
                self.api_picos += ordinary + cache_read + cache_write + output;
                self.long_context_premium_picos += charge(extra, &price).iter().sum::<i128>();
                self.cache_read_savings_picos +=
                    i128::from(cached) * (price.input - price.cached) * input_factor;
                self.cache_write_premium_picos +=
                    cache_write - (short + extended) * price.input * input_factor;
                return;
            }
        }
        if price.is_none() {
            self.missing_price += 1;
        } else {
            self.unsupported_tier += 1;
        }
    }
}

fn add_group(
    groups: &mut BTreeMap<Option<String>, Totals>,
    name: Option<&str>,
    attempt: &Attempt<'_>,
) -> Result<()> {
    let totals = groups.entry(name.map(str::to_owned)).or_default();
    totals.add(attempt);
    if groups.len() > MAX_GROUPS {
        return Err(Error::Capacity);
    }
    Ok(())
}

struct Report {
    end: i64,
    totals: Totals,
    models: BTreeMap<Option<String>, Totals>,
    keys: BTreeMap<Option<String>, Totals>,
    archived: bool,
    historical_without_time: bool,
}

// Keep every management view on the same per-request evidence and price snapshot.
pub(crate) const PRICE_COLUMNS: &str = "json_extract(admission_json,'$.model'),
         json_extract(outcome_json,'$.actualServiceTier'),
         (COALESCE(json_extract(admission_json,'$.client.transport'),'')='images'
            OR COALESCE(json_extract(usage_json,'$.nativeImages'),0)=1
            OR COALESCE(json_extract(usage_json,'$.images'),0)>0
            OR json_extract(usage_json,'$.imageInputTokens') IS NOT NULL
            OR json_extract(usage_json,'$.imageOutputTokens') IS NOT NULL
            OR json_extract(usage_json,'$.svgAuthorModel') IS NOT NULL
            OR json_extract(usage_json,'$.svgInputTokens') IS NOT NULL
            OR json_extract(usage_json,'$.svgOutputTokens') IS NOT NULL),
         json_extract(usage_json,'$.completeness'),json_extract(usage_json,'$.inputTokens'),
         json_extract(usage_json,'$.cachedTokens'),json_extract(usage_json,'$.outputTokens'),
         json_extract(usage_json,'$.cacheWriteTokens[0]'),json_extract(usage_json,'$.cacheWriteTokens[1]')";
pub(crate) const NO_PRICE_COLUMNS: &str = "NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL";

fn read_attempt<'a>(row: &'a Row<'_>, at: i64, base: usize) -> rusqlite::Result<Attempt<'a>> {
    let model = row.get_ref(base)?.as_str().ok();
    let [input, cached, output] = [
        optional_count(row, base + 4)?,
        optional_count(row, base + 5)?,
        optional_count(row, base + 6)?,
    ];
    let tokens = match (row.get_ref(base + 3)?.as_str().ok(), input, cached, output) {
        (Some("complete"), Some(input), Some(cached), Some(output)) if cached <= input => {
            Some([input, cached, output])
        }
        _ => None,
    };
    let writes = optional_count(row, base + 7)?.zip(optional_count(row, base + 8)?);
    Ok(Attempt {
        at,
        model,
        tier: Tier::reported(row.get_ref(base + 1)?.as_str().ok()),
        media: row.get::<_, Option<bool>>(base + 2)?.unwrap_or(false),
        tokens,
        writes: writes.map(|(short, extended)| [short, extended]),
    })
}

#[derive(Default, Clone, Copy)]
pub(crate) struct Equivalent {
    picos: i128,
    priced: u32,
}

impl Equivalent {
    pub fn read(row: &Row<'_>, at: i64, base: usize, now: i64) -> rusqlite::Result<Self> {
        // Match the cost report's exclusive cutoff without hiding active requests.
        if at >= now {
            return Ok(Self::default());
        }
        let mut totals = Totals::default();
        totals.add(&read_attempt(row, at, base)?);
        Ok(Self {
            picos: totals.api_picos,
            priced: totals.priced,
        })
    }

    pub fn add(&mut self, other: Self) {
        self.picos += other.picos;
        self.priced += other.priced;
    }

    pub fn publish(self, target: &mut Value) {
        target["apiPicos"] = json!((self.priced > 0).then(|| self.picos.to_string()));
        target["apiPriced"] = json!(self.priced);
    }
}

pub(crate) fn exceeds_price_limit(db: &Connection, start: i64, end: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM attempts INDEXED BY attempts_created
        WHERE created_at_epoch>=?1 AND created_at_epoch<?2 LIMIT 1 OFFSET ?3)",
        (start, end, MAX_ATTEMPTS),
        |row| row.get::<_, bool>(0),
    )?)
}

pub(crate) fn key_prices(
    db: &Connection,
    start: i64,
    end: i64,
    mut keys: BTreeMap<String, Equivalent>,
) -> Result<Option<BTreeMap<String, Equivalent>>> {
    // Preserve the activity summary above the repricing limit. Check the
    // covering index before extracting evidence, never return a partial sum.
    if keys.is_empty() {
        return Ok(Some(keys));
    }
    if exceeds_price_limit(db, start, end)? {
        return Ok(None);
    }
    let mut statement = db.prepare(&format!("SELECT key_id,created_at_epoch,{PRICE_COLUMNS}
        FROM attempts INDEXED BY attempts_created WHERE created_at_epoch>=?1 AND created_at_epoch<?2"))?;
    let mut cursor = statement.query([start, end])?;

    while let Some(row) = cursor.next()? {
        let key: &str = row.get_ref(0)?.as_str().map_err(|_| Error::Unavailable)?;
        if key.len() > 256 {
            return Err(Error::Capacity);
        }
        if let Some(price) = keys.get_mut(key) {
            price.add(Equivalent::read(row, row.get(1)?, 2, end)?);
        }
    }
    Ok(Some(keys))
}

fn scan(db: &Connection, query: &Query, now: i64, group_keys: bool, limit: u32) -> Result<Report> {
    let predicate = Predicate::usage(query, false, true, now);
    // Check per-attempt context, version and coverage in one bounded cursor. The
    // reader applies its usual cancel/deadline hook to this scan as well.
    let mut statement = db.prepare(&format!(
        "SELECT created_at_epoch,key_id,{PRICE_COLUMNS}
         FROM attempts WHERE {} AND created_at_epoch<? LIMIT {}",
        predicate.sql(),
        limit + 1
    ))?;
    let end = query.end.min(now).max(query.start);
    let mut values = predicate.values;
    values.push(end.into());
    let mut rows = statement.query(params_from_iter(&values))?;
    let mut totals = Totals::default();
    let mut models = BTreeMap::new();
    let mut keys = BTreeMap::new();
    while let Some(row) = rows.next()? {
        if totals.admitted == limit {
            return Err(Error::Capacity);
        }
        let key: &str = row.get_ref(1)?.as_str().map_err(|_| Error::Unavailable)?;
        let attempt = read_attempt(row, row.get(0)?, 2)?;
        let model = attempt.model;
        if key.len() > 256 || model.is_some_and(|name| name.len() > 128) {
            return Err(Error::Capacity);
        }
        totals.add(&attempt);
        add_group(&mut models, model, &attempt)?;
        if group_keys {
            add_group(&mut keys, Some(key), &attempt)?;
        }
    }
    // Archived daily totals cannot distinguish thresholds or terminal tiers.
    // Match any overlapping UTC day and use available identity filters. An
    // archive cannot reliably apply the other filters, so report the gap.
    let start_day = query.start.div_euclid(DAY) * DAY;
    let archived: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM usage_daily WHERE day_epoch>=?1 AND day_epoch<?2
         AND (?3 IS NULL OR key_id=?3) AND (?4 IS NULL OR model=?4))",
        (start_day, end, &query.key, &query.model),
        |row| row.get(0),
    )?;
    let untimed = Predicate::usage(query, false, false, now);
    let historical_without_time: bool = db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM attempts WHERE created_at_epoch IS NULL AND {})",
            untimed.sql()
        ),
        params_from_iter(&untimed.values),
        |row| row.get(0),
    )?;
    Ok(Report {
        end,
        totals,
        models,
        keys,
        archived: archived && end > query.start && !query.rejected_only,
        historical_without_time,
    })
}

pub(crate) fn report(db: &Connection, query: &Query, now: i64) -> Result<Value> {
    let Report {
        end,
        totals,
        models,
        keys,
        archived,
        historical_without_time,
    } = scan(db, query, now, true, MAX_ATTEMPTS)?;
    let by_model = models
        .into_iter()
        .map(|(name, totals)| {
            let list_rates = name.as_deref().and_then(|model| price(model, now));
            json!({
                "repricing": totals.repricing.document(list_rates),
                "name": name,
                "totals": totals
            })
        })
        .collect::<Vec<_>>();
    let groups = |map: BTreeMap<Option<String>, Totals>| {
        map.into_iter()
            .map(|(name, totals)| json!({"name": name, "totals": totals}))
            .collect::<Vec<_>>()
    };
    Ok(json!({
        "priceVersion": PRICE_VERSION,
        "startUnixSeconds": query.start,
        "endUnixSeconds": end,
        "archived": archived,
        "historicalWithoutTime": historical_without_time,
        "totals": totals,
        "byModel": by_model,
        "byKey": groups(keys),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complete_request_switches_to_long_context_only_above_the_threshold() {
        let mut attempt = Attempt {
            at: ULTRA_LIST_FROM - 1,
            model: Some("gpt-6.2-sol"),
            tier: Tier::Ultrafast,
            media: false,
            tokens: Some([272_000, 100, 200]),
            writes: Some([50, 25]),
        };
        let mut short = Totals::default();
        short.add(&attempt);
        assert_eq!(short.long_context, 0);
        assert_eq!(short.api_picos, 1_637_730_000_000);

        attempt.tokens = Some([272_001, 100, 200]);
        let mut long = Totals::default();
        long.add(&attempt);
        assert_eq!(long.long_context, 1);
        assert_eq!(long.api_picos, 3_272_472_000_000);
        assert_eq!(long.long_context_premium_picos, 1_634_736_000_000);
        assert_eq!(long.repricing.weights, [6_523_824, 2400, 3000, 3600]);
        assert_eq!(
            long.repricing.long_context_weights,
            [3_261_912, 1200, 1500, 1200]
        );
        assert_eq!(long.cache_read_savings_picos, 1_140_000_000);
        assert_eq!(long.cache_write_premium_picos, 600_000_000);

        attempt.at = ULTRA_LIST_FROM;
        let mut list = Totals::default();
        list.add(&attempt);
        assert_eq!(list.api_picos, long.api_picos * 2);

        attempt.model = Some("gpt-6.1-sol");
        let mut legacy_model = Totals::default();
        legacy_model.add(&attempt);
        assert_eq!(legacy_model.api_picos, list.api_picos);

        attempt.model = Some("gpt-6-luna");
        let mut unsupported = Totals::default();
        unsupported.add(&attempt);
        assert_eq!(unsupported.priced, 0);
        assert_eq!(unsupported.unsupported_tier, 1);
        assert_eq!(unsupported.repricing.requests, 0);

        attempt.model = Some("synthetic-private-model");
        attempt.tier = Tier::Fast;
        let mut custom = Totals::default();
        custom.add(&attempt);
        assert_eq!(custom.priced, 0);
        assert_eq!(custom.missing_price, 1);
        assert_eq!(custom.repricing.requests, 1);
        assert_eq!(custom.repricing.weights, [4_349_216, 1600, 2000, 2400]);
    }
}
