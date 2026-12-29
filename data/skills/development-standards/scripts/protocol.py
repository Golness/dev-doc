"""Fixed resource and repository format contract; not deployment settings."""

RESOURCE_ROOT = 'viking://resources/development-standards'
TARGET = RESOURCE_ROOT + '/current'
STATE_URI = RESOURCE_ROOT + '/sync-state.json'
SOURCE_MAP_URI = RESOURCE_ROOT + '/source-map.json'
REGISTER_FILE = 'rules-index.json'
REQUIRED_FILE = 'REQUIRED.md'
PUBLIC_FILES = ('README.md', 'RULES.md', 'GOVERNANCE.md', 'CHANGELOG.md')
PROJECT_INDEX_SCHEMA = 2
ITEM_ROOT = RESOURCE_ROOT + '/items'
