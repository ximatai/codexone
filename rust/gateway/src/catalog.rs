use bytes::Bytes;
use codexone_config::{Model, REASONING_EFFORTS, ResponsesConfiguration, UpstreamTransport};
use codexone_execution::AuthenticatedKey;
use codexone_responses::ProtocolError;
use http::{HeaderValue, Uri};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, sync::Mutex};

// Store only validators, never instructions, credentials or catalog bodies.
// Revisions are local to this DataPlane. A provenance age transition also
// changes the serialized catalog even when no administrator writes to it.
#[derive(Default)]
pub(crate) struct Validators(Mutex<VecDeque<(View, Option<HeaderValue>)>>);

#[derive(PartialEq)]
struct View {
    directory: Option<i64>,
    key: Option<(String, i64)>,
    stale_count: usize,
}

impl Validators {
    pub fn hint(
        &self,
        config: &ResponsesConfiguration,
        snapshot: Option<&crate::model_directory::Snapshot>,
        key: Option<&AuthenticatedKey>,
    ) -> Option<HeaderValue> {
        let active = snapshot.map_or(config.models.as_slice(), |s| &s.active);
        let now = crate::unix_time();
        let view = View {
            directory: snapshot.map(|s| s.revision),
            key: key.map(|k| (k.id().to_owned(), k.revision())),
            stale_count: active
                .iter()
                .filter_map(|m| m.profile_provenance.as_ref())
                .filter(|p| p.captured_at_unix_seconds < now - 2_592_000)
                .count(),
        };
        if let Some((_, tag)) = self.0.lock().unwrap().iter().find(|(v, _)| *v == view) {
            return tag.clone();
        }
        let mut doc = document(config, active, &Uri::from_static("/models"), key).ok()?;
        let tag = doc["models"]
            .is_array()
            .then(|| validator(&encode(&mut doc)));
        let mut entries = self.0.lock().unwrap();
        if entries.len() >= 32 {
            entries.pop_front();
        }
        entries.push_back((view, tag.clone()));
        tag
    }
}

pub fn validator(body: &[u8]) -> HeaderValue {
    format!("\"{:x}\"", Sha256::digest(body))
        .parse()
        .expect("ASCII catalog digest")
}

pub fn document(
    config: &ResponsesConfiguration,
    active: &[Model],
    uri: &Uri,
    key: Option<&AuthenticatedKey>,
) -> Result<Value, ProtocolError> {
    let models = visible_models(active, key);
    let vision_allowed = key.is_none_or(AuthenticatedKey::allows_vision);
    let images_allowed = config.image_generation.as_ref().is_some_and(|images| {
        images
            .models
            .iter()
            .any(|model| key.is_none_or(|key| key.allows_image_model(&model.id)))
    });
    let mut data: Vec<_> = models.clone()
        .map(|model| {
            json!({
                "id": model.id, "object": "model", "owned_by": "configured-provider",
                "vision_input": vision_allowed && model.vision_input == Some(true),
                "image_generation": (key.is_none() || images_allowed) && model.image_generation == Some(true),
            })
        })
        .collect();
    if let Some(images) = &config.image_generation {
        data.extend(
            images
                .models
                .iter()
                .filter(|image| key.is_none_or(|key| key.allows_image_model(&image.id)))
                .map(|image| {
                    json!({
                        "id": image.id, "object": "model", "owned_by": "configured-provider",
                        "image_generation": true,
                    })
                }),
        );
    }
    let mut result = json!({"object": "list", "data": data});
    let profiles: Option<Vec<_>> = models
        .enumerate()
        .map(|(index, model)| {
            profile(
                index,
                model,
                vision_allowed,
                config.upstream_transport,
                key.and_then(|key| key.reasoning_efforts(&model.id)),
            )
        })
        .collect();
    if let Some(profiles) = profiles {
        result["models"] = Value::Array(profiles);
    } else if requires_profile(uri) {
        return Err(ProtocolError::new(503, "model_catalog_unavailable"));
    }
    result["codexone_execution_budget"] = config.budget_summary();
    Ok(result)
}

