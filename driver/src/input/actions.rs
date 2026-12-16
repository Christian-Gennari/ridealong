use std::thread;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::session::DriverError;

pub const MAX_BATCH_ACTIONS: usize = 64;
pub const MAX_WAIT_MS: u64 = 5000;
pub const WAIT_SLICE_MS: u64 = 20;

#[derive(Debug, Clone, PartialEq)]
pub enum BatchAction {
    Click {
        x: Option<i32>,
        y: Option<i32>,
        ref_id: Option<String>,
        button: String,
        count: u32,
        modifiers: Vec<String>,
    },
    Move {
        x: i32,
        y: i32,
    },
    Drag {
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        button: String,
        steps: u32,
    },
    Scroll {
        x: Option<i32>,
        y: Option<i32>,
        delta_x: f64,
        delta_y: f64,
    },
    TypeText {
        text: String,
        method: String,
    },
    Key {
        key: String,
        modifiers: Vec<String>,
        action: String,
    },
    Wait {
        ms: u64,
    },
}

impl BatchAction {
    pub fn kind(&self) -> &'static str {
        match self {
            BatchAction::Click { .. } => "click",
            BatchAction::Move { .. } => "move",
            BatchAction::Drag { .. } => "drag",
            BatchAction::Scroll { .. } => "scroll",
            BatchAction::TypeText { .. } => "type_text",
            BatchAction::Key { .. } => "key",
            BatchAction::Wait { .. } => "wait",
        }
    }
}

pub trait BatchContext {
    /// Re-check shutdown, panic, human priority and the input lease.
    fn ensure_active(&mut self) -> Result<(), DriverError>;

    /// Execute one non-wait action. Implementations should also call
    /// `ensure_active` between sub-events where practical.
    fn run_action(&mut self, action: &BatchAction) -> Result<Value, DriverError>;

    /// Release all keys and buttons currently held by `session_id`.
    fn release_session_input(&mut self, session_id: &str) -> (Vec<String>, Vec<String>);
}

fn invalid(message: impl Into<String>) -> DriverError {
    DriverError::InvalidArgs(message.into())
}

fn value_as_i64(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().map(|number| number.min(i64::MAX as u64) as i64))
}

fn value_as_f64(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

fn parse_i32_value(value: &Value, context: &str) -> Result<i32, DriverError> {
    let number = if let Some(integer) = value_as_i64(value) {
        integer as f64
    } else if let Some(float) = value_as_f64(value) {
        float
    } else {
        return Err(invalid(format!("{context} must be a finite number")));
    };
    if !number.is_finite() || number < i32::MIN as f64 || number > i32::MAX as f64 {
        return Err(invalid(format!("{context} is out of range")));
    }
    Ok(number.round() as i32)
}

fn parse_u32_value(value: &Value, context: &str) -> Result<u32, DriverError> {
    let Some(integer) = value_as_i64(value) else {
        return Err(invalid(format!("{context} must be an unsigned integer")));
    };
    if !(0..=u32::MAX as i64).contains(&integer) {
        return Err(invalid(format!("{context} is out of range")));
    }
    Ok(integer as u32)
}

fn parse_f64_value(value: &Value, context: &str) -> Result<f64, DriverError> {
    value_as_f64(value).ok_or_else(|| invalid(format!("{context} must be a finite number")))
}

fn opt_string_field(
    object: &Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<Option<String>, DriverError> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(invalid(format!("{context}.{field} must be a string"))),
    }
}

fn opt_string_field_aliases(
    object: &Map<String, Value>,
    fields: &[&str],
    context: &str,
) -> Result<Option<String>, DriverError> {
    for field in fields {
        if let Some(value) = opt_string_field(object, field, context)? {
            return Ok(Some(value));
        }
    }
    Ok(None)
}

