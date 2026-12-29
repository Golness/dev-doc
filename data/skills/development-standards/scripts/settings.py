"""Deployment configuration; CLI overrides JSON, project .env overrides OS env."""

import json
import math
import os
from pathlib import Path
import re
from urllib.parse import urlsplit


DEFAULTS = {
    'url': 'http://localhost:1933',
    'request_timeout': 50,
    'task_timeout': 900,
    'poll_interval': 2,
    'read_workers': 4,
}
PATH_FIELDS = ('repo', 'record')
IDENTITY_FIELDS = ('repo', 'account', 'user')
INTEGER_FIELDS = ('read_workers',)
NUMBER_FIELDS = ('request_timeout', 'task_timeout', 'poll_interval')
CONFIG_FIELDS = set(DEFAULTS) | set(PATH_FIELDS) | {'account', 'user'}
ENV_KEYS = {'AI_DEVELOPMENT_STANDARDS_CONFIG', 'AI_OPENVIKING_API_KEY'}


def project_environment(cwd):
    """Read only owned variables; accept literal values, no shell interpolation."""
    values = {key: os.environ[key] for key in ENV_KEYS if key in os.environ}
    path = cwd / '.env'
    if not path.is_file():
        return values
    for number, line in enumerate(path.read_text(encoding='utf-8-sig').splitlines(), 1):
        line = line.strip()
        if line.startswith('export '):
            line = line[7:].lstrip()
        key, separator, value = line.partition('=')
        key = key.strip()
        if key not in ENV_KEYS:
            continue
        if not separator:
            raise ValueError(f'Invalid owned environment variable at .env line {number}')
        value = value.strip()
        if value.startswith(('"', "'")):
            end = value.find(value[0], 1)
            if end < 0 or value[end + 1:].strip() and not value[end + 1:].strip().startswith('#'):
                raise ValueError(f'Invalid quoted value at .env line {number}')
            value = value[1:end]
        else:
            value = re.split(r'\s+#', value, maxsplit=1)[0].rstrip()
        values[key] = value
    return values


def configure(parser, args, cwd=None):
    cwd = (cwd or Path.cwd()).resolve()
    env = project_environment(cwd)
    config_path = args.config if args.config is not None else env.get('AI_DEVELOPMENT_STANDARDS_CONFIG')
    config = {}
    if config_path:
        config_path = Path(config_path).expanduser()
        if not config_path.is_absolute():
            config_path = cwd / config_path
        try:
            config = json.loads(config_path.read_text(encoding='utf-8-sig'))
        except json.JSONDecodeError:
            parser.error('Invalid JSON configuration; content omitted')
        if not isinstance(config, dict) or set(config) - CONFIG_FIELDS:
            parser.error('Configuration must be an object containing only documented fields')
        for key in PATH_FIELDS:
            if key in config:
                if not isinstance(config[key], str) or not config[key].strip():
                    parser.error(f'Configuration field {key} must be a nonempty path')
                path = Path(config[key]).expanduser()
                config[key] = path if path.is_absolute() else config_path.parent / path
    for key in CONFIG_FIELDS:
        value = getattr(args, key, None)
        if value is None:
            value = config.get(key, DEFAULTS.get(key))
        setattr(args, key, value)
    for key in IDENTITY_FIELDS:
        value = getattr(args, key)
        if value is None or not str(value).strip():
            parser.error(f'{key} is required via configuration or CLI')
    for key in ('url', 'account', 'user'):
        value = getattr(args, key)
        if not isinstance(value, str) or not value.strip() or any(c in value for c in '\r\n'):
            parser.error(f'{key} must be a nonempty single-line string')
    try:
        url = urlsplit(args.url)
        valid_url = url.scheme in ('http', 'https') and url.hostname and url.port != 0
        if not valid_url or url.username or url.password or url.query or url.fragment:
            parser.error('url must be HTTP(S) without embedded credentials, query or fragment')
    except ValueError:
        parser.error('Invalid service URL; value omitted')
    for key in INTEGER_FIELDS + NUMBER_FIELDS:
        value = getattr(args, key)
        expected = int if key in INTEGER_FIELDS else (int, float)
        if isinstance(value, bool) or not isinstance(value, expected) or not math.isfinite(value) or value <= 0:
            parser.error(f'{key} must be a positive finite ' + ('integer' if key in INTEGER_FIELDS else 'number'))
    for key in PATH_FIELDS:
        value = getattr(args, key)
        if value is not None:
            path = Path(value).expanduser()
            setattr(args, key, (path if path.is_absolute() else cwd / path).resolve())
    args.api_key = env.get('AI_OPENVIKING_API_KEY')
    return args
