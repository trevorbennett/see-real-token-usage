# See Real Token Usage

SillyTavern extension that shows the API-reported cached and non-cached input token counts under each message's built-in token counter. It needs no changes to SillyTavern itself.

## Install

Copy this folder to `public/scripts/extensions/third-party/` (or install from the repo URL in the Extensions panel), then reload SillyTavern. The usage is shown regardless of the "Message token count" setting.

## Cost

Click the usage under a message to see the cost of each part (cached, new, cache write, output) in cents, with fractions of a cent. Prices come from:

1. Rules under Extensions > See Real Token Usage, one per line: `model, input, cached, cache_write, output` (USD per 1M tokens, `-` = same as input, longest model match wins).
2. Otherwise the loaded model list, when it has pricing (e.g. OpenRouter).

The rules start out filled with DeepSeek (peak rates), GPT-4o and Claude Sonnet 5/5.5 prices. Edit them as prices change.

Costs use current prices, not the prices at generation time.

## Supported formats

OpenAI-style (OpenAI, Azure, OpenRouter, xAI, Groq, Mistral, Fireworks, Moonshot, Claude proxies), Anthropic, Gemini/Vertex, DeepSeek, and Cohere (no cache data).

## Limitations

The SillyTavern server does not forward all usage data:

- Streaming OpenAI, Azure, DeepSeek and xAI report no usage unless the server sends `stream_options.include_usage`.
- Non-streaming Claude and Gemini replies have their usage stripped by the server.
