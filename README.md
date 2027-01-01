# Freebuff Magpie Plugin

Magpie plugin that routes chat completions through the official **Freebuff CLI** via a PTY wrapper.

- Repo: https://github.com/doanho24/freebuff-magpie-plugin
- Magpie entry: `dist/magpie.js` (package `main` / `exports["./server"]`)
- Library entry: `dist/index.js`
- Node.js >= 18

## Features

| Feature | Status |
|---|---|
| Magpie provider (`freebuff-magpie/freebuff`) | Yes |
| Browser sign-in + authToken sign-in | Yes (`magpie plugin login freebuff-magpie`) |
| OpenAI-style `createChatCompletion` | Yes |
| Streaming SSE via `createStreamingChatCompletion` | Yes (`chat.completion.chunk`, `[DONE]`) |
| Session remaining time / quota (`getSessionInfo`) | Yes — reads `freebuff-live-<pid>.json` + UI text |
| Session discovery & reuse | Yes |
| Stale live-file cleanup | Yes (on start/stop) |
| Error classification + retries | Yes (`session_expired`, `auth`, `quota`, `user_error`, ...) |
| PTY backends | `node-pty` → `Bun.spawn` → `child_process` fallback |
| Stateless per request | Yes (`/new` before each prompt, no `--continue`) |

## Prerequisites

1. Official Freebuff CLI installed and `freebuff --version` works.
2. Magpie (bundled Bun).
3. Optional: `node-pty` for ConPTY (auto-installed; falls back to Bun's terminal / `child_process` if missing).

Install the CLI:

```powershell
npm install -g freebuff
```

## Install into Magpie

### From GitHub

```powershell
magpie plugin add github:doanho24/freebuff-magpie-plugin
```

### From a local checkout

```powershell
git clone https://github.com/doanho24/freebuff-magpie-plugin.git
cd freebuff-magpie-plugin
npm install
npm run build
magpie plugin add .
```

### Windows cmd (Command Prompt)

```bat
npm install -g freebuff
magpie plugin add github:doanho24/freebuff-magpie-plugin
magpie plugin login freebuff-magpie
magpie provider test freebuff-magpie freebuff
```

### Windows PowerShell

```powershell
npm install -g freebuff
magpie plugin add github:doanho24/freebuff-magpie-plugin
magpie plugin login freebuff-magpie
magpie provider test freebuff-magpie freebuff
```

## Login

```powershell
magpie plugin login freebuff-magpie
```

Two methods are offered:

1. **Browser sign-in (recommended)** — opens `https://freebuff.com/login?auth_code=...`, sign in with the freebuff.com account. The plugin polls `/api/auth/cli/status`, verifies the token via `/api/v1/me`, writes `credentials.json` into the account's own config dir and saves the Magpie auth entry.
2. **Label + authToken** — paste the `authToken` from `~/.config/manicode/credentials.json` (`default.authToken`) or from a previous browser sign-in.

Each account lives in its own directory so sessions do not clash:

```
~/.config/freebuff-cli-accounts/<email>/
  credentials.json      # { "default": { "authToken", "id", "email", "name" } }
  settings.json
  projects/.../chats/.../freebuff-live-<pid>.json
```

Re-run `magpie plugin login freebuff-magpie` to add another account.

## Plugin options

```powershell
magpie plugin options freebuff-magpie '{"cliPath":"C:\\Users\\<you>\\.config\\manicode\\freebuff.exe","model":"deepseek-v4.1-flash","timeout":600000}'
```

| Option | Default | Description |
|---|---|---|
| `cliPath` | `FREEBUFF_CLI` → `~/.config/manicode/freebuff.exe` → `PATH` | Path to `freebuff.exe` / `freebuff` |
| `model` | `deepseek/deepseek-v4.1-flash` | Internal CLI model (or short alias, see table below) |
| `cwd` | `~/.freebuff-cli-work` | Working directory passed to CLI (`--cwd`) |
| `timeout` | `600000` | Response deadline in ms (10 min); env `FREEBUFF_CLI_TIMEOUT_MS` |
| `maxRetries` | `1` | Retries for retryable failures |
| `debug` | `false` | Log debug lines to stderr; env `FREEBUFF_CLI_DEBUG=1` |

Environment variables: `FREEBUFF_CLI`, `FREEBUFF_CLI_WORKDIR`, `FREEBUFF_CLI_MODEL`, `FREEBUFF_CLI_TIMEOUT_MS`, `FREEBUFF_CLI_DEBUG`.

## Use in Magpie

Select model `freebuff-magpie/freebuff` for the agent. Verify first:

```powershell
magpie provider test freebuff-magpie freebuff
```

## Standalone library usage

```typescript
import { createFreebuffPlugin } from './dist/index.js';

const plugin = createFreebuffPlugin({
  cliPath: '<path-to-freebuff.exe>',
  email: '<your-account-email>',
  timeout: 600000,
});

console.log((await plugin.checkCLI()).version);

const info = plugin.getSessionInfo();
console.log(info.timeLeftText, info.freebucks);

const res = await plugin.createChatCompletion({
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(res.choices[0].message.content);

for await (const chunk of plugin.createStreamingChatCompletion({
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: 'Explain X' }],
})) {
  process.stdout.write(chunk); // SSE `data: {...}\n\n`
}

await plugin.close();
```

## Session time / quota

`getSessionInfo()` returns:

```ts
{
  timeLeftMs, timeLeftText,   // remaining time in the current window
  sessionEndsAt, expiresAt,   // epoch ms
  freebucks,                  // remaining freebucks
  dailyResetAt, dailyResetMs,
  warning, instanceId, model, ...
}
```

- Prefers `expiresAt` from `freebuff-live-<pid>.json` (authoritative).
- Never mistakes a per-model usage ratio like `12/14` for a duration.
- Works before the first request: reads active session files directly.

## Available models

| Short ID | Freebuff internal |
|---|---|
| `deepseek-v4-flash` | `deepseek/deepseek-v4-flash` |
| `deepseek-v4.1-flash` | `deepseek/deepseek-v4.1-flash` |
| `deepseek-v4.1-flash-fast` | `deepseek/deepseek-v4.1-flash-fast` |
| `deepseek-v4.1-flash-efficient` | `deepseek/deepseek-v4.1-flash-efficient` |
| `glm-5.3-flash` | `z-ai/glm-5.3-flash` |
| `solar-pro4` | `upstage/solar-pro4` |
| `solar-mini4.5` | `upstage/solar-mini4.5` |
| `kimi-k3-eco` | `crof/kimi-k3-eco` |
| `mimo-v2.5` | `mimo/mimo-v2.5` |

## Architecture

```
Magpie -> FreebuffMagpiePlugin (src/magpie.ts)
             -> FreebuffPlugin (src/index.ts)
                    -> PTYWorker (src/pty-worker.ts)
                           -> node-pty | Bun.spawn | child_process
                                 -> official freebuff CLI (TUI)
```

`PTYWorker` keeps the bridge-compatible event contract:

```
{"type":"reasoning"|"content","text":"..."}
{"type":"result","ok":true,"text":"...","conversationId":"...","error":"","code":""}
```

## Safety

1. Uses the official CLI only (no direct API calls, avoids `403 free_mode_cli_required`).
2. Respects the free tier's single slot; requests are serialized in a queue.
3. Reuses the existing session when available; cleans up stale live files.
4. No multi-account round-robin, no VPN/VM fingerprint spoofing.

## Development

```bash
npm run build   # tsc -> dist/
npm run dev     # tsc --watch
npm test        # ava
```

## License

MIT
