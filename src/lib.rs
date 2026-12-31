//! A streaming reader for finalized JFR 2.x chunks with compressed integers.
mod binary;
#[cfg(any(feature = "arrow", target_arch = "wasm32"))]
mod columns;
#[cfg(any(feature = "arrow", target_arch = "wasm32"))]
pub use columns::next_batch;
#[cfg(all(feature = "vortex", not(target_arch = "wasm32")))]
pub mod archive;
mod schema;
#[cfg(feature = "arrow")]
pub mod typed;
#[cfg(target_arch = "wasm32")]
mod wasm;
use binary::{Cursor, record};
pub use schema::{Field, Schema, Type};
use serde_json::{Value, json};
use std::{collections::HashMap, io::Read, sync::Mutex};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub const HEADER: usize = 68;
pub const MAX_CHUNK: usize = 256 * 1024 * 1024;

fn word(bytes: &[u8], pos: usize) -> u64 {
    u64::from_be_bytes(bytes[pos..pos + 8].try_into().unwrap())
}

fn size(header: &[u8]) -> Result<usize> {
    if header.len() < HEADER || &header[..6] != b"FLR\0\0\x02" || header[67] & 1 == 0 {
        return Err("expected compressed JFR 2.x header".into());
    }
    let n = usize::try_from(word(header, 8))?;
    if !(HEADER..=MAX_CHUNK).contains(&n) {
        return Err("invalid or oversized JFR chunk".into());
    }
    Ok(n)
}

/// Visit one chunk at a time, releasing its metadata and pools before reading the next.
pub fn scan(mut reader: impl Read, mut visit: impl FnMut(&Chunk) -> Result<()>) -> Result<()> {
    let mut header = [0; HEADER];
    reader.read_exact(&mut header)?;
    loop {
        let mut data = vec![0; size(&header)?];
        data[..HEADER].copy_from_slice(&header);
        reader.read_exact(&mut data[HEADER..])?;
        visit(&Chunk::parse(data)?)?;
        if reader.read(&mut header[..1])? == 0 {
            return Ok(());
        }
        reader.read_exact(&mut header[1..])?;
    }
}

pub struct Chunk {
    bytes: Vec<u8>,
    schema: Schema,
    pools: HashMap<(u64, u64), usize>,
    string_id: u64,
    labels: Mutex<HashMap<(u64, u64), String>>,
}

pub struct Event<'a> {
    pub name: &'a str,
    pub type_id: u64,
    pub size: usize,
    body: &'a [u8],
    chunk: &'a Chunk,
}

impl Chunk {
    pub fn parse(bytes: Vec<u8>) -> Result<Self> {
        if size(&bytes)? != bytes.len() {
            return Err("chunk length mismatch".into());
        }
        if word(&bytes, 56) as i64 <= 0 {
            return Err("invalid JFR clock".into());
        }
        let (_, tag, meta) = record(&bytes, word(&bytes, 24).try_into()?)?;
        if tag != 0 {
            return Err("missing metadata record".into());
        }
        let schema = schema::parse(meta)?;
        let string_id = schema
            .iter()
            .find(|(_, t)| t.name == "java.lang.String")
            .map(|(id, _)| *id)
            .ok_or("missing String type")?;
        let mut pos = usize::try_from(word(&bytes, 16))?;
        let mut chunk = Self {
            bytes,
            schema,
            pools: HashMap::new(),
            string_id,
            labels: Mutex::default(),
        };
        while pos != 0 {
            let (end, tag, mut c) = record(&chunk.bytes, pos)?;
            if tag != 1 {
                return Err("bad checkpoint offset".into());
            }
            c.int()?;
            c.int()?;
            let delta = c.int()? as i64;
            c.byte()?;
            for _ in 0..c.count()? {
                let ty = c.int()?;
                for _ in 0..c.count()? {
                    let key = c.int()?;
                    let offset = end - c.0.len();
                    chunk.pools.entry((ty, key)).or_insert(offset);
                    chunk.decode(&mut c, ty, 0, false, 0, false)?;
                }
            }
            if !c.0.is_empty() {
                return Err("unconsumed checkpoint bytes".into());
            }
            if delta == 0 {
                break;
            }
            if delta > 0 {
                return Err("forward checkpoint link".into());
            }
            pos = pos
                .checked_sub(usize::try_from(delta.unsigned_abs())?)
                .ok_or("bad checkpoint link")?;
        }
        Ok(chunk)
    }
    pub fn schema(&self) -> &Schema {
        &self.schema
    }

