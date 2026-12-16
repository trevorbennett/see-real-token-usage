# See Real Token Usage

SillyTavern extension that shows the API-reported cached and non-cached input token counts under each message's built-in token counter. It needs no changes to SillyTavern itself.

## Install

Copy this folder to `public/scripts/extensions/third-party/` (or install from the repo URL in the Extensions panel), then reload SillyTavern. The usage is shown regardless of the "Message token count" setting.

## Supported formats

OpenAI-style (OpenAI, Azure, OpenRouter, xAI, Groq, Mistral, Fireworks, Moonshot, Claude proxies), Anthropic, Gemini/Vertex, DeepSeek, and Cohere (no cache data).

## Limitations

The SillyTavern server does not forward all usage data:

- Streaming OpenAI, Azure, DeepSeek and xAI report no usage unless the server sends `stream_options.include_usage`.
- Non-streaming Claude and Gemini replies have their usage stripped by the server.