pub fn encode(document: &mut Value) -> Bytes {
    let body = document.to_string();
    // Optional refresh hints must not push a discoverable catalog over the
    // CLI limit. Keep every model and its full instructions.
    if body.len() > AUTOMATIC_LIMIT_BYTES
        && let Some(rows) = document["models"].as_array_mut()
    {
        drop(body);
        for row in rows {
            if let Some(fields) = row.as_object_mut() {
                fields.shift_remove("model_etag");
            }
        }
        return Bytes::from(document.to_string());
    }
    Bytes::from(body)
}

fn visible_models<'a>(
    active: &'a [Model],
    key: Option<&'a AuthenticatedKey>,
) -> impl Iterator<Item = &'a Model> + Clone {
    active.iter().filter(move |model| {
        key.is_none_or(|key| {
            key.allows_model(&model.id)
                && key.reasoning_efforts(&model.id).is_none_or(|allowed| {
                    model
                        .effective_reasoning_efforts()
                        .into_iter()
                        .any(|effort| allowed.iter().any(|entry| entry == effort))
                })
        })
    })
}

fn requires_profile(uri: &Uri) -> bool {
    uri.query().is_some_and(|query| {
        query.split('&').any(|item| {
            let name = item.split_once('=').map_or(item, |(name, _)| name);
            percent_encoding::percent_decode_str(name)
                .decode_utf8()
                .is_ok_and(|name| name == "client_version")
        })
    })
}

fn profile(
    index: usize,
    model: &Model,
    vision_allowed: bool,
    transport: UpstreamTransport,
    key_range: Option<&[String]>,
) -> Option<Value> {
    let vision = vision_allowed && model.vision_input == Some(true);
    let mut entry = if let Some(profile) = &model.upstream {
        let mut entry = profile.clone();
        // Missing modalities default to text AND image in the CLI. Never
        // advertise a capability that admission would reject.
        let mut modalities = Vec::new();
        if let Some(items) = entry["input_modalities"].as_array() {
            for item in items.iter().filter_map(Value::as_str) {
                let kind = item
                    .trim()
                    .split('/')
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if (matches!(kind.as_str(), "text" | "audio") || (vision && kind == "image"))
                    && !modalities.contains(&kind)
                {
                    modalities.push(kind);
                }
            }
        } else {
            modalities.push("text".to_string());
            if vision {
                modalities.push("image".to_string());
            }
        }
        entry["input_modalities"] = json!(modalities);
        if transport != UpstreamTransport::WebSocket {
            entry["prefer_websockets"] = json!(false);
        }
        entry
    } else {
        let metadata = model.catalog.as_ref()?;
        let instructions = metadata.base_instructions.as_deref()?;
        let context = metadata.context_window.unwrap_or(32_768);
        let levels: Vec<_> = metadata
            .reasoning_efforts
            .iter()
            .flatten()
            .map(|effort| json!({"effort": effort, "description": effort}))
            .collect();
        let mut entry = json!({
            "display_name": metadata.display_name.as_deref().unwrap_or(&model.id),
            "description": metadata.description.as_deref().unwrap_or("Configured text model"),
            "base_instructions": instructions,
            "supported_reasoning_levels": levels,
            "shell_type": "unified_exec",
            "visibility": "list",
            "supported_in_api": true,
            "support_verbosity": false,
            "supports_reasoning_summary_parameter": true,
            "truncation_policy": {"mode": "tokens", "limit": 10_000},
            "context_window": context,
            "max_context_window": metadata.max_context_window.unwrap_or(context),
            "auto_compact_token_limit": context * 3 / 4,
            "experimental_supported_tools": [],
            "input_modalities": if vision { json!(["text", "image"]) } else { json!(["text"]) },
            "supports_search_tool": false,
            "include_apps_usage_instructions": false,
            "include_skills_usage_instructions": false,
            "include_plugin_usage_instructions": false,
        });
        if let Some(effort) = &metadata.default_reasoning_effort {
            entry["default_reasoning_level"] = json!(effort);
        }
        entry
    };
    if let Some(effort) = model
        .reasoning_settings
        .as_ref()
        .and_then(|settings| settings.preferred.as_ref())
    {
        entry["default_reasoning_level"] = json!(effort);
    }
    if key_range.is_some()
        || model
            .reasoning_settings
            .as_ref()
            .is_some_and(|settings| settings.allowed.is_some())
    {
        let mut allowed = model.effective_reasoning_efforts();
        if let Some(range) = key_range {
            allowed.retain(|effort| range.iter().any(|entry| entry == *effort));
        }
        if let Some(levels) = entry
            .get_mut("supported_reasoning_levels")
            .and_then(Value::as_array_mut)
        {
            levels.retain(|level| {
                level["effort"]
                    .as_str()
                    .is_some_and(|effort| allowed.contains(&effort))
            });
        }
        if !entry["default_reasoning_level"]
            .as_str()
            .is_some_and(|effort| allowed.contains(&effort))
        {
            if let Some(effort) = allowed.first() {
                entry["default_reasoning_level"] = json!(effort);
            } else if let Some(object) = entry.as_object_mut() {
                object.shift_remove("default_reasoning_level");
            }
        }
    }
    entry["slug"] = json!(model.id);
    entry["priority"] = json!(index);
    if let Some(provenance) = &model.profile_provenance {
        entry["codexone_profile"] = json!({
            "source": provenance.source, "revision": provenance.revision,
            "sha256": format!("{:02x}", sha2::digest::Output::<sha2::Sha256>::from(provenance.sha256)),
            "captured_at": provenance.captured_at_unix_seconds,
            "client_versions": provenance.client_versions,
            "overridden": provenance.overridden,
            "stale": provenance.captured_at_unix_seconds < crate::unix_time() - 2_592_000,
        });
    }
    // An upstream tag cannot describe a locally filtered model.
    entry.as_object_mut()?.shift_remove("model_etag");
    entry["model_etag"] = json!(format!("{:x}", Sha256::digest(entry.to_string())));
    Some(entry)
}

