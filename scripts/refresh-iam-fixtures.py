#!/usr/bin/env python3
"""
Refresh proposals for the customer role's pinned IAM data (Compute Optimizer PR-1b;
founder rulings on Q5, Dec 7). Run by a human; never run in CI, never commits, never
writes inside the repository: every write goes through write_outside_repository, which
refuses any path whose physical folder is the repository or inside it (founder ruling
F1, Dec 8; see outside_repository).

What it reads (public documentation only, https://docs.aws.amazon.com/; no AWS API
call, no credentials):
  - the Service Authorization Reference (SAR): its table of contents, then the
    "Actions, resources, and condition keys" page of every service prefix that the
    pinned managed policies name (some prefixes span several pages);
  - the AWS managed policy reference pages for SecurityAudit and ViewOnlyAccess.

What it compares, against the committed files in backend/src/__tests__/fixtures/iam/:
  - managed-policy fixtures (SecurityAudit-v*.json, ViewOnlyAccess-v*.json): the live
    default version and its actions;
  - sar-snapshot.json: every action and access level for those prefixes;
  - managed-policy-classification.json: actions with no reviewed entry, and recorded
    SAR levels that no longer match;
  - managed-policy-wildcard-baseline.json: what each managed-policy wildcard expands to.

Action names are compared case-insensitively, as IAM does, through normalize_action
(founder ruling Q5, PR-1b part 1 fix round; the jest twin is
backend/src/__tests__/helpers/iam-action-name.ts): a case-only spelling change is not a
change, and two spellings of one action with different values are reported as a
conflict, never merged. Normalization is for comparison only; proposals keep the
spellings AWS prints.

It prints a triage report and exits 1 when anything moved (0 when nothing did). With
--out DIR (a directory outside the repository) it also writes the proposed files there
for a human to review, classify and copy in by hand. It never edits the classification
or the wildcard baseline's decisions: a new action or a new wildcard match needs a
reviewed entry, which CI (managed-policy-drift.static.test.ts) requires before it passes.

Usage:
  python3 scripts/refresh-iam-fixtures.py [--cache DIR] [--offline] [--out DIR]
    --cache DIR   keep fetched pages in DIR (outside the repository) and reuse them
    --offline     parse only what --cache already holds; fetch nothing
    --out DIR     write proposed fixtures to DIR (outside the repository)
Exit status: 0 nothing moved, 1 drift found (see the report), 2 setup or fetch error.
"""
import hashlib
import html as htmllib
import json
import os
import re
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
FIXTURES = REPO_ROOT / 'backend' / 'src' / '__tests__' / 'fixtures' / 'iam'
DOCS = 'https://docs.aws.amazon.com/'
SAR_BASE = DOCS + 'service-authorization/latest/reference/'
SAR_TOC = SAR_BASE + 'toc-contents.json'
MANAGED_BASE = DOCS + 'aws-managed-policy/latest/reference/'
MANAGED_POLICIES = ('SecurityAudit', 'ViewOnlyAccess')
LEVELS = ('List', 'Read', 'Write', 'Permissions management', 'Tagging')


class SetupError(Exception):
    pass


# --------------------------------------------------------------------------- writing (the only write path)

def outside_repository(path) -> Path:
    """The physical location `path` names, or SetupError when that is REPO_ROOT or anywhere inside it.

    os.path.realpath resolves a relative path against the working directory, every "..", and every symlink in
    the part that exists. That location and each of its parents that exists is then compared with REPO_ROOT by
    os.path.samefile (same device and inode), never by text: a differently cased path on a case-insensitive
    volume, a symlink into the repository or another mount of the same folder is still the repository. The
    part that does not exist yet is created only under the nearest existing parent, which has passed. An
    existing file with another hard link is refused too: one of its names could be in the repository."""
    real = Path(os.path.realpath(path))
    found = False
    for p in (real, *real.parents):
        if os.path.exists(p):
            found = True
            if os.path.samefile(p, REPO_ROOT):
                raise SetupError(f'refusing to write {path}: it must be outside the repository, and {p} is the repository folder')
        elif found:
            raise SetupError(f'refusing to write {path}: {p} disappeared while it was checked')
    if not found:
        raise SetupError(f'refusing to write {path}: no part of it exists')
    if os.path.isfile(real) and os.stat(real).st_nlink > 1:
        raise SetupError(f'refusing to write {path}: it has another hard link, which could be inside the repository')
    return real


