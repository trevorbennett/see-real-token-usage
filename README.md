# Cache & Cost Tracker

A [SillyTavern](https://github.com/SillyTavern/SillyTavern) extension that shows the token usage the API actually reported for each generated message, split into cached and non-cached input. Clicking it shows what that message cost.

SillyTavern's own per-message token count (`123t`) is an estimate from a local tokenizer and says nothing about prompt caching. This extension reads the `usage` data the provider returns instead. It runs entirely in the browser and needs no changes to SillyTavern.

## Features

- **Per-message usage.** Under the avatar of each generated message, up to three lines: `N cached`, `N new`, and `N write` (cache writes, only when above zero). Large numbers are shortened (`1.2k`). Hovering shows the exact numbers plus the output token count. The usage is a real button: at least 44px tall, reachable with Tab, opened with Enter or Space or a tap, and announced by screen readers with the exact numbers. Touch screens don't show hover text, but the cost popup lists every number.
- **Cost on click.** Clicking the usage opens a popup with two sections. *Message* shows the cache hit rate and the cost of cached input, non-cached input, cache writes and output, with a total. *This chat* shows the cache hit rate over the whole chat, the total cost, and the summed token counts. Costs are in cents with fractions of a cent (for example `0.0123¢`). A checkbox in the settings panel switches to dollars (for example `$0.000123`).
- **Configurable prices.** A settings panel (Extensions > Cache & Cost Tracker) holds one price rule per line. It starts with rules for DeepSeek, GPT-4o and Claude Sonnet 5.
- **Saved with the chat.** The numbers are stored in the message as `extra.token_usage`, so they survive reloads, and are kept per swipe.
- **Independent of the built-in counter.** The usage shows whether or not "Message token count" is enabled.

## Install

Install from the repo URL in SillyTavern's Extensions panel (Install extension), or copy this folder to `public/scripts/extensions/third-party/cache-cost-tracker`. Then reload SillyTavern.

## What is shown

| Line | Meaning |
|---|---|
| `cached` | Input tokens read from the provider's prompt cache |
| `new` | Input tokens processed without the cache |
| `write` | Input tokens written to the cache (providers that bill for it, such as Anthropic) |
| tooltip: output | Generated tokens. For Gemini this includes thinking tokens. |

A line is left out when the provider didn't report that value. Cohere, for example, reports no cache data, so only `new` is shown.

### Usage formats it reads

- **OpenAI-style `usage`**: `prompt_tokens`, `completion_tokens`, and the cached count from `prompt_tokens_details.cached_tokens` (or `cached_tokens`, or `cache_read_input_tokens`). Cache writes from `prompt_tokens_details.cache_write_tokens` or `cache_creation_input_tokens`. `prompt_tokens` includes cached tokens, so `new` is the remainder.
- **Anthropic**: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`, from both streaming events and full responses. `input_tokens` already excludes cached tokens.
- **Gemini and Vertex**: `usageMetadata.promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`.
- **DeepSeek**: `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens`.
- **Cohere**: `usage.tokens`.

## Cost and prices

The cost uses the model recorded on the message. The price is found in this order:

1. **Your rules.** One per line: `model, input, cached, cache_write, output`. Prices are USD per 1M tokens. The model is matched as a case-insensitive part of the model ID, and the longest match wins. Use `-` for "not specified". Lines starting with `#` are ignored.
2. **The loaded model list**, if it has pricing for that exact model ID. This is the list of the provider you are currently connected to, such as OpenRouter. It can't price messages from a provider you have since switched away from.

If a rule gives no cached or cache write price, the input price is used for that part and the popup marks it with `*`. If no price is found, the popup shows the token counts and says no price is known.

The default rules:

| Model | Input | Cached | Cache write | Output |
|---|---|---|---|---|
| `deepseek-flash`, `deepseek-v4-flash` | 0.30 | 0.006 | none | 1.20 |
| `deepseek-v4-pro` | 1.32 | 0.044 | none | 3.96 |
| `gpt-4o` | 2.50 | 1.25 | none | 10 |
| `claude-sonnet-5` | 2 | 0.20 | 2.50 | 10 |
| `claude-sonnet-5-5`, `claude-sonnet-5.5` | 2 | 0.10 | 2.50 | 10 |
| `grok-4.7`, `grok-4.6` | 2 | 0.50 | none | 6 |
| `grok-4.5` | 2 | 0.30 | none | 6 |
| `grok-4.3` | 1.25 | 0.20 | none | 2.50 |

Things to know about these:

- DeepSeek prices are the **peak** rates. Off-peak is half.
- `gpt-4o` also matches `gpt-4o-mini`, which has different prices. Add a more specific rule if you use it.
- Anthropic cache writes use the 5-minute rate.
- Grok prices are for prompts under 200k tokens. xAI bills prompts of 200k tokens or more at double the rates for the whole request. The extension has no long-context tiers, so it underestimates those requests. Models not listed (for example the `grok-4.20` family) have no default rule.
- When a new version adds default rules, they are appended to your existing rules. Rules you edited or deleted are not touched.
- They were taken from the providers' pricing pages and will go out of date. Edit them as prices change.
- Costs are computed at click time from the current rules, not the prices in effect when the message was generated.

### Cache hit rate and chat totals

The cache hit rate is cached input tokens divided by all input tokens (cached, non-cached and cache writes). The chat totals cover every generation in the chat that has usage data, including swipes you did not keep, since those were billed too. Two details:

- Generations from providers that report no cache data (Cohere, for example) are left out of the hit rate, but their tokens are still counted in the totals.
- Generations whose model has no known price are left out of the total cost. The popup says how many.

## How it works

The extension wraps `window.fetch` and, for requests to `/api/backends/chat-completions/generate`, reads a clone of the response. It reads streamed (SSE) and non-streamed responses and keeps the latest usage values. When SillyTavern signals that a message was received, the extension attaches the usage of the matching request, found by comparing the message's generation start time with when each request was made. Only the five most recent requests are tracked, and it waits up to 3 seconds for a stream to finish before giving up.

## Limitations

The extension can only show what the SillyTavern server passes on, and the server does not forward everything:

- **Streaming depends on the provider.** The server does not send `stream_options.include_usage`, so a provider that only reports usage when asked reports nothing for streamed replies. Providers that include usage in the stream on their own work. DeepSeek is confirmed to work. Which other providers fall on which side has not been tested.
- **Non-streaming Claude and Gemini.** The server rewrites these replies and drops the usage fields, so nothing is shown. Non-streaming replies from OpenAI-style providers are passed through unchanged and work.
- **Chat Completion only.** Text Completion backends (KoboldCpp, ooba and similar) are not covered.
- **Only saved messages.** Requests that don't produce a chat message, such as impersonation and background (quiet) generations, are not shown.
- **No history.** Messages generated before the extension was installed have no usage.

Passing the usage fields through for non-streaming Claude and Gemini replies needs a change to the SillyTavern server. So does sending `stream_options.include_usage` for streaming providers that need it. The extension would pick either up without changes.
