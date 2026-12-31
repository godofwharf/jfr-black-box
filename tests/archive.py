# /// script
# dependencies = ["vortex-data==0.99.0", "pyarrow==27.0.0", "duckdb==2.0.1"]
# ///
"""Verify the Rust writer with the independent Python reader and the JDK consumer."""
from collections import Counter
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

import vortex as vx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from query_archive import connect


def verify(root, expected, counts):
    manifest = json.loads((root / 'manifest.json').read_text())
    actual = Counter()
    for table in manifest['tables']:
        data = vx.open(str(root / table['path'])).to_arrow().read_all()
        assert data.num_rows == table['rows']
        if table['group'] == 'events':
            actual[table['name']] += data.num_rows
        if table['name'] == 'example.Order':
            assert str(data.schema.field('amount').type) == 'int64'
            assert 'fields' not in data.schema.names
    assert counts == actual
    with connect(root) as db:
        retrieved = db.sql('''
            SELECT o.chunk_id, o.amount, o.start_ns, o.duration_ns, t.javaName, o.region,
                   method_name.string, class_name.string
            FROM events."example.Order" o
            JOIN constants."java.lang.Thread" t ON t.chunk_id=o.chunk_id AND t.pool_id=o.eventThread
            JOIN constants."jdk.types.StackTrace" s ON s.chunk_id=o.chunk_id AND s.pool_id=o.stackTrace
            JOIN constants."jdk.types.Method" m ON m.chunk_id=o.chunk_id AND m.pool_id=s.frames[1].method
            JOIN constants."java.lang.Class" c ON c.chunk_id=o.chunk_id AND c.pool_id=m.type
            JOIN constants."jdk.types.Symbol" method_name ON method_name.chunk_id=o.chunk_id AND method_name.pool_id=m.name
            JOIN constants."jdk.types.Symbol" class_name ON class_name.chunk_id=o.chunk_id AND class_name.pool_id=c.name
            ORDER BY o.chunk_id, o.amount
        ''').fetchall()
        assert retrieved == sorted(expected)
        rows = db.sql('''SELECT valid, delta, small, requests, large, ratio, temperature,
                                missing, label, jfr_chunk_id FROM events."example.Measurement"''').fetchall()
        assert rows == [(True, -7, -2000, 123456, 9007199254740993, 0.125, -2.75, None, 'λ😀', 42)] * manifest['chunks']
        assert db.sql('SELECT count(*) FROM metadata.chunks').fetchall() == [(manifest['chunks'],)]
    print(f"Verified {len(actual)} event types, {len(retrieved)} stack/thread joins, {len(manifest['tables'])} tables")


if len(sys.argv) < 2:
    sys.exit('usage: uv run tests/archive.py JDK_HOME ...')
with TemporaryDirectory() as tmp:
    directory = Path(tmp)
    combined = directory / 'mixed.jfr'
    archive = directory / 'recording.vx'
    expected = []
    counts = Counter()
    for chunk, home in enumerate(sys.argv[1:], 1):
        tools = Path(home) / 'bin'
        source = directory / 'input.jfr'
        subprocess.run([tools / 'java', 'tests/Fixture.java', source], check=True)
        summary = subprocess.check_output([tools / 'jfr', 'summary', source], text=True)
        for line in summary.splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[1].isdigit() and int(parts[1]) and parts[0].lower() not in ('jdk.metadata', 'jdk.checkpoint'):
                counts[parts[0]] += int(parts[1])
        for line in source.with_suffix('.tsv').read_text().splitlines():
            amount, start, duration, thread = line.split('\t')
            expected.append((chunk, int(amount), int(start), int(duration), thread,
                             '東京' if int(amount) % 2 else 'Paris', 'main', 'Fixture'))
        with combined.open('ab') as out:
            out.write(source.read_bytes())
    cmd = ['target/debug/jfr-black-box', 'vortex', combined, archive]
    subprocess.run(cmd, check=True)
    assert subprocess.run(cmd, capture_output=True).returncode != 0
    verify(archive, expected, counts)
    with combined.open('ab') as out:
        out.write(b'FLR')
    failed = directory / 'partial.vx'
    assert subprocess.run([*cmd[:-1], failed], capture_output=True).returncode != 0
    assert not failed.exists() and not list(directory.glob('.jfr-black-box-*'))
