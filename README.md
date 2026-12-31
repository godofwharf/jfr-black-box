# Black Box · `jfr-black-box`

A Rust library, CLI and local browser viewer for Java Flight Recorder. The binary parser lives in `src/binary.rs`, `src/schema.rs` and `src/lib.rs`. It reads JFR directly and uses `serde_json` for field values. The default native build needs only `serde_json`. Arrow and Vortex are optional for native builds. The browser uses Arrow IPC to move events from Rust Wasm into DuckDB-Wasm.

## Viewer screenshots

These views use the [example recording](#browser). Open **Threads** to see when the JVM compiled methods and when the demo workers performed file and socket I/O.

![Thread swimlanes showing compilation and I/O activity alongside the main thread](docs/screenshots/threads.png)

<details>
<summary>Summary: compare event counts, recorded sizes and durations</summary>

![Summary of 10,748 events across 14 event types and six thread names](docs/screenshots/summary.png)

</details>

<details>
<summary>SQL console: query custom JFR events with DuckDB</summary>

![SQL query grouping example.Order events by region, with 5,000 orders each for Paris and Tokyo](docs/screenshots/sql-console.png)

</details>

## Native

Download a CLI archive from [GitHub Releases](https://github.com/godofwharf/jfr-black-box/releases/latest). Use `uname -m` to identify your CPU.

| Platform | Intel/AMD (`x86_64`) | ARM64 (`arm64` or `aarch64`) |
| --- | --- | --- |
| macOS | `x86_64-apple-darwin` | `aarch64-apple-darwin` |
| Linux | `x86_64-unknown-linux-musl` | `aarch64-unknown-linux-musl` |

Choose one CLI variant for your platform:

| Variant | Archive | Commands |
| --- | --- | --- |
| Standard | `jfr-black-box-<version>-<target>.tar.gz` | `summary`, `export`, `report` |
| Full | `jfr-black-box-<version>-full-<target>.tar.gz` | All Standard commands plus `vortex` for typed Arrow and Vortex archives |

Extract one archive and run `./jfr-black-box summary recording.jfr`. Both contain an executable named `jfr-black-box`. With Full, run `./jfr-black-box vortex recording.jfr recording.vx` to create an archive. The `.crate` contains Rust source for all platforms.

Native release builds use optimization level 3, full LTO and one code generation unit. The browser parser uses a separate size-optimized Wasm profile.

To run from source:

```sh
cargo run --release -- summary recording.jfr
cargo run --release -- export recording.jfr jdk.GarbageCollection > gc.ndjson
cargo run --release -- report recording.jfr > summary.html
```

`summary` counts application and JVM events by type, excluding metadata and checkpoints. `export` writes newline-delimited JSON in file order. Omit the type to export all events. Nanosecond timestamps and durations are decimal strings or null. Preserve the original recording if you need to resolve complex references.

`report` writes a standalone HTML summary with an inline SVG of the 12 most frequent event types and a ranked counts table.

```rust
use jfr_black_box::{HEADER, Result, scan};
use std::fs::File;

fn main() -> Result<()> {
    scan(File::open("recording.jfr")?, |chunk| {
        let mut offset = HEADER;
        while let Some(event) = chunk.next_event(&mut offset)? {
            if event.name == "jdk.GarbageCollection" {
                println!("{}", event.project()?);
            }
        }
        Ok(())
    })
}
```

`scan` holds one chunk and its indexes at a time. Every chunk supplies its own schema, clock and checkpoint chain. `event.fields()` returns raw field values, including ticks. `event.project()` converts start time to Unix nanoseconds and duration to nanoseconds and resolves the thread, allocation or monitor class, compilation method and stack where present. `stack_trace` lists JVM methods with descriptors, leaf first, separated by newlines. The `fields` map retains raw complex pool keys. Use the field's `type_id` from `chunk.schema()` and `chunk.lookup(type_id, key)` within that chunk for details such as line numbers. Never join pool IDs across chunks.

## Typed Arrow and native Vortex archives

Enable `--features arrow` to use `Chunk::typed_batches`. It reads each field from the binary recording into a metadata-derived Arrow builder. Every callback receives one event or constant-pool type, its local type ID and a `RecordBatch`. The `vortex` feature includes `arrow` and adds a native compact archive writer (Rust 1.95+). The writer has no Java or Python runtime dependency.

```rust
use jfr_black_box::{scan, Result};
use std::fs::File;

fn main() -> Result<()> {
    let mut chunk_id = 0;
    scan(File::open("recording.jfr")?, |chunk| {
        chunk_id += 1;
        chunk.typed_batches(chunk_id, |table| {
            println!("{:?} {}: {} rows", table.kind, table.name, table.batch.num_rows());
            Ok(())
        })
    })
}
```

Generate a demo and export it to a **new directory**. The parent directory must exist. `archive::write` stages files beside the destination and publishes the directory after finalizing all writers.

```sh
npm run example
cargo run --features vortex -- vortex web/public/example.jfr demo.vx
uv run tools/query_archive.py demo.vx
uv run tools/query_archive.py demo.vx 'SELECT region, count(*), sum(amount) FROM events."example.Order" GROUP BY region'
```

The optional Python helper registers Vortex datasets in DuckDB and combines versions of a table with `UNION ALL BY NAME`. Run it only on trusted archives and SQL. The default query lists counts for event and constant types. Example join:

```sql
SELECT o.region, t.javaName, count(*) AS orders, sum(o.amount) AS total
FROM events."example.Order" o
JOIN constants."java.lang.Thread" t
  ON o.chunk_id = t.chunk_id AND o.eventThread = t.pool_id
GROUP BY 1, 2 ORDER BY 1
```

- `manifest.json` maps table IDs to relative paths and Arrow schemas. A class with different layouts across JDK releases gets separate physical tables. Field metadata records `jfr.name`, `jfr.type` and, for references, `jfr.pool`. Synthetic column name collisions get a `jfr_` prefix.
- `metadata.chunks` stores clock and size information. `metadata.types` maps chunk-local type IDs to physical tables with row counts. Only types with rows are emitted.
- `events` contains typed fields plus `chunk_id`, `event_offset` and `size_bytes`. Event `startTime` and `duration` become `start_ns` and `duration_ns`. Use `(chunk_id, event_offset)` to reconstruct file order.
- `constants` stores pool entries keyed by `(chunk_id, pool_id)` within the target class. References are unsigned 64-bit keys, including unresolved keys. Use left joins to retain events with missing references. `jdk.types.StackTrace.frames` is an ordered list of structs with method keys, line numbers, bytecode indices and frame types. No expanded stack string is repeated on every event.

Each table has one open writer until the archive finishes. Memory and file descriptor usage grow with the number of distinct schemas. The writer processes batches of up to 8,192 rows and indexes offsets for one chunk at a time. Keep archives private: even constant pools can contain sensitive names and strings.

## Browser

Download `jfr-black-box-<version>-viewer.tar.gz` from [GitHub Releases](https://github.com/godofwharf/jfr-black-box/releases/latest). It includes the viewer, JFR parser, DuckDB-Wasm and a demo recording. Extract the archive and serve the extracted directory at the site root. For example, from inside that directory:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [the viewer](http://127.0.0.1:8000/) and drop a recording or [try the example](http://127.0.0.1:8000/?example). Keep private recordings outside the served directory.

To build from source, use rustup stable, Node 22.12+ and npm on a POSIX shell:

```sh
rustup target add --toolchain stable wasm32-unknown-unknown
npm ci
npm run example  # optional; uses Java 17+ to generate a local demo
npm run dev
```

`npm run build` creates `dist/` for static hosting at the site root and packages the Wasm modules as `.wasm.gz`. Serve those files directly and use a modern browser with WebAssembly exception handling and `DecompressionStream`. Open or drop a local JFR file. The parser worker reads JFR slices and builds batches of up to 16,384 events, stopping after roughly 4 MiB of estimated column data. Rust emits Arrow IPC directly. Each batch waits for DuckDB-Wasm to finish importing the previous one. No recording upload or remote extension is required.

The `/?example` link opens the generated recording with a sample query. `/?example&view=Threads` opens its swimlanes. The demo creates and removes a temporary file and runs a loopback-only socket exchange. JVM event availability depends on recording settings and thresholds.

### JVM analysis

- **Threads** shows 20 lanes per page, ordered by matching event count. The time axis starts at the first filtered event. Click a lane to zoom into that time, or select the thread label to filter by name. The chart groups starts into 640 time buckets per lane and activity category, drawing through the latest end in each group. A blank region means no matching recorded event. The chart cannot infer continuous JVM thread states. The table below covers the full filtered selection, independent of zoom.
- **File I/O** and **Socket I/O** show transferred bytes by operation start time, operation counts, total, mean, maximum and p95 duration by path or remote endpoint. Both endpoints of loopback traffic can appear in one recording. File force operations contribute duration only. Use the path or endpoint search to narrow the results.
- **Method Profiling** counts execution and native method samples with recorded stacks. Self counts use the leaf frame. Inclusive counts include each method just once in a recursive stack. Percentages use the number of samples with stacks, even while searching for a method. Expand a method row to browse callers and callees inline. Each branch shows the ten most frequent next frames among samples following that exact path, starting at the occurrence nearest the leaf. Collapse and reopen a branch to restore its expanded descendants. Changing filters, sorting, paging or navigating away resets the tree.
- **CPU samples** provides a zoomable flame graph using the 2,000 most frequent nonempty sampled stacks. It hides frames narrower than 0.1% of the current selection. The leaf method table covers all matching samples.
- **Class Loading** and **Exceptions** group recorded JVM events by resolved class. Additional views cover garbage collection, allocations, locks and JIT compilation.

The flat projection includes `fields['jfr.threadId']` when a Java or OS thread ID is available. Lanes group by name and ID, falling back to chunk-local thread references. Tables and chart labels use the browser's system time zone. Event details show nanosecond timestamps with the local UTC offset at the recorded instant and expandable stack frames. Method labels add class names for collisions and Java parameter types for overloads. Hover for the full signature.

The SQL console runs trusted SELECT queries against the full recording, independent of the explorer filters. Results are capped at 500 rows. `fields` is a map of string keys to string values; cast numeric fields explicitly. `chunk_id` starts at 1.

```sql
SELECT thread_name, count(*) AS pauses,
       round(sum(duration_ns) / 1e6, 2) AS total_ms
FROM events
WHERE event_type = 'jdk.ThreadSleep'
GROUP BY thread_name ORDER BY total_ms DESC
```

```sql
SELECT fields['region'] AS region, sum(fields['amount']::BIGINT) AS total
FROM events WHERE event_type = 'example.Order' GROUP BY 1
```

## Compatibility and limits

Target: finalized, compressed JFR 2.x chunks up to 256 MiB each. Tested with HotSpot JDK 17, 21 and 25. Other versions, vendors, live recordings and arbitrary profiler extensions are unverified. Use trusted recordings; the decoder has not been fuzz-tested. Type annotations such as units and unsigned display hints are not interpreted. The browser keeps the full projected table in memory. Large recordings can exceed browser memory even though parsing is incremental. Use the native summary or filtered export for those files.

The browser accepts JFR files. Vortex is the only archive format and is native-only. The [storage comparison](STORAGE.md) distinguishes the generic Rust archive from the earlier sample-specific layout experiment.

## Verification

```sh
cargo test
cargo build
npm ci
node --test tests/format.js
npm run wasm
python3 tests/compat.py /path/to/jdk17 /path/to/jdk21 /path/to/jdk25
cargo build --features vortex
uv run tests/archive.py /path/to/jdk17 /path/to/jdk21 /path/to/jdk25
```

The script creates temporary profile recordings with custom events, compares counts to each JDK's `jfr summary`, compares timestamps, durations and threads to Java `RecordingFile`, checks stacks, Unicode, numeric values and reports, rejects truncation and concatenates chunks. If the Wasm build exists it also validates Arrow batches for the combined recording in Node. Profile recordings and their archives can contain environment variables and system properties; keep them private. Only place deliberately shareable samples in `web/public`.

The archive test reads all tables through Python Vortex, checks custom numeric types and nulls, joins stack/thread references through DuckDB, and verifies failure cleanup and overwrite protection.

For a browser smoke test, open the generated `/?example` and wait for the SQL results. Run `tests/views.js` via `agent-browser --session "$SESSION" eval "$(cat tests/views.js)"`. It checks transfer totals, operation filters, caller/callee navigation, exception and class rows, thread lanes and zoom. Use a JDK with execution sampling enabled.
