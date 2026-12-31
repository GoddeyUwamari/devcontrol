#!/usr/bin/env python3
"""
Offline lint of the customer role's policies (Compute Optimizer PR-1).

  - cfn-lint on every template in lib/aws/cloudformation/devcontrol-role.v*.template.json,
    rendered first (into a temporary directory outside the repository) with AWS's
    documented example account in place of {{PLATFORM_ACCOUNT_ID}}, so the trust
    principal is a valid ARN as in the hosted copy.
    The optional remediation role's devcontrol-remediation.v*.template.json is linted the
    same way, its {{PLATFORM_REMEDIATION_PRINCIPAL_ARN}} rendered as an example role ARN.
  - Parliament on every inline policy (lib/aws/customer-role-inline-policy.json,
    lib/aws/customer-role-co-policy.json and lib/aws/customer-role-deny-extras-policy.json),
    with the same example account in place of <ACCOUNT_ID>.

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

Second exception (founder rulings on Q5, Dec 7, and G1, Dec 19; narrowed by the Q2 ruling
of the PR-1b part 1 fix round): a Parliament UNKNOWN_ACTION or UNKNOWN_PREFIX finding for exactly one
of ALLOWED_UNKNOWN_DENY_EXTRAS, again only where the name is in a Deny statement and in
no Allow statement of the same document. That allowlist holds only the
DevControlDenyExtras names the pinned Parliament cannot validate: every lint run derives
that set from Parliament's own action data (iam_definition.json in the installed
package, at the version pinned in policy-lint-requirements.txt) and fails ("allowlist")
unless it equals the allowlist exactly. Parliament 1.6.4 has no data for
airflow-serverless, aws-external-anthropic or aidevops and lacks the three Bedrock
actions; it knows the three access-analyzer:Check* names, so they are not on the
allowlist and any Parliament finding for them fails. The three apex names and
arc-region-switch:GetResourcePolicy (2026-12-19) are listed as unknown to it, which the
same comparison confirms or fails. No cfn-lint finding is accepted for any of the
fourteen: a name the pinned cfn-lint does not know fails the lint.
Independently of what either tool knows, the lint fails when any Allow statement of any
linted document names or matches one of the fourteen DENY_EXTRAS_ACTIONS (check
"deny-only"), and when any Allow statement anywhere in any template (v1, v2, every
version) or policy file uses NotAction (check "allow-notaction", founder ruling F2,
Dec 8): an Allow + NotAction grants everything it does not list, so it is never
accepted, whatever it lists and whatever either tool says. A Deny + NotAction is not
touched by that check; it stays governed by the rules above: both tools lint it and
every finding fails unless explained; a cfn-lint finding located in a NotAction is never
explained (explained_cfn requires the finding's path to end in a Deny statement's
Action), and a Parliament unknown-action finding is explained only for an allow-listed
name that is Deny-only by Action in that document (explained_parliament matches by name).

Fail closed: a linter that did not run is never "0 findings". The run stops (exit 2,
naming the tool and why) when a tool is missing from PATH, `--version` fails, it cannot
start, it prints a Python traceback, its output does not parse, or its exit status does
not match the findings it printed (cfn-lint: the OR of 2/4/8 over the findings' levels;
Parliament: 0 with none, 1 with some). Before linting, each tool must also report a
canary policy with an unknown Allow action, so a tool that exits 0 and says nothing
fails too. (CI, Dec 5: Parliament failed to import pkg_resources on Python 3.12, exited 1
with no output, and the lint read that as 0 findings.)

--self-test lints mutated copies of the files in a temporary directory and fails
unless: the unmodified copy is clean; an unknown action in the Allow fails; a fifth
unknown Deny wildcard fails; an allow-listed wildcard moved into the Allow fails; a
15th unknown name in DevControlDenyExtras's Deny fails in both tools; each of the
fourteen DevControlDenyExtras names, moved into an Allow, fails; and each access-analyzer
name Parliament knows, added to ALLOWED_UNKNOWN_DENY_EXTRAS (widening), fails; an Allow
+ NotAction fails ("allow-notaction") in the policy file and in the v1 and v2
templates, though both tools accept it; a Deny + NotAction gets no allow-notaction
finding: a valid one is clean, one naming an unknown wildcard fails in both tools; and
the clean copy has no Allow + NotAction anywhere. It
then runs this script with stand-in tools on PATH and fails unless the lint exits 2 and
names the tool when a tool cannot import (before or after --version), is missing from
PATH, or exits 0 without output; and unless a Parliament finding for a name Parliament
knows (a stand-in wrapping the real Parliament adds one) is reported, not suppressed.

Usage (tools from scripts/policy-lint-requirements.txt, installed by hash):
  python3 -m venv /tmp/policy-lint
  /tmp/policy-lint/bin/pip install --require-hashes --only-binary=:all: -r scripts/policy-lint-requirements.txt
  PATH=/tmp/policy-lint/bin:$PATH python3 scripts/lint-customer-role-policies.py [--self-test]
Exit status: 0 clean, 1 unexplained findings (or a failed self-test), 2 setup error or a
tool that did not run.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TEMPLATE_SUBDIR = Path('lib') / 'aws' / 'cloudformation'
POLICY_FILES = [
    Path('lib') / 'aws' / 'customer-role-inline-policy.json',
    Path('lib') / 'aws' / 'customer-role-co-policy.json',
    Path('lib') / 'aws' / 'customer-role-deny-extras-policy.json',
]
CO_POLICY_FILE = Path('lib') / 'aws' / 'customer-role-co-policy.json'
REQUIREMENTS_FILE = Path('scripts') / 'policy-lint-requirements.txt'
DENY_EXTRAS_POLICY_FILE = Path('lib') / 'aws' / 'customer-role-deny-extras-policy.json'
EXAMPLE_ACCOUNT = '111122223333'  # AWS's documented example account ID; never a real one.
# Each template family: its file pattern, its one placeholder, and what it is rendered as here.
TEMPLATE_FAMILIES = (
    ('devcontrol-role.v*.template.json', '{{PLATFORM_ACCOUNT_ID}}', EXAMPLE_ACCOUNT),
    ('devcontrol-remediation.v*.template.json', '{{PLATFORM_REMEDIATION_PRINCIPAL_ARN}}', f'arn:aws:iam::{EXAMPLE_ACCOUNT}:role/example-platform-role'),
)

# Exactly these four Deny actions may be reported as unknown (founder ruling Q4, Dec 4).
ALLOWED_UNKNOWN_DENY_ACTIONS = (
    'compute-optimizer:Create*',
    'compute-optimizer:Start*',
    'compute-optimizer:Tag*',
    'compute-optimizer:Untag*',
)

# The fourteen actions DevControlDenyExtras denies (founder rulings on Q5, Dec 7, and G1, Dec 19). None may
# appear in, or be matched by, any Allow statement (check "deny-only"), whatever the tools know.
DENY_EXTRAS_ACTIONS = (
    'airflow-serverless:GetWorkflow',
    'apex:GetStatistics',
    'apex:GetStatisticsTimeSeries',
    'apex:Search',
    'aws-external-anthropic:GetAgent',
    'aws-external-anthropic:GetSkill',
    'bedrock:ExportAutomatedReasoningPolicyVersion',
    'bedrock:GetAutomatedReasoningPolicyAnnotations',
    'bedrock:GetRetrievalInstruction',
    'access-analyzer:CheckAccessNotGranted',
    'access-analyzer:CheckNoNewAccess',
    'access-analyzer:CheckNoPublicAccess',
    'aidevops:DescribeSupportLevel',
    'arc-region-switch:GetResourcePolicy',
)

# Only the DevControlDenyExtras names the pinned Parliament cannot validate may be reported
# unknown by Parliament (Q2 ruling, PR-1b part 1 fix round), and only where the name is
# Deny-only in that document. Every lint run checks this tuple against Parliament's own
# action data (parliament_cannot_validate); the three access-analyzer names are known to it.
ALLOWED_UNKNOWN_DENY_EXTRAS = (
    'airflow-serverless:GetWorkflow',
    'apex:GetStatistics',
    'apex:GetStatisticsTimeSeries',
    'apex:Search',
    'aws-external-anthropic:GetAgent',
    'aws-external-anthropic:GetSkill',
    'bedrock:ExportAutomatedReasoningPolicyVersion',
    'bedrock:GetAutomatedReasoningPolicyAnnotations',
    'bedrock:GetRetrievalInstruction',
    'aidevops:DescribeSupportLevel',
    'arc-region-switch:GetResourcePolicy',
)


# cfn-lint's exit status is the OR of these bits over its findings (cfnlint/runner/cli.py _exit).
CFN_LINT_LEVEL_BITS = {'Informational': 8, 'Warning': 4, 'Error': 2}

# A made-up action no linter knows: both tools must report it before the real files are linted.
CANARY_ACTION = 'compute-optimizer:GetMadeUpCanaryRecommendations'
CANARY_POLICY = {'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Action': CANARY_ACTION, 'Resource': '*'}]}
CANARY_TEMPLATE = {
    'AWSTemplateFormatVersion': '2010-09-09',
    'Resources': {'Canary': {'Type': 'AWS::IAM::Role', 'Properties': {
        'AssumeRolePolicyDocument': {'Version': '2012-10-17', 'Statement': [
            {'Effect': 'Allow', 'Principal': {'Service': 'ec2.amazonaws.com'}, 'Action': 'sts:AssumeRole'}]},
        'Policies': [{'PolicyName': 'Canary', 'PolicyDocument': CANARY_POLICY}]}}},
}


class SetupError(Exception):
    pass


def tool_failed(name: str, why: str, run=None) -> SetupError:
    """A linter that did not run to completion. Never read as "0 findings"."""
    detail = ''
    if run is not None:
        detail = f' (exit {run.returncode})'
        err = (run.stderr or '').strip()
        if err:
            detail += f'; stderr ends: {err[-600:]}'  # a traceback's last line names the exception
    return SetupError(f'{name} did not run: {why}{detail}')


def as_list(value):
    return value if isinstance(value, list) else [value]


def normalize_action(name: str) -> str:
    """The one normalization for comparing IAM action names: they are case-insensitive, prefix and action alike
    (founder ruling Q5, PR-1b part 1 fix round; backend/src/__tests__/helpers/iam-action-name.ts is the jest twin).
    Comparison only: nothing is rewritten with it."""
    return name.lower()


def names_action(entries, action: str) -> bool:
    """An Action list names `action` exactly, in any case."""
    return any(isinstance(e, str) and normalize_action(e) == normalize_action(action) for e in as_list(entries))


def statements(document: dict) -> list:
    return [s for s in as_list(document.get('Statement', [])) if isinstance(s, dict)]


def deny_only(document_statements: list, action: str) -> bool:
    """The action is named in a Deny statement and in no Allow statement."""
    in_deny = any(s.get('Effect') == 'Deny' and names_action(s.get('Action', []), action) for s in document_statements)
    in_allow = any(s.get('Effect') == 'Allow' and names_action(s.get('Action', []), action) for s in document_statements)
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
    named = [a for a in ALLOWED_UNKNOWN_DENY_ACTIONS if message.startswith(f"'{normalize_action(a.split(':', 1)[1])}' is not one of [")]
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
    if not isinstance(node, dict) or node.get('Effect') != 'Deny' or not names_action(node.get('Action', []), named[0]):
        return False
    return deny_only(template_statements(template), named[0])


def explained_parliament(document: dict, finding: dict) -> bool:
    """Parliament UNKNOWN_ACTION for one allow-listed action, or UNKNOWN_ACTION/UNKNOWN_PREFIX for one
    DevControlDenyExtras name, that is Deny-only in that document."""
    action = finding.get('location', {}).get('string')
    if not isinstance(action, str):
        return False
    if finding.get('issue') == 'UNKNOWN_ACTION' and names_action(list(ALLOWED_UNKNOWN_DENY_ACTIONS), action):
        return deny_only(statements(document), action)
    if finding.get('issue') in ('UNKNOWN_ACTION', 'UNKNOWN_PREFIX') and names_action(list(ALLOWED_UNKNOWN_DENY_EXTRAS), action):
        return deny_only(statements(document), action)
    return False


def wildcard_match(pattern: str, action: str) -> bool:
    """IAM action matching on normalized names: * any run, ? one character."""
    body = ''.join('.*' if c == '*' else '.' if c == '?' else re.escape(c) for c in normalize_action(pattern))
    return re.fullmatch(body, normalize_action(action), re.S) is not None


def deny_extras_in_allow(document_statements: list) -> list:
    """Every DevControlDenyExtras name that an Allow statement names or matches, as (name, Allow entry)."""
    hits = []
    for s in document_statements:
        if s.get('Effect') != 'Allow':
            continue
        for entry in as_list(s.get('Action', [])):
            if isinstance(entry, str):
                hits.extend((name, entry) for name in DENY_EXTRAS_ACTIONS if wildcard_match(entry, name))
    return hits


def allow_not_actions(node) -> list:
    """Every Allow statement with NotAction anywhere in a template or policy document, as its NotAction value
    (founder ruling F2, Dec 8). The whole document is walked, not only the role's inline policies: an Allow +
    NotAction grants everything it does not list, and is never accepted. A Deny + NotAction is not reported here."""
    found = []
    if isinstance(node, dict):
        if node.get('Effect') == 'Allow' and 'NotAction' in node:
            found.append(json.dumps(node['NotAction'], sort_keys=True))
        for value in node.values():
            found.extend(allow_not_actions(value))
    elif isinstance(node, list):
        for value in node:
            found.extend(allow_not_actions(value))
    return found


def interpreter_of(script: str) -> list:
    """The interpreter command a console script (such as the parliament entry point) runs under."""
    real = Path(script).resolve()
    try:
        with open(real, 'r', encoding='utf-8', errors='replace') as f:
            head = [f.readline(), f.readline()]
    except OSError as error:
        raise SetupError(f'cannot read {real}: {error}')
    if not head[0].startswith('#!'):
        raise SetupError(f'{real}: no #! line, cannot find the interpreter it runs under')
    words = head[0][2:].split()
    if words and Path(words[0]).name == 'sh':
        # pip's form for long paths: "#!/bin/sh", then an exec line naming the interpreter in double quotes.
        match = re.match(r"^'''exec' \"([^\"]+)\" ", head[1].strip())
        if not match:
            raise SetupError(f'{real}: a /bin/sh entry point with no exec line')
        return [match.group(1)]
    if words and Path(words[0]).name == 'env':
        words = [w for w in words[1:] if w != '-S']
    if not words:
        raise SetupError(f'{real}: empty #! line')
    return words


def pinned_version(package: str) -> str:
    text = (REPO / REQUIREMENTS_FILE).read_text(encoding='utf-8')
    match = re.search(rf'^{re.escape(package)}==(\S+)', text, re.M)
    if not match:
        raise SetupError(f'{REQUIREMENTS_FILE}: {package} is not pinned')
    return match.group(1)


# Run under Parliament's own interpreter: where the installed package is, and its version. Nothing is imported.
PARLIAMENT_PROBE = ('import importlib.metadata, importlib.util, json\n'
                    'spec = importlib.util.find_spec("parliament")\n'
                    'print(json.dumps({"version": importlib.metadata.version("parliament"), "origin": spec and spec.origin}))\n')


def parliament_action_data(parliament: str) -> list:
    """Parliament's own action data (iam_definition.json) in the installed package, at the pinned version."""
    command = [*interpreter_of(parliament), '-I', '-c', PARLIAMENT_PROBE]
    try:
        run = subprocess.run(command, capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
    except OSError as error:
        raise tool_failed('parliament', f'could not start its interpreter {command[0]}: {error}')
    try:
        found = json.loads((run.stdout or '').strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        raise tool_failed('parliament', 'its interpreter did not say where the package is installed', run)
    if run.returncode != 0 or not isinstance(found, dict) or not found.get('origin'):
        raise tool_failed('parliament', 'its interpreter cannot find the parliament package', run)
    pinned = pinned_version('parliament')
    if found.get('version') != pinned:
        raise SetupError(f'parliament {found.get("version")} is installed; {REQUIREMENTS_FILE} pins {pinned}')
    data = Path(found['origin']).parent / 'iam_definition.json'
    try:
        definition = json.loads(data.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError) as error:
        raise SetupError(f'parliament {pinned}: cannot read its action data {data}: {error}')
    if not isinstance(definition, list) or not definition or not all(
            isinstance(s, dict) and isinstance(s.get('prefix'), str) and isinstance(s.get('privileges'), list) for s in definition):
        raise SetupError(f'parliament {pinned}: {data} is not a list of services with prefixes and privileges')
    return definition


def parliament_cannot_validate(definition: list, names) -> tuple:
    """The names Parliament's action data lacks (no such prefix, or no such action under it), in the order given.
    Parliament looks both up case-insensitively (expand_action), and so does this."""
    known: dict = {}
    for service in definition:
        known.setdefault(normalize_action(service['prefix']), set()).update(
            normalize_action(p['privilege']) for p in service['privileges'] if isinstance(p, dict) and isinstance(p.get('privilege'), str))
    out = []
    for name in names:
        prefix, _, action = name.partition(':')
        if normalize_action(action) not in known.get(normalize_action(prefix), set()):
            out.append(name)
    return tuple(out)


def allowlist_mismatches(allowlist, derived) -> list:
    """Each way ALLOWED_UNKNOWN_DENY_EXTRAS differs from the names Parliament cannot validate."""
    out = [f'{name} is allow-listed, but parliament knows it: a finding for it must never be suppressed'
           for name in allowlist if not names_action(list(derived), name)]
    out += [f'{name}: parliament cannot validate it, and it is not allow-listed' for name in derived if not names_action(list(allowlist), name)]
    return out


def case_duplicates(names) -> list:
    """Names in one list that normalize to the same action: a list must name each action once."""
    seen: dict = {}
    for name in names:
        seen.setdefault(normalize_action(name), []).append(name)
    return [' and '.join(v) for v in seen.values() if len(v) > 1]


def offline_env() -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith('AWS_')}
    env.update({'AWS_CONFIG_FILE': os.devnull, 'AWS_SHARED_CREDENTIALS_FILE': os.devnull, 'AWS_EC2_METADATA_DISABLED': 'true'})
    return env


def tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise SetupError(f"{name} is not on PATH; install scripts/policy-lint-requirements.txt (see this file's header)")
    return path


def run_tool(name: str, path: str, args: list) -> subprocess.CompletedProcess:
    try:
        run = subprocess.run([path, *args], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
    except OSError as error:
        raise tool_failed(name, f'could not start {path}: {error}')
    if 'Traceback (most recent call last)' in (run.stderr or ''):
        raise tool_failed(name, 'it crashed', run)
    return run


def version(name: str, path: str) -> str:
    run = run_tool(name, path, ['--version'])
    lines = [line.strip() for line in (run.stdout or '').splitlines() if line.strip()]
    if run.returncode != 0 or not lines or not lines[-1].startswith(name):
        raise tool_failed(name, '--version did not print its version', run)
    return lines[-1]


def cfn_lint_findings(cfn_lint: str, label: str, path: Path) -> list:
    run = run_tool('cfn-lint', cfn_lint, ['--format', 'json', str(path)])
    if not (run.stdout or '').strip():
        raise tool_failed('cfn-lint', f'{label}: no output (it prints [] when there are no findings)', run)
    try:
        findings = json.loads(run.stdout)
    except json.JSONDecodeError:
        raise tool_failed('cfn-lint', f'{label}: output is not JSON: {run.stdout.strip()[:200]}', run)
    if not isinstance(findings, list) or not all(
            isinstance(f, dict) and f.get('Rule', {}).get('Id') and f.get('Level') in CFN_LINT_LEVEL_BITS for f in findings):
        raise tool_failed('cfn-lint', f'{label}: output is not a list of findings: {run.stdout.strip()[:200]}', run)
    expected = 0
    for f in findings:
        expected |= CFN_LINT_LEVEL_BITS[f['Level']]
    if run.returncode != expected:
        raise tool_failed('cfn-lint', f'{label}: exit status does not match its {len(findings)} finding(s) (expected {expected})', run)
    return findings


def parliament_findings(parliament: str, label: str, text: str) -> list:
    run = run_tool('parliament', parliament, ['--string', text, '--json'])
    findings = []
    for raw in (run.stdout or '').splitlines():
        if raw.strip():
            try:
                finding = json.loads(raw)
            except json.JSONDecodeError:
                raise tool_failed('parliament', f'{label}: printed a non-JSON line: {raw[:200]}', run)
            if not isinstance(finding, dict) or not finding.get('issue'):
                raise tool_failed('parliament', f'{label}: printed a line that is not a finding: {raw[:200]}', run)
            findings.append(finding)
    if run.returncode != (1 if findings else 0):
        raise tool_failed('parliament', f'{label}: exit status does not match its {len(findings)} finding(s) (expected {1 if findings else 0})', run)
    return findings


def canaries(cfn_lint: str, parliament: str, work: str) -> None:
    """Each tool must report CANARY_ACTION, or it is not really linting."""
    template = Path(work) / 'canary.template.json'
    template.write_text(json.dumps(CANARY_TEMPLATE), encoding='utf-8')
    short = normalize_action(CANARY_ACTION.split(':', 1)[1])
    if not any(f['Rule']['Id'] == 'W3037' and f.get('Message', '').startswith(f"'{short}'")
               for f in cfn_lint_findings(cfn_lint, 'canary', template)):
        raise tool_failed('cfn-lint', f'the canary template did not report W3037 for {CANARY_ACTION}')
    if not any(f.get('issue') == 'UNKNOWN_ACTION' and f.get('location', {}).get('string') == CANARY_ACTION
               for f in parliament_findings(parliament, 'canary', json.dumps(CANARY_POLICY))):
        raise tool_failed('parliament', f'the canary policy did not report UNKNOWN_ACTION for {CANARY_ACTION}')


def lint(root: Path, quiet: bool = False) -> list:
    """Lints the templates and policies under `root`. Returns the unexplained findings as (tool, file, text)."""
    cfn_lint, parliament = tool('cfn-lint'), tool('parliament')
    say = (lambda *_: None) if quiet else print
    unexplained = []
    for label, names in (('DENY_EXTRAS_ACTIONS', DENY_EXTRAS_ACTIONS), ('ALLOWED_UNKNOWN_DENY_EXTRAS', ALLOWED_UNKNOWN_DENY_EXTRAS),
                         ('ALLOWED_UNKNOWN_DENY_ACTIONS', ALLOWED_UNKNOWN_DENY_ACTIONS)):
        duplicates = case_duplicates(names)
        if duplicates:
            raise SetupError(f'{label} names one action twice (action names are case-insensitive): {duplicates}')

    templates = []
    for pattern, placeholder, example in TEMPLATE_FAMILIES:
        found = sorted((root / TEMPLATE_SUBDIR).glob(pattern))
        if not found:
            raise SetupError(f'no templates found for {pattern}')
        templates += [(template_file, placeholder, example) for template_file in found]
    with tempfile.TemporaryDirectory(prefix='role-policy-lint-') as work:
        canaries(cfn_lint, parliament, work)
        derived = parliament_cannot_validate(parliament_action_data(parliament), DENY_EXTRAS_ACTIONS)
        for desc in allowlist_mismatches(ALLOWED_UNKNOWN_DENY_EXTRAS, derived):
            unexplained.append(('allowlist', 'ALLOWED_UNKNOWN_DENY_EXTRAS', desc))
            say(f'UNEXPLAINED allowlist {desc}')
        say(f'parliament cannot validate {len(derived)} of the {len(DENY_EXTRAS_ACTIONS)} DevControlDenyExtras names: {", ".join(derived)}')
        for template_file, placeholder, example in templates:
            text = template_file.read_text(encoding='utf-8')
            if text.count(placeholder) != 1:
                raise SetupError(f'{template_file.name}: expected the placeholder exactly once')
            rendered_text = text.replace(placeholder, example)
            rendered = Path(work) / template_file.name
            rendered.write_text(rendered_text, encoding='utf-8')
            template = json.loads(rendered_text)
            not_actions = allow_not_actions(template)
            for value in not_actions:
                desc = f'{template_file.name}: an Allow statement uses NotAction {value[:120]}; an Allow + NotAction is never accepted'
                unexplained.append(('allow-notaction', template_file.name, desc))
                say(f'UNEXPLAINED allow-notaction {desc}')
            say(f'allow-notaction {template_file.name}: {len(not_actions)} Allow statement(s) with NotAction')
            for name, entry in deny_extras_in_allow(template_statements(template)):
                desc = f'{template_file.name}: {name} is allowed by an Allow ({entry}); it must stay Deny-only'
                unexplained.append(('deny-only', template_file.name, desc))
                say(f'UNEXPLAINED deny-only {desc}')
            findings = cfn_lint_findings(cfn_lint, template_file.name, rendered)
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
        not_actions = allow_not_actions(document)
        for value in not_actions:
            desc = f'{policy.name}: an Allow statement uses NotAction {value[:120]}; an Allow + NotAction is never accepted'
            unexplained.append(('allow-notaction', policy.name, desc))
            say(f'UNEXPLAINED allow-notaction {desc}')
        say(f'allow-notaction {policy.name}: {len(not_actions)} Allow statement(s) with NotAction')
        for name, entry in deny_extras_in_allow(statements(document)):
            desc = f'{policy.name}: {name} is allowed by an Allow ({entry}); it must stay Deny-only'
            unexplained.append(('deny-only', policy.name, desc))
            say(f'UNEXPLAINED deny-only {desc}')
        findings = parliament_findings(parliament, policy.name, text)
        for f in findings:
            ok = explained_parliament(document, f)
            # UNKNOWN_PREFIX's detail names only the prefix: the location string names the action.
            desc = (f"{policy.name}:{f.get('location', {}).get('line')} {f.get('issue')} {f.get('severity')} {f.get('detail', '')[:120]}"
                    f" [{str(f.get('location', {}).get('string'))[:120]}]")
            if not ok:
                unexplained.append(('parliament', policy.name, desc))
            say(f"{'explained  ' if ok else 'UNEXPLAINED'} parliament {desc}")
        say(f'parliament {policy.name}: {len(findings)} finding(s)')
    return unexplained


# --------------------------------------------------------------------------- self-test

def copy_tree(dest: Path) -> None:
    for template_file in [f for pattern, _, _ in TEMPLATE_FAMILIES for f in (REPO / TEMPLATE_SUBDIR).glob(pattern)]:
        (dest / TEMPLATE_SUBDIR).mkdir(parents=True, exist_ok=True)
        shutil.copy2(template_file, dest / TEMPLATE_SUBDIR / template_file.name)
    for rel in POLICY_FILES:
        (dest / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPO / rel, dest / rel)


def mutate_policy(root: Path, policy_file: Path, policy_name: str, mutate) -> None:
    """Applies `mutate(statements)` to `policy_name` in its policy file and in every template carrying it."""
    policy = root / policy_file
    doc = json.loads(policy.read_text(encoding='utf-8'))
    mutate(doc['Statement'])
    policy.write_text(json.dumps(doc, indent=2) + '\n', encoding='utf-8')
    carried = 0
    for template_file in (root / TEMPLATE_SUBDIR).glob('devcontrol-role.v*.template.json'):
        template = json.loads(template_file.read_text(encoding='utf-8'))
        for resource in template.get('Resources', {}).values():
            for p in resource.get('Properties', {}).get('Policies', []) or []:
                if p.get('PolicyName') == policy_name:
                    mutate(p['PolicyDocument']['Statement'])
                    carried += 1
        template_file.write_text(json.dumps(template, indent=2) + '\n', encoding='utf-8')
    if carried == 0:
        raise SetupError(f'self-test: no template carries {policy_name}')


def mutate_read_extras(root: Path, mutate) -> None:
    """DevControlReadExtras: the inline policy both the v1 and the v2 template carry."""
    mutate_policy(root, POLICY_FILES[0], 'DevControlReadExtras', mutate)


def mutate_co(root: Path, mutate) -> None:
    mutate_policy(root, CO_POLICY_FILE, 'DevControlComputeOptimizerRead', mutate)


def mutate_deny_extras(root: Path, mutate) -> None:
    mutate_policy(root, DENY_EXTRAS_POLICY_FILE, 'DevControlDenyExtras', mutate)


def by_effect(effect):
    def pick(sts):
        return next(s for s in sts if s['Effect'] == effect)
    return pick


def denied_moved_into_an_allow(sts: list) -> None:
    """DevControlDenyExtras's Deny emptied of the fourteen, and an Allow naming them added."""
    for s in sts:
        s['Action'] = [a for a in s['Action'] if a not in DENY_EXTRAS_ACTIONS] or ['access-analyzer:ValidatePolicy']
    sts.append({'Sid': 'SelfTestMovedIntoAllow', 'Effect': 'Allow', 'Action': list(DENY_EXTRAS_ACTIONS), 'Resource': '*'})


# (label, the 15th name, mutate): a 15th unknown name in DevControlDenyExtras's Deny must fail in both tools.
DENY_EXTRAS_UNKNOWN_CASE = (
    'a 15th unknown DevControlDenyExtras Deny', 'aidevops:DescribeMadeUpSupportLevel',
    lambda sts: sts[-1]['Action'].append('aidevops:DescribeMadeUpSupportLevel'),
)
def denied_lower_cased_into_an_allow(sts: list) -> None:
    """An Allow naming each of the fourteen in lower case (the Deny kept): still the same actions, so still reported."""
    sts.append({'Sid': 'SelfTestLowerCasedInAllow', 'Effect': 'Allow', 'Action': [normalize_action(a) for a in DENY_EXTRAS_ACTIONS], 'Resource': '*'})


# Each of the fourteen, moved into an Allow, must be reported by the deny-only check; in lower case too.
DENY_EXTRAS_MOVED_CASE = ('the fourteen DevControlDenyExtras names moved into an Allow', denied_moved_into_an_allow)
DENY_EXTRAS_LOWER_CASE = ('the fourteen DevControlDenyExtras names, lower-cased, in an Allow', denied_lower_cased_into_an_allow)
# The DevControlDenyExtras names Parliament knows: each, added to the allowlist (widening), must fail,
# and a Parliament finding for any of them must be reported, never suppressed.
KNOWN_TO_PARLIAMENT = tuple(n for n in DENY_EXTRAS_ACTIONS if n not in ALLOWED_UNKNOWN_DENY_EXTRAS)

# Founder ruling F2 (Dec 8): an Allow + NotAction fails, unconditionally, in every template and policy file.
# The NotAction here is a valid action both tools accept, so only the tool-independent check can fail it.
ALLOW_NOT_ACTION = {'Sid': 'SelfTestAllowNotAction', 'Effect': 'Allow', 'NotAction': ['ec2:DescribeRegions'], 'Resource': '*'}
ALLOW_NOT_ACTION_WHERE = ('customer-role-inline-policy.json', 'devcontrol-role.v1.template.json', 'devcontrol-role.v2.template.json')
# A Deny + NotAction stays under the existing rules (no allow-notaction finding): the valid one lints clean; one
# naming an unknown wildcard (no allowlist names it) fails in both tools, as an unknown name in a Deny's Action does.
DENY_NOT_ACTION_VALID = {'Sid': 'SelfTestDenyNotAction', 'Effect': 'Deny', 'NotAction': ['ec2:DescribeRegions'], 'Resource': '*'}
DENY_NOT_ACTION_UNKNOWN = {'Sid': 'SelfTestDenyNotActionUnknown', 'Effect': 'Deny', 'NotAction': ['compute-optimizer:Reset*'], 'Resource': '*'}

SELF_TEST_CASES = [
    ('an unknown action in the Allow', 'compute-optimizer:GetMadeUpRecommendations',
     lambda sts: by_effect('Allow')(sts)['Action'].append('compute-optimizer:GetMadeUpRecommendations')),
    ('a fifth unknown Deny wildcard', 'compute-optimizer:Reset*',
     lambda sts: by_effect('Deny')(sts)['Action'].append('compute-optimizer:Reset*')),
    ('an allow-listed wildcard moved into the Allow', 'compute-optimizer:Tag*',
     lambda sts: by_effect('Allow')(sts)['Action'].append('compute-optimizer:Tag*')),
]


# Stand-in tools for the tool-failure cases. Each runs under this Python with -I, so it
# behaves the same wherever the self-test runs.
FAKE_CANNOT_IMPORT = 'import devcontrol_self_test_missing_module\n'  # the CI failure: exit 1, a traceback, no output
FAKE_IMPORTS_LATE = ('import sys\n'
                     'if sys.argv[1:] == ["--version"]:\n    print("{name} 0.0 (self-test stand-in)"); sys.exit(0)\n'
                     'import devcontrol_self_test_missing_module\n')
FAKE_SILENT = ('import sys\n'
               'if sys.argv[1:] == ["--version"]:\n    print("{name} 0.0 (self-test stand-in)")\n'
               'sys.exit(0)\n')

# (label, tool, stand-in source or None to leave the tool off PATH, text the error must contain)
TOOL_FAILURE_CASES = [
    ('parliament cannot import (the CI failure on Python 3.12)', 'parliament', FAKE_CANNOT_IMPORT, 'ModuleNotFoundError'),
    ('parliament answers --version, then cannot import', 'parliament', FAKE_IMPORTS_LATE, 'ModuleNotFoundError'),
    ('cfn-lint answers --version, then cannot import', 'cfn-lint', FAKE_IMPORTS_LATE, 'ModuleNotFoundError'),
    ('parliament exits 0 and prints nothing', 'parliament', FAKE_SILENT, 'canary'),
    ('cfn-lint exits 0 and prints nothing', 'cfn-lint', FAKE_SILENT, 'no output'),
    ('parliament is not on PATH', 'parliament', None, 'not on PATH'),
]


def parliament_adding_findings_for(real: str, names) -> str:
    """Stand-in source: the real Parliament, plus an UNKNOWN_ACTION finding for each of `names` in the linted text."""
    return ('import json, subprocess, sys\n'
            f'run = subprocess.run([{real!r}, *sys.argv[1:]], capture_output=True, text=True)\n'
            'sys.stdout.write(run.stdout)\n'
            'sys.stderr.write(run.stderr)\n'
            'text = sys.argv[2] if sys.argv[1:2] == ["--string"] and len(sys.argv) > 2 else ""\n'
            f'added = [n for n in {tuple(names)!r} if n in text]\n'
            'for n in added:\n'
            '    print(json.dumps({"issue": "UNKNOWN_ACTION", "title": "Unknown action", "severity": "MEDIUM", "description": "",'
            ' "detail": "Unknown action " + n, "location": {"line": 1, "column": 1, "filepath": None, "string": n}}))\n'
            'sys.exit(1 if added else run.returncode)\n')


def run_with_stand_in(bin_dir: Path, name: str, source, interpreter: str = sys.executable) -> subprocess.CompletedProcess:
    """Runs this script's lint (no arguments) with only the real tools, or the stand-in, on PATH."""
    bin_dir.mkdir(parents=True)
    for real in ('cfn-lint', 'parliament'):
        if real != name:
            os.symlink(tool(real), bin_dir / real)
    if source is not None:
        fake = bin_dir / name
        fake.write_text(f'#!{interpreter} -I\n' + source.replace('{name}', name), encoding='utf-8')
        fake.chmod(0o755)
    env = offline_env()
    env['PATH'] = str(bin_dir)
    return subprocess.run([sys.executable, '-I', str(Path(__file__).resolve())], capture_output=True, text=True,
                          env=env, stdin=subprocess.DEVNULL, cwd=str(REPO))


def known_to_parliament() -> tuple:
    """The DevControlDenyExtras names Parliament's own data has, derived from it, never read off the allowlist,
    so a widened allowlist cannot empty the cases below."""
    cannot = parliament_cannot_validate(parliament_action_data(tool('parliament')), DENY_EXTRAS_ACTIONS)
    return tuple(n for n in DENY_EXTRAS_ACTIONS if n not in cannot)


def widening_cases(clean_root: Path) -> list:
    """The allowlist plus one name Parliament knows must fail ("allowlist"), for each such name."""
    global ALLOWED_UNKNOWN_DENY_EXTRAS
    failures = []
    narrow = ALLOWED_UNKNOWN_DENY_EXTRAS
    known = known_to_parliament()
    if known != KNOWN_TO_PARLIAMENT or len(known) != 3 or not all(n.startswith('access-analyzer:') for n in known):
        failures.append(f'parliament knows {known}; the allowlist leaves {KNOWN_TO_PARLIAMENT}; expected the three access-analyzer names')
        print(f'self-test the names parliament knows: {known}, the allowlist leaves {KNOWN_TO_PARLIAMENT} (FAIL)')
    for name in known:
        # Already allow-listed (a widened allowlist): lint it as it is; the "allowlist" finding must still be there.
        ALLOWED_UNKNOWN_DENY_EXTRAS = narrow if name in narrow else narrow + (name,)
        try:
            found = lint(clean_root, quiet=True)
        finally:
            ALLOWED_UNKNOWN_DENY_EXTRAS = narrow
        ok = [(t, f) for t, f, _ in found] == [('allowlist', 'ALLOWED_UNKNOWN_DENY_EXTRAS')] and found[0][2].startswith(f'{name} is allow-listed')
        print(f"self-test {name} added to the allowlist (widening): {[d for _, _, d in found] or 'no finding'} {'(ok)' if ok else '(FAIL)'}")
        if not ok:
            failures.append(f'widening the allowlist with {name}')
    return failures


def known_name_finding_case(bin_dir: Path) -> list:
    """A Parliament finding for a name Parliament knows is reported, never suppressed: a stand-in adds one for each."""
    real = tool('parliament')
    known = known_to_parliament()
    run = run_with_stand_in(bin_dir, 'parliament', parliament_adding_findings_for(real, known), interpreter_of(real)[0])
    reported = [name for name in known if any(
        line.startswith(f'UNEXPLAINED parliament {DENY_EXTRAS_POLICY_FILE.name}:') and line.endswith(f'[{name}]')
        for line in run.stdout.splitlines())]
    ok = len(known) == 3 and run.returncode == 1 and reported == list(known)
    print(f'self-test a parliament finding for a name it knows is reported, not suppressed: exit {run.returncode}, '
          f"{len(reported)}/{len(known)} reported {'(ok)' if ok else '(FAIL)'}")
    return [] if ok else ['a parliament finding for a name it knows was not reported']


def not_action_cases(work: Path, clean: list) -> list:
    """Founder ruling F2: Allow + NotAction fails everywhere it appears; Deny + NotAction keeps the existing rules."""
    failures = []
    # Today's files: the clean copy is clean (checked by the caller) and holds no Allow + NotAction at all.
    base = work / 'clean'
    present = [str(f.relative_to(base)) for f in sorted(base.rglob('*.json')) if allow_not_actions(json.loads(f.read_text(encoding='utf-8')))]
    scanned = sorted(f.name for f in base.rglob('*.json'))
    expected = {'devcontrol-role.v1.template.json', 'devcontrol-role.v2.template.json', 'devcontrol-remediation.v1.template.json', *(rel.name for rel in POLICY_FILES)}
    ok = not present and not [t for t, _, _ in clean if t == 'allow-notaction'] and expected <= set(scanned)
    print(f"self-test today's templates and policies: {len(scanned)} files, Allow + NotAction in {present or 'none'} {'(ok)' if ok else '(FAIL)'}")
    if not ok:
        failures.append("today's files and Allow + NotAction")

    root = work / 'allow-notaction'
    copy_tree(root)
    mutate_read_extras(root, lambda sts: sts.append(dict(ALLOW_NOT_ACTION)))
    found = lint(root, quiet=True)
    hits = sorted(f for t, f, _ in found if t == 'allow-notaction')
    others = [t for t, _, _ in found if t != 'allow-notaction']
    ok = hits == sorted(ALLOW_NOT_ACTION_WHERE) and not others
    print(f"self-test an Allow + NotAction (DevControlReadExtras, v1 and v2): allow-notaction in {hits or 'none'}, "
          f"other findings {others or 'none'} {'(ok)' if ok else '(FAIL)'}")
    if not ok:
        failures.append('an Allow + NotAction')

    root = work / 'deny-notaction-valid'
    copy_tree(root)
    mutate_read_extras(root, lambda sts: sts.append(dict(DENY_NOT_ACTION_VALID)))
    found = lint(root, quiet=True)
    ok = not found
    print(f"self-test a valid Deny + NotAction: {[d for _, _, d in found] or 'no finding'} {'(ok)' if ok else '(FAIL)'}")
    if not ok:
        failures.append('a valid Deny + NotAction')

    root = work / 'deny-notaction-unknown'
    copy_tree(root)
    mutate_co(root, lambda sts: sts.append(dict(DENY_NOT_ACTION_UNKNOWN)))
    found = lint(root, quiet=True)
    short = normalize_action('Reset*')
    tools = {t for t, _, desc in found if 'compute-optimizer:Reset*' in desc or f"'{short}'" in desc}
    notaction = [f for t, f, _ in found if t == 'allow-notaction']
    ok = tools == {'cfn-lint', 'parliament'} and not notaction
    print(f"self-test a Deny + NotAction naming an unknown wildcard: unexplained from {sorted(tools) or 'none'}, "
          f"allow-notaction in {notaction or 'none'} {'(ok)' if ok else '(FAIL)'}")
    if not ok:
        failures.append('a Deny + NotAction naming an unknown wildcard')
    return failures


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
            short = normalize_action(action.split(':', 1)[1])
            tools = {t for t, _, desc in found if action in desc or f"'{short}'" in desc}
            ok = tools == {'cfn-lint', 'parliament'}
            print(f"self-test {label} ({action}): unexplained from {sorted(tools) or 'none'} {'(ok)' if ok else '(FAIL)'}")
            if not ok:
                failures.append(label)
        label, action, mutate = DENY_EXTRAS_UNKNOWN_CASE
        root = Path(work) / 'deny-extras-unknown'
        copy_tree(root)
        mutate_deny_extras(root, mutate)
        found = lint(root, quiet=True)
        short = normalize_action(action.split(':', 1)[1])
        tools = {t for t, _, desc in found if action in desc or f"'{short}'" in desc}
        ok = tools == {'cfn-lint', 'parliament'}
        print(f"self-test {label} ({action}): unexplained from {sorted(tools) or 'none'} {'(ok)' if ok else '(FAIL)'}")
        if not ok:
            failures.append(label)
        for case_dir, (label, mutate) in (('deny-extras-moved', DENY_EXTRAS_MOVED_CASE), ('deny-extras-lower', DENY_EXTRAS_LOWER_CASE)):
            root = Path(work) / case_dir
            copy_tree(root)
            mutate_deny_extras(root, mutate)
            found = lint(root, quiet=True)
            # In the policy file and in the template: each name, from the deny-only check.
            missed = [(name, where) for name in DENY_EXTRAS_ACTIONS for where in (DENY_EXTRAS_POLICY_FILE.name, 'devcontrol-role.v2.template.json')
                      if not any(t == 'deny-only' and f == where and desc.startswith(f'{where}: {name} ') for t, f, desc in found)]
            ok = not missed
            print(f"self-test {label}: {len(DENY_EXTRAS_ACTIONS) * 2 - len(missed)}/{len(DENY_EXTRAS_ACTIONS) * 2} reported by deny-only {'(ok)' if ok else '(FAIL) missed ' + str(missed)}")
            if not ok:
                failures.append(label)
        failures.extend(not_action_cases(Path(work), clean))
        failures.extend(widening_cases(base))
        failures.extend(known_name_finding_case(Path(work) / 'bin-known'))
        for i, (label, name, source, reason) in enumerate(TOOL_FAILURE_CASES):
            run = run_with_stand_in(Path(work) / f'bin{i}', name, source)
            err = run.stderr or ''
            ok = run.returncode == 2 and f'{name} ' in err and reason in err and 'unexplained finding(s)' not in run.stdout
            last = err.strip().splitlines()[-1][:160] if err.strip() else 'no stderr'
            print(f"self-test {label}: exit {run.returncode}, {last} {'(ok)' if ok else '(FAIL)'}")
            if not ok:
                failures.append(label)
    print(f'self-test: {len(failures)} failure(s)')
    return 1 if failures else 0


def main(argv: list) -> int:
    try:
        cfn_lint, parliament = tool('cfn-lint'), tool('parliament')
        print(f"{version('cfn-lint', cfn_lint)}; {version('parliament', parliament)}")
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