fn req_string_field(
    object: &Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<String, DriverError> {
    opt_string_field(object, field, context)?
        .ok_or_else(|| invalid(format!("{context}.{field} is required")))
}

fn req_i32_field(
    object: &Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<i32, DriverError> {
    let Some(value) = object.get(field) else {
        return Err(invalid(format!("{context}.{field} is required")));
    };
    parse_i32_value(value, &format!("{context}.{field}"))
}

fn opt_i32_field(
    object: &Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<Option<i32>, DriverError> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => parse_i32_value(value, &format!("{context}.{field}")).map(Some),
    }
}

fn opt_string_array_field(
    object: &Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<Vec<String>, DriverError> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(values)) => {
            let mut result = Vec::with_capacity(values.len());
            for value in values {
                let Some(text) = value.as_str() else {
                    return Err(invalid(format!(
                        "{context}.{field} must be an array of strings"
                    )));
                };
                if text.trim().is_empty() {
                    return Err(invalid(format!(
                        "{context}.{field} entries must be non-empty strings"
                    )));
                }
                result.push(text.to_string());
            }
            Ok(result)
        }
        Some(_) => Err(invalid(format!(
            "{context}.{field} must be an array of strings"
        ))),
    }
}

fn parse_button(
    object: &Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<String, DriverError> {
    let button = opt_string_field(object, field, context)?
        .unwrap_or_else(|| "left".to_string())
        .to_ascii_lowercase();
    match button.as_str() {
        "left" | "middle" | "right" => Ok(button),
        other => Err(invalid(format!(
            "unknown mouse button '{other}' (expected left, middle or right)"
        ))),
    }
}

fn normalize_action_type(raw: &str) -> Option<&'static str> {
    let normalized = raw.trim().to_ascii_lowercase().replace(['_', '-'], "");
    match normalized.as_str() {
        "click" => Some("click"),
        "move" => Some("move"),
        "drag" => Some("drag"),
        "scroll" | "wheel" => Some("scroll"),
        "typetext" | "type" | "text" => Some("typetext"),
        "key" | "presskey" => Some("key"),
        "wait" | "sleep" | "delay" => Some("wait"),
        _ => None,
    }
}

