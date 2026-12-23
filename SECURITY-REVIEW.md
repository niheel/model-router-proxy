# Security review, 2026-12-23

Independent review of the whole repository, focused on the Copilot fallback
(commit `d22fbb4`). No code has been changed in response yet.

| # | Severity | File | Lines | Finding | Confidence | Status |
|---|---|---|---|---|---|---|
| 1 | High | `lib/proxy.js` | 252-264, 331-336 | Any valid provider key can use the backups | 9/10 | Open |
| 2 | Low | `README.md`, packaging | 317-318 | Probe script and tests are packaged | 10/10 | Open |

## 1. Any valid provider key can use the backups (High, open)

The proxy treats a key the provider accepts as the owner's key. That only shows
the caller has *a* working account. An "out of credit" answer is also taken as
acceptance, so an empty account is enough.

**Impact:** another local account or sandboxed program that can reach the port
can get replies from your Copilot model (`copilot-fallback`), at your expense,
or cause your stored backup key to be used. Browser pages are blocked. The
reviewer reproduced this with a fake provider and a stand-in for Copilot.

**Versions:** `d22fbb4` (0.4.0) adds the empty-account and Copilot cases. Earlier
versions have a weaker form: a funded account can spend a stored backup key.

**Until fixed:** do not set `copilot-fallback`, and store no backup keys.

**Fix options** (neither stores keys anywhere except VS Code SecretStorage):

- Allow backups only when the incoming key matches one stored for that provider,
  compared as hashes in constant time. Strongest; one-time key entry.
- Allow backups only when the connecting process is VS Code. No setup, macOS
  only, somewhat weaker.

Either way, add a test where a second valid key gets no backup, and correct the
README's Security section.

## 2. Probe script and tests are packaged (Low, open)

There is no `.vscodeignore`, so the built extension includes `experiments/` and
`test/`, although the README says the probe script is not packaged. It only runs
if started by hand. **Fix:** exclude `experiments/**`, `test/**`, `*.vsix` and
`*.log`, then rebuild.

## Still open from earlier

Another program can take the port while the proxy is not listening and receive
your provider keys. See the Security section of the README.

## Checks

- Git history: no matches for common key formats, home-directory paths or
  personal email addresses.
- `npm audit --omit=dev`: no vulnerabilities.
- The automated credential scan did not run, and this was not an exhaustive
  review.
