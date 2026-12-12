#!/usr/bin/env python3
"""Opt-in large-ledger check. Use an optimized local gateway and disposable synthetic data."""
import argparse
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import time
from urllib.parse import urlencode

from verify_admin import ADMIN, document, login, request, running_admin
from verify_admin_live import dial, frame
from verify_keys import create

DAY = 86400
SPAN = 84 * DAY
COUNT = 1_000_000
BATCH = 10_000
MIB = 1024 * 1024


def seed(root, key, end):
    path = root / 'state/core.sqlite'
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('PRAGMA user_version').fetchone() == (19,)
        assert not db.execute('SELECT 1 FROM attempts LIMIT 1').fetchone()
        # One busy key is intentional. A plan that uses its lifetime key index
        # for a page or an admission check will visit one million old attempts.
        for base in range(0, COUNT, BATCH):
            if shutil.disk_usage(root).free < 1536 * MIB:
                raise RuntimeError('Insufficient space for the next synthetic batch')
            db.execute("""WITH RECURSIVE series(n) AS
                (SELECT :first UNION ALL SELECT n+1 FROM series WHERE n<:last)
                INSERT INTO attempts(id,principal,key_id,namespace,identity,window_id,policy_version,
                    pricing_version,reserved,state,admission_json,usage_json,estimated,outcome_json,
                    created_at_epoch,request_id)
                SELECT printf('a%07d',n),'synthetic',:key,'synthetic','i','w','v1','v1',1,'settled',
                    json_object('mode','generation','model','synthetic-text','client',
                        json_object('kind','exec','version','1.0.'||(n%61),'transport','http')),
                    '{"completeness":"complete","inputTokens":4,"outputTokens":2,"cachedTokens":1,"estimatedMicros":13}',13,
                    json_object('kind','succeeded','firstEventMilliseconds',n%1000,
                        'firstTokenMilliseconds',n%1000+1,'totalMilliseconds',1400),
                    :end-1-((:total-n)*:span/:total),printf('r%07d',n)
                FROM series""", dict(first=base+1, last=base+BATCH, key=key, end=end, total=COUNT, span=SPAN))
            db.commit()
        assert db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0
        assert db.execute('SELECT COUNT(*) FROM attempts').fetchone() == (COUNT,)
        print('Synthetic ledger', COUNT, 'attempts', path.stat().st_size // MIB, 'MiB', flush=True)


def count_since(end, start):
    seconds = max(0, min(SPAN, end - start))
    return (COUNT * seconds + SPAN - 1) // SPAN


def check_windows(f, key, end):
    def read(endpoint, **params):
        query = '?' + urlencode(params) if params else ''
        start = time.monotonic()
        reply = request(f.ports['admin'], 'GET', '/api/usage' + endpoint + query,
                        headers={'Authorization': 'Bearer ' + ADMIN})
        print(endpoint or '/history', 'key' if 'key' in params else 'all', reply[0],
              round(1000 * (time.monotonic() - start)), 'ms', flush=True)
        return document(reply)

    read('/options')
    read('/headroom')
    usage = read('/keys')
    assert usage['keys'][0]['lastUsedAtUnixSeconds'] == end - 1
    assert usage['keys'][0]['admitted'] == count_since(end, usage['startUnixSeconds'])
    days = read('/daily', days=31)['buckets']
    for day in days:
        at = day['atUnixSeconds']
        count = count_since(end, at) - count_since(end, at + DAY)
        assert day['requests'] == day['succeeded'] == count
        assert day['metrics']['estimatedMicros'] == (str(13 * count) if count else None)

    for span in (1, 7, 31):
        print('Window', span, 'days')
        window = dict(start=end - span * DAY, end=end)
        count = count_since(end, window['start'])
        # A full cycle contains each latency once. The remaining observations
        # at the newest end of the sequence are compared by exact rank.
        expected = sorted((COUNT - i) % 1000 for i in range(count))[(95 * count - 1) // 100]
        for scope in (window, dict(window, key=key)):
            totals = read('', **scope)['totals']
            assert totals['admitted'] == count
            assert totals['metrics']['estimatedMicros'] == str(13 * count)
            assert totals['p95FirstEventMilliseconds'] == expected
        versions = read('/breakdown', by='clientVersion', **window)['rows']
        assert sum(r['requests'] for r in versions) == count
        assert sum(int(r['metrics']['inputTokens']) for r in versions) == 4 * count
        performance = read('/performance', **window)
        assert performance['truncated'] and performance['overall']['tokenP95'] == 950
        page = read('', key=key, pageOnly='true', limit=100, **window)
        assert [r['requestID'] for r in page['rows']] == [f'r{i:07}' for i in range(COUNT, COUNT - 100, -1)]


def check_live(f, secret, end):
    def send():
        start = time.monotonic()
        status = request(f.ports['data'], 'POST', '/v1/responses',
                         dict(model='synthetic-text', input='synthetic', stream=False),
                         headers={'Authorization': 'Bearer ' + secret})[0]
        print('New request', status, round(1000 * (time.monotonic() - start)), 'ms', flush=True)
        assert status == 200

    # Send one new request after subscribing so the observed delta is unambiguous.
    cookie, _ = login(f)
    status, sock = dial(f, cookie)
    assert status == 101
    with closing(sock):
        sock.settimeout(12)
        initial = frame(sock)
        assert initial['kind'] == 'snapshot'
        sections = initial['sections']
        assert all(sections[k]['freshness'] == 'fresh' for k in ('daily', 'keys', 'inFlight', 'headroom'))
        start = time.monotonic()
        send()
        while time.monotonic() - start < 10:
            change = frame(sock)
            assert 'close' not in change
            sections.update(change.get('sections', {}))
            day = sections['daily']['data']['buckets'][-1]
            keys = sections['keys']['data']
            expected = count_since(end, keys['startUnixSeconds']) + 1
            if day['succeeded'] == keys['keys'][0]['succeeded'] == expected:
                print('PASS live daily and key totals after new settlement',
                      round(1000 * (time.monotonic() - start)), 'ms')
                return
        raise AssertionError('Missing live update')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', type=Path, required=True)
    args = parser.parse_args()
    if not __debug__:
        parser.error('Run with assertions enabled')
    with running_admin(args.binary.resolve(strict=True), account_master=True, admin_live=True) as fixture:
        key, secret = create(fixture.ports['admin'], principal='synthetic')
        fixture.secrets.append(secret)
        end = int(time.time()) // 3600 * 3600
        seed(fixture.root, key['id'], end)
        check_windows(fixture, key['id'], end)
        check_live(fixture, secret, end)