    /// Start at HEADER. Advance the offset even over checkpoint and metadata records.
    pub fn next_event(&self, offset: &mut usize) -> Result<Option<Event<'_>>> {
        while *offset < self.bytes.len() {
            let (end, id, c) = record(&self.bytes, *offset)?;
            let size = end - *offset;
            *offset = end;
            if id < 2 {
                continue;
            }
            let name = &self.schema.get(&id).ok_or("unknown event type")?.name;
            return Ok(Some(Event {
                name,
                type_id: id,
                size,
                body: c.0,
                chunk: self,
            }));
        }
        Ok(None)
    }

    /// Resolve a chunk-local pool key. Complex references within the result stay as IDs.
    pub fn lookup(&self, ty: u64, key: u64) -> Result<Value> {
        self.resolve(ty, key, 0)
    }

    fn reference(&self, owner: u64, name: &str, object: &Value) -> Option<(u64, u64)> {
        let f = self
            .schema
            .get(&owner)?
            .fields
            .iter()
            .find(|f| f.name == name && f.pooled)?;
        Some((f.type_id, object[name].as_u64()?))
    }

    // The same frame, thread and class usually recur across many events in one chunk.
    fn label(&self, ty: u64, key: u64, depth: u8) -> Result<Option<String>> {
        if depth > 6 {
            return Err("cyclic stack reference".into());
        }
        if let Some(s) = self.labels.lock().unwrap().get(&(ty, key)) {
            return Ok(Some(s.clone()));
        }
        let obj = self.lookup(ty, key)?;
        if obj.is_null() {
            return Ok(None);
        }
        let label = match self.schema[&ty].name.as_str() {
            "java.lang.Thread" => obj["javaName"]
                .as_str()
                .or_else(|| obj["osName"].as_str())
                .map(str::to_owned),
            "java.lang.Class" => obj["name"].as_str().map(|s| s.replace('/', ".")),
            "jdk.types.Method" => {
                let owner = if let Some((t, k)) = self.reference(ty, "type", &obj) {
                    self.label(t, k, depth + 1)?
                } else {
                    None
                };
                obj["name"].as_str().map(|name| {
                    format!(
                        "{}.{name}{}",
                        owner.as_deref().unwrap_or("?"),
                        obj["descriptor"].as_str().unwrap_or_default()
                    )
                })
            }
            "jdk.types.StackTrace" => {
                let frame_ty = self.schema[&ty]
                    .fields
                    .iter()
                    .find(|f| f.name == "frames")
                    .ok_or("missing frames type")?
                    .type_id;
                let mut stack = Vec::new();
                if let Some(frames) = obj["frames"].as_array() {
                    for frame in frames {
                        let method = if let Some((t, k)) = self.reference(frame_ty, "method", frame)
                        {
                            self.label(t, k, depth + 1)?
                        } else {
                            None
                        };
                        stack.push(method.unwrap_or_else(|| "[unknown]".to_owned()));
                    }
                }
                if obj["truncated"] == true {
                    stack.push("[truncated]".to_owned());
                }
                (!stack.is_empty()).then(|| stack.join("\n"))
            }
            _ => None,
        };
        if let Some(value) = &label {
            let mut labels = self.labels.lock().unwrap();
            if labels.len() < 65536 && value.len() <= 4096 {
                labels.insert((ty, key), value.clone());
            }
        }
        Ok(label)
    }
    fn resolve(&self, ty: u64, key: u64, depth: u8) -> Result<Value> {
        let Some(&offset) = self.pools.get(&(ty, key)) else {
            return Ok(Value::Null);
        };
        self.decode(
            &mut Cursor(&self.bytes[offset..]),
            ty,
            0,
            false,
            depth + 1,
            true,
        )
    }

    fn decode(
        &self,
        c: &mut Cursor,
        ty: u64,
        dim: u8,
        pooled: bool,
        depth: u8,
        emit: bool,
    ) -> Result<Value> {
        if depth > 48 {
            return Err("JFR nesting limit".into());
        }
        let desc = self.schema.get(&ty).ok_or("unknown field type")?;
        if dim > 0 {
            let mut values = vec![];
            for _ in 0..c.count()? {
                let v = self.decode(c, ty, dim - 1, pooled, depth + 1, emit)?;
                if emit {
                    values.push(v);
                }
            }
            return Ok(Value::Array(values));
        }
        if pooled {
            let key = c.int()?;
            if emit && (desc.simple || ty == self.string_id) {
                return self.resolve(ty, key, depth);
            }
            return Ok(json!(key));
        }
        Ok(match desc.name.as_str() {
            "boolean" => json!(c.byte()? != 0),
            "byte" => json!(c.byte()? as i8),
            "char" => json!(c.int()? as u16),
            "short" => json!(c.int()? as i16),
            "int" => json!(c.int()? as i32),
            "long" => json!(c.int()? as i64),
            "float" => json!(f32::from_be_bytes(c.take(4)?.try_into()?)),
            "double" => json!(f64::from_be_bytes(c.take(8)?.try_into()?)),
            "java.lang.String" => match c.byte()? {
                0 => Value::Null,
                2 => {
                    let key = c.int()?;
                    if emit {
                        self.resolve(ty, key, depth)?
                    } else {
                        Value::Null
                    }
                }
                tag => Value::String(c.text(tag)?),
            },
            _ => {
                if desc.fields.is_empty() {
                    return Err(format!("unknown primitive {}", desc.name).into());
                }
                let mut map = serde_json::Map::new();
                for f in &desc.fields {
                    let v = self.decode(c, f.type_id, f.dimension, f.pooled, depth + 1, emit)?;
                    if emit {
                        if desc.simple && desc.fields.len() == 1 {
                            return Ok(v);
                        }
                        map.insert(f.name.clone(), v);
                    }
                }
                Value::Object(map)
            }
        })
    }
    fn nanos(&self, ticks: i64, absolute: bool) -> Result<i64> {
        let (base, origin) = if absolute {
            (word(&self.bytes, 32) as i64, word(&self.bytes, 48) as i64)
        } else {
            (0, 0)
        };
        let delta = (i128::from(ticks) - i128::from(origin)) * 1_000_000_000
            / i128::from(word(&self.bytes, 56));
        Ok((i128::from(base) + delta).try_into()?)
    }
}

