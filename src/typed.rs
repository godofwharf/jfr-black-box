//! Metadata-directed Arrow projection. Complex pool references remain chunk-local keys.
use crate::{
    Chunk, HEADER, Result,
    binary::{Cursor, record},
};
use arrow_array::{RecordBatch, builder::*};
use arrow_schema::{DataType, Field, Schema};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Event,
    Constant,
}

/// One schema per JFR class, with original field names and reference targets in
/// Arrow field metadata. Type IDs are scoped to the source chunk.
pub struct TypedBatch<'a> {
    pub kind: Kind,
    pub type_id: u64,
    pub name: &'a str,
    pub batch: RecordBatch,
}

fn data_type(chunk: &Chunk, id: u64, dim: u8, pooled: bool, depth: usize) -> Result<DataType> {
    if depth > 48 {
        return Err("nested Arrow type exceeds limit".into());
    }
    if dim > 0 {
        let item = data_type(chunk, id, dim - 1, pooled, depth + 1)?;
        return Ok(DataType::List(Arc::new(Field::new("item", item, true))));
    }
    if pooled {
        return Ok(DataType::UInt64);
    }
    let ty = chunk.schema.get(&id).ok_or("missing inline class")?;
    Ok(match ty.name.as_str() {
        "boolean" => DataType::Boolean,
        "char" => DataType::UInt16,
        "byte" => DataType::Int8,
        "short" => DataType::Int16,
        "int" => DataType::Int32,
        "long" => DataType::Int64,
        "float" => DataType::Float32,
        "double" => DataType::Float64,
        "java.lang.String" => DataType::Utf8,
        _ if !ty.fields.is_empty() => {
            let fields = ty
                .fields
                .iter()
                .map(|f| field(chunk, f, &f.name, depth + 1))
                .collect::<Result<Vec<_>>>()?;
            DataType::Struct(fields.into())
        }
        _ => return Err(format!("unknown primitive {}", ty.name).into()),
    })
}

fn field(chunk: &Chunk, f: &crate::Field, name: &str, depth: usize) -> Result<Field> {
    let target = chunk.schema.get(&f.type_id).ok_or("missing field class")?;
    let dtype = data_type(chunk, f.type_id, f.dimension, f.pooled, depth)?;
    let mut meta = HashMap::from([
        ("jfr.name".into(), f.name.clone()),
        ("jfr.type".into(), target.name.clone()),
    ]);
    if f.pooled {
        meta.insert("jfr.pool".into(), target.name.clone());
    }
    Ok(Field::new(name, dtype, true).with_metadata(meta))
}

fn schema(chunk: &Chunk, id: u64, kind: Kind) -> Result<Schema> {
    let mut fields = vec![Field::new("chunk_id", DataType::UInt32, false)];
    match kind {
        Kind::Event => {
            fields.push(Field::new("event_offset", DataType::UInt32, false));
            fields.push(Field::new("size_bytes", DataType::UInt32, false));
        }
        Kind::Constant => fields.push(Field::new("pool_id", DataType::UInt64, false)),
    }
    let ty = &chunk.schema[&id];
    if ty.fields.is_empty() {
        fields.push(Field::new(
            "value",
            data_type(chunk, id, 0, false, 0)?,
            true,
        ));
    }
    let mut used: HashSet<_> = fields.iter().map(|f| f.name().clone()).collect();
    for f in &ty.fields {
        let mut name = match (kind, f.name.as_str()) {
            (Kind::Event, "startTime") => "start_ns".to_string(),
            (Kind::Event, "duration") => "duration_ns".to_string(),
            _ => f.name.clone(),
        };
        while !used.insert(name.clone()) {
            name.insert_str(0, "jfr_");
        }
        fields.push(field(chunk, f, &name, 0)?);
    }
    Ok(Schema::new(fields))
}

fn cast<B: 'static>(b: &mut dyn ArrayBuilder) -> Result<&mut B> {
    b.as_any_mut()
        .downcast_mut::<B>()
        .ok_or_else(|| "Arrow builder does not match schema".into())
}

