"""One GitHub issue per CodeQL alert, kept in step with the scan.

  track-code-scanning.py

The scanner and its results are public, so every finding is filed in the open: the issue adds the
dated history, not new information. Issues are labelled `code-scanning`:
  - an open alert with no issue gets one (a closed one is reopened if the alert comes back);
  - an alert fixed by a change closes its issue as completed;
  - an alert dismissed (false positive, used in tests, won't fix) closes its issue as not planned,
    with the reason and comment given when it was dismissed.
Every change is a comment linking the scan run, so each issue is the finding's history.

GH_TOKEN, GITHUB_REPOSITORY and RUN_URL come from the environment.
"""

import json
import os
import subprocess

LABEL = "code-scanning"
REPO = os.environ["GITHUB_REPOSITORY"]
RUN_URL = os.environ.get("RUN_URL", "")


def gh(*args: str) -> str:
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True).stdout


def marker(number: int) -> str:
    return f"<!-- codeql:{number} -->"


def main() -> None:
    out = gh("api", "--paginate", f"repos/{REPO}/code-scanning/alerts?per_page=100", "--jq", ".[]")
    alerts = [json.loads(line) for line in out.splitlines() if line.strip()]
    gh("label", "create", LABEL, "--color", "B60205", "--force",
       "--description", "A finding from CodeQL code scanning")
    issues = json.loads(gh("issue", "list", "--label", LABEL, "--state", "all", "--limit", "500",
                           "--json", "number,state,body"))
    by_marker = {}
    for issue in issues:
        for line in (issue.get("body") or "").splitlines():
            if line.startswith("<!-- codeql:"):
                by_marker[line.strip()] = issue

    for a in alerts:
        key = marker(a["number"])
        issue = by_marker.get(key)
        rule = a.get("rule", {})
        loc = a.get("most_recent_instance", {}).get("location", {})
        where = f"{loc.get('path', '?')} line {loc.get('start_line', '?')}"
        if a["state"] == "open":
            if issue is None:
                body = (f"CodeQL reports **{rule.get('description') or rule.get('id')}** "
                        f"(`{rule.get('id')}`, severity {rule.get('security_severity_level') or rule.get('severity')}) "
                        f"in `{where}`.\n\n{a.get('html_url')}\n\n"
                        f"It closes when a change fixes it, or when the alert is dismissed with a reason. "
                        f"Found by {RUN_URL}\n\n{key}")
                gh("issue", "create", "--title", f"{rule.get('description') or rule.get('id')} in {loc.get('path', '?')}",
                   "--label", LABEL, "--body", body)
            elif issue["state"] == "CLOSED":
                gh("issue", "reopen", str(issue["number"]), "--comment", f"Reported again by {RUN_URL}")
        elif issue is not None and issue["state"] == "OPEN":
            if a["state"] == "dismissed":
                why = a.get("dismissed_reason") or "dismissed"
                note = f": {a['dismissed_comment']}" if a.get("dismissed_comment") else ""
                gh("issue", "close", str(issue["number"]), "--reason", "not planned", "--comment",
                   f"Dismissed as {why}{note} ({RUN_URL})")
            else:
                gh("issue", "close", str(issue["number"]), "--reason", "completed", "--comment",
                   f"Fixed: no longer reported. ({RUN_URL})")


if __name__ == "__main__":
    main()
