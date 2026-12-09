"""
Write guard for scripts/refresh-iam-fixtures.py (founder ruling F1, Dec 8), run by
managed-policy-drift.static.test.ts as `python3 -I -B <this file> scan|probe <script>`.
It prints one JSON object on its last line.

scan:  an AST scan of the script. The only write path is write_outside_repository: any
       write-capable call or reference anywhere else (open, os.open, Path.write_text,
       write_bytes, mkdir, shutil.*, os.replace/rename, print(file=...), json.dump, a
       subprocess that is not the plain curl/date reads, exec/eval, an import other than
       the script's own) is a violation. The helper must check its path with
       outside_repository first, and that check must resolve with os.path.realpath and
       compare with os.path.samefile.
probe: the helper against a real temporary layout (no mocks). It must refuse a
       differently cased path to the fixtures folder (on a case-insensitive volume;
       reported skipped otherwise), a symlink into the repository, a relative "../" path
       into the repository and REPO_ROOT itself, writing nothing; main() must refuse the
       same for --out and --cache; and it must allow a temporary folder outside.

Writes only inside its own tempfile.TemporaryDirectory. If a refused write leaked into
the repository, the probe removes the file it named and reports the leak.
"""
import ast
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
from pathlib import Path

HELPER = 'write_outside_repository'
CHECK = 'outside_repository'
PROBE = 'zz-refresh-write-guard-probe.json'

# The script's own imports; anything else (shutil, tempfile, io, codecs, pickle, ...) is a violation.
ALLOWED_IMPORTS = {'hashlib', 'html', 'json', 'os', 're', 'subprocess', 'sys'}
ALLOWED_FROM = {('html.parser', 'HTMLParser'), ('pathlib', 'Path')}
# Attribute names that write, move, delete or change files or run something, on any object (Path, os, shutil, a file).
WRITE_ATTRS = {
    'write', 'writelines', 'write_text', 'write_bytes', 'open', 'fdopen', 'mkdir', 'makedirs', 'touch', 'rename', 'renames',
    'replace', 'unlink', 'remove', 'removedirs', 'rmdir', 'rmtree', 'symlink', 'symlink_to', 'hardlink_to', 'link', 'link_to',
    'chmod', 'lchmod', 'chown', 'lchown', 'utime', 'truncate', 'ftruncate', 'copy', 'copy2', 'copyfile', 'copyfileobj',
    'copytree', 'copymode', 'copystat', 'move', 'dump', 'mkfifo', 'mknod', 'system', 'popen', 'Popen', 'call', 'check_call',
    'check_output', 'getoutput', 'getstatusoutput', 'startfile', 'dup2', 'sendfile', 'copy_file_range', 'splice',
}
WRITE_ATTR_PREFIXES = ('exec', 'spawn', 'posix_spawn')
WRITE_NAMES = {'open', 'exec', 'eval', 'compile', '__import__', 'getattr', 'setattr', 'globals', 'vars', '__builtins__', 'breakpoint'}
# curl options that write a file (or read a config that could); none may appear in the script's curl call.
CURL_WRITE_OPTIONS = {'-o', '--output', '-O', '--remote-name', '--remote-name-all', '-D', '--dump-header', '-c', '--cookie-jar',
                      '--trace', '--trace-ascii', '--create-dirs', '--output-dir', '-K', '--config', '--libcurl', '--etag-save',
                      '--hsts', '--alt-svc', '--stderr'}