fn parse_batch_action(item: &Value, index: usize) -> Result<BatchAction, DriverError> {
    let context = format!("actions[{index}]");
    let Some(object) = item.as_object() else {
        return Err(invalid(format!("{context} must be an object")));
    };

    let mut raw_type: Option<&str> = None;
    let mut type_from_action_field = false;
    for field in ["type", "kind", "action"] {
        if let Some(Value::String(value)) = object.get(field) {
            raw_type = Some(value.as_str());
            type_from_action_field = field == "action";
            break;
        }
    }
    let Some(raw_type) = raw_type else {
        return Err(invalid(format!(
            "{context}.type is required and must be a string"
        )));
    };
    let Some(kind) = normalize_action_type(raw_type) else {
        return Err(invalid(format!(
            "{context}.type has unknown action '{raw_type}'"
        )));
    };

    match kind {
        "click" => {
            let ref_id = opt_string_field_aliases(object, &["ref", "refId"], &context)?
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let (x, y) = if ref_id.is_some() {
                (None, None)
            } else {
                (
                    Some(req_i32_field(object, "x", &context)?),
                    Some(req_i32_field(object, "y", &context)?),
                )
            };
            let button = parse_button(object, "button", &context)?;
            let count = match object.get("count").or_else(|| object.get("clickCount")) {
                None | Some(Value::Null) => 1,
                Some(value) => {
                    let count = parse_u32_value(value, &format!("{context}.count"))?;
                    if !(1..=3).contains(&count) {
                        return Err(invalid(format!(
                            "{context}.count must be 1, 2 or 3"
                        )));
                    }
                    count
                }
            };
            let modifiers = opt_string_array_field(object, "modifiers", &context)?;
            Ok(BatchAction::Click {
                x,
                y,
                ref_id,
                button,
                count,
                modifiers,
            })
        }
        "move" => Ok(BatchAction::Move {
            x: req_i32_field(object, "x", &context)?,
            y: req_i32_field(object, "y", &context)?,
        }),
        "drag" => {
            let (from_x, from_y) = match object.get("from") {
                Some(Value::Object(point)) => (
                    req_i32_field(point, "x", &format!("{context}.from"))?,
                    req_i32_field(point, "y", &format!("{context}.from"))?,
                ),
                Some(_) => {
                    return Err(invalid(format!(
                        "{context}.from must be an object with x and y"
                    )))
                }
                None => (
                    req_i32_field(object, "fromX", &context)?,
                    req_i32_field(object, "fromY", &context)?,
                ),
            };
            let (to_x, to_y) = match object.get("to") {
                Some(Value::Object(point)) => (
                    req_i32_field(point, "x", &format!("{context}.to"))?,
                    req_i32_field(point, "y", &format!("{context}.to"))?,
                ),
                Some(_) => {
                    return Err(invalid(format!(
                        "{context}.to must be an object with x and y"
                    )))
                }
                None => (
                    req_i32_field(object, "toX", &context)?,
                    req_i32_field(object, "toY", &context)?,
                ),
            };
            let button = parse_button(object, "button", &context)?;
            let steps = match object.get("steps") {
                None | Some(Value::Null) => 10,
                Some(value) => {
                    parse_u32_value(value, &format!("{context}.steps"))?.clamp(1, 100)
                }
            };
            Ok(BatchAction::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                button,
                steps,
            })
        }
        "scroll" => {
            let x = opt_i32_field(object, "x", &context)?;
            let y = opt_i32_field(object, "y", &context)?;
            if x.is_some() != y.is_some() {
                return Err(invalid(format!(
                    "{context}.x and {context}.y must be provided together"
                )));
            }
            let delta_y_value = object
                .get("deltaY")
                .or_else(|| object.get("dy"))
                .ok_or_else(|| invalid(format!("{context}.deltaY is required")))?;
            let delta_y = parse_f64_value(delta_y_value, &format!("{context}.deltaY"))?;
            let delta_x = match object.get("deltaX").or_else(|| object.get("dx")) {
                None | Some(Value::Null) => 0.0,
                Some(value) => parse_f64_value(value, &format!("{context}.deltaX"))?,
            };
            Ok(BatchAction::Scroll {
                x,
                y,
                delta_x,
                delta_y,
            })
        }
        "typetext" => {
            let text = req_string_field(object, "text", &context)?;
            let method = opt_string_field(object, "method", &context)?
                .unwrap_or_else(|| "auto".to_string())
                .to_ascii_lowercase();
            if method != "auto" && method != "keyboard" && method != "clipboard" {
                return Err(invalid(format!(
                    "{context}.method must be auto, keyboard or clipboard"
                )));
            }
            Ok(BatchAction::TypeText { text, method })
        }
        "key" => {
            let mut key = req_string_field(object, "key", &context)?;
            if key.trim().is_empty() {
                return Err(invalid(format!("{context}.key must not be empty")));
            }
            key = key.trim().to_string();
            let mut modifiers = opt_string_array_field(object, "modifiers", &context)?;
            if key.chars().count() > 1 && key.contains('+') {
                let parts: Vec<String> = key.split('+').map(|part| part.trim().to_string()).collect();
                if parts.len() < 2 || parts.iter().any(|part| part.is_empty()) {
                    return Err(invalid(format!("{context}.key has an invalid key combination")));
                }
                for modifier in &parts[..parts.len() - 1] {
                    modifiers.push(modifier.clone());
                }
                key = parts[parts.len() - 1].clone();
            }
            let action = if type_from_action_field {
                "tap".to_string()
            } else {
                opt_string_field(object, "action", &context)?
                    .unwrap_or_else(|| "tap".to_string())
                    .to_ascii_lowercase()
            };
            if action != "tap" && action != "down" && action != "up" {
                return Err(invalid(format!(
                    "{context}.action must be tap, down or up"
                )));
            }
            Ok(BatchAction::Key {
                key,
                modifiers,
                action,
            })
        }
        "wait" => {
            let duration = object
                .get("ms")
                .or_else(|| object.get("durationMs"))
                .or_else(|| object.get("waitMs"))
                .or_else(|| object.get("delayMs"))
                .or_else(|| object.get("duration"))
                .ok_or_else(|| invalid(format!("{context}.ms is required")))?;
            let number = parse_f64_value(duration, &format!("{context}.ms"))?;
            let ms = number.round().clamp(0.0, MAX_WAIT_MS as f64) as u64;
            Ok(BatchAction::Wait { ms })
        }
        _ => unreachable!(),
    }
}