pub(crate) fn compatibility(
    config: &ResponsesConfiguration,
    active: &[Model],
    key: &AuthenticatedKey,
) -> Result<Value, ProtocolError> {
    // The plain request yields the exact same body for complete catalogs and
    // lets us identify incomplete profiles without treating the 503 as a body.
    let mut document = document(config, active, &Uri::from_static("/models"), Some(key))?;
    let size = document["models"]
        .is_array()
        .then(|| encode(&mut document).len());
    let profiles = document["models"].as_array();
    let visible = visible_models(active, Some(key));
    let models: Vec<_> = visible
        .enumerate()
        .map(|(index, model)| {
            let entry = profiles.and_then(|profiles| profiles.get(index));
            let complete = model.upstream.is_some()
                || model
                    .catalog
                    .as_ref()
                    .is_some_and(|catalog| catalog.base_instructions.is_some());
            let source = match (model.profile_provenance.as_ref(), model.upstream.is_some(), complete) {
                (Some(info), _, _) if info.overridden => "inline_override",
                (Some(_), _, _) => "snapshot",
                (None, true, _) => "discovery",
                (None, false, true) => "inline",
                _ => "missing",
            };
            let raw_default = entry.and_then(|entry| entry.get("default_reasoning_level"));
            let default = raw_default
                .and_then(Value::as_str)
                .filter(|effort| REASONING_EFFORTS.contains(effort));
            let efforts: Vec<_> = model
                .effective_reasoning_efforts()
                .into_iter()
                .filter(|effort| {
                    key.reasoning_efforts(&model.id)
                        .is_none_or(|range| range.iter().any(|allowed| allowed == *effort))
                })
                .collect();
            let upstream = model.upstream.as_ref();
            json!({
                "id": model.id,
                "profileSource": source,
                "snapshot": model.profile_provenance.as_ref().map(|info| json!({
                    "source": info.source,
                    "revision": info.revision,
                    "capturedAt": info.captured_at_unix_seconds,
                    "stale": info.captured_at_unix_seconds < crate::unix_time() - 2_592_000,
                    "clientVersions": info.client_versions,
                })),
                "reasoningEfforts": efforts,
                "defaultEffort": default,
                "defaultValid": raw_default.filter(|value| !value.is_null()).map(|_| default.is_some_and(|effort| efforts.contains(&effort))),
                "effortUpdates": upstream.and_then(|raw| raw["supports_reasoning_effort_updates"].as_bool()),
                "fastAdvertised": upstream.and_then(fast_advertised),
                "supportedInApi": entry.and_then(|raw| raw["supported_in_api"].as_bool()),
                "pickerVisible": entry.and_then(|raw| match raw["visibility"].as_str()? {
                    "list" => Some(true),
                    "hide" | "none" => Some(false),
                    _ => None,
                }),
            })
        })
        .collect();
    Ok(json!({
        "catalogBytes": size,
        "automaticLimitBytes": AUTOMATIC_LIMIT_BYTES,
        "sizeStatus": size.map_or("unavailable", size_status),
        "fastRequested": key.fast_mode(),
        "keyRevision": key.revision(),
        "models": models,
    }))
}

