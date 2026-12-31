//! Native Vortex archive. The manifest records physical schema versions and JFR reference targets.
use crate::{Result, scan, typed::Kind};
use arrow_array::{ArrayRef, Int64Array, RecordBatch, StringArray, UInt32Array, UInt64Array};
use arrow_schema::SchemaRef;
use serde_json::json;
use std::{
    fs::{self, File},
    io::{BufWriter, Read},
    path::Path,
    sync::Arc,
};
use vortex::{
    VortexSessionDefault,
    arrow::ArrowSessionExt,
    compressor::BtrBlocksCompressorBuilder,
    file::{BlockingWriter, WriteOptionsSessionExt, WriteStrategyBuilder},
    io::{
        runtime::{BlockingRuntime, current::CurrentThreadRuntime},
        session::RuntimeSessionExt,
    },
    session::VortexSession,
};

struct Table<'a> {
    name: String,
    group: &'static str,
    path: String,
    schema: SchemaRef,
    rows: u64,
    writer: BlockingWriter<'a, 'static, CurrentThreadRuntime>,
}

struct Archive<'a> {
    root: &'a Path,
    session: VortexSession,
    runtime: &'a CurrentThreadRuntime,
    tables: Vec<Table<'a>>,
}

impl Archive<'_> {
    fn push(&mut self, group: &'static str, name: &str, batch: RecordBatch) -> Result<usize> {
        let schema = batch.schema();
        let id = match self
            .tables
            .iter()
            .position(|t| t.group == group && t.name == name && t.schema == schema)
        {
            Some(id) => id,
            None => {
                let id = self.tables.len();
                // A recording controls its class names; never use those as path components.
                let path = format!("{group}/{id:05}.vortex");
                let sink = BufWriter::new(File::create_new(self.root.join(&path))?);
                let dtype = self.session.arrow().from_arrow_schema(&schema)?;
                let strategy = WriteStrategyBuilder::from_session(&self.session)
                    .with_btrblocks_builder(
                        BtrBlocksCompressorBuilder::from_session(&self.session).with_compact(),
                    )
                    .build();
                let writer = self
                    .session
                    .write_options()
                    .with_strategy(strategy)
                    .blocking(self.runtime)
                    .writer(sink, dtype);
                self.tables.push(Table {
                    name: name.to_owned(),
                    group,
                    path,
                    schema: schema.clone(),
                    rows: 0,
                    writer,
                });
                id
            }
        };
        let rows = batch.num_rows() as u64;
        let array = self
            .session
            .arrow()
            .from_arrow_record_batch(batch, &schema)?;
        self.tables[id].writer.push(array)?;
        self.tables[id].rows += rows;
        Ok(id)
    }
}

/// Stream a recording into a new directory. Every schema has one compact writer;
/// the temporary sibling directory is discarded if decoding or finalization fails.
pub fn write(input: impl Read, destination: impl AsRef<Path>) -> Result<()> {
    let destination = destination.as_ref();
    if destination.try_exists()? {
        return Err("archive destination already exists".into());
    }
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let dir = tempfile::Builder::new()
        .prefix(".jfr-black-box-")
        .tempdir_in(parent)?;
    for group in ["metadata", "events", "constants"] {
        fs::create_dir(dir.path().join(group))?;
    }
    let runtime = CurrentThreadRuntime::new();
    let session = VortexSession::default().with_handle(runtime.handle());
    let mut archive = Archive {
        root: dir.path(),
        session,
        runtime: &runtime,
        tables: vec![],
    };
    let mut chunk_id = 0u32;
    scan(input, |chunk| {
        chunk_id = chunk_id.checked_add(1).ok_or("too many chunks")?;
        let word = |pos| Int64Array::from(vec![crate::word(&chunk.bytes, pos) as i64]);
        archive.push(
            "metadata",
            "chunks",
            RecordBatch::try_from_iter([
                (
                    "chunk_id",
                    Arc::new(UInt32Array::from(vec![chunk_id])) as ArrayRef,
                ),
                ("size_bytes", Arc::new(word(8))),
                ("start_ns", Arc::new(word(32))),
                ("duration_ns", Arc::new(word(40))),
                ("start_ticks", Arc::new(word(48))),
                ("ticks_per_second", Arc::new(word(56))),
            ])?,
        )?;
        let mut types = std::collections::BTreeMap::<(u64, usize), u64>::new();
        chunk.typed_batches(chunk_id, |typed| {
            let group = match typed.kind {
                Kind::Event => "events",
                Kind::Constant => "constants",
            };
            let n = typed.batch.num_rows() as u64;
            let id = archive.push(group, typed.name, typed.batch)?;
            *types.entry((typed.type_id, id)).or_default() += n;
            Ok(())
        })?;
        if !types.is_empty() {
            let keys = types.keys();
            archive.push(
                "metadata",
                "types",
                RecordBatch::try_from_iter([
                    (
                        "chunk_id",
                        Arc::new(UInt32Array::from(vec![chunk_id; types.len()])) as ArrayRef,
                    ),
                    (
                        "type_id",
                        Arc::new(UInt64Array::from_iter_values(keys.clone().map(|k| k.0))),
                    ),
                    (
                        "table_id",
                        Arc::new(UInt64Array::from_iter_values(
                            keys.clone().map(|k| k.1 as u64),
                        )),
                    ),
                    (
                        "type_name",
                        Arc::new(StringArray::from_iter_values(
                            keys.map(|k| archive.tables[k.1].name.as_str()),
                        )),
                    ),
                    (
                        "rows",
                        Arc::new(UInt64Array::from_iter_values(types.values().copied())),
                    ),
                ])?,
            )?;
        }
        Ok(())
    })?;
    let mut tables = vec![];
    for (id, table) in archive.tables.into_iter().enumerate() {
        table.writer.finish()?;
        tables.push(
            json!({"id":id,"name":table.name,"group":table.group,"path":table.path,
            "rows":table.rows,"schema":table.schema.as_ref()}),
        );
    }
    let manifest = json!({"version":1,"chunks":chunk_id,"tables":tables});
    serde_json::to_writer(
        File::create_new(dir.path().join("manifest.json"))?,
        &manifest,
    )?;
    fs::rename(dir.path(), destination)?;
    Ok(())
}
