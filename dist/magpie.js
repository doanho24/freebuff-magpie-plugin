/**
 * Magpie plugin entry for Freebuff CLI.
 *
 * Magpie's loader calls every function export of the entry file as a plugin
 * factory. Keep this file free of other function exports (use the `_internal`
 * object for helpers).
 *
 * Provider id: freebuff-magpie
 * Model id:    freebuff (routes to the configured internal CLI model)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MODEL, FreebuffPlugin, MODEL_CATALOG, ensureCatalogFresh, refreshCatalogNow, resolveModel, } from './index.js';
import { collectAccounts, startBrowserSignIn, tokenAuthMethod, } from './login.js';
export const PROVIDER = 'freebuff-magpie';
export const MODEL_ID = 'freebuff';
const SDK = '@ai-sdk/openai-compatible';
const BASE_URL = 'http://freebuff-magpie.invalid/v1';
const API_KEY_PLACEHOLDER = 'freebuff-magpie';
const DEFAULT_TIMEOUT_MS = 1800000;
const DEFAULT_RETRIES = 1;
function resolveOptions(options) {
    const opts = options ?? {};
    const envTimeout = Number(process.env.FREEBUFF_CLI_TIMEOUT_MS);
    const modelInput = String(opts.model || process.env.FREEBUFF_CLI_MODEL || '').trim();
    const model = resolveModel(modelInput, DEFAULT_MODEL);
    return {
        cliPath: opts.cliPath || process.env.FREEBUFF_CLI || undefined,
        cwd: opts.cwd || process.env.FREEBUFF_CLI_WORKDIR || undefined,
        timeout: Number(opts.timeout) > 0 ? Number(opts.timeout) : envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS,
        maxRetries: Number.isFinite(Number(opts.maxRetries)) ? Number(opts.maxRetries) : DEFAULT_RETRIES,
        model,
        debug: opts.debug === true || process.env.FREEBUFF_CLI_DEBUG === '1',
    };
}
function findCli(override) {
    const candidates = [];
    if (override)
        candidates.push(override);
    if (process.env.FREEBUFF_CLI)
        candidates.push(process.env.FREEBUFF_CLI);
    if (process.platform === 'win32') {
        candidates.push(path.join(os.homedir(), '.config', 'manicode', 'freebuff.exe'));
        candidates.push(path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'freebuff.cmd'));
    }
    else {
        candidates.push(path.join(os.homedir(), '.config', 'manicode', 'freebuff'));
        candidates.push(path.join(os.homedir(), '.local', 'bin', 'freebuff'));
    }
    const exts = process.platform === 'win32'
        ? ['', ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
        : [''];
    for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
        for (const ext of exts)
            candidates.push(path.join(dir, 'freebuff' + ext));
    }
    for (const candidate of candidates) {
        try {
            if (candidate && fs.existsSync(candidate))
                return candidate;
        }
        catch {
            /* keep searching */
        }
    }
    return null;
}
function contentToText(content) {
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => {
            if (typeof part === 'string')
                return part;
            if (part && typeof part === 'object') {
                const p = part;
                if (typeof p.text === 'string')
                    return p.text;
                if (typeof p.content === 'string')
                    return p.content;
            }
            return '';
        })
            .filter(Boolean)
            .join('\n');
    }
    if (content && typeof content === 'object') {
        const c = content;
        if (typeof c.text === 'string')
            return c.text;
    }
    return '';
}
function messagesToPrompt(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const system = list
        .filter((m) => m && m.role === 'system')
        .map((m) => contentToText(m.content).trim())
        .filter(Boolean);
    const convo = list.filter((m) => m && m.role !== 'system');
    if (convo.length === 1 && convo[0].role === 'user') {
        const text = contentToText(convo[0].content).trim();
        return system.length ? `${system.join('\n\n')}\n\n${text}` : text;
    }
    const parts = [];
    if (system.length)
        parts.push(system.join('\n\n'));
    for (const m of convo) {
        const text = contentToText(m.content).trim();
        if (!text)
            continue;
        if (m.role === 'user')
            parts.push(`User: ${text}`);
        else if (m.role === 'assistant')
            parts.push(`Assistant: ${text}`);
        else if (m.role === 'tool')
            parts.push(`Tool (${m.name || m.tool_call_id || 'tool'}): ${text}`);
        else
            parts.push(text);
    }
    return parts.join('\n\n');
}
function estimateTokens(text) {
    return Math.ceil(String(text || '').length / 4);
}
function usageOf(promptText, text) {
    const prompt = estimateTokens(promptText);
    const completion = estimateTokens(text);
    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}
