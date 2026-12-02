#!/usr/bin/env python3
"""Ownership — turn KSEI's monthly register of shareholders above 1% into one JSON
file the Ownership page reads (web/public/data/ownership.json).

Source: IDX/KSEI publish "Pemegang Saham di Atas 1%" once a month as an .xlsx on
idx.co.id. idx.co.id sits behind a Cloudflare challenge, so this reads the same
register as compiled into a SQLite snapshot by 0xrsydn/idx-cli (MIT) on its GitHub
releases. Public data: no Stockbit login, no server, no AWS.

TRUST: the snapshot's sha256 is checked against the manifest, which proves the
download is intact, not who made it (both come from the same release). The DB is
opened read-only and only queried with fixed SQL.

Output (compact, ~0.5 MB raw, much less gzipped):
  asOf, prevAsOf       the two latest month-end registers compared
  source               register title and link, snapshot version and sha256
  stocks   [[code, name], ...]
  holders  [name, ...]               one per entity, so a holder's stakes group across stocks
  types    [investor type, ...]
  rows     [[stock, holder, type, loc, sharesNow, bpsNow, sharesPrev, bpsPrev], ...]
           indexes into the lists above; loc 'L' local / 'F' foreign / '' unknown;
           bps = percent x 100; *Now null = no longer above 1%, *Prev null = new above 1%

If the snapshot cannot be fetched, --fallback-url (the live site's copy) is reused
so an outage upstream never deletes the page's data on the next deploy.

Usage: build.py --out web/public/data/ownership.json [--fallback-url URL]
"""
import argparse, hashlib, json, os, re, sqlite3, sys, tempfile, time, urllib.parse, urllib.request
from datetime import datetime, timezone

MANIFEST_URL = ('https://github.com/0xrsydn/idx-cli/releases/download/'
                'ownership-snapshot-current/ownership-snapshot-manifest.json')
ALLOWED_HOSTS = {'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'}
MAX_BYTES = 200 * 1024 * 1024
UA = 'jakarta-ledger-ownership/1'


def fetch(url, limit, tries=3, hosts=ALLOWED_HOSTS):
    """GET over https from an allowed host only (redirects included), size-capped, with retries."""
    def allowed(u):
        p = urllib.parse.urlsplit(u)
        return p.scheme == 'https' and p.hostname in hosts
    if not allowed(url):
        raise ValueError(f'refusing to fetch {url}')
    for attempt in range(1, tries + 1):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                if not allowed(r.geturl()):
                    raise ValueError(f'redirected to {r.geturl()}')
                data = r.read(limit + 1)
            if len(data) > limit:
                raise ValueError(f'{url} is larger than {limit} bytes')
            return data
        except Exception as e:
            if attempt == tries:
                raise
            print(f'fetch {url} failed ({e}); retrying', file=sys.stderr)
            time.sleep(5 * attempt)


def download_snapshot(workdir):
    manifest = json.loads(fetch(MANIFEST_URL, 1 << 20))
    snap = manifest['snapshot']
    if snap.get('kind') != 'sqlite' or snap.get('compression') not in (None, 'none'):
        raise ValueError(f"unexpected snapshot format {snap.get('kind')}/{snap.get('compression')}")
    data = fetch(snap['download_url'], MAX_BYTES)
    digest = hashlib.sha256(data).hexdigest()
    if digest != snap['sqlite_sha256']:
        raise ValueError(f"sha256 mismatch: got {digest}, manifest says {snap['sqlite_sha256']}")
    path = os.path.join(workdir, 'snapshot.sqlite')
    with open(path, 'wb') as f:
        f.write(data)
    return path, manifest


_LEGAL = re.compile(r'\b(PT|TBK|PERSERO|LTD|LIMITED|INC|CORP|CO|PTE|THE)\b')


def norm_name(raw):
    """A holder name with punctuation and legal-form words dropped:
    'PT. BUMI SERPONG DAMAI Tbk' and 'BUMI SERPONG DAMAI TBK PT' -> 'BUMI SERPONG DAMAI'."""
    s = re.sub(r'[^A-Z0-9 ]', ' ', raw.upper())
    s = ' '.join(_LEGAL.sub(' ', s).split())
    return s or raw.upper().strip()


