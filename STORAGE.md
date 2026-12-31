# Storage measurements

Vortex is the only supported archive format. The browser reads JFR directly. Default Vortex prioritizes read performance; compact mode prioritizes size. The historical comparisons below explain the choice of typed tables and compact mode.

## Native archive

The native `vortex` feature writes the full schema of each recorded event and constant type, including nested stack frame arrays. It uses the Rust Vortex 0.99.0 compact strategy. With a fresh JDK 25 recording of 300,000 orders and 842 JVM events, the 39 Vortex files and manifest totaled **1,198,918 bytes** (1,004,632 bytes for the order table). The CLI's flat Parquet export was 2,923,844 bytes. These are actual application outputs with different layouts and reference handling. This measurement does not isolate the compression codecs. File sizes here exclude filesystem allocation overhead.

```sh
cargo build --release --features vortex
java tests/Fixture.java target/orders.jfr --benchmark
target/release/jfr-black-box vortex target/orders.jfr target/orders.vx
uv run tools/query_archive.py target/orders.vx 'SELECT region, count(*), sum(amount) FROM events."example.Order" GROUP BY 1'
```

The archive is a directory and the output path must be unused.

## Historical format comparison

Before removing Parquet support, we rewrote identical Arrow data through PyArrow 27.0.0 and Vortex 0.99.0, verified every column on readback and compared event counts and durations using DuckDB 2.0.1.

## JDK 25 fixture, 300,852 rows

300,000 generated orders with independently recorded timestamps and pseudorandom amounts and regions, plus 852 JVM events. Exact counts and timings depend on the JVM and machine. File sizes below are bytes; linked and typed totals include the separate stack table.

| Layout | Parquet, codec off | Parquet, Zstd | Vortex default | Vortex compact |
|---|---:|---:|---:|---:|
| Flat | 8,664,829 | 3,257,937 | 7,094,396 | 1,736,576 |
| Stack IDs | 8,617,448 | 3,213,539 | 7,054,716 | 1,697,428 |
| Stack IDs + typed order fields | 5,934,889 | 2,834,975 | 2,168,452 | 997,580 |

The Rust CLI's original flat Zstd file was 2,926,761 bytes. Parquet writer and row group settings affect results even with the same codec. The table uses PyArrow with 65,536 rows per group. Turning off its codec still permits dictionary and other column encodings.

The flat layout stores event-specific data as `MAP(VARCHAR,VARCHAR)`. A separate file containing only this map took 5,625,528 bytes in default Vortex. Moving `amount`, `eventThread` and `stackTrace` into integers and `region` into a dedicated string column exposes repeated values and numeric patterns to column encoders. Other events retain their original maps. The benchmark verifies that each order has exactly the four expected keys and that numeric string conversion round-trips. A production implementation should derive types from each recording's metadata.

Replacing repeated stack strings with integer IDs and a lookup table cut the in-memory Arrow footprint from 360.5 MB to 43.3 MB. Disk savings were much smaller because both writers already compress repeated strings. The typed layout used 30.1 MB in Arrow. These numbers are logical Arrow buffer sizes, not process memory measurements.

## Cross-checks

- Repeating a 13,826-event profile 20 times: flat Parquet Zstd 1,854,023 bytes, Vortex default 7,486,568, compact 1,613,064. Repeated chunks exaggerate redundancy and should not stand in for production recordings.
- A separate `javac` profile with 4,716 JVM events and no orders: flat Parquet Zstd 123,713 bytes, Vortex default 330,192, compact 112,312. This recording is too small to generalize from.
- Native `summary` processed 3,711 copies of one profile piped into `/dev/stdin` (2,147,885,979 bytes, 51,308,286 events) in 4.66 seconds with 10,747,904 bytes maximum resident set size on macOS. This measures header scanning and type counting. It excludes field projection, storage conversion and browser ingestion.
