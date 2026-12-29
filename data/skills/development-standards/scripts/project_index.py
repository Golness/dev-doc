"""Project index transport. The standards repository owns declaration expansion."""
import difflib
import hashlib
import tempfile
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from protocol import PROJECT_INDEX_SCHEMA, REGISTER_FILE, REQUIRED_FILE


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON key: ' + key)
        result[key] = value
    return result


def _check(condition, context):
    if not condition:
        raise RuntimeError('Invalid project index: ' + context)


def _check_project(name, row, rules, files):
    _check(re.fullmatch(r'[a-zA-Z0-9_-]+', name), name)
    _check(isinstance(row, dict) and set(row) == {'scopes', 'required', 'stages', 'readAlso'}
           and isinstance(row['scopes'], list) and isinstance(row['stages'], dict)
           and set(row['stages']) == {'design', 'coding', 'review'}
           and isinstance(row['readAlso'], dict), name)
    own = 'projects/' + name
    scopes = row['scopes']
    _check(own in scopes, name + ': missing own scope')
    for scope in scopes:
        _check(isinstance(scope, str) and scope not in {'projects', 'stacks'}
               and (scope == own or re.fullmatch(
                   r'(?:stacks/)?[a-zA-Z0-9_-]+', scope))
            and scope + '/' + REQUIRED_FILE in files, f'{name}: unknown scope {scope}')
    _check(len(scopes) == len(set(scopes)), name + ': duplicate scope')
    active = {code for code, rule in rules.items()
              if rule.get('status') == 'active' and rule['path'] in files
              and any(rule['path'].startswith(scope + '/') for scope in scopes)}

    def codes(values, allowed):
        _check(isinstance(values, list) and all(isinstance(i, str) and i in allowed for i in values)
               and len(set(values)) == len(values), name + ': invalid or repeated id')
        return set(values)

    required = codes(row['required'], active)
    covered = set(required)
    for data in row['stages'].values():
        _check(isinstance(data, dict) and set(data) == {'eligible', 'scenes'}
               and isinstance(data['scenes'], list), name + ': stage')
        allowed = codes(data['eligible'], active - required)
        covered.update(allowed)
        seen = set()
        for scene in data['scenes']:
            _check(isinstance(scene, dict) and set(scene) == {'when', 'ids'}
                   and isinstance(scene['when'], str) and scene['when'].strip()
                   and scene['when'] not in seen and codes(scene['ids'], allowed), name + ': scene')
            seen.add(scene['when'])
    _check(covered == active, name + ': incomplete stage coverage')
    for code, refs in row['readAlso'].items():
        _check(code in active and codes(refs, active - {code}), name + ': reading')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def load_bundle(args, repo, files, record):
    """Only execute an explicitly selected repository validator, never one from .env."""
    validator = getattr(args, 'project_validator', None)
    root = repo.resolve()
    entries = {path for path in files if path.startswith('projects/') and path.endswith('/' + REQUIRED_FILE)}
    expected = {path.split('/')[1] for path in entries if path.count('/') == 2}
    local = {item.parent.name for item in (root / 'projects').glob('*/' + REQUIRED_FILE)}
    missing_sources = local - expected
    _check(not missing_sources, 'project entries outside export: ' + ', '.join(sorted(missing_sources)))
    if not validator:
        if expected or any(r.get('status') == 'active' for r in json.loads((root / REGISTER_FILE).read_bytes())['rules']) or (record.get('project_index') or {}).get('projects'):
            raise RuntimeError('Project entries require --project-validator <trusted scripts/validate.py>.')
        return {'schema': PROJECT_INDEX_SCHEMA, 'projects': {}}, {}

    script = Path(validator).resolve(strict=True)
    if script != root / 'scripts' / 'validate.py':
        raise RuntimeError('Expected the confirmed standards repository scripts/validate.py')
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {'SYSTEMROOT', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'PATH'}}
    with tempfile.TemporaryDirectory() as folder:
        return _export(repo, script, env, files, expected, Path(folder) / 'items')


