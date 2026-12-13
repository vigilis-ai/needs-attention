# Security

## Reporting a vulnerability

Please report it privately through GitHub: the **Security** tab of this repository, then
**Report a vulnerability**. Don't open a public issue for it.

The mod runs inside your Claude Code sessions. It reads and writes files under its data folder,
starts the sink's tool when the profile turns reporting on, and calls the broker the profile
names. A way to make any of those reach further than the profile says is a vulnerability.

## What the build checks

- **Tests**, on every push and pull request: the store tests (`node --test store/*.test.mjs`)
  and the runtime tests (`claude plugin test .`).
- **Code scanning**, on every push, pull request and Monday: CodeQL reads the JavaScript and
  TypeScript.
- **Secrets**, on every push, pull request and Monday: gitleaks reads the whole git history. A
  finding fails the build and gets an issue labelled `secret-in-history` (the rule, file and
  commit, never the value). It closes once the secret is rotated and its fingerprint is added to
  `.gitleaksignore`.

The mod has no third-party packages, only Node's own modules and the Claude Code host, so there
is no lockfile to scan. A change that adds a package also adds a dependency scan.

CodeQL findings show under **Security → Code scanning**, and Dependabot keeps the pinned actions
current. A vulnerability found by hand goes through private reporting above, and is published as
a security advisory once it is fixed.

## Supported versions

Fixes go into the latest release only.
