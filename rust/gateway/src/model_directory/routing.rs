use super::{Directory, Error, Result, Snapshot, fields_only, valid_id};
use codexone_execution::{
    ExecutionError, PoolRouting, QuotaOrder, Requirements, Route, RoutePreview,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

#[derive(Clone, Copy, Default, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Strategy {
    #[default]
    Inherit,
    Balanced,
    SoonestReset,
    QuotaProgress,
    Priority,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Routing {
    pub strategy: Strategy,
    pub priority: Vec<String>,
}

impl Routing {
    pub fn effective(&self, inherited: Strategy) -> Strategy {
        match self.strategy {
            Strategy::Inherit => inherited,
            strategy => strategy,
        }
    }
    pub fn valid(&self) -> bool {
        let mut seen = HashSet::new();
        self.priority.len() <= 64
            && (self.strategy == Strategy::Priority) != self.priority.is_empty()
            && self
                .priority
                .iter()
                .all(|id| id.len() <= 64 && valid_id(id) && seen.insert(id))
    }
    pub fn parse(body: &Map<String, Value>) -> Result<Self> {
        let mut value = body.clone();
        value.remove("revision");
        let policy: Self =
            serde_json::from_value(Value::Object(value)).map_err(|_| Error::InvalidCommand)?;
        policy
            .valid()
            .then_some(policy)
            .ok_or(Error::InvalidCommand)
    }
}

impl Directory {
    pub fn routing(&self, snapshot: &Snapshot) -> PoolRouting {
        let strategy = snapshot.routing.effective(self.inherited);
        PoolRouting {
            reset_plans: (strategy == Strategy::QuotaProgress).then(|| self.runtime.reset_plans()),
            quota_order: match strategy {
                Strategy::SoonestReset => Some(QuotaOrder::SoonestReset),
                Strategy::QuotaProgress => Some(QuotaOrder::Progress),
                _ => None,
            },
            priority: snapshot.routing.priority.clone(),
            listings: self.state.lock().unwrap().listings.clone(),
            catalog_revision: Some(snapshot.revision),
            ..Default::default()
        }
    }

    pub(super) async fn preview(&self, body: &Map<String, Value>) -> Result<Value> {
        let snapshot = self.snapshot();
        if !fields_only(body, &["revision", "key", "model", "kind", "effort"]) {
            return Err(Error::InvalidCommand);
        }
        if body
            .get("revision")
            .and_then(Value::as_i64)
            .ok_or(Error::InvalidCommand)?
            != snapshot.revision
        {
            return Err(Error::Conflict);
        }
        let required = |name: &str| {
            body.get(name)
                .and_then(Value::as_str)
                .filter(|v| valid_id(v))
                .ok_or(Error::InvalidCommand)
        };
        let key_id = required("key")?.to_owned();
        let model = required("model")?.to_owned();
        let requirements = match required("kind")? {
            "images" if self.image_models().contains(&model) && !body.contains_key("effort") => {
                Requirements {
                    route: Route::Images,
                    image_model: Some(model.clone()),
                    vision_input: false,
                }
            }
            "text" | "vision" => {
                let spec = snapshot
                    .active
                    .iter()
                    .find(|v| v.id == model)
                    .ok_or(Error::InvalidCommand)?;
                let vision = body["kind"] == "vision";
                if vision && spec.vision_input != Some(true) {
                    return Ok(denied("vision_unavailable"));
                }
                if body.contains_key("effort") {
                    let effort = required("effort")?;
                    if !spec.effective_reasoning_efforts().contains(&effort) {
                        return Ok(denied("effort_unavailable"));
                    }
                } else if spec
                    .reasoning_settings
                    .as_ref()
                    .is_some_and(|s| s.allowed.is_some())
                {
                    return Ok(denied("effort_required"));
                }
                Requirements {
                    vision_input: vision,
                    ..Default::default()
                }
            }
            _ => return Err(Error::InvalidCommand),
        };
        let input = RoutePreview {
            key_id,
            model,
            requirements,
            routing: self.routing(&snapshot),
            effort: body
                .get("effort")
                .and_then(Value::as_str)
                .map(str::to_owned),
        };
        let result = self.writer.0.route_preview(input).await;
        let report = match result {
            Ok(report) => report,
            Err(ExecutionError::Conflict) => return Err(Error::Conflict),
            Err(ExecutionError::Unauthorized) => return Ok(denied("key_denied")),
            Err(ExecutionError::KeyExpired) => return Ok(denied("key_expired")),
            Err(ExecutionError::KeyLimit) => return Ok(denied("key_limit")),
            Err(ExecutionError::MaintenanceRequired) => return Ok(denied("maintenance")),
            Err(ExecutionError::StoragePressure) => return Ok(denied("storage_pressure")),
            Err(ExecutionError::Capacity) => return Err(Error::Capacity),
            Err(_) => return Err(Error::Unavailable),
        };
        let rows: Vec<_> = report
            .candidates
            .iter()
            .map(|row| {
                json!({
                    "id": row.id, "reason":row.reason, "active":row.active, "until":row.until
                })
            })
            .collect();
        let mut response =
            json!({"selected":report.selected,"reason":report.reason,"candidates":rows});
        if let Some(rank) = report.progress {
            if let Some(seconds) = rank.auto_reset_in {
                response["autoResetInSeconds"] = json!(seconds);
            }
            let windows = rank.windows.into_iter().flatten().map(|window| {
                json!({
                    "durationSeconds":window.duration_seconds,
                    "deviation":f64::from(window.tenths)/10.0
                })
            });
            response["quotaProgress"] = Value::Array(windows.collect());
        }
        Ok(response)
    }
}

fn denied(reason: &str) -> Value {
    json!({"selected":null,"reason":reason,"candidates":[]})
}
