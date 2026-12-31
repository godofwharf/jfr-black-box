"""Run with one or more JDK home directories after cargo build."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


def run(*args):
    return subprocess.check_output(args, text=True)


cli = Path('target/debug/jfr-black-box')
if not sys.argv[1:]:
    sys.exit('usage: python3 tests/compat.py JDK_HOME ...')
with TemporaryDirectory() as tmp:
    recording = Path(tmp) / 'test.jfr'
    combined = Path(tmp) / 'combined.jfr'
    for home in sys.argv[1:]:
        tools = Path(home) / 'bin'
        run(tools / 'java', 'tests/Fixture.java', recording)
        expected = {}
        for line in run(tools / 'jfr', 'summary', recording).splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[1].isdigit() and int(parts[1]) and parts[0].lower() not in ('jdk.metadata', 'jdk.checkpoint'):
                expected[parts[0]] = int(parts[1])
        actual = {k: int(n) for k, n in (line.split() for line in run(cli, 'summary', recording).splitlines())}
        assert actual == expected, actual.items() ^ expected.items()
        rows = [json.loads(line) for line in run(cli, 'export', recording).splitlines()]
        assert len(rows) == sum(expected.values())
        orders = [row['fields'] for row in rows if row['event_type'] == 'example.Order']
        assert len(orders) == 10000 and sum(o['amount'] for o in orders) == 49995000
        assert {o['region'] for o in orders} == {'Paris', '東京'}
        reference = recording.with_suffix('.tsv').read_text().splitlines()
        observed = [f"{r['fields']['amount']}\t{r['start_ns']}\t{r['duration_ns']}\t{r['thread_name']}" for r in rows if r['event_type'] == 'example.Order']
        assert sorted(reference) == sorted(observed)
        assert all(r['stack_trace'].splitlines()[0].startswith('Fixture.main(')
                   for r in rows if r['event_type'] == 'example.Order')
        report = run(cli, 'report', recording)
        assert '<svg' in report and 'example.Order' in report and '10000' in report
        bad = Path(tmp) / 'short.jfr'
        bad.write_bytes(recording.read_bytes()[:-1])
        assert subprocess.run([cli, 'summary', bad], capture_output=True).returncode != 0
        with combined.open('ab') as out:
            out.write(recording.read_bytes())
        print(home, len(actual), 'types,', len(rows), 'events matched')
    assert f'example.Order\t{10000 * len(sys.argv[1:])}\n' in run(cli, 'summary', combined)
    if Path('web/public/jfr_black_box.wasm').exists():
        subprocess.run(['node', 'tests/wasm.js', combined, str(len(sys.argv)-1)], check=True)
