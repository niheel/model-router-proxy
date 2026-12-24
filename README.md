# Model Proxy (local VS Code extension, 0.6.3)

> **This code was written by GitHub Copilot in VS Code**, directed by
> [@niheel](https://github.com/niheel). It is a personal experiment, not an
> official GitHub, Microsoft, DeepSeek or CommandCode project. Review it before
> trusting it with your API keys, and read [Security](#security) first.

## Why it exists

- **Thinking and effort on DeepSeek endpoints.** Using DeepSeek's own endpoint
  as a VS Code custom model, reasoning effort and thinking did not work
  reliably: chats could fail with HTTP 400 over missing `reasoning_content`
  (see [microsoft/vscode#344748](https://github.com/microsoft/vscode/issues/344748)).
- **Limits of the model router.** A route's `model` list moves on only when a
  model is unavailable, not when a request fails. The proxy adds retries and
  optional failover underneath the router, without changing which route or
  model the router picks.
- **Cost and usage visibility.** A panel shows requests, errors, latency, tokens
  and estimated cost, to help diagnose problems and tune your model routers and
  spend. It cannot tell which router route or chat a request came from.

## How it works

A loopback proxy behind your custom endpoint models. Copilot still sees the real
model, so the effort picker, router effort, thinking display, tools, images,
context sizes and usage work as usual.

```
Copilot chat -> custom endpoint model (url http://127.0.0.1:47821/<upstream>/v1)
             -> model proxy -> api.deepseek.com / api.commandcode.ai
```

## What it does

| Problem found by probing | What the proxy does |
|---|---|
| VS Code sends `reasoning_effort` only, and nothing for `none` | DeepSeek: sends `thinking` enabled or disabled. CommandCode: `none` becomes `off`, `minimal` becomes `low`. |
| DeepSeek returns 400 for history without `reasoning_content` (another model's turns, steps without reasoning) | Fills `""`. If a 400 about reasoning still occurs, retries once with thinking off. |
| Transient 429/5xx, network errors, silent upstream | Retries before any output. `timeout-seconds` (default 120) limits the wait for the first byte of a stream, and five times that for a non-streamed reply, which arrives all at once. |
| CommandCode answers `400 session_id_required` to a chat request without a session ID | Sends `CommandCode-Session-Id`, a hash of the system prompt and first user message, so it stays the same for a conversation. A non-empty session header you already send is kept; a blank one is ignored. |
| Provider outage, out of credit, or a known policy `400` (currently only `session_id_required`) | Optional failover to the same model at another upstream. Other `400`s, including `unsupported_parameter`, are returned as they are. |

Once a reply has started it is never retried: a broken stream is cut so Copilot
sees a failure and does not take a short answer as complete.

## Settings: `~/.agents/model-proxy/proxy.yaml`

Created on first run; saved changes apply immediately, and a broken edit keeps
the last good settings.

| Field | Meaning |
|---|---|
| `port` | Loopback port, default `47821`. |
| `upstreams.<name>.url` | Provider base URL (https). |
| `dialect` | `deepseek`, `commandcode` or `passthrough`. |
| `model` | This provider's name for the model; needed for failover. |
| `when-no-effort` | `disabled` (thinking off) or `default` (leave the provider's default). |
| `retries` | 0 to 5, default 1. |
| `timeout-seconds` | Wait for a streaming reply to start, default 120; a non-streamed reply gets five times this. Must be a finite positive number. |
| `fallback` | List of upstream names to try after retries fail, such as `[commandcode]`. |
| `price` | Optional USD cost per 1M tokens: `input`, `cached-input`, `output`, `peak-multiplier` (default 1). Non-negative numbers. |

### Prices

Cost estimates are computed from `price`, or shown as `—` when no price is
known. Built-in defaults apply when both the endpoint's host and `model` match
(USD per 1M tokens, read 2026-12-23):

| Endpoint host | Model | Input | Cached input | Output | Peak multiplier | Source |
|---|---|---|---|---|---|---|
| `api.deepseek.com` | `deepseek-flash` | 0.15 | 0.003 | 0.6 | 2 | `api-docs.deepseek.com/quick_start/pricing` |
| `api.commandcode.ai` | `deepseek/deepseek-v4.1-flash` | 0.15 | 0.003 | 0.6 | 2 | `commandcode.ai/docs/resources/pricing-limits` |
| `api.commandcode.ai` | `z-ai/glm-5.3-flash` | 0.15 | 0.03 | 0.5 | 1 | `commandcode.ai/docs/resources/pricing-limits` |
| `api.z.ai` | `glm-5.4` | 1.4 | 0.26 | 4.4 | 1 | `docs.z.ai/guides/overview/pricing` |
| `api.z.ai` | `glm-5.3` | 1.4 | 0.26 | 4.4 | 1 | `docs.z.ai/guides/overview/pricing` |
| `api.z.ai` | `glm-5.3-flash` | 0.15 | 0.03 | 0.5 | 1 | `docs.z.ai/guides/overview/pricing` |
| `token-plan.ap-southeast-1.maas.aliyuncs.com` | `qwen4-max` | 1.5 | 0.075 | 4.5 | 1 | `alibabacloud.com/help/en/model-studio/model-pricing` |
| `token-plan.ap-southeast-1.maas.aliyuncs.com` | `qwen3.8-flash` | 0.15 | 0.016 | 0.47 | 1 | `alibabacloud.com/help/en/model-studio/model-pricing` |

Command Code bills at underlying list rates, with the same peak hours as
DeepSeek; the token-plan host is Alibaba's subscription endpoint, so its rows
estimate cost at Model Studio's Singapore (International) list prices rather
than the credits actually deducted. A `price` block in `proxy.yaml` overrides
the default:

```yaml
upstreams:
  deepseek:
    url: https://api.deepseek.com/v1
    model: deepseek-flash
    price: { input: 0.15, cached-input: 0.003, output: 0.6, peak-multiplier: 2 }
```

The peak multiplier applies during 01:00-04:00 and 06:00-10:00 UTC, Monday to
Friday (holidays ignored), and only when `peak-multiplier` is above 1. Requests
without usage data or a matching price are counted as unknown instead of zero.

## Model entry (`chatLanguageModels.json`)

```json
"url": "http://127.0.0.1:47821/deepseek/v1",
"thinking": true,
"supportsReasoningEffort": ["none", "low", "medium", "high", "max"],
"reasoningEffortFormat": "chat-completions"
```

Set a default under the group's `settings` (`"reasoningEffort": "high"`):
with `when-no-effort: disabled`, a request without effort runs without thinking.
To undo, restore the provider's original `url`.

## Failover

**Copilot as last resort.** Add `copilot-fallback: <Copilot model>` to an
upstream (with its `model`) and, when the provider is down or out of credit, the
extension answers with that GitHub Copilot model. It needs no stored key, spends
Copilot credits, and runs only inside VS Code. The chat keeps showing your
original model; the panel shows `copilot`. VS Code may ask once to let the
extension use Copilot models; run **Model Proxy: Allow Copilot Backup** to ask
now with one tiny request per configured backup model, and the panel shows each
as allowed or not yet. A conversation too long for the Copilot model returns
the provider's error instead.

For a backup answer the proxy forwards the picked reasoning effort
(`low`/`medium`/`high`/`xhigh`/`max`; `none`, `minimal` or absent becomes
`low`), requests thinking and shows it as `reasoning_content`, and forwards
Copilot usage as tokens and `copilotUnits` (Copilot nano AIU divided by 1e9).
These use VS Code APIs that are undocumented and may change; if one is missing
the backup still answers. Every backup answer starts with a note such as
`> Answered by mai-code-2-flash (GitHub Copilot): deepseek is out of credit.`
(or `is unavailable.`): streamed replies open with it and non-streamed replies
have it prepended. It is added once per user turn, so tool steps in the same
turn do not repeat it.

"Out of credit" means HTTP 402, or a 400/403/429 whose error code says so (Z.AI
`1113`/`1308`/`1310`, `insufficient_quota`, Alibaba `Arrearage` and allocation
quota codes).

The primary is also left on a `400` whose error code is a known provider policy
(currently CommandCode's `session_id_required`, read from `error.code`,
`error.type` or a top-level `code`), since the same request may be accepted
elsewhere. Any other `400`, including one without a code, with the generic
`invalid_request_error`, or with a request-fault code (too long, content filter,
a bad parameter), is returned as it is, without failover.

**Backups run only for your own key.** Before using one, the extension asks
VS Code to send a request tagged with a one-time code to the same model. VS Code
attaches the key it holds, the proxy answers that request itself (nothing goes
to the provider), and a backup runs only if the failing request used the same
key. The proxy stores no key: it remembers a hash for up to five minutes. If the
check cannot be made, no backup runs.

**Another provider first.** Entries in `fallback` are tried before Copilot, for
the configured `model` only. The proxy gets that provider's key the same way and
holds it only for that request, so nothing needs to be stored. A key saved with
**Model Proxy: Set Upstream Key** is used instead if present. The chat keeps
showing the original model; the log records `failover: true`.

## Commands

`Model Proxy: Show Status`, `Open Settings (YAML)`, `Open Log`,
`Set Upstream Key`, `Clear Upstream Key`, `Allow Copilot Backup`.

## Running

The extension hosts the proxy and starts with VS Code, in regular and Agents
windows (not at macOS login). With several windows one serves and the others
take over when it closes. It can also run without VS Code:
`node lib/service.js` (no failover, since keys live in VS Code). A standalone run
hands the port to the extension when the extension starts.

### Dev containers

Inside a dev container, `127.0.0.1` is the container, not your machine, so a
proxied model URL fails with "Could not connect to local model provider".
Forward the container's loopback port to the Docker host's proxy instead of
changing your model URLs or exposing the proxy on the network:

```sh
socat TCP-LISTEN:47821,bind=127.0.0.1,fork,reuseaddr TCP:host.docker.internal:47821
```

Run it in the container at startup (for example from `postStartCommand`), skip
it when `nc -z 127.0.0.1 47821` already succeeds, and add
`host.docker.internal:host-gateway` to `extra_hosts` in the compose service if
your Docker engine does not provide that name. Because this is a raw TCP relay,
the `Host` header stays `127.0.0.1:47821`, so the proxy keeps refusing browser
origins and other host names. Docker Desktop forwards `host.docker.internal` to
the host's loopback; on Linux Docker Engine the proxy itself must also listen on
the gateway address.

The **Model Proxy** icon in the left bar opens a panel with live status, where
requests are sent, configured Copilot backups (allowed or not yet), links to the
settings and log, a range selector, spend and performance cards, a **By model**
table, insights, and a searchable list of logged requests, newest first. The
range selector (**1 hour**, **24 hours** by default, **7 days**, **All**)
filters the cards, table, insights and list. The panel updates itself as
`proxy.log` grows; **Refresh** re-reads the log, prices and Copilot access on
demand. A Refresh clicked while a Copilot access check is still running queues
another check to run as soon as the current one finishes.

The cards show estimated cost (marked `est.`), Copilot units separately from the
USD estimate (never added to it), requests and user turns, tokens in with cached
%, tokens out with reasoning %, p50 / p95 latency, and errors / retries. Unknown
values show as `—`, and a note says how many requests lack token data or a
price. **Insights** appear when the logs show a pattern worth
acting on, such as low cache reuse, very large inputs, heavy reasoning, frequent
provider errors or a large share of cost at peak rates; they are hidden when
nothing applies.

The request list shows 50 at a time; scrolling to the bottom or pressing **Load
more** adds the next 50. The search box filters every matching request in the
selected range (not only the loaded ones) as you type: each word must appear
somewhere in the request's time, provider, model, status, effort or recovery
flags, such as `commandcode 429` or `thinking off`. Hover a request for details
(including tokens and initiator); it also shows tokens in/out. The list covers
the newest 20,000 requests in the current log, and new requests appear as they
arrive.

Regular windows show **Model Proxy** in the status bar: a plug when a proxy is
serving, a red warning when none can. Click it for status. The Agents window
has no status bar; errors about another program on the port still pop up there.

Extensions install per VS Code profile; this one is only in the profiles you
install it into.

The log (`~/.agents/model-proxy/proxy.log`) records upstream, effort, thinking,
filled and replayed reasoning counts, message count, last message role, status
and timing (first byte `ms` and `totalMs`), token usage from the reply (input,
cached, output, reasoning), `copilotUnits` for Copilot backups (nano AIU divided
by 1e9), and the `x-initiator` / `x-interaction-type` labels when they match
`^[\w.-]{1,40}$`. It holds no prompts, replies, keys or provider error messages.

## Security

The proxy sees your provider keys and chats. What it does about that:

- Listens on `127.0.0.1` only, refuses browser requests, forwards just chat
  `POST` and models `GET`, and refuses bodies over 64 MB before anything is
  sent to the provider.
- Backups (another provider or Copilot) run only for a request carrying the key
  VS Code holds for that model; someone else's valid key is refused.
- A stored failover key is sent only to the site it was saved for.
- Redirects to another site are refused; extra headers are not passed to the
  failover provider.
- Settings, log and instance secret are readable only by you.
- Shows an error if another program holds the port, and a warning when the
  settings send chats to a new site.
- The left-bar panel is a webview whose scripts are limited to the extension's
  own files; log fields are inserted as text, never as markup.

Still open:

- **Port takeover (high).** VS Code sends your key to whatever listens on the
  port. While nothing of yours is listening, for example after a reboot before
  VS Code loads the extension, another local account or sandboxed program could
  take it. Detection warns you; it cannot stop the first request. On a shared
  Mac, or if in doubt, restore the providers' own `url` values.
- Anything that can edit your files (including an AI agent) can change where
  models send requests, here or in `chatLanguageModels.json`.
- `experiments/probe-server.js` makes real calls with whatever key is sent to
  it. It is not packaged; run it only for testing.

## Limits

- If nothing serves the port, models pointed at the proxy fail.
- VS Code sends the same request for `none` and "no effort".
- Filled reasoning is empty text: DeepSeek does not see reasoning it never wrote.
- A provider change in request format needs a dialect update.
- Re-check after VS Code updates; an upstream fix (microsoft/vscode#345850) may
  make the filling unnecessary.

## Tests

```sh
npm ci
npm test          # node --test: every test/*.test.js file is found automatically
npm run lint      # ESLint, including the webview script
```

CI runs lint and tests on Node 22 and 24 for every push to `main` and every
pull request.

## Source and deployment

This repository is the source. The installed extension under
`~/.vscode/extensions/local-experiment.fallback-proxy-<version>` is a copy; after
a change, package (`npx @vscode/vsce package -o dist/model-proxy-<version>.vsix`)
and install it again. Builds live in `dist/`, which git ignores. `icon.png` is
rendered from `icon.svg`.

## Optional: wrapper models

For failover to models a URL proxy cannot reach, such as hosted Copilot models.
These are a different model to Copilot, so effort, context size and model
identity are lost; prefer the proxy. Nothing is added unless a YAML file exists.

### Configuration

One YAML file per wrapper model in `~/.agents/fallback-routers/`, named
`<id>.fallback-router.yaml`. Files are hot-reloaded on save.

```yaml
# ~/.agents/fallback-routers/deepseek-chain.fallback-router.yaml
version: 1
display-name: DeepSeek Chain
description: CommandCode DeepSeek, then the DeepSeek endpoint, then hosted Sonnet.
model:
  - customendpoint/CommandCode/deepseek/deepseek-v4.1-flash
  - customendpoint/DeepSeek/deepseek-flash
  - sonnet
```

Use it from a router by its vendor-qualified id:

```yaml
routes:
  - name: explain
    model:
      - fallbackproxy/deepseek-chain
      - mai-code-2-flash
```

### Fields

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | Must be `1`. |
| `display-name` | no | Name shown in the model picker. Defaults to the file's `<id>`. |
| `description` | no | Tooltip text. |
| `model` | yes | Ordered list of model references to try. |
| `image-input` | no | Advertise image input. Default `true`. |
| `tool-calling` | no | Advertise tool calling. Default `true`. |
| `max-input-tokens` | no | Advertised context limit. Default `200000`. |
| `max-output-tokens` | no | Advertised output limit. Default `16384`. |

Model references accept:

- Router-style ids: `customendpoint/CommandCode/deepseek/deepseek-v4.1-flash`,
  `customendpoint/DeepSeek/deepseek-flash`, `mai-code-2-flash`.
- Picker ids: `customendpoint/deepseek/deepseek-v4.1-flash`,
  `copilot/mai-code-2-flash`, `mai-code-2-flash`.
- Family shorthand such as `sonnet` (the newest version among the matching
  models, whatever order the picker lists them in).
- `simulate-failure`: a test entry that always fails, for exercising failover.

### Behaviour

- Tries each entry in order. Unselectable entries and failures before any
  output is emitted move to the next entry. If all fail, the last error is
  thrown.
- Buffers output until the first usable text or tool call; after output has
  started it does not retry transparently.
- Honours cancellation.
- Logs model ids, outcomes, and timing to `~/.agents/fallback-proxy.log`; it
  does not log prompts or responses.

### Limits

- Token counting is approximate (about four characters per token).
- Advertised capabilities are blanket defaults that can be overridden per file;
  it does not inspect the chain's real models.
- Wrapper models expose no reasoning-effort settings, so a router's route
  `effort` is ignored on this route.
- Fallback happens only at a request boundary: once a tool call has been
  returned to the agent, a later turn starts the chain from the primary again.
- All models go through VS Code's Language Model API using existing
  entitlements. The extension sees full prompts/responses in memory and keeps
  nothing.

## Install and uninstall

```sh
npm ci
npx @vscode/vsce package -o dist/model-proxy-0.6.3.vsix
code --install-extension dist/model-proxy-0.6.3.vsix   # then restart VS Code
code --uninstall-extension local-experiment.fallback-proxy
```

Restore each model's original `url` before uninstalling.

## License

[MIT](LICENSE)