def write_outside_repository(path, text=None) -> Path:
    """The script's one write path (founder ruling F1, Dec 8; managed-policy-drift.static.test.ts scans the
    script and fails on any write-capable call anywhere else). Checks `path` with outside_repository first;
    then writes `text` to it (UTF-8, replacing the file, never following a symlink in its place), or with no
    text makes it as a directory, with any missing parents. Returns the checked physical path."""
    target = outside_repository(path)
    if text is None:
        target.mkdir(parents=True, exist_ok=True)
        return outside_repository(target)
    if not target.parent.is_dir():
        raise SetupError(f'refusing to write {path}: {target.parent} is not a directory')
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(text)
    return target


# --------------------------------------------------------------------------- fetching

def fetch(url: str, cache: Path | None, offline: bool) -> str:
    """One public documentation page. Only docs.aws.amazon.com, over HTTPS, certificates verified (curl)."""
    if not url.startswith(DOCS):
        raise SetupError(f'refusing to fetch {url}: only {DOCS} is read')
    name = re.sub(r'[^A-Za-z0-9._-]', '_', url[len(DOCS):])
    cached = cache / name if cache else None
    if cached and cached.exists():
        return cached.read_text(encoding='utf-8')
    if offline:
        raise SetupError(f'--offline and {url} is not in the cache')
    run = subprocess.run(['curl', '-sS', '--fail', '--proto', '=https', '--max-time', '60', '-A', 'Mozilla/5.0 (docs reader)', url],
                         capture_output=True, text=True)
    if run.returncode != 0:
        raise SetupError(f'fetching {url} failed: {run.stderr.strip()[:200]}')
    if cached:
        write_outside_repository(cached, run.stdout)
    return run.stdout


# --------------------------------------------------------------------------- SAR parsing

def sar_pages_by_prefix(toc_text: str) -> dict:
    """prefix -> [page, ...] from the SAR's table of contents ("Service name (prefix)")."""
    pages: dict = {}

    def walk(node):
        for child in node.get('contents', []) or []:
            match = re.search(r'\(([^()]+)\)\s*$', child.get('title', ''))
            href = child.get('href', '')
            if match and href.startswith('list_') and href.endswith('.html'):
                pages.setdefault(normalize_action(match.group(1).strip()), []).append(href)
            walk(child)

    walk(json.loads(toc_text))
    return {p: sorted(set(v)) for p, v in pages.items()}