def build(db_path, manifest):
    db = sqlite3.connect(f'file:{db_path}?mode=ro&immutable=1', uri=True)
    releases = db.execute(
        'SELECT sha256, as_of_date, source_url FROM ownership_releases ORDER BY as_of_date').fetchall()
    if not releases:
        raise ValueError('snapshot holds no releases')
    latest = releases[-1]
    prev = releases[-2] if len(releases) > 1 else None

    def lines(release):
        """KSEI's lines for one release, as filed: one per account, so a holder can have several."""
        if not release:
            return []
        q = db.execute('''
            SELECT t.code, t.name, h.raw_investor_name, h.entity_id,
                   h.investor_type, h.locality, h.total_shares, h.percentage_bps
              FROM ksei_holdings h
              JOIN tickers t ON t.id = h.ticker_id
             WHERE h.release_sha256 = ?''', (release[0],))
        return [dict(code=code, name=name, raw=raw, ent=ent, type=typ or '',
                     loc=loc if loc in ('L', 'F') else '', shares=int(shares), bps=int(bps))
                for code, name, raw, ent, typ, loc, shares, bps in q]

    now_lines, before_lines = lines(latest), lines(prev)

    # One holder, many spellings. KSEI's own names drift between months
    # ("BUMI SERPONG DAMAI TBK PT" -> "PT. BUMI SERPONG DAMAI Tbk"), and the
    # snapshot's entity resolution misses some of those (it gave that pair two
    # entities). So a holder is the union of everything linked by either the
    # snapshot's entity id or the normalized name.
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for v in before_lines + now_lines:
        n = ('n', norm_name(v['raw']))
        if v['ent'] is not None:
            parent[find(('e', v['ent']))] = find(n)
        else:
            find(n)
    group = lambda v: find(('n', norm_name(v['raw'])))

    def per_holder(ls):
        """{(ticker, holder): stake}: a holder's accounts in one stock added together, so
        a stake moved between two of its own accounts, or renamed, is not a trade.
        Name, type and local/foreign come from the holder's largest line."""
        out = {}
        for v in ls:
            k = (v['code'], group(v))
            a = out.get(k)
            if a is None:
                out[k] = dict(v)
                continue
            if v['shares'] > a['big']:
                a.update(raw=v['raw'], type=v['type'], loc=v['loc'])
            a['shares'] += v['shares']
            a['bps'] += v['bps']
            a['big'] = max(a['big'], v['shares'])
        return out

    for v in before_lines + now_lines:
        v['big'] = v['shares']
    now, before = per_holder(now_lines), per_holder(before_lines)

    stocks, stock_ix = [], {}
    holders, holder_ix = [], {}
    types, type_ix = [], {}

    def ix(table, index, key, value):
        if key not in index:
            index[key] = len(table)
            table.append(value)
        return index[key]

    names = {}
    for v in list(before.values()) + list(now.values()):  # latest name wins
        names[v['code']] = v['name'] or ''

    rows = []
    for k in list(now) + [k for k in before if k not in now]:
        cur, old = now.get(k), before.get(k)
        v = cur or old
        s = ix(stocks, stock_ix, v['code'], [v['code'], names[v['code']]])
        # One holder across stocks: its group, shown under the first (latest) spelling met.
        h = ix(holders, holder_ix, k[1], v['raw'])
        t = ix(types, type_ix, v['type'], v['type'])
        rows.append([s, h, t, v['loc'],
                     cur['shares'] if cur else None, cur['bps'] if cur else None,
                     old['shares'] if old else None, old['bps'] if old else None])

    stocks_sorted = sorted(range(len(stocks)), key=lambda i: stocks[i][0])
    remap = {old: new for new, old in enumerate(stocks_sorted)}
    for r in rows:
        r[0] = remap[r[0]]
    rows.sort(key=lambda r: (r[0], -(r[5] if r[5] is not None else -1), -(r[7] or 0)))

    src = manifest.get('source', {})
    snap = manifest.get('snapshot', {})
    return {
        'success': True,
        'asOf': latest[1],
        'prevAsOf': prev[1] if prev else None,
        'releases': [r[1] for r in releases],
        'generatedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'source': {
            'title': src.get('title'),
            'registerUrl': latest[2] or src.get('pdf_url'),
            'listingUrl': src.get('listing_page_url'),
            'snapshot': snap.get('version'),
            'sha256': snap.get('sqlite_sha256'),
            'compiledBy': 'https://github.com/0xrsydn/idx-cli',
        },
        'stocks': [stocks[i] for i in stocks_sorted],
        'holders': holders,
        'types': types,
        'rows': rows,
    }


def check(payload):
    """Refuse to publish something that is obviously not a full register."""
    n_now = sum(1 for r in payload['rows'] if r[5] is not None)
    if len(payload['stocks']) < 500 or n_now < 3000:
        raise ValueError(f"register looks incomplete: {len(payload['stocks'])} stocks, {n_now} stakes above 1%")
    if not payload['asOf'] or len(payload['asOf']) != 10:
        raise ValueError(f"bad asOf {payload['asOf']!r}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--out', required=True)
    ap.add_argument('--fallback-url', help="reuse this copy (the live site's) if the snapshot can't be fetched")
    args = ap.parse_args()

    try:
        with tempfile.TemporaryDirectory() as tmp:
            path, manifest = download_snapshot(tmp)
            payload = build(path, manifest)
        check(payload)
        body = json.dumps(payload, separators=(',', ':'), ensure_ascii=False)
        how = f"register as of {payload['asOf']} vs {payload['prevAsOf']}"
    except Exception as e:
        if not args.fallback_url:
            raise
        print(f'::warning::ownership snapshot unavailable ({e}); reusing {args.fallback_url}', file=sys.stderr)
        raw = fetch(args.fallback_url, MAX_BYTES, hosts={'finance.sulaksono.id'})
        payload = json.loads(raw)
        check(payload)
        body = raw.decode('utf-8')
        how = f"live copy, register as of {payload['asOf']}"

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, 'w', encoding='utf-8') as f:
        f.write(body)
    n_now = sum(1 for r in payload['rows'] if r[5] is not None)
    print(f"ownership: {len(payload['stocks'])} stocks, {n_now} stakes above 1%, {len(body) // 1024} KB ({how})")


if __name__ == '__main__':
    main()
