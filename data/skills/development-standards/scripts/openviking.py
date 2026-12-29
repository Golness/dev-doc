"""Synchronize the current development standards, without content version numbers."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
import time
from datetime import datetime, timezone

from protocol import (TARGET, STATE_URI, SOURCE_MAP_URI, RESOURCE_ROOT,
                      REGISTER_FILE, REQUIRED_FILE, PUBLIC_FILES)
import project_index
import items as resources
from protocol import ITEM_ROOT
from settings import DEFAULTS, configure


class Client:
    def __init__(self, url, account, user, *, api_key=None, request_timeout=DEFAULTS['request_timeout'],
                 task_timeout=DEFAULTS['task_timeout'], poll_interval=DEFAULTS['poll_interval'],
                 read_workers=DEFAULTS['read_workers']):
        self.request_timeout = request_timeout
        self.task_timeout = task_timeout
        self.poll_interval = poll_interval
        self.read_workers = read_workers
        self.url = url.rstrip('/')
        # Local service listens on IPv4; avoid Windows localhost IPv6 retry delays.
        self.transport_url = self.url.replace('http://localhost:', 'http://127.0.0.1:', 1)
        self.headers = {'X-OpenViking-Account': account, 'X-OpenViking-User': user}
        if api_key:
            self.headers['X-API-Key'] = api_key

    def request(self, method, route, payload=None, missing_ok=False, binary=None, content_type=None, envelope=False):
        headers = dict(self.headers)
        data = binary
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        elif content_type:
            headers['Content-Type'] = content_type
        request = urllib.request.Request(self.transport_url + route, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=self.request_timeout) as response:
                result = json.load(response)
        except urllib.error.HTTPError as error:
            if missing_ok and error.code == 404:
                return None
            raise RuntimeError(f'HTTP {error.code}: {error.read().decode("utf-8", errors="replace")}') from None
        if result.get('status') == 'error':
            raise RuntimeError(json.dumps(result['error'], ensure_ascii=False))
        return result if envelope else result.get('result', result)

    def get(self, route, **query):
        if route != '/api/v1/fs/ls':
            return self.request('GET', route + '?' + urllib.parse.urlencode(query))
        entries = []
        query.setdefault('offset', 0)
        while True:
            page = self.request('GET', route + '?' + urllib.parse.urlencode(query), envelope=True)
            batch = page['result']
            if not isinstance(batch, list):
                raise RuntimeError('Unexpected directory listing response')
            entries.extend(batch)
            if not page.get('has_more'):
                return entries
            if not batch:
                raise RuntimeError('Directory pagination made no progress')
            query['offset'] += len(batch)


def save_record(path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(record, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temp.replace(path)


def package(repo):
    # Export registered sources and their required-entry ancestors only.
    repo = repo.resolve()
    register = json.loads((repo / REGISTER_FILE).read_text(encoding='utf-8'))['rules']
    sources = set()
    for entry in register:
        name = entry['path']
        relative = Path(name)
        if (relative.is_absolute() or ':' in name or '\\' in name
                or any(part in ('.', '..') or part.startswith('.') for part in name.split('/'))
                or relative.suffix.lower() != '.md'):
            raise RuntimeError('Unsafe registered source path: ' + name)
        source = repo / relative
        sources.add(source)
        for parent in source.parents:
            if parent == repo:
                break
            entrypoint = parent / REQUIRED_FILE
            if entrypoint.is_file():
                sources.add(entrypoint)
    sources.update(repo / name for name in PUBLIC_FILES if (repo / name).is_file())
    files = {}
    for source in sorted(sources):
        if not source.resolve().is_relative_to(repo):
            raise RuntimeError('Source resolves outside content repository: ' + str(source))
        files[source.relative_to(repo).as_posix()] = source.read_bytes()
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)
    return buffer.getvalue(), files


def hashes(files):
    return {name: hashlib.sha256(data).hexdigest() for name, data in sorted(files.items())}


def registry_hash(repo):
    return hashlib.sha256((repo / REGISTER_FILE).read_bytes()).hexdigest()


def task_errors(value):
    if isinstance(value, dict):
        if value.get('error_count', 0) or value.get('failed_files'):
            return True
        if value.get('status') in ('failed', 'cancelled', 'partial'):
            return True
        if value.get('error') or value.get('errors'):
            return True
        return any(task_errors(v) for v in value.values())
    if isinstance(value, list):
        return any(task_errors(v) for v in value)
    return False


def wait_task(client, result, record, path, label):
    task_id = find_task_id(result)
    if not task_id:
        if record.get('source_index', {}).get('result') == result:
            record['source_index']['task'] = result
            save_record(path, record)
        if task_errors(result):
            raise RuntimeError(f'{label}: errors: {result}')
        return result
    record['pending_task'] = task_id
    save_record(path, record)
    deadline = time.monotonic() + client.task_timeout
    last_status = None
    while time.monotonic() < deadline:
        task = client.request('GET', '/api/v1/tasks/' + urllib.parse.quote(task_id, safe=''))
        state = task.get('status')
        if state != last_status:
            print(f'{label}: {task_id} {state}', flush=True)
            last_status = state
        if state in ('completed', 'failed', 'cancelled'):
            record.setdefault('task_log', []).append({'label': label, 'task_id': task_id, 'status': state})
            if find_task_id(record.get('source_index', {}).get('result', {})) == task_id:
                record['source_index']['task'] = task
            record.pop('pending_task', None)
            save_record(path, record)
            if state != 'completed' or task_errors(task):
                raise RuntimeError(f'{label}: task failed or partially succeeded: ' + json.dumps(task, ensure_ascii=False))
            return task
        time.sleep(client.poll_interval)
    raise RuntimeError(f'{label}: timed out; task {task_id} may still be running. Retry sync to wait first.')


def upload_resource(client, blob, filename, target):
    boundary = '----Standards' + uuid.uuid4().hex
    upload = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
              'Content-Type: application/octet-stream\r\n\r\n').encode() + blob + f'\r\n--{boundary}--\r\n'.encode()
    result = client.request('POST', '/api/v1/resources/temp_upload', binary=upload,
                            content_type='multipart/form-data; boundary=' + boundary)
    return client.request('POST', '/api/v1/resources', {
        'temp_file_id': result['temp_file_id'], 'to': target, 'create_parent': True,
        'preserve_structure': True, 'wait': False, 'strict': True,
        'args': {},
        'reason': 'Synchronize current development standards without content versions',
        'instruction': '保留原文、稳定编号及适用范围，不扩大规范要求。',
        'tags': ['kind=development-standards', 'state=current'],
        'processing_mode': 'vectors_only'})


def write_state(client, record):
    root = RESOURCE_ROOT
    if client.request('GET', '/api/v1/fs/stat?' + urllib.parse.urlencode({'uri': root}), missing_ok=True) is None:
        client.request('POST', '/api/v1/fs/mkdir', {'uri': root})
    manifest = {key: record[key] for key in ('target_uri', 'status', 'updated_at')}
    operations = []
    if record['status'] == 'ready':
        map_uri = SOURCE_MAP_URI
        mapping = {'files': record['files'], 'verification': record['verification'],
                   'registry_sha256': record['registry_sha256']}
        mapping['project_index'] = record['project_index']
        mapping_text = json.dumps(mapping, ensure_ascii=False, separators=(',', ':')) + '\n'
        manifest['source_map_uri'] = map_uri
        manifest['content_sha256'] = hashlib.sha256(json.dumps(record['files'], sort_keys=True).encode()).hexdigest()
        manifest['source_map_sha256'] = hashlib.sha256(mapping_text.encode()).hexdigest()
        manifest['registry_sha256'] = record['registry_sha256']
        manifest['files_verified'] = record['verification']['files_verified']
        manifest['rules_mapped'] = len(record['verification']['rule_uri_map'])
        operations.append({'uri': map_uri, 'content': mapping_text, 'mode': 'replace'})
    else:
        manifest['message'] = record.get('error', 'Synchronization in progress; do not assume source consistency.')
    operations.append({'uri': STATE_URI, 'content': json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', 'mode': 'replace'})
    # Agent-authored metadata is read directly and is not included in semantic retrieval.
    return client.request('POST', '/api/v1/content/batch-write', {
        'root_uri': RESOURCE_ROOT, 'operations': operations,
        'defer_processing': True, 'wait': True, 'edit_source': 'agent'})


def delete_managed(client, uri):
    if not uri.startswith((TARGET + '/', ITEM_ROOT + '/')) or any(part in ('.', '..') for part in uri.split('/')):
        raise RuntimeError('Unsafe removal target: ' + uri)
    relative = uri.removeprefix('viking://resources/')
    route = '/webdav/resources/' + urllib.parse.quote(relative, safe='/')
    request = urllib.request.Request(client.transport_url + route, headers=client.headers, method='DELETE')
    try:
        with urllib.request.urlopen(request, timeout=client.request_timeout) as response:
            if response.status not in (200, 204):
                raise RuntimeError('Unexpected delete response')
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise RuntimeError(f'Delete failed: HTTP {error.code}') from None


def sync(args, client, repo, path):
    lock = path.parent / 'sync.lock'
    lock.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        raise RuntimeError('Sync lock exists; inspect its PID and active process before removing a stale lock.') from None
    os.write(fd, str(os.getpid()).encode())
    os.close(fd)
    record = None
    owned_record = False
    try:
        record = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {
            'target_uri': TARGET, 'service': args.url, 'account': args.account, 'user': args.user,
            'status': 'new', 'files': {}}
        validate_identity(args, record)
        if record.get('pending_task'):
            wait_task(client, {'task_id': record['pending_task']}, record, path, 'resume previous task')
        expected_registry = registry_hash(repo)
        blob, files = package(repo)
        expected = hashes(files)
        projects, items = project_index.load_bundle(args, repo, files, record)
        current = resources.descriptor(items)
        previous = record.get('items', {})
        item_delta = resources.delta(previous, current)
        moved = any(previous[k]['uri'] != current[k]['uri'] for k in item_delta['changed'])
        if (item_delta['removed'] or moved) and not args.prune:
            raise RuntimeError('Removed or moved managed items need --prune after review.')
        projects_changed = projects != record.get('project_index')
        old = record.get('files', {})
        changed = [name for name in files if old.get(name) != expected[name]]
        removed = sorted(set(old) - set(files))
        if removed and not args.prune:
            raise RuntimeError('Removed managed files need --prune after review: ' + ', '.join(removed))
        exists = client.request('GET', '/api/v1/fs/stat?' + urllib.parse.urlencode({'uri': TARGET}), missing_ok=True)
        registry_changed = record.get('registry_sha256') != expected_registry
        previous_index = record.get('source_index', {})
        indexes_incomplete = (task_errors(previous_index.get('task', {}))
                              or bool(previous_index.get('retry_directories'))
                              or (find_task_id(previous_index.get('result', {})) and 'task' not in previous_index))
        no_change = (exists is not None and not changed and not removed and not registry_changed
                     and current == previous and not projects_changed and not indexes_incomplete and record.get('status') == 'ready')
        if no_change:
            print('No source changes against local record; skipped imports, verification and index writes. Remote drift not checked.', flush=True)
            return
        owned_record = True
        record.update(status='updating', updated_at=datetime.now(timezone.utc).isoformat())
        record.pop('error', None)
        record.pop('search_verification', None)  # Old canned search results do not certify this sync.
        save_record(path, record)
        write_state(client, record)
        initial_import = exists is None or not old
        if items or previous:
            resources.publish(client, previous, items,
                              lambda result: wait_task(client, result, record, path, 'items'),
                              lambda uri: delete_managed(client, uri))
            resources.verify(client, items, remote_entries(client, ITEM_ROOT))
            if items and current != previous:
                resources.verify_search(client, items)
        record['items'] = current
        save_record(path, record)
        if initial_import:
            result = upload_resource(client, blob, 'development-standards.zip', TARGET)
            record['import'] = result
            wait_task(client, result, record, path, 'initial import')
        else:
            for name in changed:
                topic = TARGET + '/' + Path(name).with_suffix('').as_posix()
                print('Refreshing ' + name, flush=True)
                result = upload_resource(client, files[name], Path(name).name, topic)
                wait_task(client, result, record, path, name)
                record['files'][name] = expected[name]
                save_record(path, record)
            for name in removed:
                delete_managed(client, TARGET + '/' + Path(name).with_suffix('').as_posix())
        record['files'] = expected
        record['last_delta'] = {'changed': changed, 'removed': removed, 'registry_changed': registry_changed}
        save_record(path, record)
        verify(client, record, path, repo, incremental=not initial_import)
        index_sources(client, record, path, repo)
        record['verification']['items'] = current
        record['last_delta']['items'] = item_delta
        if project_index.load_bundle(args, repo, files, record) != (projects, items):
            raise RuntimeError('Project index changed during sync; retry before marking ready.')
        if hashes(package(repo)[1]) != expected or registry_hash(repo) != expected_registry:
            raise RuntimeError('Local sources changed while syncing; retry before marking ready.')
        record['registry_sha256'] = expected_registry
        record['last_delta']['projects'] = project_index.changes(record.get('project_index'), projects)
        record['project_index'] = projects
        record.update(status='ready', updated_at=datetime.now(timezone.utc).isoformat())
        write_state(client, record)
        save_record(path, record)
        print(json.dumps({'status': 'ready', 'project_index': project_index.summary(projects), 'target': TARGET, 'changed_files': len(changed),
                          'removed_files': len(removed), 'rules_mapped': record['verification'].get('rules_mapped', len(record['verification']['rule_uri_map']))}, ensure_ascii=False), flush=True)
    except Exception as error:
        if record is not None and owned_record:
            record.update(status='failed', error=str(error), updated_at=datetime.now(timezone.utc).isoformat())
            save_record(path, record)
            try:
                write_state(client, record)
            except Exception:
                pass
        raise
    finally:
        lock.unlink()


def validate_identity(args, record):
    if (record['service'].rstrip('/'), record['account'], record['user'], record['target_uri']) != (args.url.rstrip('/'), args.account, args.user, TARGET):
        raise RuntimeError('Record identity or target mismatch; refusing to mutate another source.')


def find_task_id(data):
    if isinstance(data, dict):
        if data.get('task_id'):
            return data['task_id']
        for value in data.values():
            found = find_task_id(value)
            if found:
                return found
    return None


def walk_entries(data):
    if isinstance(data, dict):
        if isinstance(data.get('uri'), str):
            yield data
        for value in data.values():
            yield from walk_entries(value)
    elif isinstance(data, list):
        for item in data:
            yield from walk_entries(item)


def remote_entries(client, target):
    def children(uri):
        return client.get('/api/v1/fs/ls', uri=uri, recursive='false',
                          output='original', node_limit=1000, sort_by='name')

    pending, visited, entries = [target], {target}, {}
    with ThreadPoolExecutor(max_workers=client.read_workers) as pool:
        while pending:
            pages = list(pool.map(children, pending))
            pending = []
            for page in pages:
                for node in walk_entries(page):
                    uri = node['uri']
                    if not uri.startswith(target + '/'):
                        continue
                    entries[uri] = node
                    if node.get('isDir', node.get('is_dir', False)) and uri not in visited:
                        visited.add(uri)
                        pending.append(uri)
    return list(entries.values())


def rule_uris(value):
    return [value] if isinstance(value, str) else value


def verify(client, record, path, repo, incremental=False, *, persist=True):
    target = record['target_uri']
    nodes = list(walk_entries(remote_entries(client, target)))
    _, files = package(repo)
    current_hashes = hashes(files)
    if current_hashes != record['files']:
        raise RuntimeError('Local inputs changed; run sync before verify.')
    candidates = {node['uri'] for node in nodes
                  if not node.get('isDir', node.get('is_dir', False)) and node['uri'].endswith('.md')
                  and node['uri'].startswith(target + '/')}
    previous = record.get('verification', {}) if incremental else {}
    mapping, pending, errors = {}, {}, []
    for name in files:
        prefix = target + '/' + Path(name).with_suffix('').as_posix() + '/'
        possible = [uri for uri in candidates if uri == target + '/' + name or uri.startswith(prefix)]
        possible.sort(key=lambda uri: [int(part) if part.isdigit() else part
                                       for part in re.split(r'(\d+)', uri)])
        if not possible:
            errors.append(f'{name}: no original content/chunks found')
            continue
        mapping[name] = possible
        if (previous.get('verified_files', {}).get(name) != current_hashes[name]
                or previous.get('uri_map', {}).get(name) != possible):
            pending[name] = possible
    if errors:
        raise RuntimeError('\n'.join(errors))

    def read_original(uri):
        result = client.get('/api/v1/content/read', uri=uri, raw='true')
        body = result if isinstance(result, str) else result.get('content', result.get('text'))
        if not isinstance(body, str):
            raise RuntimeError('Unexpected read response for ' + uri)
        return uri, body.replace(chr(13) + chr(10), chr(10))

    with ThreadPoolExecutor(max_workers=client.read_workers) as pool:
        originals = dict(pool.map(read_original, sorted({uri for uris in pending.values() for uri in uris})))

    def normalize(text):
        # Importers rewrite Markdown links and whitespace between chunks.
        text = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', text)
        return re.sub(r'\s+', ' ', text).strip()

    for name, uris in pending.items():
        prefix = target + '/' + Path(name).with_suffix('').as_posix() + '/'
        compact = re.sub(r'\s+', '', normalize(''.join(originals[uri] for uri in uris)))
        for line in files[name].decode('utf-8-sig').splitlines():
            if not line.strip() or re.fullmatch(r'<a id="[^"]+"></a>', line):
                continue
            heading = re.fullmatch(r'#{1,6} (.+)', line)
            if heading and any(
                    node.get('isDir', node.get('is_dir', False))
                    and node['uri'].startswith(prefix)
                    and normalize(node.get('name', '')) == normalize(heading.group(1))
                    for node in nodes):
                continue
            if re.sub(r'\s+', '', normalize(line)) not in compact:
                errors.append(f'{name}: missing/changed original line {line[:100]}')
    if errors:
        raise RuntimeError('\n'.join(errors))
    register = json.loads((repo / REGISTER_FILE).read_text(encoding='utf-8'))['rules']
    # Reading every source chunk covers a rule even if the importer splits its heading or body.
    rule_map = {entry['id']: mapping[entry['path']] for entry in register}
    record['verification'] = {
        'files_verified': len(mapping), 'rules_mapped': len(rule_map), 'uri_map': mapping,
        'remote_chunks': sum(len(uris) for uris in mapping.values()), 'rule_uri_map': rule_map,
        'verified_files': current_hashes, 'files_read': sorted(pending),
    }
    if persist:
        save_record(path, record)
    print(json.dumps({'files_verified': len(mapping), 'files_read': len(pending),
                      'rules_mapped': len(rule_map)}, ensure_ascii=False))


def index_sources(client, record, path, repo, failed_only=False):
    """Build source-derived L0/L1 indexes without depending on a summarization model."""
    if not record.get('verification'):
        raise RuntimeError('Run verify before building source-derived indexes')
    previous = record.get('source_index', {})
    previous_id = find_task_id(previous.get('result', {}))
    if previous_id and ('task' not in previous or record.get('pending_task') == previous_id):
        try:
            wait_task(client, previous['result'], record, path, 'previous indexes')
        except RuntimeError:
            if record.get('pending_task') or not task_errors(previous.get('task', {})):
                raise
    target = record['target_uri']
    tree = remote_entries(client, target)
    directories = {row['uri'] for row in walk_entries(tree) if row.get('isDir', row.get('is_dir', False))}
    directories.add(target)
    retry_directories = set(previous.get('retry_directories', []))
    if failed_only or task_errors(previous.get('task', {})):
        task = previous.get('task', {})
        failures = task.get('result', {}).get('queue_status', {}).get('Embedding', {}).get('errors', [])
        for failure in failures:
            uri = failure.get('uri', '')
            if uri.endswith(('/.abstract.md', '/.overview.md')):
                uri = uri.rsplit('/', 1)[0]
            if uri in directories:
                retry_directories.add(uri)
        if failed_only and not retry_directories:
            raise RuntimeError('No failed index directories in the recorded index task; inspect its task ID and error details.')
        if not retry_directories:
            retry_directories.add(target)
    retry_directories &= directories
    if failed_only:
        if not retry_directories:
            raise RuntimeError('Recorded failed index directories no longer exist under the current target.')
        directories &= retry_directories
    register = json.loads((repo / REGISTER_FILE).read_text(encoding='utf-8'))['rules']
    mapping = record['verification']['uri_map']
    rule_map = record['verification']['rule_uri_map']
    operations = []
    summary_uris = [directory + '/' + filename for directory in sorted(directories)
                    for filename in ('.abstract.md', '.overview.md')]
    def read_summary(uri):
        old = client.request('GET', '/api/v1/content/read?' + urllib.parse.urlencode({'uri': uri, 'raw': 'true'}), missing_ok=True)
        return uri, old if isinstance(old, str) or old is None else old['content']
    with ThreadPoolExecutor(max_workers=client.read_workers) as pool:
        existing_summaries = dict(pool.map(read_summary, summary_uris))
    # System summaries may only be edited if already present. Item search uses
    # exact L2 resources and never depends on optional directory summaries.
    record['unavailable_summary_count'] = sum(v is None for v in existing_summaries.values())
    if record['unavailable_summary_count']:
        print('Server-owned summaries absent:', record['unavailable_summary_count'])
    for directory in sorted(directories):
        relevant = [entry for entry in register if any(uri.startswith(directory + '/') for uri in rule_uris(rule_map[entry['id']]))]
        sources = {name: uris for name, uris in mapping.items() if any(uri.startswith(directory + '/') for uri in uris)}
        if not relevant and not sources:
            continue
        label = directory[len(target):].strip('/') or 'development-standards'
        scopes = sorted({entry['scope'] for entry in relevant if entry.get('scope')})
        scope = ('登记范围：' + '、'.join(scopes) + '。' if scopes else '') + '适用条件及例外以原文为准。'
        abstract = label + '。' + scope + ' '
        abstract += '；'.join(entry['id'] + ' ' + entry['title'] for entry in relevant[:4])
        if not relevant:
            abstract += '；'.join(sources)
        abstract = abstract[:700]
        lines = ['# ' + label, '', scope, '', '索引来源：development-standards 当前原文；由同步脚本确定性提取。完整条款以原文为准。', '', '## 原文入口', '']
        for name, uris in sources.items():
            lines.append('- ' + name + ': ' + uris[0])
        if relevant:
            lines.extend(['', '## 条款索引', ''])
        # Navigation indexes contain titles and links, not copies of rule bodies.
        for entry in relevant[:50]:
            lines.extend(['### ' + entry['id'] + ' ' + entry['title'], '',
                          *['原文：' + uri for uri in rule_uris(rule_map[entry['id']])], ''])
        if len(relevant) > 50:
            lines.extend(['本页索引条目已限量，请沿主题目录读取完整规则。', ''])
        overview = '\n'.join(lines)
        # Keep embedding inputs bounded, including directory-wide catalogues.
        if len(overview) > 3000:
            overview = overview[:2900].rsplit('\n', 1)[0]
            overview += '\n\n更多原文及分块见 source-map.json。'
        for filename, content in (('.abstract.md', abstract), ('.overview.md', overview)):
            uri = directory + '/' + filename
            old = existing_summaries[uri]
            if old is None or old == content + '\n':
                continue
            operations.append({'uri': uri, 'content': content + '\n', 'mode': 'replace',
                               'expected_sha256': hashlib.sha256(old.encode()).hexdigest(),
                               'tags': ['kind=development-standards', 'state=current']})
    retries = sorted(retry_directories)
    if not operations and not retries:
        print('Indexes unchanged; skipped.')
        return

    def run_index(result, strategy, count):
        if record.get('source_index'):
            record.setdefault('index_history', []).append(record['source_index'])
        record['source_index'] = {'strategy': strategy, 'operations': count, 'failed_only': failed_only,
                                  'retry_directories': list(retries), 'result': result}
        save_record(path, record)
        wait_task(client, result, record, path, 'source indexes')

    if operations:
        result = client.request('POST', '/api/v1/content/batch-write', {'root_uri': target, 'operations': operations,
                                 'processing_mode': 'vectors_only', 'wait': False, 'edit_source': 'agent'})
        run_index(result, 'deterministic-source-overviews', len(operations))
    while retries:
        directory = retries[0]
        result = client.request('POST', '/api/v1/content/reindex', {
            'uri': directory, 'mode': 'vectors_only', 'force': True,
            'recursive': directory == target and not failed_only, 'wait': False})
        run_index(result, 'vectors-only-retry', 0)
        retries.pop(0)
        record['source_index']['retry_directories'] = list(retries)
        save_record(path, record)
    print(json.dumps(record['source_index'], ensure_ascii=False, indent=2))


def verify_publication(args, client, record, path, repo):
    def read(uri):
        result = client.get('/api/v1/content/read', uri=uri, raw='true')
        text = result if isinstance(result, str) else result.get('content', result.get('text'))
        if not isinstance(text, str):
            raise RuntimeError('Unexpected metadata response for ' + uri)
        return text

    files = package(repo)[1]
    registry = registry_hash(repo)
    projects, items = project_index.load_bundle(args, repo, files, record)
    expected = hashes(files)
    content_digest = hashlib.sha256(json.dumps(expected, sort_keys=True).encode()).hexdigest()
    state_text = read(STATE_URI)
    state = json.loads(state_text, object_pairs_hook=project_index.unique_object)
    if (not isinstance(state, dict) or state.get('status') != 'ready'
            or state.get('target_uri') != TARGET or state.get('source_map_uri') != SOURCE_MAP_URI
            or state.get('content_sha256') != content_digest
            or state.get('files_verified') != len(expected)
            or state.get('registry_sha256') != registry):
        raise RuntimeError('Remote publication is not ready or does not match the local registry.')
    raw = read(SOURCE_MAP_URI)
    if hashlib.sha256(raw.encode()).hexdigest() != state.get('source_map_sha256'):
        raise RuntimeError('Published source map digest mismatch.')
    mapping = json.loads(raw, object_pairs_hook=project_index.unique_object)
    if (not isinstance(mapping, dict) or mapping.get('registry_sha256') != registry
            or mapping.get('files') != expected
            or json.dumps(mapping.get('project_index'), sort_keys=True) != json.dumps(projects, sort_keys=True)):
        raise RuntimeError('Published sources or project index differ from the validated repository.')
    checked = dict(record)
    verify(client, checked, path, repo, persist=False)
    if items:
        resources.verify(client, items, remote_entries(client, ITEM_ROOT))
    checked['verification']['items'] = resources.descriptor(items)
    verification = mapping.get('verification')
    if (not isinstance(verification, dict)
            or state.get('rules_mapped') != checked['verification']['rules_mapped']
            or any(verification.get(key) != checked['verification'][key]
                   for key in ('uri_map', 'rule_uri_map', 'items'))):
        raise RuntimeError('Published source or rule mappings differ from remote chunks.')
    if (read(STATE_URI) != state_text or registry_hash(repo) != registry
            or hashes(package(repo)[1]) != expected):
        raise RuntimeError('Publication or local inputs changed during verification.')
    save_record(path, checked)
    print(json.dumps({'verified': True, 'project_index': project_index.summary(projects)}))


def plan(args, repo, path):
    """Preview exported file differences against the local record, without I/O to the service."""
    record = json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
    if record is not None:
        validate_identity(args, record)
    files = package(repo)[1]
    expected = hashes(files)
    projects, items = project_index.load_bundle(args, repo, files, record or {})
    old = record.get('files', {}) if record else {}
    print(json.dumps({
        'service': args.url, 'account': args.account, 'user': args.user,
        'target_uri': TARGET, 'record_status': record.get('status') if record else None,
        'project_index': project_index.summary(projects),
        'item_changes': resources.delta((record or {}).get('items', {}), resources.descriptor(items)),
        'scene_changes': project_index.scene_changes((record or {}).get('project_index'), projects),
        'project_changes': project_index.changes((record or {}).get('project_index'), projects),
        'baseline': 'local record (may contain incomplete sync); not a remote audit',
        'changed': [name for name in expected if expected[name] != old.get(name)],
        'removed': sorted(set(old) - set(expected)),
        'registry_changed': (record or {}).get('registry_sha256') != registry_hash(repo),
        'unchanged_files': sum(old.get(name) == digest for name, digest in expected.items()),
    }, ensure_ascii=False, indent=2))



def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['plan', 'sync', 'status', 'verify', 'index'])
    parser.add_argument('--config', type=Path, help='Confirmed deployment JSON; otherwise AI_DEVELOPMENT_STANDARDS_CONFIG')
    parser.add_argument('--repo', type=Path, help='Standards content repository; never inferred from this tool directory')
    parser.add_argument('--url')
    parser.add_argument('--account', help='Confirmed OpenViking account')
    parser.add_argument('--user', help='Confirmed OpenViking user')
    parser.add_argument('--record', type=Path)
    parser.add_argument('--project-validator', type=Path,
                        help='Trusted standards scripts/validate.py with --export-items JSON output')
    parser.add_argument('--failed-only', action='store_true')
    parser.add_argument('--prune', action='store_true', help='Remove managed resources for deleted local files')
    for option in ('request_timeout', 'task_timeout', 'poll_interval'):
        parser.add_argument('--' + option.replace('_', '-'), type=float)
    for option in ('read_workers',):
        parser.add_argument('--' + option.replace('_', '-'), type=int)
    args = configure(parser, parser.parse_args())
    repo = args.repo.resolve()
    identity = (args.url.rstrip('/'), args.account, args.user)
    slot = hashlib.sha256('\n'.join(identity).encode()).hexdigest()[:16]
    path = args.record or Path.home() / '.openviking/development-standards' / slot / 'current.json'
    if args.command == 'plan':
        plan(args, repo, path)
        return
    client = Client(args.url, args.account, args.user, api_key=args.api_key,
                    request_timeout=args.request_timeout, task_timeout=args.task_timeout,
                    poll_interval=args.poll_interval, read_workers=args.read_workers)
    if args.command == 'sync':
        sync(args, client, repo, path)
        return
    record = json.loads(path.read_text(encoding='utf-8'))
    validate_identity(args, record)
    if args.command == 'status':
        keys = ('status', 'updated_at', 'target_uri', 'pending_task', 'error', 'last_delta')
        status = {key: record.get(key) for key in keys}
        status['project_index'] = project_index.summary(record.get('project_index'))
        print(json.dumps(status, ensure_ascii=False, indent=2))
    elif args.command == 'verify':
        verify_publication(args, client, record, path, repo)
    elif args.command == 'index':
        index_sources(client, record, path, repo, args.failed_only)


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