class _Tables(HTMLParser):
    """Collects the SAR page's action tables: rows of cells, each cell's text and any action anchor."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.heading = ''
        self.in_heading = False
        self.tables = []
        self.table = None
        self.row = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ('h1', 'h2', 'h3'):
            self.in_heading, self.heading = True, ''
        elif tag == 'table':
            self.table = {'heading': ' '.join(self.heading.split()), 'rows': []}
        elif tag == 'tr' and self.table is not None:
            self.row = []
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = {'text': '', 'action': None, 'rowspan': int(a.get('rowspan') or 1)}
        elif tag == 'span' and self.cell is not None:
            match = re.search(r'-action-(.+)$', a.get('id') or '')
            if match:
                self.cell['action'] = match.group(1)

    def handle_endtag(self, tag):
        if tag in ('h1', 'h2', 'h3'):
            self.in_heading = False
        elif tag in ('td', 'th') and self.cell is not None and self.row is not None:
            self.cell['text'] = ' '.join(self.cell['text'].split())
            self.row.append(self.cell)
            self.cell = None
        elif tag == 'tr' and self.row is not None and self.table is not None:
            self.table['rows'].append(self.row)
            self.row = None
        elif tag == 'table' and self.table is not None:
            self.tables.append(self.table)
            self.table = None

    def handle_data(self, data):
        if self.in_heading:
            self.heading += data
        if self.cell is not None:
            self.cell['text'] += data + ' '


def parse_sar_page(page_html: str, page: str) -> dict:
    """{prefix, actions: {Name: {level, permissionOnly, resourceTypes, description}}} for one SAR page."""
    match = re.search(r'service prefix: <code[^>]*>([^<]+)</code>', page_html)
    if not match:
        raise SetupError(f'{page}: no "service prefix" on the page')
    prefix = normalize_action(htmllib.unescape(match.group(1)).strip())
    parser = _Tables()
    parser.feed(page_html)
    actions: dict = {}
    for table in parser.tables:
        permission_only = table['heading'].startswith('Permission-only actions')
        if not (permission_only or table['heading'].startswith('Actions defined by')):
            continue
        header = [c['text'] for c in table['rows'][0]] if table['rows'] else []
        if header[:1] != ['Actions'] or 'Access level' not in header or 'Description' not in header:
            raise SetupError(f'{page}: unexpected action table header {header}')
        col = {name: header.index(name) for name in header}
        resource_col = next(i for i, h in enumerate(header) if h.startswith('Resource types'))
        current = None
        for row in table['rows'][1:]:
            if row and row[0]['action']:
                name = row[0]['action']
                if len(row) != len(header):
                    raise SetupError(f'{page}: {name}: {len(row)} cells, header has {len(header)}')
                # The current layout can give two levels, e.g. "Tagging, Write"; kept as printed.
                level = row[col['Access level']]['text']
                if not level or any(part not in LEVELS for part in level.split(', ')):
                    raise SetupError(f'{page}: {name}: unknown access level {level!r}')
                if row[0]['text'] != name:
                    raise SetupError(f'{page}: anchor {name} but cell text {row[0]["text"]!r}')
                if name in actions:
                    raise SetupError(f'{page}: {name} listed twice')
                current = actions[name] = {
                    'level': level,
                    'permissionOnly': permission_only,
                    'resourceTypes': [row[resource_col]['text']] if row[resource_col]['text'] else [],
                    'description': row[col['Description']]['text'],
                }
            elif current is not None and row:
                # A continuation row of a rowspan action: its own resource type (and condition keys).
                text = row[0]['text']
                if text:
                    current['resourceTypes'].append(text)
            else:
                raise SetupError(f'{page}: a row before any action')
    return {'prefix': prefix, 'actions': actions}


def sar_snapshot(prefixes: list, cache: Path | None, offline: bool) -> dict:
    """prefix -> {pages, actions: {Name: level}, permissionOnly: [...]}; a prefix with no SAR page maps to None."""
    pages = sar_pages_by_prefix(fetch(SAR_TOC, cache, offline))
    out: dict = {}
    for prefix in sorted(prefixes):
        if prefix not in pages:
            out[prefix] = None
            continue
        merged: dict = {}
        for page in pages[prefix]:
            parsed = parse_sar_page(fetch(SAR_BASE + page, cache, offline), page)
            if parsed['prefix'] != prefix:
                raise SetupError(f'{page}: the table of contents says {prefix}, the page says {parsed["prefix"]}')
            for name, row in parsed['actions'].items():
                if name in merged and merged[name]['level'] != row['level']:
                    raise SetupError(f'{prefix}:{name}: two pages give different access levels')
                merged[name] = row
        out[prefix] = {'pages': pages[prefix], 'actions': merged}
    return out


def compact(snapshot: dict) -> dict:
    """The committed form: per prefix, its pages, each action's level ('P:' marks permission-only)."""
    return {
        prefix: None if entry is None else {
            'pages': [SAR_BASE + p for p in entry['pages']],
            'actions': {name: ('P:' if row['permissionOnly'] else '') + row['level'] for name, row in sorted(entry['actions'].items())},
        }
        for prefix, entry in sorted(snapshot.items())
    }


# --------------------------------------------------------------------------- managed policies

