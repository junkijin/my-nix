pi-claude-agent-sdk lets pi use Claude models through Claude Code and a Claude subscription. These principles decide what the extension does and does not do. Where two of them conflict, the earlier one wins.

## Only what can be reached from outside

- Use environment variables, SDK options and the SDK's own methods. Do not patch the SDK or Claude Code, and do not intercept or alter the requests they send.
- What is not documented may be used if it can be observed. The tests pin it down, because an update can change it without notice.
- End a query with the SDK's own methods, never with a signal.

## What Claude Code records is its own

- Save its entries as they come and give them back as they were. Reading and reusing them is fine. Never rebuild, change or make up one, not even to save time or cache.
- Every call must give the right result without a recording. A recording only saves time and keeps the conversation in its own form. When in doubt, start without one.

## The SDK is only the way to Claude

- Turn off whatever Claude Code would add, keep or decide on its own, as far as it can be turned off.
- pi owns the conversation, the system prompt, the tools, compaction and retries. Where Claude Code's session differs from pi's, pi is right.
- The model hears only from pi, and a request is the one pi asked for.

## As much of pi-ai as possible

- pi-ai's own Anthropic adapter builds the requests and reads the answers. The extension only replaces the way to the API, so the provider can do whatever the adapter can.
- What Claude Code cannot deliver is switched off in the model catalog, where pi-ai looks before it asks.
