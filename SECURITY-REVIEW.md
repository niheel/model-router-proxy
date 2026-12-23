# Security review, 2026-12-23

Independent review of the whole repository, focused on the Copilot fallback
(commit `d22fbb4`). Both findings were fixed in 0.5.0 before publishing, and a
second review of the fix found no new vulnerabilities.

| # | Severity | File | Lines | Finding | Confidence | Status |
|---|---|---|---|---|---|---|
| 1 | High | `lib/proxy.js` | 252-264, 331-336 | Any valid provider key can use the backups | 9/10 | Fixed |
| 2 | Low | `README.md`, packaging | 317-318 | Probe script and tests are packaged | 10/10 | Fixed |

(Line numbers refer to `d22fbb4`.)

## 1. Any valid provider key could use the backups (High, fixed)

The proxy treated a key the provider accepted as the owner's key, and an "out of
credit" answer counted too, so an empty account was enough. Another local
account or sandboxed program could get replies from the owner's Copilot model or
use a stored backup key.

**Fix:** a backup now runs only when the request carries the key VS Code holds
for that model. The extension has VS Code send a request tagged with a random
one-time code and compares key hashes. No key is stored. See `lib/verify.js` and
`test/verify.test.js`.

Minor limits that remain, both failing safe or short-lived:

- A replaced or revoked key can stay trusted for up to five minutes.
- If a check fails during an outage, a following wrong-key request can block
  backups for about 30 seconds.

## 2. Probe script and tests were packaged (Low, fixed)

`.vscodeignore` now leaves `experiments/` and `test/` out of the extension.

## Still open from earlier

Another program can take the port while the proxy is not listening and receive
your provider keys. See the Security section of the README.

## Checks

- Git history: no matches for common key formats, home-directory paths or
  personal email addresses.
- `npm audit --omit=dev`: no vulnerabilities.
- The automated credential scan did not run, and this was not an exhaustive
  review.
