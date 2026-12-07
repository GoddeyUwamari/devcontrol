#!/usr/bin/env python3
"""
Refresh proposals for the customer role's pinned IAM data (Compute Optimizer PR-1b;
founder rulings on Q5, Dec 7). Run by a human; never run in CI, never commits, never
writes inside the repository.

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
import re
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
FIXTURES = REPO / 'backend' / 'src' / '__tests__' / 'fixtures' / 'iam'
DOCS = 'https://docs.aws.amazon.com/'
SAR_BASE = DOCS + 'service-authorization/latest/reference/'
SAR_TOC = SAR_BASE + 'toc-contents.json'
MANAGED_BASE = DOCS + 'aws-managed-policy/latest/reference/'
MANAGED_POLICIES = ('SecurityAudit', 'ViewOnlyAccess')
LEVELS = ('List', 'Read', 'Write', 'Permissions management', 'Tagging')


class SetupError(Exception):
    pass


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
        cached.write_text(run.stdout, encoding='utf-8')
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
                pages.setdefault(match.group(1).strip().lower(), []).append(href)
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
    prefix = htmllib.unescape(match.group(1)).strip().lower()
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


def level_of(services: dict, action: str):
    """The snapshot level of `action`, its name matched case-insensitively as IAM does; None when absent."""
    prefix, name = action.split(':', 1)
    actions = (services.get(prefix.lower()) or {}).get('actions', {})
    found = [level for n, level in actions.items() if n.lower() == name.lower()]
    return found[0] if len(found) == 1 else None


def above_read_list(level) -> bool:
    return level is not None and re.fullmatch(r'(P:)?(Read|List)', level) is None


def wildcard_match(pattern: str, action: str) -> bool:
    body = ''.join('.*' if c == '*' else '.' if c == '?' else re.escape(c) for c in pattern)
    return re.fullmatch(body, action, re.I | re.S) is not None


def expand(pattern: str, snapshot: dict) -> list:
    prefix = pattern.split(':', 1)[0].lower()
    entry = snapshot.get(prefix)
    if not entry:
        return []
    return sorted(f'{prefix}:{a}' for a in entry['actions'] if wildcard_match(pattern, f'{prefix}:{a}'))


# --------------------------------------------------------------------------- report

def committed_managed() -> dict:
    found = {}
    for name in MANAGED_POLICIES:
        files = sorted(FIXTURES.glob(f'{name}-v*.json'))
        if len(files) != 1:
            raise SetupError(f'expected exactly one {name}-v*.json fixture, found {len(files)}')
        found[name] = {'version': files[0].stem.split('-')[-1], 'file': files[0], 'document': json.loads(files[0].read_text(encoding='utf-8'))}
    return found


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
                d = Path(args[key]).resolve()
                if d == REPO or REPO in d.parents:
                    raise SetupError(f'{key} must be outside the repository')
                d.mkdir(parents=True, exist_ok=True)
                dirs[key] = d
        cache = dirs.get('--cache')
        drift = []

        managed = committed_managed()
        live_managed = {name: managed_policy_page(name, cache, offline) for name in MANAGED_POLICIES}
        for name in MANAGED_POLICIES:
            live, pinned = live_managed[name], managed[name]
            if live['version'] != pinned['version']:
                drift.append(f'{name}: live default version {live["version"]}, fixture {pinned["version"]}')
            added = sorted(actions_of(live['document']) - actions_of(pinned['document']))
            removed = sorted(actions_of(pinned['document']) - actions_of(live['document']))
            drift += [f'{name}: live adds {a}' for a in added] + [f'{name}: live removes {a}' for a in removed]

        managed_actions = set().union(*(actions_of(m['document']) for m in managed.values()),
                                      *(actions_of(m['document']) for m in live_managed.values()))
        prefixes = sorted({a.split(':', 1)[0].lower() for a in managed_actions})
        live = compact(sar_snapshot(prefixes, cache, offline))

        pinned_sar = json.loads((FIXTURES / 'sar-snapshot.json').read_text(encoding='utf-8'))
        for prefix in sorted(set(live) | set(pinned_sar['services'])):
            a = (pinned_sar['services'].get(prefix) or {}).get('actions', {})
            b = (live.get(prefix) or {}).get('actions', {})
            for name in sorted(set(a) | set(b)):
                if a.get(name) != b.get(name):
                    drift.append(f'SAR {prefix}:{name}: pinned {a.get(name)}, live {b.get(name)}')

        classification = json.loads((FIXTURES / 'managed-policy-classification.json').read_text(encoding='utf-8'))['actions']
        for action in sorted(a for a in managed_actions if not re.search(r'[*?]', a)):
            entry = classification.get(action)
            level = level_of(live, action)
            if entry is None:
                drift.append(f'unclassified: {action} (SAR {level}); needs a reviewed entry')
            elif entry.get('sar') != level:
                drift.append(f'SAR level changed: {action} recorded {entry.get("sar")}, live {level}; re-review before updating')

        wildcard_file = json.loads((FIXTURES / 'managed-policy-wildcard-baseline.json').read_text(encoding='utf-8'))
        baseline, flagged = wildcard_file['wildcards'], wildcard_file['aboveReadList']
        proposed_baseline = {}
        for pattern in sorted(a for a in managed_actions if re.search(r'[*?]', a)):
            now = expand(pattern, live)
            proposed_baseline[pattern] = now
            before = set(baseline.get(pattern, []))
            drift += [f'wildcard {pattern} newly matches {a} (SAR {level_of(live, a)}); needs review' for a in now if a not in before]
            drift += [f'wildcard {pattern} no longer matches {a}' for a in sorted(before - set(now))]
            drift += [f'wildcard {pattern} matches {a} at {level_of(live, a)}, above Read/List and not in aboveReadList'
                      for a in now if above_read_list(level_of(live, a)) and a not in flagged]

        for line in drift:
            print(line)
        print(f'{len(drift)} change(s) against the committed fixtures')

        if '--out' in dirs:
            out = dirs['--out']
            for name in MANAGED_POLICIES:
                (out / f'{name}-{live_managed[name]["version"]}.json').write_text(json.dumps(live_managed[name]['document'], indent=4) + '\n', encoding='utf-8')
            today = subprocess.run(['date', '-u', '+%Y-%m-%d'], capture_output=True, text=True).stdout.strip()
            (out / 'sar-snapshot.proposed.json').write_text(
                json.dumps({'retrievedOn': today, 'services': live}, indent=1, sort_keys=True) + '\n', encoding='utf-8')
            (out / 'managed-policy-wildcard-baseline.proposed.json').write_text(json.dumps({'wildcards': proposed_baseline}, indent=1, sort_keys=True) + '\n', encoding='utf-8')
            (out / 'report.txt').write_text('\n'.join(drift) + '\n', encoding='utf-8')
            print(f'proposals written to {out}; review and classify before copying anything into the repository')
        return 1 if drift else 0
    except SetupError as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
