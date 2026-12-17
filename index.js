import { eventSource, event_types, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings, getContext } from '../../../extensions.js';
import { model_list } from '../../../openai.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

/**
 * Cache & Cost Tracker
 *
 * Shows the token usage the API reported for each generated message (cached vs. non-cached input, cache writes),
 * and the cost of it on click. It observes chat completion responses in the browser, so it needs no changes
 * to SillyTavern itself. It can only show what the SillyTavern server forwards: see the README for the limits.
 */

const SETTINGS_KEY = 'cache_cost_tracker';
const LEGACY_SETTINGS_KEYS = ['see_real_token_usage', 'cache_token_usage'];
const PRICE_PLACEHOLDER = 'claude-sonnet-4, 3, 0.3, 3.75, 15\ngpt-4o, 2.5, 1.25, -, 10';
// Prices in USD per 1M tokens: model, input, cached, cache_write, output. Checked against the providers' pricing pages.
const DEFAULT_PRICES = [
    '# DeepSeek peak rates (off-peak is half). https://api-docs.deepseek.com/quick_start/pricing',
    'deepseek-flash, 0.3, 0.006, -, 1.2',
    'deepseek-v4-flash, 0.3, 0.006, -, 1.2',
    'deepseek-v4-pro, 1.32, 0.044, -, 3.96',
    '# OpenAI. GPT-4o mini needs its own line, this one also matches it.',
    'gpt-4o, 2.5, 1.25, -, 10',
    '# Anthropic (5 minute cache write). https://platform.claude.com/docs/en/about-claude/pricing',
    'claude-sonnet-5, 2, 0.2, 2.5, 10',
    'claude-sonnet-5-5, 2, 0.1, 2.5, 10',
    'claude-sonnet-5.5, 2, 0.1, 2.5, 10',
].join('\n');
const GENERATE_URL = '/api/backends/chat-completions/generate';
const USAGE_WAIT_MS = 3000;
const MAX_PENDING = 5;

/**
 * @typedef {object} TokenUsage
 * @property {number} [uncached] Input tokens processed without the cache
 * @property {number} [cached] Input tokens read from the cache
 * @property {number} [cache_write] Input tokens written to the cache
 * @property {number} [output] Generated tokens
 */

/** @type {{ startedAt: number, consumed: boolean, promise: Promise<TokenUsage|null> }[]} */
const pending = [];

function firstNumber(...values) {
    return values.find(x => typeof x === 'number' && Number.isFinite(x));
}

/**
 * Extracts normalized token usage from a response or a streaming chunk.
 * @param {any} data Response data or a single streaming chunk
 * @returns {TokenUsage|null}
 */
function extractTokenUsage(data) {
    if (!data || typeof data !== 'object') {
        return null;
    }

    /** @type {TokenUsage} */
    const result = {};

    // Google: promptTokenCount includes cached tokens
    if (data.usageMetadata && typeof data.usageMetadata === 'object') {
        const meta = data.usageMetadata;
        const prompt = firstNumber(meta.promptTokenCount);
        if (prompt !== undefined) {
            const cached = firstNumber(meta.cachedContentTokenCount) ?? 0;
            result.cached = cached;
            result.uncached = Math.max(prompt - cached, 0);
        }
        const output = firstNumber(meta.candidatesTokenCount);
        const thoughts = firstNumber(meta.thoughtsTokenCount);
        if (output !== undefined || thoughts !== undefined) {
            result.output = (output ?? 0) + (thoughts ?? 0);
        }
        return Object.keys(result).length ? result : null;
    }

    const usage = data.type === 'message_start' ? data.message?.usage : (data.usage ?? data.delta?.usage);
    if (!usage || typeof usage !== 'object') {
        return null;
    }

    if (usage.tokens && typeof usage.tokens === 'object') {
        // Cohere: no cache information
        result.uncached = firstNumber(usage.tokens.input_tokens);
        result.output = firstNumber(usage.tokens.output_tokens);
    } else if (usage.prompt_tokens === undefined && usage.completion_tokens === undefined && usage.prompt_cache_hit_tokens === undefined && (usage.input_tokens !== undefined || usage.output_tokens !== undefined)) {
        // Anthropic: input_tokens excludes cache reads and writes
        result.uncached = firstNumber(usage.input_tokens);
        result.cached = firstNumber(usage.cache_read_input_tokens);
        result.cache_write = firstNumber(usage.cache_creation_input_tokens);
        result.output = firstNumber(usage.output_tokens);
    } else if (usage.prompt_cache_hit_tokens !== undefined) {
        // DeepSeek
        result.cached = firstNumber(usage.prompt_cache_hit_tokens);
        result.uncached = firstNumber(usage.prompt_cache_miss_tokens);
        result.output = firstNumber(usage.completion_tokens);
    } else {
        // OpenAI-like: prompt_tokens includes cached tokens
        const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
        const prompt = firstNumber(usage.prompt_tokens);
        const cached = firstNumber(details?.cached_tokens, usage.cached_tokens, usage.cache_read_input_tokens);
        const written = firstNumber(details?.cache_write_tokens, usage.cache_creation_input_tokens);
        if (prompt !== undefined) {
            result.uncached = Math.max(prompt - (cached ?? 0) - (written ?? 0), 0);
        }
        result.cached = cached;
        result.cache_write = written;
        result.output = firstNumber(usage.completion_tokens);
    }

    for (const key of Object.keys(result)) {
        if (result[key] === undefined) {
            delete result[key];
        }
    }

    return Object.keys(result).length ? result : null;
}

