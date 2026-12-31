use super::{Chunk, Result, Value};
use arrow_array::{
    ArrayRef, RecordBatch,
    builder::{Int32Builder, Int64Builder, MapBuilder, StringBuilder},
};
use std::{collections::HashMap, sync::Arc};

/// Produce the flat DuckDB projection. Pass HEADER as the initial position.
pub fn next_batch(chunk: &Chunk, pos: &mut usize, chunk_id: i32) -> Result<Option<RecordBatch>> {
    let mut ids = Int32Builder::new();
    let mut types = StringBuilder::new();
    let mut starts = Int64Builder::new();
    let mut durations = Int64Builder::new();
    let mut threads = StringBuilder::new();
    let mut sizes = Int32Builder::new();
    let mut fields = MapBuilder::new(None, StringBuilder::new(), StringBuilder::new());
    let mut classes = StringBuilder::new();
    let mut methods = StringBuilder::new();
    let mut stacks = StringBuilder::new();
    let mut thread_ids = HashMap::new();
    let mut bytes = 0;
    for _ in 0..16384 {
        let Some(event) = chunk.next_event(pos)? else {
            break;
        };
        let row = event.decoded()?;
        // Thread names may repeat. Keep a JVM/OS identifier across chunks.
        // The dot cannot collide with a Java field.
        if row.thread.is_some() {
            let ty = &chunk.schema[&event.type_id];
            if let Some(f) = ty
                .fields
                .iter()
                .find(|f| f.pooled && matches!(f.name.as_str(), "eventThread" | "sampledThread"))
                && let Some(id) = row.fields.get(&f.name).and_then(Value::as_u64)
            {
                let key = (f.type_id, id);
                if let std::collections::hash_map::Entry::Vacant(entry) = thread_ids.entry(key) {
                    let thread = chunk.lookup(f.type_id, id)?;
                    let tid = thread["javaThreadId"]
                        .as_i64()
                        .filter(|n| *n > 0)
                        .map(|n| format!("java:{n}"))
                        .or_else(|| {
                            thread["osThreadId"]
                                .as_i64()
                                .filter(|n| *n > 0)
                                .map(|n| format!("os:{n}"))
                        });
                    entry.insert(tid);
                }
                if let Some(tid) = &thread_ids[&key] {
                    fields.keys().append_value("jfr.threadId");
                    fields.values().append_value(tid);
                    bytes += 20 + tid.len();
                }
            }
        }
        ids.append_value(chunk_id);
        types.append_value(event.name);
        starts.append_option(row.start);
        durations.append_option(row.duration);
        sizes.append_value(i32::try_from(event.size)?);
        bytes += 64 + event.name.len();
        for (builder, text) in [
            (&mut threads, row.thread),
            (&mut classes, row.class),
            (&mut methods, row.method),
            (&mut stacks, row.stack),
        ] {
            bytes += text.as_ref().map_or(0, String::len);
            builder.append_option(text);
        }
        for (key, value) in row.fields {
            let text = match value {
                Value::Null => None,
                Value::String(s) => Some(s),
                v => Some(v.to_string()),
            };
            bytes += key.len() + 8 + text.as_ref().map_or(0, String::len);
            fields.keys().append_value(key);
            fields.values().append_option(text);
        }
        fields.append(true)?;
        if bytes >= 4 * 1024 * 1024 {
            break;
        }
    }
    if bytes == 0 {
        return Ok(None);
    }
    Ok(Some(RecordBatch::try_from_iter_with_nullable([
        ("chunk_id", Arc::new(ids.finish()) as ArrayRef, false),
        ("event_type", Arc::new(types.finish()), false),
        ("start_ns", Arc::new(starts.finish()), true),
        ("duration_ns", Arc::new(durations.finish()), true),
        ("thread_name", Arc::new(threads.finish()), true),
        ("size_bytes", Arc::new(sizes.finish()), false),
        ("fields", Arc::new(fields.finish()), false),
        ("class_name", Arc::new(classes.finish()), true),
        ("method_name", Arc::new(methods.finish()), true),
        ("stack_trace", Arc::new(stacks.finish()), true),
    ])?))
}