def scan(script: Path) -> dict:
    tree = ast.parse(script.read_text(encoding='utf-8'), filename=str(script))
    violations = []
    helpers = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == HELPER]
    checks = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == CHECK]
    all_defs = [n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
    if len(helpers) != 1 or all_defs.count(HELPER) != 1:
        violations.append(f'expected exactly one top-level {HELPER}, found {all_defs.count(HELPER)}')
    if len(checks) != 1 or all_defs.count(CHECK) != 1:
        violations.append(f'expected exactly one top-level {CHECK}, found {all_defs.count(CHECK)}')
    inside = set()
    if helpers:
        inside = {id(n) for n in ast.walk(helpers[0])}
        body = [s for s in helpers[0].body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str))]
        first = ast.unparse(body[0]) if body else ''
        if first != f'target = {CHECK}(path)':
            violations.append(f'{HELPER} must start with "target = {CHECK}(path)", starts with {first!r}')
    if checks:
        src = ast.unparse(checks[0])
        if 'os.path.realpath(path)' not in src or 'os.path.samefile(p, REPO_ROOT)' not in src:
            violations.append(f'{CHECK} must resolve with os.path.realpath(path) and compare with os.path.samefile(p, REPO_ROOT)')

    def where(node) -> str:
        return f'line {node.lineno}: {ast.unparse(node)[:160]}'

    def plain_read_subprocess(call: ast.Call) -> bool:
        """subprocess.run([...]) of curl or date, every argument a literal (curl's URL may be a name), no write option,
        keywords capture_output/text only."""
        if not (isinstance(call.func, ast.Attribute) and call.func.attr == 'run' and isinstance(call.func.value, ast.Name)
                and call.func.value.id == 'subprocess' and len(call.args) == 1 and isinstance(call.args[0], ast.List)):
            return False
        if any(k.arg not in ('capture_output', 'text') for k in call.keywords):
            return False
        items = call.args[0].elts
        if not items or not (isinstance(items[0], ast.Constant) and items[0].value in ('curl', 'date')):
            return False
        for item in items[1:]:
            if isinstance(item, ast.Constant) and isinstance(item.value, str):
                if items[0].value == 'curl' and item.value.split('=', 1)[0] in CURL_WRITE_OPTIONS:
                    return False
            elif not (items[0].value == 'curl' and isinstance(item, ast.Name) and item is items[-1]):
                return False
        return True

    allowed_subprocess = {id(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call) and plain_read_subprocess(n)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            violations += [f'import {a.name}: {where(node)}' for a in node.names if a.name not in ALLOWED_IMPORTS]
        elif isinstance(node, ast.ImportFrom):
            violations += [f'from {node.module} import {a.name}: {where(node)}' for a in node.names if (node.module, a.name) not in ALLOWED_FROM]
        if id(node) in inside:
            continue
        if isinstance(node, ast.Attribute):
            if node.attr in WRITE_ATTRS or node.attr.startswith(WRITE_ATTR_PREFIXES):
                violations.append(f'{node.attr} outside {HELPER}: {where(node)}')
            elif isinstance(node.value, ast.Name) and node.value.id == 'subprocess' and id(node) not in allowed_subprocess:
                violations.append(f'subprocess.{node.attr} other than a plain curl/date read: {where(node)}')
        elif isinstance(node, ast.Name) and node.id in WRITE_NAMES:
            violations.append(f'{node.id} outside {HELPER}: {where(node)}')
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'print':
            for k in node.keywords:
                if k.arg == 'file' and ast.unparse(k.value) not in ('sys.stderr', 'sys.stdout'):
                    violations.append(f'print to a file outside {HELPER}: {where(node)}')
    # Every write site in the script calls the helper; the count is reported for the test to pin.
    helper_calls = sum(1 for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == HELPER)
    return {'violations': violations, 'helperCalls': helper_calls}


def load(script: Path):
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location('refresh_iam_fixtures_under_test', script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def probe(script: Path) -> dict:
    m = load(script)
    repo, fixtures = m.REPO_ROOT, m.FIXTURES
    leaks = [str(p) for p in (fixtures / PROBE, repo / PROBE) if os.path.lexists(p)]
    if leaks:
        return {'error': f'probe file already exists: {leaks}'}
    results = {}

    def refused(label, path, text='{}', cwd=None):
        before = os.getcwd()
        try:
            if cwd:
                os.chdir(cwd)
            try:
                m.write_outside_repository(path, text)
                outcome = 'written'
            except m.SetupError as error:
                outcome = 'refused' if 'must be outside the repository' in str(error) else f'other error: {error}'
        finally:
            os.chdir(before)
        leaked = []
        for p in (fixtures / PROBE, repo / PROBE, repo / 'zz-refresh-write-guard-dir'):
            if os.path.lexists(p):
                leaked.append(str(p.relative_to(repo)))
                (os.rmdir if p.is_dir() else os.remove)(p)
        results[label] = {'outcome': outcome, 'leaked': leaked}

    def main_refuses(label, argv):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = m.main(argv)
        results[label] = {'exit': code, 'refused': f'{argv[-2]}: refusing to write' in err.getvalue() and 'must be outside the repository' in err.getvalue()}

    with tempfile.TemporaryDirectory(prefix='refresh-write-guard-') as work:
        work = Path(os.path.realpath(work))
        # (b) refusals, each a real write attempt
        swapped = str(fixtures).swapcase()
        case_insensitive = os.path.exists(swapped) and os.path.samefile(swapped, fixtures)
        if case_insensitive:
            refused('case-different path to the fixtures folder', os.path.join(swapped, PROBE))
            main_refuses('main --out, case-different fixtures folder', ['--offline', '--out', swapped])
            main_refuses('main --cache, case-different repository', ['--offline', '--cache', str(repo).swapcase()])
        else:
            results['case-different path to the fixtures folder'] = {'skipped': 'this filesystem is case-sensitive: the differently cased path names no folder'}
        (work / 'link').symlink_to(fixtures, target_is_directory=True)
        refused('symlink into the fixtures folder', work / 'link' / PROBE)
        (work / 'repo-link').symlink_to(repo, target_is_directory=True)
        refused('symlink to the repository, as a directory', work / 'repo-link' / 'zz-refresh-write-guard-dir', None)
        main_refuses('main --out, symlink into the fixtures folder', ['--offline', '--out', str(work / 'link')])
        deep = work / 'a' / 'b'
        deep.mkdir(parents=True)
        relative = os.path.relpath(fixtures / PROBE, deep)
        refused('relative ../ path into the fixtures folder', relative, cwd=deep)
        results['relative ../ path into the fixtures folder']['path starts with ../'] = relative.startswith('../')
        refused('REPO_ROOT itself, as a directory', repo, None)
        refused('a file directly in REPO_ROOT', repo / PROBE)
        # (c) allowed: a temporary folder outside, through a symlink too
        out = m.write_outside_repository(work / 'out' / 'nested')
        written = m.write_outside_repository(out / 'proposal.json', '{"ok": true}\n')
        m.write_outside_repository(out / 'proposal.json', '{"ok": 2}\n')
        (work / 'out-link').symlink_to(work / 'out', target_is_directory=True)
        via_link = m.write_outside_repository(work / 'out-link' / 'nested' / 'report.txt', 'r\n')
        results['allowed: a temporary folder outside the repository'] = {
            'dir': out.is_dir(), 'content': written.read_text(encoding='utf-8'), 'insideWork': written.parent == work / 'out' / 'nested',
            'viaLink': via_link == work / 'out' / 'nested' / 'report.txt' and via_link.read_text(encoding='utf-8') == 'r\n',
        }
        # A file with another hard link is refused (its other name could be in the repository); both names in the temp dir.
        (work / 'one.txt').write_text('1', encoding='utf-8')
        os.link(work / 'one.txt', work / 'two.txt')
        try:
            m.write_outside_repository(work / 'two.txt', 'x')
            results['hard-linked file'] = {'outcome': 'written'}
        except m.SetupError as error:
            results['hard-linked file'] = {'outcome': 'refused' if 'hard link' in str(error) else f'other error: {error}'}
    results['caseInsensitive'] = case_insensitive
    return results


if __name__ == '__main__':
    mode, script = sys.argv[1], Path(sys.argv[2])
    print(json.dumps(scan(script) if mode == 'scan' else probe(script)))
