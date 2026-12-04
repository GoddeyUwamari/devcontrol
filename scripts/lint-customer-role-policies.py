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

Every finding fails the run unless it is listed in EXPLAINED below. Today the only
explained findings are the forward-looking Deny wildcards in DevControlComputeOptimizerRead
(compute-optimizer:Create*, Start*, Tag*, Untag*): the founder approved them on
Dec 4 to deny any write AWS may add under those verbs, and both tools report them
because they match no Compute Optimizer action that exists today.

Usage (tools from scripts/policy-lint-requirements.txt on PATH, or in a venv):
  python3 -m venv /tmp/policy-lint && /tmp/policy-lint/bin/pip install -r scripts/policy-lint-requirements.txt
  PATH=/tmp/policy-lint/bin:$PATH python3 scripts/lint-customer-role-policies.py
Exit status: 0 clean (explained findings only), 1 unexplained findings, 2 setup error.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TEMPLATE_DIR = REPO / 'lib' / 'aws' / 'cloudformation'
POLICIES = [REPO / 'lib' / 'aws' / 'customer-role-inline-policy.json', REPO / 'lib' / 'aws' / 'customer-role-co-policy.json']
EXAMPLE_ACCOUNT = '111122223333'  # AWS's documented example account ID; never a real one.

# The forward-looking Deny wildcards in DevControlComputeOptimizerRead that match no action today.
FORWARD_WILDCARDS = ['Create*', 'Start*', 'Tag*', 'Untag*']
CO_POLICY_NAME = 'DevControlComputeOptimizerRead'


def explained_cfn(template_text: str, finding: dict) -> bool:
    """cfn-lint W3037 (unknown action) for exactly one forward wildcard, in a template that carries the CO policy."""
    if CO_POLICY_NAME not in template_text or finding.get('Rule', {}).get('Id') != 'W3037':
        return False
    message = finding.get('Message', '')
    return any(message.startswith(f"'{w.lower()}' is not one of [") for w in FORWARD_WILDCARDS)


def explained_parliament(policy: Path, finding: dict) -> bool:
    """Parliament UNKNOWN_ACTION for exactly one forward wildcard, in DevControlComputeOptimizerRead."""
    if policy.name != 'customer-role-co-policy.json' or finding.get('issue') != 'UNKNOWN_ACTION':
        return False
    return finding.get('location', {}).get('string') in {f'compute-optimizer:{w}' for w in FORWARD_WILDCARDS}


def offline_env() -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith('AWS_')}
    env.update({'AWS_CONFIG_FILE': os.devnull, 'AWS_SHARED_CREDENTIALS_FILE': os.devnull, 'AWS_EC2_METADATA_DISABLED': 'true'})
    return env


def tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        print(f'{name} is not on PATH; install scripts/policy-lint-requirements.txt (see this file\'s header)', file=sys.stderr)
        sys.exit(2)
    return path


def version(path: str) -> str:
    out = subprocess.run([path, '--version'], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
    return (out.stdout or out.stderr).strip().splitlines()[-1] if (out.stdout or out.stderr).strip() else 'unknown'


def main() -> int:
    cfn_lint, parliament = tool('cfn-lint'), tool('parliament')
    print(f'cfn-lint {version(cfn_lint)}; parliament {version(parliament)}')
    unexplained = 0

    templates = sorted(TEMPLATE_DIR.glob('devcontrol-role.v*.template.json'))
    if not templates:
        print('no templates found', file=sys.stderr)
        return 2
    with tempfile.TemporaryDirectory(prefix='role-policy-lint-') as work:
        for template in templates:
            text = template.read_text(encoding='utf-8')
            if text.count('{{PLATFORM_ACCOUNT_ID}}') != 1:
                print(f'{template.name}: expected the placeholder exactly once', file=sys.stderr)
                return 2
            rendered = Path(work) / template.name
            rendered.write_text(text.replace('{{PLATFORM_ACCOUNT_ID}}', EXAMPLE_ACCOUNT), encoding='utf-8')
            run = subprocess.run([cfn_lint, '--format', 'json', str(rendered)], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
            try:
                findings = json.loads(run.stdout or '[]')
            except json.JSONDecodeError:
                print(f'{template.name}: cfn-lint did not return JSON (exit {run.returncode}): {run.stderr.strip()[:500]}', file=sys.stderr)
                return 2
            for f in findings:
                line = f.get('Location', {}).get('Start', {}).get('LineNumber')
                ok = explained_cfn(text, f)
                unexplained += 0 if ok else 1
                print(f"{'explained  ' if ok else 'UNEXPLAINED'} cfn-lint {template.name}:{line} {f.get('Rule', {}).get('Id')} {f.get('Message', '')[:120]}")
            print(f'cfn-lint {template.name}: {len(findings)} finding(s)')

    for policy in POLICIES:
        document = policy.read_text(encoding='utf-8').replace('<ACCOUNT_ID>', EXAMPLE_ACCOUNT)
        json.loads(document)
        run = subprocess.run([parliament, '--string', document, '--json'], capture_output=True, text=True, env=offline_env(), stdin=subprocess.DEVNULL)
        if run.returncode not in (0, 1):
            print(f'{policy.name}: parliament failed (exit {run.returncode}): {run.stderr.strip()[:500]}', file=sys.stderr)
            return 2
        findings = []
        for raw in run.stdout.splitlines():
            if raw.strip():
                try:
                    findings.append(json.loads(raw))
                except json.JSONDecodeError:
                    print(f'{policy.name}: parliament printed a non-JSON line: {raw[:200]}', file=sys.stderr)
                    return 2
        for f in findings:
            ok = explained_parliament(policy, f)
            unexplained += 0 if ok else 1
            print(f"{'explained  ' if ok else 'UNEXPLAINED'} parliament {policy.name}:{f.get('location', {}).get('line')} {f.get('issue')} {f.get('severity')} {f.get('detail', '')[:120]}")
        print(f'parliament {policy.name}: {len(findings)} finding(s)')

    print(f'{unexplained} unexplained finding(s)')
    return 1 if unexplained else 0


if __name__ == '__main__':
    sys.exit(main())
