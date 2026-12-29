"""Publish one exact, independently addressable search resource per active rule."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import PurePosixPath
import re
import urllib.parse
from project_index import digest
from protocol import ITEM_ROOT


def descriptor(items):
    return {PurePosixPath(path).stem: {'uri': ITEM_ROOT + '/' + path, 'sha256': digest(body)}
            for path, body in sorted(items.items())}


def delta(previous, current):
    return {
        'added': sorted(current.keys() - previous.keys()),
        'changed': sorted(k for k in current.keys() & previous.keys() if current[k] != previous[k]),
        'removed': sorted(previous.keys() - current.keys()),
    }


def verify(client, items, nodes):
    expected = {ITEM_ROOT + '/' + path: data for path, data in items.items()}
    found = {row['uri'] for row in nodes if not row.get('isDir', row.get('is_dir', False))
             and not row['uri'].rsplit('/', 1)[-1].startswith('.')}
    if found != set(expected):
        raise RuntimeError('Item inventory mismatch: ' + str(sorted(found ^ set(expected))[:5]))

    def check(uri):
        data = client.get('/api/v1/content/read', uri=uri, raw='true')
        body = data if isinstance(data, str) else data.get('content', data.get('text'))
        if not isinstance(body, str) or body.encode() != expected[uri]:
            raise RuntimeError('Item content mismatch: ' + uri)

    with ThreadPoolExecutor(max_workers=client.read_workers) as pool:
        list(pool.map(check, expected))


def verify_search(client, items):
    # Use public standard titles only, never user documents or model responses.
    for scope in sorted({path.rsplit('/', 1)[0] for path in items}):
        root = ITEM_ROOT + '/' + scope
        selected = {ITEM_ROOT + '/' + k: v for k, v in items.items()
                    if k.rsplit('/', 1)[0] == scope}
        title = re.search(r'^## [A-Z0-9-]+ (.+)$', next(iter(selected.values())).decode(), re.M)
        if not title:
            raise RuntimeError('Missing title in ' + scope)
        hits = client.request('POST', '/api/v1/search/find', {
            'query': title[1], 'target_uri': [root], 'limit': 24, 'level': 2})['resources']
        if not hits or any(hit.get('uri') not in selected for hit in hits):
            raise RuntimeError('Missing or unmapped search result: ' + scope)
        print(f'{scope}: verified {len(hits)} search results', flush=True)


def publish(client, before, items, wait, remove):
    current = descriptor(items)
    stale = {v['uri'] for v in before.values()} - {v['uri'] for v in current.values()}
    for uri in sorted(stale):
        if not re.fullmatch(re.escape(ITEM_ROOT) + r'/(?:projects/|stacks/)?[\w-]+/[A-Z0-9-]+\.md', uri):
            raise RuntimeError('Unexpected item removal: ' + uri)
        remove(uri)
    changes = [k for k, v in current.items() if before.get(k) != v]
    if not changes:
        return
    folders = {ITEM_ROOT}
    operations = []
    for code in changes:
        uri = current[code]['uri']
        name = uri[len(ITEM_ROOT) + 1:]
        parts = name.split('/')
        folders.update(ITEM_ROOT + '/' + '/'.join(parts[:i]) for i in range(1, len(parts)))
        operations.append({'uri': uri, 'mode': 'replace', 'content': items[name].decode()})
    for uri in sorted(folders):
        if client.request('GET', '/api/v1/fs/stat?' + urllib.parse.urlencode({'uri': uri}), missing_ok=True) is None:
            client.request('POST', '/api/v1/fs/mkdir', {'uri': uri})
    result = client.request('POST', '/api/v1/content/batch-write', {
        'root_uri': ITEM_ROOT, 'operations': operations, 'processing_mode': 'vectors_only',
        'wait': False, 'edit_source': 'agent'})
    wait(result)