def _export(root, script, env, files, expected, directory):
    try:
        result = subprocess.run(
            [sys.executable, '-I', '-B', '-X', 'utf8', str(script), '--export-items', str(directory)],
            cwd=root, env=env, stdin=subprocess.DEVNULL, capture_output=True,
            timeout=60, encoding='utf-8')
    except subprocess.TimeoutExpired as error:
        raise RuntimeError('Project validator timed out') from error
    if result.returncode:
        raise RuntimeError('Project validator failed: ' + (result.stderr or result.stdout)[-2000:])
    try:
        bundle = json.loads(result.stdout, object_pairs_hook=unique_object)
        _check(isinstance(bundle, dict) and set(bundle) == {
            'project_index', 'files', 'items', 'registry_sha256'}, 'export schema')
        _check(bundle['files'] == {k: digest(v) for k, v in files.items()}
               and bundle['registry_sha256'] == digest((root / REGISTER_FILE).read_bytes()), 'source drift')
        index = bundle['project_index']
    except ValueError as error:
        raise RuntimeError(
            'Expected --export-items JSON from scripts/validate.py. The repository validator '
            'must return the expanded project index, not a validation summary. '
            'Check project index support before publishing. ' + str(error)) from error
    _check(isinstance(index, dict) and set(index) == {'schema', 'projects'}
           and type(index['schema']) is int and index['schema'] == PROJECT_INDEX_SCHEMA
           and isinstance(index['projects'], dict), 'schema or projects')
    missing = expected - index['projects'].keys()
    _check(not missing, 'missing declared projects ' + ', '.join(sorted(missing)))
    registry = json.loads((root / REGISTER_FILE).read_text(encoding='utf-8'))['rules']
    rules = {item['id']: item for item in registry}
    _check(len(rules) == len(registry), 'duplicate rule registration')
    for name, row in index['projects'].items():
        _check('projects/' + name + '/' + REQUIRED_FILE in files, 'unknown project ' + name)
        _check_project(name, row, rules, files)
    items = {}
    active = {k for k, row in rules.items() if row.get('status') == 'active'}
    _check(isinstance(bundle['items'], dict) and set(bundle['items']) == active, 'active items')
    for code, row in sorted(bundle['items'].items()):
        path = rules[code]['path']
        scope = '/'.join(path.split('/')[:2 if path.startswith(('projects/', 'stacks/')) else 1])
        name = f'{scope}/{code}.md'
        source = directory / name
        _check(re.fullmatch('[A-Z][A-Z0-9-]+', code) and isinstance(row, dict)
               and row.get('path') == name and source.resolve().is_relative_to(directory.resolve())
               and not source.is_symlink(), 'invalid path ' + code)
        data = source.read_bytes()
        _check(digest(data) == row.get('sha256') and ('## ' + code + ' ') in data.decode('utf8')
               and b'```rule-meta' not in data, 'invalid item ' + code)
        items[name] = data
    return index, items


def summary(index):
    if index is None:
        return {'schema': None, 'project_count': 0}
    return {'schema': index['schema'], 'project_count': len(index['projects'])}


def changes(before, after):
    previous = (before or {}).get('projects', {})
    current = (after or {}).get('projects', {})
    result = {}
    for name in sorted(previous.keys() | current.keys()):
        old, new = previous.get(name, {}), current.get(name, {})
        if old == new:
            continue
        delta = {}
        for key in ('scopes', 'required'):
            a, b = set(old.get(key, [])), set(new.get(key, []))
            if a != b:
                delta[key] = {'added': sorted(b - a), 'removed': sorted(a - b)}
        for key in ('stages', 'readAlso'):
            left, right = old.get(key, {}), new.get(key, {})
            changed = [k for k in sorted(left.keys() | right.keys()) if left.get(k) != right.get(k)]
            if changed:
                delta[key] = changed
        if delta:
            result[name] = delta
    return result


def scene_changes(before, after):
    """Only suggest wording for maintenance. Matching never consumes these hints."""
    previous = (before or {}).get('projects', {})
    changes = {}
    for name, project in after['projects'].items():
        for stage, current in project['stages'].items():
            old = previous.get(name, {}).get('stages', {}).get(stage, {})
            left, right = ({s['when']: s['ids'] for s in group.get('scenes', [])}
                           for group in (old, current))
            updates = {}
            for scene in sorted(left.keys() | right.keys()):
                if left.get(scene) == right.get(scene):
                    continue
                row = {'before': left.get(scene, []), 'after': right.get(scene, [])}
                if scene not in left:
                    neighbors = sorted((right.keys() | left.keys()) - {scene})
                    close = difflib.get_close_matches(scene, neighbors, n=3, cutoff=0.77)
                    if close:
                        row['similar'] = close
                updates[scene] = row
            if updates:
                changes.setdefault(name, {})[stage] = updates
    return changes
