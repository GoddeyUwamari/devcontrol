#!/usr/bin/env python3
"""
Offline lint of the customer role's policies (Compute Optimizer PR-1).

  - cfn-lint on every template in lib/aws/cloudformation/devcontrol-role.v*.template.json,
    rendered first (into a temporary directory outside the repository) with AWS's
    documented example account in place of {{PLATFORM_ACCOUNT_ID}}, so the trust
    principal is a valid ARN as in the hosted copy.
  - Parliament on every inline policy (lib/aws/customer-role-inline-policy.json and
    lib/aws/customer-role-co-policy.json), with the same example account in place of
    <ACCOUNT_ID>.

No AWS call: both tools work from their bundled specifications, and they run with
every AWS_* variable removed, AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE set to
/dev/null and the instance metadata service disabled. Never run
`aws cloudformation validate-template` here: that is an AWS call.

Every finding fails the run, with one exception (founder ruling Q4, Dec 4): an
"unknown action" finding for exactly one of ALLOWED_UNKNOWN_DENY_ACTIONS, the
forward-looking Deny wildcards in DevControlComputeOptimizerRead, and only where that
action sits in a Deny statement and in no Allow statement of the same document. They
match no Compute Optimizer action today, which is why both tools report them. Any
other unknown action (in an Allow, or a fifth Deny entry) fails.

--self-test lints mutated copies of the files in a temporary directory and fails
unless: the unmodified copy is clean; an unknown action in the Allow fails; a fifth
unknown Deny wildcard fails; an allow-listed wildcard moved into the Allow fails.

Usage (tools from scripts/policy-lint-requirements.txt, installed by hash):
  python3 -m venv /tmp/policy-lint
  /tmp/policy-lint/bin/pip install --require-hashes --only-binary=:all: -r scripts/policy-lint-requirements.txt
  PATH=/tmp/policy-lint/bin:$PATH python3 scripts/lint-customer-role-policies.py [--self-test]
Exit status: 0 clean, 1 unexplained findings (or a failed self-test), 2 setup error.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TEMPLATE_SUBDIR = Path('lib') / 'aws' / 'cloudformation'
POLICY_FILES = [Path('lib') / 'aws' / 'customer-role-inline-policy.json', Path('lib') / 'aws' / 'customer-role-co-policy.json']
CO_POLICY_FILE = Path('lib') / 'aws' / 'customer-role-co-policy.json'
EXAMPLE_ACCOUNT = '111122223333'  # AWS's documented example account ID; never a real one.

# Exactly these four Deny actions may be reported as unknown (founder ruling Q4, Dec 4).
ALLOWED_UNKNOWN_DENY_ACTIONS = (
    'compute-optimizer:Create*',
    'compute-optimizer:Start*',
    'compute-optimizer:Tag*',
    'compute-optimizer:Untag*',
)


class SetupError(Exception):
    pass


def as_list(value):
    return value if isinstance(value, list) else [value]


def statements(document: dict) -> list:
    return [s for s in as_list(document.get('Statement', [])) if isinstance(s, dict)]


def deny_only(document_statements: list, action: str) -> bool:
    """The action is named in a Deny statement and in no Allow statement."""
    in_deny = any(s.get('Effect') == 'Deny' and action in as_list(s.get('Action', [])) for s in document_statements)
    in_allow = any(s.get('Effect') == 'Allow' and action in as_list(s.get('Action', [])) for s in document_statements)
    return in_deny and not in_allow


def template_statements(template: dict) -> list:
    found = []
    for resource in template.get('Resources', {}).values():
        for policy in resource.get('Properties', {}).get('Policies', []) or []:
            found.extend(statements(policy.get('PolicyDocument', {})))
    return found


def explained_cfn(template: dict, finding: dict) -> bool:
    """cfn-lint W3037 naming one allow-listed action, located in a Deny statement's Action, Deny-only in the template."""
    if finding.get('Rule', {}).get('Id') != 'W3037':
        return False
    message = finding.get('Message', '')
    named = [a for a in ALLOWED_UNKNOWN_DENY_ACTIONS if message.startswith(f"'{a.split(':', 1)[1].lower()}' is not one of [")]
    if len(named) != 1:
        return False
    path = finding.get('Location', {}).get('Path') or []
    if len(path) < 2 or path[-1] != 'Action':
        return False
    node = template
    try:
        for key in path[:-1]:
            node = node[key]
    except (KeyError, IndexError, TypeError):
        return False
    if not isinstance(node, dict) or node.get('Effect') != 'Deny' or named[0] not in as_list(node.get('Action', [])):
        return False
    return deny_only(template_statements(template), named[0])