const AUTOMATIC_LIMIT_BYTES: usize = 1024 * 1024;

fn size_status(bytes: usize) -> &'static str {
    if bytes > AUTOMATIC_LIMIT_BYTES {
        "over_limit"
    } else if bytes >= AUTOMATIC_LIMIT_BYTES * 9 / 10 {
        "near_limit"
    } else {
        "within_limit"
    }
}

fn fast_advertised(entry: &Value) -> Option<bool> {
    let tiers = entry["service_tiers"].as_array();
    let legacy = entry["additional_speed_tiers"].as_array();
    if tiers.is_none() && legacy.is_none() {
        return None;
    }
    Some(
        tiers.is_some_and(|tiers| tiers.iter().any(|tier| tier["id"] == "priority"))
            || legacy.is_some_and(|tiers| tiers.iter().any(|tier| tier == "fast")),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_tag_tracks_visible_modalities_without_changing_the_source() {
        let mut model: Model = serde_json::from_value(json!({
            "id": "synthetic", "inputMicrosPerMillion": 0, "outputMicrosPerMillion": 0,
            "visionInput": true, "upstream": {"model_etag":"provider","base_instructions":"Synthetic"}
        })).unwrap();
        let row = |model: &Model, vision| {
            profile(0, model, vision, UpstreamTransport::Http, None).unwrap()
        };
        let text = row(&model, false);
        let image = row(&model, true);
        assert_eq!(text["input_modalities"], json!(["text"]));
        assert_eq!(image["input_modalities"], json!(["text", "image"]));
        assert_ne!(text["model_etag"], image["model_etag"]);
        let raw = model.upstream.as_mut().unwrap();
        assert_eq!(raw["model_etag"], "provider");
        raw["model_etag"] = json!("another-provider");
        raw["input_modalities"] = json!(["text/plain", "image/png", "image", "video/mp4"]);
        assert_eq!(row(&model, false), text);
        assert_eq!(row(&model, true), image);
        model.vision_input = Some(false);
        assert_eq!(row(&model, true), text);
    }

    #[test]
    fn automatic_limit_counts_actual_json_bytes_and_warns_in_advance() {
        let mut document = json!({"models":[{"base_instructions":"汉\n"}]});
        let fixed = encode(&mut document).len();
        document["models"][0]["base_instructions"] =
            json!(format!("汉\n{}", "a".repeat(AUTOMATIC_LIMIT_BYTES - fixed)));
        document["models"][0]["model_etag"] = json!("optional");
        assert_eq!(encode(&mut document).len(), AUTOMATIC_LIMIT_BYTES);
        assert!(document["models"][0].get("model_etag").is_none());
        assert_eq!(size_status(encode(&mut document).len()), "near_limit");
        assert_eq!(size_status(encode(&mut document).len() + 1), "over_limit");
        assert_eq!(
            size_status(AUTOMATIC_LIMIT_BYTES * 9 / 10 - 1),
            "within_limit"
        );
    }
}