// The binary encoding, unlike JSON, preserves IEEE non-finite values and exact integer widths.
fn append(chunk: &Chunk, c: &mut Cursor, b: &mut dyn ArrayBuilder, t: &DataType) -> Result<()> {
    match t {
        DataType::Boolean => cast::<BooleanBuilder>(b)?.append_value(c.byte()? != 0),
        DataType::Int8 => cast::<Int8Builder>(b)?.append_value(c.byte()? as i8),
        DataType::Int16 => cast::<Int16Builder>(b)?.append_value(c.int()? as i16),
        DataType::Int32 => cast::<Int32Builder>(b)?.append_value(c.int()? as i32),
        DataType::Int64 => cast::<Int64Builder>(b)?.append_value(c.int()? as i64),
        DataType::UInt16 => cast::<UInt16Builder>(b)?.append_value(c.int()? as u16),
        DataType::UInt64 => cast::<UInt64Builder>(b)?.append_value(c.int()?),
        DataType::Float32 => {
            cast::<Float32Builder>(b)?.append_value(f32::from_be_bytes(c.take(4)?.try_into()?))
        }
        DataType::Float64 => {
            cast::<Float64Builder>(b)?.append_value(f64::from_be_bytes(c.take(8)?.try_into()?))
        }
        DataType::Utf8 => {
            let s = cast::<StringBuilder>(b)?;
            match c.byte()? {
                0 => s.append_null(),
                2 => s.append_option(chunk.lookup(chunk.string_id, c.int()?)?.as_str()),
                tag => s.append_value(c.text(tag)?),
            }
        }
        DataType::List(item) => {
            let list = cast::<ListBuilder<Box<dyn ArrayBuilder>>>(b)?;
            for _ in 0..c.count()? {
                append(chunk, c, list.values().as_mut(), item.data_type())?;
            }
            list.append(true);
        }
        DataType::Struct(fields) => {
            let obj = cast::<StructBuilder>(b)?;
            for (child, f) in obj.field_builders_mut().iter_mut().zip(fields) {
                append(chunk, c, child.as_mut(), f.data_type())?;
            }
            obj.append(true);
        }
        _ => return Err(format!("unsupported JFR Arrow type: {t}").into()),
    }
    Ok(())
}

impl Chunk {
    /// Visit homogeneous batches in type-ID order. Offsets preserve physical ordering.
    /// The index holds four bytes per event plus a copy of the pool keys for this chunk.
    pub fn typed_batches(
        &self,
        chunk_id: u32,
        mut visit: impl FnMut(TypedBatch<'_>) -> Result<()>,
    ) -> Result<()> {
        let mut events = BTreeMap::<u64, Vec<u32>>::new();
        let mut pos = HEADER;
        loop {
            let Some(event) = self.next_event(&mut pos)? else {
                break;
            };
            // next_event also skips internal checkpoint and metadata records.
            let start = pos - event.size;
            events
                .entry(event.type_id)
                .or_default()
                .push(start.try_into()?);
        }
        for (id, offsets) in events {
            self.emit(
                chunk_id,
                id,
                Kind::Event,
                offsets.into_iter().map(u64::from),
                &mut visit,
            )?;
        }
        let mut pools = BTreeMap::<u64, Vec<u64>>::new();
        for &(ty, key) in self.pools.keys() {
            pools.entry(ty).or_default().push(key);
        }
        for (id, mut keys) in pools {
            keys.sort_unstable();
            self.emit(chunk_id, id, Kind::Constant, keys.into_iter(), &mut visit)?;
        }
        Ok(())
    }

    fn emit(
        &self,
        chunk_id: u32,
        id: u64,
        kind: Kind,
        keys: impl Iterator<Item = u64>,
        visit: &mut impl FnMut(TypedBatch<'_>) -> Result<()>,
    ) -> Result<()> {
        let schema = Arc::new(schema(self, id, kind)?);
        let mut keys = keys.peekable();
        while keys.peek().is_some() {
            let mut builders: Vec<_> = schema
                .fields()
                .iter()
                .map(|f| make_builder(f.data_type(), keys.size_hint().0.min(8192)))
                .collect();
            let mut bytes = 0;
            for key in keys.by_ref().take(8192) {
                cast::<UInt32Builder>(&mut *builders[0])?.append_value(chunk_id);
                let (mut body, skip) = match kind {
                    Kind::Event => {
                        let (end, _, body) = record(&self.bytes, key as usize)?;
                        cast::<UInt32Builder>(&mut *builders[1])?.append_value(key as u32);
                        cast::<UInt32Builder>(&mut *builders[2])?
                            .append_value((end - key as usize) as u32);
                        (body, 3)
                    }
                    Kind::Constant => {
                        cast::<UInt64Builder>(&mut *builders[1])?.append_value(key);
                        (Cursor(&self.bytes[self.pools[&(id, key)]..]), 2)
                    }
                };
                let len = body.0.len();
                for (b, f) in builders.iter_mut().zip(schema.fields()).skip(skip) {
                    let name = f.metadata().get("jfr.name").map(String::as_str);
                    if kind == Kind::Event
                        && matches!(name, Some("startTime" | "duration"))
                        && f.data_type() == &DataType::Int64
                    {
                        let ns = self.nanos(body.int()? as i64, name == Some("startTime"))?;
                        cast::<Int64Builder>(&mut **b)?.append_value(ns);
                    } else {
                        append(self, &mut body, b.as_mut(), f.data_type())?;
                    }
                }
                if kind == Kind::Event && !body.0.is_empty() {
                    return Err("extra bytes in typed event".into());
                }
                bytes += len - body.0.len();
                if bytes >= 4 * 1024 * 1024 {
                    break;
                }
            }
            let batch = RecordBatch::try_new(
                schema.clone(),
                builders.iter_mut().map(|b| b.finish()).collect(),
            )?;
            visit(TypedBatch {
                kind,
                type_id: id,
                name: &self.schema[&id].name,
                batch,
            })?;
        }
        Ok(())
    }
}
