# Security

## Reporting a vulnerability

Please report it privately through GitHub: the **Security** tab of this repository, then
**Report a vulnerability**. Don't open a public issue for it.

The mod runs inside your Claude Code sessions. It reads and writes files under its data folder,
starts the sink's tool when the profile turns reporting on, and calls the broker the profile
names. A way to make any of those reach further than the profile says is a vulnerability.

## What the build checks

Every push, every pull request and every Monday:

- **Tests**: the store tests (`node --test store/*.test.mjs`) and the runtime tests
  (`claude plugin test .`), on pushes and pull requests.
- **Code scanning**: CodeQL reads the JavaScript and TypeScript.
- **Secrets**: gitleaks reads the whole git history, and a finding fails the build.

The mod has no third-party packages, only Node's own modules and the Claude Code host, so there
is no lockfile to scan. A change that adds a package also adds a dependency scan. Dependabot keeps
the pinned actions current.

Every finding on `main` also gets a public GitHub issue: label `code-scanning` for CodeQL,
`secret-in-history` for secrets (rule, file and commit only, never the value). The scanners and
their logs are public, so the issues add a dated history rather than new information. A
code-scanning issue closes when the alert is fixed, or dismissed with a reason; a secret issue
closes once the secret is rotated and its fingerprint is added to `.gitleaksignore`. Either
reopens if the finding comes back.

A vulnerability you find by hand, that the scans don't catch, goes through private reporting
above. It is published as a security advisory once it is fixed.

## Supported versions

Fixes go into the latest release only.