def managed_policy_page(name: str, cache: Path | None, offline: bool) -> dict:
    """{version, document} from the AWS managed policy reference page (current default version only)."""
    page = fetch(MANAGED_BASE + f'{name}.html', cache, offline)
    version = re.search(r'Policy version:\s*(v\d+)\s*\(default\)', re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', page)))
    for match in re.finditer(r'<pre[^>]*>(.*?)</pre>', page, re.S):
        text = htmllib.unescape(re.sub(r'<[^>]+>', '', match.group(1)))
        try:
            document = json.loads(text)
        except json.JSONDecodeError:
            continue
        if isinstance(document, dict) and 'Statement' in document:
            return {'version': version.group(1) if version else None, 'document': document}
    raise SetupError(f'{name}: no policy document on its reference page')


def actions_of(document: dict) -> set:
    found = set()
    statements = document['Statement'] if isinstance(document['Statement'], list) else [document['Statement']]
    for s in statements:
        found.update(s['Action'] if isinstance(s['Action'], list) else [s['Action']])
    return found


def normalize_action(name: str) -> str:
    """The one normalization for comparing IAM action names (case-insensitive, prefix and action alike)."""
    return name.lower()


def group_by_action(pairs, what: str):
    """({normalized: {name, spellings, value}}, conflicts). Spellings of one action merge when their values are
    equal; when they differ, each such action is an explicit conflict, never merged."""
    groups: dict = {}
    values: dict = {}
    for name, value in pairs:
        k = normalize_action(name)
        if k in groups:
            if name not in groups[k]['spellings']:
                groups[k]['spellings'].append(name)
            values[k].append((name, value))
        else:
            groups[k] = {'name': name, 'spellings': [name], 'value': value}
            values[k] = [(name, value)]
    conflicts = []
    for k, found in values.items():
        if len({json.dumps(v, sort_keys=True) for _, v in found}) > 1:
            conflicts.append(f"conflict: {' and '.join(groups[k]['spellings'])} are one IAM action (action names are case-insensitive) "
                             f"but carry different {what}: " + '; '.join(f'{n} = {json.dumps(v, sort_keys=True)}' for n, v in found))
    return groups, conflicts


def sar_index(services: dict):
    """A compact snapshot's actions by normalized prefix:Action, and its conflicts."""
    return group_by_action(((f'{prefix}:{name}', level) for prefix, entry in services.items()
                            for name, level in ((entry or {}).get('actions') or {}).items()), 'SAR access levels')


def level_of(index: dict, action: str):
    """The level of `action` in a sar_index, by normalized name; None when absent."""
    group = index.get(normalize_action(action))
    return group['value'] if group else None


def above_read_list(level) -> bool:
    return level is not None and re.fullmatch(r'(P:)?(Read|List)', level) is None


def wildcard_match(pattern: str, action: str) -> bool:
    body = ''.join('.*' if c == '*' else '.' if c == '?' else re.escape(c) for c in normalize_action(pattern))
    return re.fullmatch(body, normalize_action(action), re.S) is not None


def expand(pattern: str, index: dict) -> list:
    prefix = normalize_action(pattern.split(':', 1)[0]) + ':'
    return sorted(g['name'] for k, g in index.items() if k.startswith(prefix) and wildcard_match(pattern, g['name']))


# --------------------------------------------------------------------------- report

def committed_managed() -> dict:
    found = {}
    for name in MANAGED_POLICIES:
        files = sorted(FIXTURES.glob(f'{name}-v*.json'))
        if len(files) != 1:
            raise SetupError(f'expected exactly one {name}-v*.json fixture, found {len(files)}')
        found[name] = {'version': files[0].stem.split('-')[-1], 'file': files[0], 'document': json.loads(files[0].read_text(encoding='utf-8'))}
    return found


def compare(managed: dict, live_managed: dict, live: dict, pinned_sar: dict, classification: dict, wildcard_file: dict):
    """Every change between the committed fixtures and the live documentation, and the proposed wildcard baseline.
    Names are compared normalized; conflicts are changes."""
    drift = []
    for name in MANAGED_POLICIES:
        live_policy, pinned = live_managed[name], managed[name]
        if live_policy['version'] != pinned['version']:
            drift.append(f'{name}: live default version {live_policy["version"]}, fixture {pinned["version"]}')
        live_actions = group_by_action(((a, None) for a in actions_of(live_policy['document'])), 'values')[0]
        pinned_actions = group_by_action(((a, None) for a in actions_of(pinned['document'])), 'values')[0]
        drift += [f'{name}: live adds {g["name"]}' for k, g in sorted(live_actions.items()) if k not in pinned_actions]
        drift += [f'{name}: live removes {g["name"]}' for k, g in sorted(pinned_actions.items()) if k not in live_actions]

    managed_actions = set().union(*(actions_of(m['document']) for m in managed.values()),
                                  *(actions_of(m['document']) for m in live_managed.values()))
    live_index, live_conflicts = sar_index(live)
    pinned_index, pinned_conflicts = sar_index(pinned_sar['services'])
    drift += [f'SAR live: {c}' for c in live_conflicts] + [f'SAR pinned: {c}' for c in pinned_conflicts]
    for k in sorted(set(live_index) | set(pinned_index)):
        a, b = pinned_index.get(k), live_index.get(k)
        if (a or {}).get('value') != (b or {}).get('value'):
            drift.append(f'SAR {(a or b)["name"]}: pinned {(a or {}).get("value")}, live {(b or {}).get("value")}')

    entries, conflicts = group_by_action(classification.items(), 'classifications')
    drift += conflicts
    concrete = group_by_action(((a, None) for a in managed_actions if not re.search(r'[*?]', a)), 'values')[0]
    for k, g in sorted(concrete.items()):
        entry = entries.get(k)
        level = level_of(live_index, g['name'])
        if entry is None:
            drift.append(f'unclassified: {g["name"]} (SAR {level}); needs a reviewed entry')
        elif entry['value'].get('sar') != level:
            drift.append(f'SAR level changed: {g["name"]} recorded {entry["value"].get("sar")}, live {level}; re-review before updating')

    baseline, flagged = wildcard_file['wildcards'], wildcard_file['aboveReadList']
    reviewed, conflicts = group_by_action(((p, sorted({normalize_action(a) for a in m})) for p, m in baseline.items()), 'reviewed expansions')
    drift += conflicts
    flagged_keys = {normalize_action(a) for a in flagged}
    proposed_baseline = {}
    patterns = group_by_action(((a, None) for a in managed_actions if re.search(r'[*?]', a)), 'values')[0]
    for k, g in sorted(patterns.items()):
        pattern = g['name']
        now = expand(pattern, live_index)
        proposed_baseline[pattern] = now
        before = reviewed.get(k)
        before_keys = set(before['value']) if before else set()
        now_keys = {normalize_action(a) for a in now}
        drift += [f'wildcard {pattern} newly matches {a} (SAR {level_of(live_index, a)}); needs review' for a in now if normalize_action(a) not in before_keys]
        drift += [f'wildcard {pattern} no longer matches {a}' for a in sorted(baseline[before['name']] if before else []) if normalize_action(a) not in now_keys]
        drift += [f'wildcard {pattern} matches {a} at {level_of(live_index, a)}, above Read/List and not in aboveReadList'
                  for a in now if above_read_list(level_of(live_index, a)) and normalize_action(a) not in flagged_keys]
    return drift, proposed_baseline


def main(argv: list) -> int:
    args = {'--cache': None, '--out': None}
    offline = False
    it = iter(argv)
    for arg in it:
        if arg == '--offline':
            offline = True
        elif arg in args:
            args[arg] = next(it, None)
            if not args[arg]:
                print(f'{arg} needs a directory', file=sys.stderr)
                return 2
        else:
            print(__doc__, file=sys.stderr)
            return 2
    try:
        dirs = {}
        for key in ('--cache', '--out'):
            if args[key]:
                try:
                    dirs[key] = write_outside_repository(args[key])
                except SetupError as error:
                    raise SetupError(f'{key}: {error}')
        cache = dirs.get('--cache')

        managed = committed_managed()
        live_managed = {name: managed_policy_page(name, cache, offline) for name in MANAGED_POLICIES}
        managed_actions = set().union(*(actions_of(m['document']) for m in managed.values()),
                                      *(actions_of(m['document']) for m in live_managed.values()))
        prefixes = sorted({normalize_action(a.split(':', 1)[0]) for a in managed_actions})
        live = compact(sar_snapshot(prefixes, cache, offline))
        pinned_sar = json.loads((FIXTURES / 'sar-snapshot.json').read_text(encoding='utf-8'))
        classification = json.loads((FIXTURES / 'managed-policy-classification.json').read_text(encoding='utf-8'))['actions']
        wildcard_file = json.loads((FIXTURES / 'managed-policy-wildcard-baseline.json').read_text(encoding='utf-8'))
        drift, proposed_baseline = compare(managed, live_managed, live, pinned_sar, classification, wildcard_file)

        for line in drift:
            print(line)
        print(f'{len(drift)} change(s) against the committed fixtures')

        if '--out' in dirs:
            out = dirs['--out']
            for name in MANAGED_POLICIES:
                write_outside_repository(out / f'{name}-{live_managed[name]["version"]}.json', json.dumps(live_managed[name]['document'], indent=4) + '\n')
            today = subprocess.run(['date', '-u', '+%Y-%m-%d'], capture_output=True, text=True).stdout.strip()
            write_outside_repository(out / 'sar-snapshot.proposed.json',
                                     json.dumps({'retrievedOn': today, 'services': live}, indent=1, sort_keys=True) + '\n')
            write_outside_repository(out / 'managed-policy-wildcard-baseline.proposed.json',
                                     json.dumps({'wildcards': proposed_baseline}, indent=1, sort_keys=True) + '\n')
            write_outside_repository(out / 'report.txt', '\n'.join(drift) + '\n')
            print(f'proposals written to {out}; review and classify before copying anything into the repository')
        return 1 if drift else 0
    except SetupError as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