function jsonCompletion(id, model, text, promptText) {
    return Response.json({
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: usageOf(promptText, text),
    });
}
function sseCompletion(id, model, text, promptText) {
    const created = Math.floor(Date.now() / 1000);
    const chunk = (delta, finishReason, usage) => `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
    })}\n\n`;
    const body = [
        chunk({ role: 'assistant' }, null),
        chunk({ content: text }, null),
        chunk({}, 'stop', usageOf(promptText, text)),
        'data: [DONE]\n\n',
    ].join('');
    return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
    });
}
function errorResponse(message, status = 502, code = 'freebuff_error', extraHeaders = {}) {
    return new Response(JSON.stringify({ error: { message, type: code, code } }), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
    });
}
// ---------------------------------------------------------------------------
// Plugin instance cache + global queue (free tier has a single session slot)
// ---------------------------------------------------------------------------
const plugins = new Map();
let globalQueue = Promise.resolve();
function enqueueGlobal(task) {
    const run = globalQueue.then(task, task);
    globalQueue = run.then(() => undefined, () => undefined);
    return run;
}
function getPlugin(account, cliPath, workdir, options) {
    const key = [account.configDir, cliPath, workdir, options.model, options.timeout, options.maxRetries].join('|');
    let plugin = plugins.get(key);
    if (!plugin) {
        plugin = new FreebuffPlugin({
            cliPath,
            cwd: workdir,
            model: options.model,
            email: account.email || undefined,
            accountConfigDir: account.configDir,
            timeout: options.timeout,
            maxRetries: options.maxRetries,
            debug: options.debug,
        });
        plugins.set(key, plugin);
    }
    return plugin;
}
async function handleRequest(request, options, getAuth) {
    const accounts = collectAccounts(await getAuth(), PROVIDER);
    if (!accounts.length) {
        return errorResponse(`No Freebuff account signed in. Run: magpie plugin login ${PROVIDER}`, 401, 'no_accounts');
    }
    const cliPath = findCli(options.cliPath);
    if (!cliPath) {
        return errorResponse('freebuff CLI not found. Install it with: npm install -g freebuff (or set FREEBUFF_CLI / plugin option cliPath).', 502, 'cli_not_found');
    }
    const workdir = options.cwd || path.join(os.homedir(), '.freebuff-cli-work');
    try {
        fs.mkdirSync(workdir, { recursive: true });
    }
    catch {
        /* best effort */
    }
    const messages = (request.messages ?? []);
    const prompt = messagesToPrompt(messages);
    if (!prompt.trim())
        return errorResponse('empty prompt', 400, 'bad_request');
    const requestedModel = String(request.model || MODEL_ID);
    const id = `freebuff-${Date.now()}`;
    if (request.stream === true) {
        const encoder = new TextEncoder();
        const created = Math.floor(Date.now() / 1000);
        const stream = new ReadableStream({
            async start(controller) {
                try {
                    const plugin = getPlugin(accounts[0], cliPath, workdir, options);
                    const completionRequest = {
                        model: requestedModel,
                        messages,
                        stream: true,
                    };
                    await enqueueGlobal(async () => {
                        for await (const chunk of plugin.createStreamingChatCompletion(completionRequest)) {
                            controller.enqueue(encoder.encode(chunk));
                        }
                    });
                }
                catch (err) {
                    const message = err?.message || String(err);
                    const payload = {
                        id,
                        object: 'chat.completion.chunk',
                        created,
                        model: requestedModel,
                        choices: [{ index: 0, delta: { content: `\n[error] ${message}` }, finish_reason: 'stop' }],
                    };
                    try {
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
                        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    }
                    catch {
                        /* stream already closed */
                    }
                }
                finally {
                    try {
                        controller.close();
                    }
                    catch {
                        /* already closed */
                    }
                }
            },
        });
        return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
        });
    }
    let lastError = '';
    for (const account of accounts) {
        const plugin = getPlugin(account, cliPath, workdir, options);
        try {
            const result = await enqueueGlobal(() => plugin.createChatCompletion({
                model: requestedModel,
                messages,
            }));
            const text = result.choices?.[0]?.message?.content ?? '';
            return jsonCompletion(id, requestedModel, text, prompt);
        }
        catch (err) {
            const e = err;
            const message = e?.message || String(err);
            const code = e?.code || 'freebuff_error';
            lastError = `${account.label || account.id}: ${message}`;
            if (code === 'quota' || code === 'auth')
                continue;
            if (code === 'busy')
                return errorResponse(lastError, 503, 'cli_busy', { 'retry-after': '5' });
            if (code === 'aborted')
                return errorResponse('Request aborted', 499, 'aborted');
            return errorResponse(lastError, 502, code);
        }
    }
    return errorResponse(`All Freebuff accounts are in cooldown or out of quota: ${lastError}`, 429, 'quota_exhausted', {
        'retry-after': '60',
    });
}
function toModel(id = MODEL_ID, name = 'Freebuff CLI') {
    return {
        id,
        providerID: PROVIDER,
        name,
        api: { id, url: BASE_URL, npm: SDK },
        limit: { context: 200000, output: 0 },
        capabilities: {
            temperature: false,
            reasoning: false,
            toolcall: false,
            attachment: false,
            input: { text: true, image: false, audio: false, video: false, pdf: false },
            output: { text: true, image: false, audio: false, video: false, pdf: false },
        },
        options: {},
        headers: {},
        variants: {},
        status: 'active',
        release_date: '',
    };
}
// ---------------------------------------------------------------------------
// Magpie plugin factory
// ---------------------------------------------------------------------------
export const FreebuffMagpiePlugin = async (_input, options) => {
    const resolved = resolveOptions(options);
    return {
        config: async (cfg) => {
            cfg.provider ??= {};
            const was = cfg.provider[PROVIDER] ?? {};
            cfg.provider[PROVIDER] = {
                name: 'Freebuff CLI (Magpie plugin)',
                npm: SDK,
                api: BASE_URL,
                ...was,
                models: was.models ?? {},
            };
        },
        auth: {
            provider: PROVIDER,
            maxConcurrency: 1,
            methods: [
                {
                    type: 'oauth',
                    label: 'Freebuff account (browser sign-in, recommended)',
                    authorize: () => startBrowserSignIn(),
                },
                tokenAuthMethod('Freebuff account (label + authToken)'),
            ],
            async loader(getAuth) {
                return {
                    baseURL: BASE_URL,
                    apiKey: API_KEY_PLACEHOLDER,
                    async fetch(input, init) {
                        const method = String(init?.method ?? 'GET').toUpperCase();
                        const bodyText = typeof init?.body === 'string' ? init.body : null;
                        if (method !== 'POST' || !bodyText) {
                            return errorResponse('only chat completions are supported', 404, 'not_found');
                        }
                        let request;
                        try {
                            request = JSON.parse(bodyText);
                        }
                        catch {
                            return errorResponse('request body is not JSON', 400, 'bad_request');
                        }
                        return handleRequest(request, resolved, getAuth);
                    },
                };
            },
            async usage(getAuth) {
                const accounts = collectAccounts(await getAuth(), PROVIDER);
                const account = accounts[0];
                if (account) {
                    await ensureCatalogFresh({ accountDir: account.configDir, token: account.key || undefined }).catch(() => null);
                }
                return {
                    plan: accounts.length
                        ? `Freebuff CLI (${accounts.length} account${accounts.length > 1 ? 's' : ''}, official client free tier)`
                        : 'Freebuff CLI (not signed in)',
                    windows: [],
                    actions: [
                        {
                            id: 'refresh-models',
                            label: 'Cập nhật models',
                            labels: { en: 'Refresh models', vi: 'Cập nhật models' },
                            confirm: 'Tải lại danh sách model mới nhất từ Freebuff?',
                            confirms: { en: 'Fetch the latest Freebuff model list?', vi: 'Tải lại danh sách model mới nhất từ Freebuff?' },
                        },
                    ],
                };
            },
            async action(getAuth, _provider, input = {}) {
                if (input?.id !== 'refresh-models')
                    throw new Error(`unknown action ${JSON.stringify(String(input?.id || ''))}`);
                const accounts = collectAccounts(await getAuth(), PROVIDER);
                const account = accounts[0];
                if (!account)
                    throw new Error('Freebuff is not signed in');
                const result = await refreshCatalogNow({ accountDir: account.configDir, token: account.key || undefined });
                const parts = [`Đã cập nhật ${result.count} model`];
                if (result.added.length)
                    parts.push(`mới: ${result.added.join(', ')}`);
                if (result.removed.length)
                    parts.push(`bỏ: ${result.removed.join(', ')}`);
                return { message: parts.join(' · ') };
            },
        },
        provider: {
            id: PROVIDER,
            async models(providerConfig) {
                await ensureCatalogFresh().catch(() => null);
                const configured = providerConfig?.models ?? {};
                const out = {};
                const entries = [
                    { id: MODEL_ID, name: 'Freebuff CLI (default)' },
                    ...MODEL_CATALOG.map((m) => ({ id: m.id, name: m.name })),
                ];
                for (const entry of entries) {
                    const model = toModel(entry.id, entry.name);
                    out[entry.id] = {
                        ...model,
                        ...(configured[entry.id] ?? {}),
                        id: entry.id,
                        providerID: PROVIDER,
                        api: model.api,
                    };
                }
                return out;
            },
        },
    };
};
/** Non-function helpers (Magpie loader ignores non-function exports). */
export const _internal = {
    PROVIDER,
    MODEL_ID,
    BASE_URL,
    MODEL_CATALOG,
    findCli,
    messagesToPrompt,
    toModel,
};
//# sourceMappingURL=magpie.js.map