/**
 * Merges usage from consecutive streaming chunks. Later values win.
 * @param {TokenUsage|null} previous
 * @param {TokenUsage|null} next
 * @returns {TokenUsage|null}
 */
function mergeTokenUsage(previous, next) {
    return next ? { ...previous, ...next } : previous;
}

/**
 * Reads the usage from a cloned response.
 * @param {Response} response Cloned response
 * @param {boolean} isStream Whether the request was streaming
 * @returns {Promise<TokenUsage|null>}
 */
async function readUsage(response, isStream) {
    try {
        if (!isStream) {
            return extractTokenUsage(await response.json());
        }

        let usage = null;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const handleLine = (line) => {
            if (!line.startsWith('data:')) {
                return;
            }
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') {
                return;
            }
            try {
                usage = mergeTokenUsage(usage, extractTokenUsage(JSON.parse(payload)));
            } catch {
                // Not a JSON chunk
            }
        };

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';
                lines.forEach(handleLine);
            }
        } catch {
            // Aborted stream: keep what was received so far
        }
        handleLine(buffer);
        return usage;
    } catch {
        return null;
    }
}

function installFetchObserver() {
    const originalFetch = window.fetch;
    window.fetch = async function (input, init) {
        const response = await originalFetch.call(this, input, init);
        try {
            const url = typeof input === 'string' ? input : input?.url;
            if (url && url.includes(GENERATE_URL) && response.ok) {
                const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
                const entry = {
                    startedAt: Date.now(),
                    consumed: false,
                    promise: readUsage(response.clone(), Boolean(body.stream)),
                };
                pending.push(entry);
                while (pending.length > MAX_PENDING) {
                    pending.shift();
                }
            }
        } catch (error) {
            console.debug('[Cache & Cost Tracker] Could not observe request', error);
        }
        return response;
    };
}

/**
 * Finds the generation request that produced the given message.
 * @param {any} message Chat message
 * @returns {typeof pending[number]|undefined}
 */
function findRequestForMessage(message) {
    const generationStart = new Date(message.gen_started).getTime();
    if (!Number.isFinite(generationStart)) {
        return undefined;
    }
    return pending.findLast(x => !x.consumed && x.startedAt >= generationStart - 1000);
}

async function onMessageReceived(messageId) {
    const message = getContext().chat[messageId];
    if (!message || message.is_user || message.is_system) {
        return;
    }

    const request = findRequestForMessage(message);
    if (!request) {
        return;
    }
    request.consumed = true;

    const usage = await Promise.race([
        request.promise,
        new Promise(resolve => setTimeout(() => resolve(null), USAGE_WAIT_MS)),
    ]);

    if (!usage) {
        return;
    }

    message.extra = message.extra ?? {};
    message.extra.token_usage = usage;
    const swipeInfo = message.swipe_info?.[message.swipe_id];
    if (swipeInfo) {
        swipeInfo.extra = swipeInfo.extra ?? {};
        swipeInfo.extra.token_usage = usage;
    }
}

