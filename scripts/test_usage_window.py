#!/usr/bin/env python3
"""Measure complete usage windows on a private synthetic v19 ledger, without real subscriptions."""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3
import time
from urllib.parse import urlencode

from verify_admin import ADMIN, document, request, running_admin
from verify_keys import create
from verify_protocol import latest


def seed(fixture, count, start):
    _, secret = create(fixture.ports['admin'], principal='synthetic-scale')
    fixture.secrets.append(secret)
    result = request(fixture.ports['data'], 'POST', '/v1/responses',
                     {'model': 'synthetic-text', 'input': 'synthetic', 'stream': False},
                     headers={'Authorization': 'Bearer ' + secret, 'User-Agent': 'codex_exec/0.177.3 (synthetic)'})
    assert result[0] == 200
    path = fixture.root / 'state/core.sqlite'
    latest(path, 'settled')
    # The real attempt remains outside the last complete 24-hour window. Clone its
    # shape, varying the request ID, timestamp, client version and observed latency.
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute('PRAGMA user_version').fetchone() == (19,)
        columns = [row[1] for row in db.execute('PRAGMA table_info(attempts)')]
        values = {
            'id': "'scale-attempt-' || printf('%07d',n)",
            'request_id': "'scale-request-' || printf('%07d',n)",
            'created_at_epoch': '?2 + CAST(86398.0*n/?1 AS INTEGER)',
            'outcome_json': "json_set(outcome_json,'$.firstTokenMilliseconds',n%1000+1,'$.totalMilliseconds',2000)",
            'admission_json': "json_set(admission_json,'$.client.version','1.0.' || (n%61))",
        }
        assert set(values).issubset(columns)
        projection = ','.join(values.get(c, c) for c in columns)
        db.execute(f"""WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n<?1)
            INSERT INTO attempts ({','.join(columns)})
            SELECT {projection} FROM series CROSS JOIN (SELECT * FROM attempts LIMIT 1)""", (count, start))
        db.commit()
        # A bulk insert can exceed the WAL pressure threshold by itself.
        assert db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0


def verify(binary, count):
    end = int(time.time()) // 3600 * 3600
    start = end - 86400
    with running_admin(binary, account_master=True) as fixture:
        seed(fixture, count, start)

        def read(endpoint='', **params):
            query = urlencode(dict(start=start, end=end, **params))
            before = time.monotonic()
            reply = request(fixture.ports['admin'], 'GET', '/api/usage' + endpoint + '?' + query,
                            headers={'Authorization': 'Bearer ' + ADMIN})
            if not params.get('after') or reply[0] != 200:
                elapsed = round(1000 * (time.monotonic() - before))
                print(endpoint or '/history', params.get('by', ''), reply[0], elapsed, 'ms', flush=True)
            return document(reply)

        totals = read(limit=10)['totals']
        assert totals['admitted'] == count
        versions = read('/breakdown', by='clientVersion')['rows']
        assert len(versions) == 51 and versions[-1]['other'] and versions[-1]['groups'] == 11
        assert sum(group['requests'] for group in versions) == count
        clients = read('/breakdown', by='client')['rows']
        assert len(clients) == 1 and clients[0]['name'] == 'exec' and clients[0]['metrics'] == totals['metrics']
        assert not read('/breakdown', by='fault')['rows']
        filtered = read('/breakdown', by='model', client='exec', clientVersion='1.0.0')['rows']
        assert len(filtered) == 1 and filtered[0]['requests'] == count // 61
        performance = read('/performance')
        assert performance['truncated'] and performance['overall']['requests'] == 10000
        assert performance['overall']['tokenP95'] == 950
        assert sum(t['values']['requests'] for t in performance['trend']) == 10000

        # Page through the same cap as the browser, with ties in the second field
        # at high density. Checking every ID also catches duplicates and skipped rows.
        cursor = {}
        for page in range(100):
            result = read(pageOnly='true', limit=100, **cursor)
            assert set(result) == {'rows', 'nextCursor'} and result['nextCursor']
            top = count - 100 * page
            expected = [f'scale-request-{n:07}' for n in range(top, top - 100, -1)]
            assert [r['requestID'] for r in result['rows']] == expected
            cursor = dict(after=result['nextCursor'])
        print(f'PASS: {count} rows, full aggregates, 61 versions, recent 10000 samples and 100 cursor pages')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', required=True, type=Path)
    parser.add_argument('--rows', type=int, default=20000, help='Number of synthetic attempts (10001..100000)')
    args = parser.parse_args()
    if not __debug__ or not 10001 <= args.rows <= 100000:
        parser.error('Enable assertions and choose 10001 to 100000 rows.')
    verify(args.binary.resolve(strict=True), args.rows)