def explained_parliament(document: dict, finding: dict) -> bool:
    """Parliament UNKNOWN_ACTION for one allow-listed action that is Deny-only in that document."""
    if finding.get('issue') != 'UNKNOWN_ACTION':
        return False
    action = finding.get('location', {}).get('string')
    return action in ALLOWED_UNKNOWN_DENY_ACTIONS and deny_only(statements(document), action)


def offline_env() -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith('AWS_')}
    env.update({'AWS_CONFIG_FILE': os.devnull, 'AWS_SHARED_CREDENTIALS_FILE': os.devnull, 'AWS_EC2_METADATA_DISABLED': 'true'})
    return env


def tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise SetupError(f"{name} is not on PATH; install scripts/policy-lint-requirements.txt (see this file's header)")
    return path


def version(path: str) -> str:
    out = subprocess.run([path, '--version'], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
    text = (out.stdout or out.stderr).strip()
    return text.splitlines()[-1] if text else 'unknown'


def lint(root: Path, quiet: bool = False) -> list:
    """Lints the templates and policies under `root`. Returns the unexplained findings as (tool, file, text)."""
    cfn_lint, parliament = tool('cfn-lint'), tool('parliament')
    say = (lambda *_: None) if quiet else print
    unexplained = []

    templates = sorted((root / TEMPLATE_SUBDIR).glob('devcontrol-role.v*.template.json'))
    if not templates:
        raise SetupError('no templates found')
    with tempfile.TemporaryDirectory(prefix='role-policy-lint-') as work:
        for template_file in templates:
            text = template_file.read_text(encoding='utf-8')
            if text.count('{{PLATFORM_ACCOUNT_ID}}') != 1:
                raise SetupError(f'{template_file.name}: expected the placeholder exactly once')
            rendered_text = text.replace('{{PLATFORM_ACCOUNT_ID}}', EXAMPLE_ACCOUNT)
            rendered = Path(work) / template_file.name
            rendered.write_text(rendered_text, encoding='utf-8')
            template = json.loads(rendered_text)
            run = subprocess.run([cfn_lint, '--format', 'json', str(rendered)], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
            try:
                findings = json.loads(run.stdout or '[]')
            except json.JSONDecodeError:
                raise SetupError(f'{template_file.name}: cfn-lint did not return JSON (exit {run.returncode}): {run.stderr.strip()[:500]}')
            for f in findings:
                line = f.get('Location', {}).get('Start', {}).get('LineNumber')
                ok = explained_cfn(template, f)
                desc = f"{template_file.name}:{line} {f.get('Rule', {}).get('Id')} {f.get('Message', '')[:120]}"
                if not ok:
                    unexplained.append(('cfn-lint', template_file.name, desc))
                say(f"{'explained  ' if ok else 'UNEXPLAINED'} cfn-lint {desc}")
            say(f'cfn-lint {template_file.name}: {len(findings)} finding(s)')

    for rel in POLICY_FILES:
        policy = root / rel
        text = policy.read_text(encoding='utf-8').replace('<ACCOUNT_ID>', EXAMPLE_ACCOUNT)
        document = json.loads(text)
        run = subprocess.run([parliament, '--string', text, '--json'], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
        if run.returncode not in (0, 1):
            raise SetupError(f'{policy.name}: parliament failed (exit {run.returncode}): {run.stderr.strip()[:500]}')
        findings = []
        for raw in run.stdout.splitlines():
            if raw.strip():
                try:
                    findings.append(json.loads(raw))
                except json.JSONDecodeError:
                    raise SetupError(f'{policy.name}: parliament printed a non-JSON line: {raw[:200]}')
        for f in findings:
            ok = explained_parliament(document, f)
            desc = f"{policy.name}:{f.get('location', {}).get('line')} {f.get('issue')} {f.get('severity')} {f.get('detail', '')[:120]}"
            if not ok:
                unexplained.append(('parliament', policy.name, desc))
            say(f"{'explained  ' if ok else 'UNEXPLAINED'} parliament {desc}")
        say(f'parliament {policy.name}: {len(findings)} finding(s)')
    return unexplained


# --------------------------------------------------------------------------- self-test

def copy_tree(dest: Path) -> None:
    for template_file in (REPO / TEMPLATE_SUBDIR).glob('devcontrol-role.v*.template.json'):
        (dest / TEMPLATE_SUBDIR).mkdir(parents=True, exist_ok=True)
        shutil.copy2(template_file, dest / TEMPLATE_SUBDIR / template_file.name)
    for rel in POLICY_FILES:
        (dest / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPO / rel, dest / rel)


def mutate_co(root: Path, mutate) -> None:
    """Applies `mutate(statements)` to DevControlComputeOptimizerRead in the policy file and in every template carrying it."""
    policy = root / CO_POLICY_FILE
    doc = json.loads(policy.read_text(encoding='utf-8'))
    mutate(doc['Statement'])
    policy.write_text(json.dumps(doc, indent=2) + '\n', encoding='utf-8')
    carried = 0
    for template_file in (root / TEMPLATE_SUBDIR).glob('devcontrol-role.v*.template.json'):
        template = json.loads(template_file.read_text(encoding='utf-8'))
        for resource in template.get('Resources', {}).values():
            for p in resource.get('Properties', {}).get('Policies', []) or []:
                if p.get('PolicyName') == 'DevControlComputeOptimizerRead':
                    mutate(p['PolicyDocument']['Statement'])
                    carried += 1
        template_file.write_text(json.dumps(template, indent=2) + '\n', encoding='utf-8')
    if carried == 0:
        raise SetupError('self-test: no template carries DevControlComputeOptimizerRead')


def by_effect(effect):
    def pick(sts):
        return next(s for s in sts if s['Effect'] == effect)
    return pick


SELF_TEST_CASES = [
    ('an unknown action in the Allow', 'compute-optimizer:GetMadeUpRecommendations',
     lambda sts: by_effect('Allow')(sts)['Action'].append('compute-optimizer:GetMadeUpRecommendations')),
    ('a fifth unknown Deny wildcard', 'compute-optimizer:Reset*',
     lambda sts: by_effect('Deny')(sts)['Action'].append('compute-optimizer:Reset*')),
    ('an allow-listed wildcard moved into the Allow', 'compute-optimizer:Tag*',
     lambda sts: by_effect('Allow')(sts)['Action'].append('compute-optimizer:Tag*')),
]


def self_test() -> int:
    failures = []
    with tempfile.TemporaryDirectory(prefix='role-policy-lint-selftest-') as work:
        base = Path(work) / 'clean'
        copy_tree(base)
        clean = lint(base, quiet=True)
        print(f"self-test clean copy: {len(clean)} unexplained {'(ok)' if not clean else '(FAIL)'}")
        if clean:
            failures.append('clean copy has unexplained findings')
        for i, (label, action, mutate) in enumerate(SELF_TEST_CASES):
            root = Path(work) / f'case{i}'
            copy_tree(root)
            mutate_co(root, mutate)
            found = lint(root, quiet=True)
            short = action.split(':', 1)[1].lower()
            tools = {t for t, _, desc in found if action in desc or f"'{short}'" in desc}
            ok = tools == {'cfn-lint', 'parliament'}
            print(f"self-test {label} ({action}): unexplained from {sorted(tools) or 'none'} {'(ok)' if ok else '(FAIL)'}")
            if not ok:
                failures.append(label)
    print(f'self-test: {len(failures)} failure(s)')
    return 1 if failures else 0


def main(argv: list) -> int:
    try:
        cfn_lint, parliament = tool('cfn-lint'), tool('parliament')
        print(f'{version(cfn_lint)}; {version(parliament)}')
        if argv == ['--self-test']:
            return self_test()
        if argv:
            print('usage: lint-customer-role-policies.py [--self-test]', file=sys.stderr)
            return 2
        unexplained = lint(REPO)
    except SetupError as error:
        print(str(error), file=sys.stderr)
        return 2
    print(f'{len(unexplained)} unexplained finding(s)')
    return 1 if unexplained else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