impl Event<'_> {
    pub fn fields(&self) -> Result<Value> {
        let mut c = Cursor(self.body);
        let value = self.chunk.decode(&mut c, self.type_id, 0, false, 0, true)?;
        if !c.0.is_empty() {
            return Err(format!("extra bytes in {}", self.name).into());
        }
        Ok(value)
    }
    fn decoded(&self) -> Result<Decoded> {
        let mut value = self.fields()?;
        let fields = value.as_object_mut().ok_or("expected event object")?;
        let mut row = Decoded::default();
        for f in &self.chunk.schema[&self.type_id].fields {
            if f.pooled
                && let Some(id) = fields.get(&f.name).and_then(Value::as_u64)
            {
                let dest = match f.name.as_str() {
                    "eventThread" | "sampledThread" => &mut row.thread,
                    "stackTrace" => &mut row.stack,
                    "objectClass" | "monitorClass" | "parkedClass" | "thrownClass"
                    | "loadedClass" | "definedClass" | "unloadedClass" => &mut row.class,
                    "method" => &mut row.method,
                    _ => continue,
                };
                *dest = self.chunk.label(f.type_id, id, 0)?;
            }
        }
        let mut time = |name, absolute| {
            fields
                .remove(name)
                .and_then(|v| v.as_i64())
                .map(|v| self.chunk.nanos(v, absolute))
                .transpose()
        };
        row.start = time("startTime", true)?;
        row.duration = time("duration", false)?;
        row.fields = std::mem::take(fields);
        Ok(row)
    }
    /// Nanoseconds travel as strings in JSON. Stack frames are leaf-first, one per line.
    pub fn project(&self) -> Result<Value> {
        let row = self.decoded()?;
        Ok(json!({
            "event_type": self.name, "thread_name": row.thread, "start_ns": row.start.map(|n|n.to_string()),
            "duration_ns": row.duration.map(|n|n.to_string()), "size_bytes": self.size, "fields": row.fields,
            "stack_trace":row.stack, "class_name":row.class, "method_name":row.method
        }))
    }
}

#[derive(Default)]
struct Decoded {
    start: Option<i64>,
    duration: Option<i64>,
    thread: Option<String>,
    class: Option<String>,
    method: Option<String>,
    stack: Option<String>,
    fields: serde_json::Map<String, Value>,
}
