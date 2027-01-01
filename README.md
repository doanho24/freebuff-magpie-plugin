# Freebuff Magpie Plugin

Magpie plugin that routes chat completions through the official **Freebuff CLI** via a PTY wrapper.

- Repo: https://github.com/doanho24/freebuff-magpie-plugin
- Entry point: `dist/index.js`
- Node.js >= 18

## Features

| Feature | Status |
|---|---|
| OpenAI-style `createChatCompletion` | Yes |
| Streaming SSE via `createStreamingChatCompletion` | Yes (`chat.completion.chunk`, `[DONE]`) |
| Session remaining time / quota (`getSessionInfo`) | Yes — reads `freebuff-live-<pid>.json` + UI text |
| Session discovery & reuse | Yes |
| Stale live-file cleanup | Yes (on start/stop) |
| Error classification + retries | Yes (`session_expired`, `auth`, `quota`, `user_error`, ...) |
| PTY backends | `node-pty` → `Bun.spawn` → `child_process` fallback |
| Stateless per request | Yes (no `--continue` between requests) |

## Installation

```bash
# 1. Official Freebuff CLI
npm install -g freebuff
freebuff login

# 2. Clone this repo
git clone https://github.com/doanho24/freebuff-magpie-plugin.git
cd freebuff-magpie-plugin

# 3. Install deps + build
npm install
npm run build
```

## Magpie configuration

Add a provider in your Magpie config (for example `~/.config/magpie/config.json`):

```json
{
  "providers": {
    "freebuff": {
      "type": "plugin",
      "path": "<path-to-repo>/dist/index.js",
      "config": {
        "cliPath": "<path-to-freebuff.exe>",
        "email": "<your-account-email>",
        "model": "deepseek/deepseek-v4.1-flash",
        "timeout": 600000,
        "maxRetries": 2
      }
    }
  }
}
```

Or install it as a local package:

```bash
cd ~/.config/magpie/plugins
npm install <path-to-repo>
```

## Config options

| Option | Default | Description |
|---|---|---|
| `cliPath` | `freebuff` | Path to `freebuff.exe` / `freebuff` |
| `model` | `deepseek/deepseek-v4.1-flash` | Default model |
| `cwd` | `process.cwd()` | Working directory passed to CLI (`--cwd`) |
| `timeout` | `600000` | Response deadline in ms (10 min) |
| `maxRetries` | `2` | Retries for retryable failures |
| `email` | — | Account email used to scope session discovery |
| `accountsDir` | `~/.config/freebuff-cli-accounts` | Root containing account folders |
| `configDir` | — | Bridge config dir (optional) |
| `accountConfigDir` | — | Explicit account dir → `FREEBUFF_CONFIG_DIR` |
| `readyTimeout` | `30000` | Join timeout for CLI ready screen |
| `keepaliveInterval` | `30000` | Keepalive interval |
| `pollInterval` | `200` | chat-messages.json poll interval |
| `ptyFallbackGraceMs` | `2000` | Grace before accepting PTY-only answer |
| `cleanStaleSessions` | `true` | Remove expired live files on start/stop |
| `debug` | `false` | Log debug lines to stderr |

## Usage

```typescript
import { createFreebuffPlugin } from './dist/index.js';

const plugin = createFreebuffPlugin({
  cliPath: '<path-to-freebuff.exe>',
  email: '<your-account-email>',
  timeout: 600000,
});

console.log((await plugin.checkCLI()).version);

const info = plugin.getSessionInfo();
console.log(info.timeLeftText);
console.log(info.freebucks);

const res = await plugin.createChatCompletion({
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(res.choices[0].message.content);

// Streaming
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

| OpenAI-style ID | Freebuff internal |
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
Magpie -> FreebuffPlugin (src/index.ts)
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
