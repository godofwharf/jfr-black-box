# /// script
# dependencies = ["vortex-data==0.99.0", "pyarrow==27.0.0", "duckdb==2.0.1"]
# ///
"""Register local Black Box Vortex datasets in DuckDB for trusted analytical SQL."""
import argparse
from collections import defaultdict
import json
from pathlib import Path

import duckdb
import vortex as vx


def connect(directory):
    root = Path(directory).resolve(strict=True)
    manifest = json.loads((root / 'manifest.json').read_text())
    if manifest['version'] != 1:
        raise ValueError('Unsupported Black Box archive version')
    db = duckdb.connect()
    views = defaultdict(list)
    for table in manifest['tables']:
        path = (root / table['path']).resolve(strict=True)
        if not path.is_relative_to(root):
            raise ValueError('Table escapes archive')
        alias = f"part_{int(table['id'])}"
        db.register(alias, vx.open(str(path)).to_dataset())
        views[table['group'], table['name']].append(f'SELECT * FROM {alias}')
    for group in ['metadata', 'events', 'constants']:
        db.execute(f'CREATE SCHEMA {group}')
    for (group, name), parts in views.items():
        if group not in {'metadata', 'events', 'constants'}:
            raise ValueError('Invalid archive group')
        quoted = name.replace('"', '""')
        db.execute(f'CREATE VIEW {group}."{quoted}" AS ' + ' UNION ALL BY NAME '.join(parts))
    return db


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('query', nargs='?', default='SELECT type_name, sum(rows) AS n FROM metadata.types GROUP BY 1 ORDER BY 2 DESC')
    args = parser.parse_args()
    with connect(args.directory) as connection:
        connection.sql(args.query).show()