/// Parse and validate a full batch of actions before anything is injected.
pub fn parse_batch_actions(value: &Value) -> Result<Vec<BatchAction>, DriverError> {
    let Some(items) = value.as_array() else {
        return Err(invalid("parameter 'actions' must be an array"));
    };
    if items.is_empty() {
        return Err(invalid("parameter 'actions' must not be empty"));
    }
    if items.len() > MAX_BATCH_ACTIONS {
        return Err(invalid(format!(
            "parameter 'actions' must contain at most {MAX_BATCH_ACTIONS} actions (got {})",
            items.len()
        )));
    }
    let mut actions = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        actions.push(parse_batch_action(item, index)?);
    }
    Ok(actions)
}

fn abort_result(
    session_id: &str,
    total: usize,
    completed: usize,
    aborted_at: usize,
    error: DriverError,
    results: Vec<Value>,
    ctx: &mut impl BatchContext,
) -> Value {
    let (released_keys, released_buttons) = ctx.release_session_input(session_id);
    json!({
        "ok": false,
        "completed": completed,
        "total": total,
        "abortedAt": aborted_at,
        "error": {
            "code": error.machine_code(),
            "message": error.message(),
            "rpcCode": error.rpc_code(),
        },
        "results": results,
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons,
    })
}

fn successful_action_entry(action: &BatchAction, outcome: Value) -> Value {
    let mut entry = match outcome {
        Value::Object(map) => Value::Object(map),
        other => json!({"result": other}),
    };
    if let Value::Object(map) = &mut entry {
        map.insert(
            "action".to_string(),
            Value::String(action.kind().to_string()),
        );
        map.entry("ok".to_string()).or_insert(Value::Bool(true));
    }
    entry
}

/// Execute a parsed batch in order, checking the lease/panic/human state
/// before every step and during wait steps in small slices.
pub fn execute_batch<C: BatchContext>(
    session_id: &str,
    actions: &[BatchAction],
    ctx: &mut C,
) -> Value {
    let total = actions.len();
    let mut results = Vec::with_capacity(total);
    let mut completed = 0usize;

    for (index, action) in actions.iter().enumerate() {
        if let Err(error) = ctx.ensure_active() {
            return abort_result(session_id, total, completed, index, error, results, ctx);
        }

        if let BatchAction::Wait { ms } = action {
            let mut remaining = *ms;
            let mut aborted = None;
            while remaining > 0 {
                if let Err(error) = ctx.ensure_active() {
                    aborted = Some(error);
                    break;
                }
                let slice = remaining.min(WAIT_SLICE_MS);
                thread::sleep(Duration::from_millis(slice));
                remaining -= slice;
            }
            if aborted.is_none() {
                if let Err(error) = ctx.ensure_active() {
                    aborted = Some(error);
                }
            }
            if let Some(error) = aborted {
                return abort_result(session_id, total, completed, index, error, results, ctx);
            }
            results.push(json!({
                "action": "wait",
                "ok": true,
                "waitedMs": ms,
            }));
            completed += 1;
            continue;
        }

        match ctx.run_action(action) {
            Ok(outcome) => {
                results.push(successful_action_entry(action, outcome));
                completed += 1;
            }
            Err(error) => {
                return abort_result(session_id, total, completed, index, error, results, ctx);
            }
        }
    }

    json!({
        "ok": true,
        "completed": completed,
        "total": total,
        "abortedAt": Value::Null,
        "error": Value::Null,
        "results": results,
        "releasedKeys": [],
        "releasedButtons": [],
    })
}
