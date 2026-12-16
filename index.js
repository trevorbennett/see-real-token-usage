import { eventSource, event_types } from '../../../../script.js';
import { getContext } from '../../../extensions.js';

/**
 * Shows cached vs. non-cached input token counts reported by the API under the built-in message token counter.
 * Works by observing chat completion responses, so it needs no changes to SillyTavern itself.
 *
 * Limitations (the server does not forward the data):
 * - Non-streaming Claude and Gemini replies carry no usage.
 * - OpenAI-like providers that only report usage when asked (stream_options.include_usage) report none while streaming.
 */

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
            console.debug('[Cache Token Usage] Could not observe request', error);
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
    let display = element.querySelector('.ctu_usage');

    if (!usage) {
        display?.remove();
        return;
    }

    if (!display) {
        const anchor = element.querySelector('.tokenCounterDisplay');
        if (!anchor) {
            return;
        }
        display = document.createElement('div');
        display.classList.add('ctu_usage');
        anchor.after(display);
    }

    const lines = [];
    const tooltip = [];
    if (typeof usage.cached === 'number') {
        lines.push(`${formatCompact(usage.cached)} cached`);
        tooltip.push(`Cached input tokens: ${usage.cached}`);
    }
    if (typeof usage.uncached === 'number') {
        lines.push(`${formatCompact(usage.uncached)} new`);
        tooltip.push(`Non-cached input tokens: ${usage.uncached}`);
    }
    if (typeof usage.cache_write === 'number' && usage.cache_write > 0) {
        lines.push(`${formatCompact(usage.cache_write)} write`);
        tooltip.push(`Cache write tokens: ${usage.cache_write}`);
    }
    if (typeof usage.output === 'number') {
        tooltip.push(`Output tokens: ${usage.output}`);
    }

    display.replaceChildren(...lines.map(line => {
        const div = document.createElement('div');
        div.textContent = line;
        return div;
    }));
    display.setAttribute('title', tooltip.join('\n'));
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

(function init() {
    installFetchObserver();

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