function formatCompact(value) {
    return value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k` : String(value);
}

/**
 * Renders the usage of a message below its token counter.
 * @param {HTMLElement} element Message element (.mes)
 */
function renderMessage(element) {
    const messageId = Number(element.getAttribute('mesid'));
    const usage = /** @type {TokenUsage|undefined} */ (getContext().chat[messageId]?.extra?.token_usage);
    let display = element.querySelector('.cct_usage');

    if (!usage) {
        display?.remove();
        return;
    }

    if (!display) {
        const anchor = element.querySelector('.tokenCounterDisplay');
        if (!anchor) {
            return;
        }
        display = document.createElement('button');
        display.setAttribute('type', 'button');
        display.classList.add('cct_usage');
        anchor.after(display);
    }

    const lines = [];
    const tooltip = [];
    const spoken = [];
    if (typeof usage.cached === 'number') {
        lines.push(`${formatCompact(usage.cached)} cached`);
        tooltip.push(`Cached input tokens: ${usage.cached}`);
        spoken.push(`${usage.cached} cached`);
    }
    if (typeof usage.uncached === 'number') {
        lines.push(`${formatCompact(usage.uncached)} new`);
        tooltip.push(`Non-cached input tokens: ${usage.uncached}`);
        spoken.push(`${usage.uncached} new`);
    }
    if (typeof usage.cache_write === 'number' && usage.cache_write > 0) {
        lines.push(`${formatCompact(usage.cache_write)} write`);
        tooltip.push(`Cache write tokens: ${usage.cache_write}`);
        spoken.push(`${usage.cache_write} written to cache`);
    }
    if (typeof usage.output === 'number') {
        tooltip.push(`Output tokens: ${usage.output}`);
        spoken.push(`${usage.output} output`);
    }

    display.replaceChildren(...lines.map(line => {
        const span = document.createElement('span');
        span.classList.add('cct_line');
        span.textContent = line;
        return span;
    }));
    tooltip.push('Click for cost');
    display.setAttribute('title', tooltip.join('\n'));
    display.setAttribute('aria-label', `Token usage: ${spoken.join(', ')}. Show cost.`);
}

function renderAll() {
    document.querySelectorAll('#chat .mes').forEach(x => renderMessage(/** @type {HTMLElement} */ (x)));
}

function renderOne(messageId) {
    const element = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
    if (element) {
        renderMessage(/** @type {HTMLElement} */ (element));
    }
}

/**
 * @typedef {object} Price
 * @property {number} input USD per 1M non-cached input tokens
 * @property {number} [cached] USD per 1M cached input tokens (defaults to the input price)
 * @property {number} [write] USD per 1M cache write tokens (defaults to the input price)
 * @property {number} output USD per 1M output tokens
 * @property {string} source Where the price came from
 */

function getSettings() {
    // Settings saved under the extension's previous names
    for (const legacyKey of LEGACY_SETTINGS_KEYS) {
        if (extension_settings[legacyKey]) {
            if (!extension_settings[SETTINGS_KEY]) {
                extension_settings[SETTINGS_KEY] = extension_settings[legacyKey];
            }
            delete extension_settings[legacyKey];
            saveSettingsDebounced();
        }
    }
    const settings = extension_settings[SETTINGS_KEY] ?? (extension_settings[SETTINGS_KEY] = { prices: '', showDollars: false });
    if (!settings.defaultsApplied) {
        // Fill in the default prices once, without overwriting rules the user already wrote
        settings.defaultsApplied = true;
        settings.prices = settings.prices || DEFAULT_PRICES;
        saveSettingsDebounced();
    }
    return settings;
}

/**
 * Parses a price field. "-" or empty means "not specified".
 * @param {string|undefined} value Raw field
 * @returns {number|undefined}
 */
function parsePrice(value) {
    const trimmed = (value ?? '').trim();
    if (!trimmed || trimmed === '-') {
        return undefined;
    }
    const number = Number(trimmed.replace(/^\$/, ''));
    return Number.isFinite(number) && number >= 0 ? number : undefined;
}

/**
 * Finds a price for a model: user-defined rules first (longest matching pattern wins), then the loaded model list.
 * @param {string} model Model ID of the message
 * @returns {Price|null}
 */
function findPrice(model) {
    if (!model) {
        return null;
    }
    const id = model.toLowerCase();

    let best = null;
    for (const line of getSettings().prices.split('\n')) {
        if (!line.trim() || line.trim().startsWith('#')) {
            continue;
        }
        const [pattern, input, cached, write, output] = line.split(',');
        const key = (pattern ?? '').trim().toLowerCase();
        const inputPrice = parsePrice(input);
        const outputPrice = parsePrice(output);
        if (!key || inputPrice === undefined || outputPrice === undefined || !id.includes(key)) {
            continue;
        }
        if (!best || key.length > best.key.length) {
            best = { key, price: { input: inputPrice, cached: parsePrice(cached), write: parsePrice(write), output: outputPrice, source: `custom rule "${key}"` } };
        }
    }
    if (best) {
        return best.price;
    }

    const entry = Array.isArray(model_list) ? model_list.find(x => x?.id === model) : null;
    const pricing = entry?.pricing;
    if (!pricing) {
        return null;
    }
    const perToken = (value) => (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) ? undefined : Number(value) * 1_000_000;
    const perMillion = (value) => (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) ? undefined : Number(value);

    if (pricing.prompt !== undefined) {
        // OpenRouter-style: USD per token
        const input = perToken(pricing.prompt);
        const output = perToken(pricing.completion);
        if (input !== undefined && output !== undefined) {
            return { input, output, cached: perToken(pricing.input_cache_read), write: perToken(pricing.input_cache_write), source: 'model list' };
        }
    } else if (pricing.input !== undefined) {
        // USD per 1M tokens
        const input = perMillion(pricing.input);
        const output = perMillion(pricing.output);
        if (input !== undefined && output !== undefined) {
            return { input, output, source: 'model list' };
        }
    }
    return null;
}

/**
 * Formats a cost given in US cents, as cents or dollars depending on the setting. Keeps fractions of a cent.
 * @param {number} cents
 * @returns {string}
 */
function formatCost(cents) {
    if (getSettings().showDollars) {
        const dollars = cents / 100;
        if (dollars === 0) {
            return '$0';
        }
        return `$${dollars >= 1 ? dollars.toFixed(2) : dollars >= 0.01 ? dollars.toFixed(4) : dollars.toFixed(6)}`;
    }
    return cents === 0 ? '0¢' : `${cents >= 1 ? cents.toFixed(2) : cents.toFixed(4)}¢`;
}

function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = String(value);
    return div.innerHTML;
}

/**
 * Shows the cost breakdown of a message's token usage.
 * @param {number} messageId Message ID
 */
async function showCostPopup(messageId) {
    const message = getContext().chat[messageId];
    const usage = /** @type {TokenUsage|undefined} */ (message?.extra?.token_usage);
    if (!usage) {
        return;
    }

    const model = message.extra?.model ?? '';
    const price = findPrice(model);
    const rows = [];
    let totalCents = 0;
    let assumed = false;

    const addRow = (label, tokens, pricePerMillion, isAssumed) => {
        if (typeof tokens !== 'number') {
            return;
        }
        const cents = tokens * pricePerMillion / 1_000_000 * 100;
        totalCents += cents;
        assumed = assumed || isAssumed;
        rows.push(`<tr><td>${label}${isAssumed ? ' *' : ''}</td><td style="text-align:right">${tokens}</td><td style="text-align:right">${formatCost(cents)}</td></tr>`);
    };

    let body;
    if (price) {
        addRow('Cached input', usage.cached, price.cached ?? price.input, price.cached === undefined);
        addRow('Non-cached input', usage.uncached, price.input, false);
        if (usage.cache_write) {
            addRow('Cache write', usage.cache_write, price.write ?? price.input, price.write === undefined);
        }
        addRow('Output', usage.output, price.output, false);
        rows.push(`<tr><td><b>Total</b></td><td></td><td style="text-align:right"><b>${formatCost(totalCents)}</b></td></tr>`);
        body = `<table style="width:100%">
            <tr><th style="text-align:left">Type</th><th style="text-align:right">Tokens</th><th style="text-align:right">Cost</th></tr>
            ${rows.join('')}</table>
            <small>Prices: USD per 1M tokens, input ${price.input}${price.cached !== undefined ? `, cached ${price.cached}` : ''}${price.write !== undefined ? `, cache write ${price.write}` : ''}, output ${price.output} (${escapeHtml(price.source)}).
            ${assumed ? '<br>* No price given for this type; the input price was used.' : ''}</small>`;
    } else {
        const counts = [
            ['Cached input', usage.cached], ['Non-cached input', usage.uncached],
            ['Cache write', usage.cache_write], ['Output', usage.output],
        ].filter(([, tokens]) => typeof tokens === 'number')
            .map(([label, tokens]) => `<li>${label}: ${tokens}</li>`).join('');
        body = `<p>No price known for <code>${escapeHtml(model || 'unknown model')}</code>.
            Add one under Extensions &gt; Cache &amp; Cost Tracker.</p><ul>${counts}</ul>`;
    }

    await callGenericPopup(`<h3>Cost of message #${messageId}</h3><div class="flex-container flexFlowColumn">${body}</div>
        <small>Based on current prices, not the prices at generation time.</small>`, POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true });
}

function initSettingsPanel() {
    const html = `
    <div class="cache_cost_tracker_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Cache &amp; Cost Tracker</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="cct_dollars">
                    <input id="cct_dollars" type="checkbox">
                    <span>Show costs in dollars instead of cents</span>
                </label>
                <small>Prices used for the cost shown when clicking the usage under a message. USD per 1M tokens, one model per line:
                <code>model, input, cached, cache_write, output</code>.
                The model is matched as part of the model ID (longest match wins). Use <code>-</code> for "same as input". Lines starting with # are ignored.
                Without a rule, the price is taken from the loaded model list when available (e.g. OpenRouter).</small>
                <textarea id="cct_prices" class="text_pole textarea_compact" rows="6" placeholder="${escapeHtml(PRICE_PLACEHOLDER)}"></textarea>
            </div>
        </div>
    </div>`;
    document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', html);
    const dollars = /** @type {HTMLInputElement|null} */ (document.getElementById('cct_dollars'));
    if (dollars) {
        dollars.checked = Boolean(getSettings().showDollars);
        dollars.addEventListener('change', () => {
            getSettings().showDollars = dollars.checked;
            saveSettingsDebounced();
        });
    }
    const textarea = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('cct_prices'));
    if (textarea) {
        textarea.value = getSettings().prices;
        textarea.addEventListener('input', () => {
            getSettings().prices = textarea.value;
            saveSettingsDebounced();
        });
    }
}

(function init() {
    installFetchObserver();
    initSettingsPanel();

    document.addEventListener('click', event => {
        const target = event.target instanceof Element ? event.target.closest('.cct_usage') : null;
        const mes = target?.closest('.mes');
        if (mes) {
            showCostPopup(Number(mes.getAttribute('mesid')));
        }
    });

    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, renderOne);
    eventSource.on(event_types.MESSAGE_SWIPED, renderOne);
    eventSource.on(event_types.MESSAGE_UPDATED, renderOne);
    eventSource.on(event_types.CHAT_CHANGED, renderAll);
    eventSource.on(event_types.MORE_MESSAGES_LOADED, renderAll);

    // Messages added or replaced by core rendering
    const chatElement = document.getElementById('chat');
    if (chatElement) {
        new MutationObserver(mutations => {
            for (const mutation of mutations) {
                mutation.addedNodes.forEach(node => {
                    if (node instanceof HTMLElement && node.classList.contains('mes')) {
                        renderMessage(node);
                    }
                });
            }
        }).observe(chatElement, { childList: true });
    }

    renderAll();
})();
