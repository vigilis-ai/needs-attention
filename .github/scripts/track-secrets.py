"""One GitHub issue per secret gitleaks finds in the git history, kept in step with the scan.

  track-secrets.py leaks.json

A finding gets an issue, labelled `secret-in-history`, naming the rule, file and commit, never the
value, and saying to rotate the key. History can't change, so the issue closes once the finding's
fingerprint is in .gitleaksignore (rotated, or not a real secret).

GH_TOKEN, GITHUB_REPOSITORY and RUN_URL come from the environment.
"""

import json
import os
import subprocess
import sys

LABEL = "secret-in-history"
RUN_URL = os.environ.get("RUN_URL", "")


def gh(*args: str) -> str:
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True).stdout


def main(path: str) -> None:
    leaks = json.load(open(path)) if os.path.getsize(path) else []
    try:
        ignored = {l.strip() for l in open(".gitleaksignore") if l.strip() and not l.startswith("#")}
    except FileNotFoundError:
        ignored = set()
    gh("label", "create", LABEL, "--color", "B60205", "--force",
       "--description", "A secret found in git history by the security scan")
    issues = json.loads(gh("issue", "list", "--label", LABEL, "--state", "all", "--limit", "500",
                           "--json", "number,state,body"))
    by_fp = {}
    for issue in issues:
        for line in (issue.get("body") or "").splitlines():
            if line.startswith("<!-- gitleaks:"):
                by_fp[line.strip().removeprefix("<!-- gitleaks:").removesuffix(" -->")] = issue
    for leak in leaks:
        fp = leak.get("Fingerprint", "")
        if not fp or fp in ignored:
            continue
        issue = by_fp.get(fp)
        if issue is not None:
            if issue["state"] == "CLOSED":
                gh("issue", "reopen", str(issue["number"]), "--comment", f"Reported again by {RUN_URL}")
            continue
        commit = leak.get("Commit", "")[:7]
        body = (f"The security scan found a possible secret (rule `{leak.get('RuleID')}`) in "
                f"`{leak.get('File')}` line {leak.get('StartLine')}, committed in {commit}.\n\n"
                f"Removing it from the code doesn't help: it stays in git history. Rotate it first, then add "
                f"this fingerprint to `.gitleaksignore` (or add it there if it isn't a real secret), which "
                f"closes this issue:\n\n```\n{fp}\n```\n\nFound by {RUN_URL}\n\n<!-- gitleaks:{fp} -->")
        gh("issue", "create", "--title", f"Possible secret in {leak.get('File')} ({commit})",
           "--label", LABEL, "--body", body)
    for fp, issue in by_fp.items():
        if fp in ignored and issue["state"] == "OPEN":
            gh("issue", "close", str(issue["number"]), "--reason", "completed", "--comment",
               f"Fingerprint added to `.gitleaksignore` (rotated, or not a real secret). ({RUN_URL})")


if __name__ == "__main__":
    main(sys.argv[1])
