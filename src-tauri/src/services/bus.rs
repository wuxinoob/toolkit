//! Cross-window events. Tauri checks event names before evaluating a script
//! in a WebView. Only regex, catch-all and legacy listeners need the full bus.

use serde_json::{json, Value};
use std::fmt::Write;
use tauri::Emitter;

use super::{Service, ServiceError};
use crate::protocol::codec::json_envelope;
use crate::protocol::codes::code;
use crate::protocol::envelope::{Envelope, BROADCAST_EVENT};

/// Mirror eventBus.js. Even a dot is illegal in a Tauri event name.
fn topic_event(topic: &str) -> String {
    let mut name = format!("{BROADCAST_EVENT}/");
    name.reserve(topic.len() * 2);
    for byte in topic.bytes() {
        write!(name, "{byte:02x}").unwrap();
    }
    name
}

/// Move the RPC payload into the event, including any large nested values.
pub fn publication(plugin_id: &str, mut params: Value) -> Result<Envelope, ServiceError> {
    let payload = params.get_mut("payload").map(Value::take).unwrap_or_default();
    let topic = params
        .get("topic")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ServiceError::bad_params("expected non-empty string param `topic`"))?;
    let mut env = Envelope::evt(topic, payload);
    env.svc = Some(plugin_id.to_string());
    Ok(env)
}

/// Both bus publications and hotkeys use these routes. emit_str takes an owned
/// JSON string, so serialize once and release the payload before the wire copy.
pub fn emit_with(
    env: Envelope,
    mut emit: impl FnMut(&str, String) -> tauri::Result<()>,
) -> Result<(), ServiceError> {
    let topic = env.topic.as_deref().ok_or_else(|| ServiceError::bad_params("missing topic"))?;
    let event = topic_event(topic);
    let wire = json_envelope::encode(&env)?;
    drop(env);
    let exact = emit(&event, wire.clone());
    let legacy = emit(BROADCAST_EVENT, wire);
    exact.and(legacy).map_err(|e| ServiceError::internal(format!("broadcast: {e}")))
}

pub struct BusService;

impl Service for BusService {
    fn name(&self) -> &'static str {
        "bus"
    }
    fn actions(&self) -> &'static [&'static str] {
        &["publish"]
    }

    fn dispatch(
        &self,
        app: &tauri::AppHandle,
        plugin_id: &str,
        action: &str,
        params: Value,
    ) -> Result<Value, ServiceError> {
        match action {
            "publish" => {
                let env = publication(plugin_id, params)?;
                let ack = json!({ "topic": env.topic, "delivered": true });
                emit_with(env, |event, wire| app.emit_str(event, wire))?;
                Ok(ack)
            }
            _ => Err(ServiceError::new(code::UNKNOWN_ACTION, format!("unknown action `bus/{action}`"))),
        }
    }
}
