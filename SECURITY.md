# Security policy

## Reporting a vulnerability

Report vulnerabilities through GitHub's private vulnerability reporting. Open the
[Security tab](https://github.com/rmk40/opencode-session-recall/security) of this repository and
choose **Report a vulnerability**. Do not open a public issue, pull request or discussion for a
suspected vulnerability.

Include the affected version and the OpenCode version (v1 or v2 host). Describe how the plugin was
configured and the steps that show the problem. Never include a real API key or token for a model
provider or any other service. Describe where a key or token leaked instead of pasting it.

## Response targets

After the maintainer confirms a report, the aim is to release a fix within these times, counted
from the report and set by severity.

| Severity | Fix target |
| -------- | ---------- |
| Critical | 3 days     |
| High     | 30 days    |
| Medium   | 60 days    |
| Low      | 90 days    |

## Supported versions

Fixes ship in a new release of the latest minor version. Older minor versions do not receive fixes,
so upgrade to the latest release to get them.
