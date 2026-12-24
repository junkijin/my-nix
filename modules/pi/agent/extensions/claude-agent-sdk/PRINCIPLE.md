pi-claude-agent-sdk lets pi use Claude models through Claude Code and a Claude subscription. These principles decide what the extension does and does not do.

## pi is in charge; Claude Code is only the way to the model

- pi owns the conversation, the system prompt, the tools, compaction and retries.
- Claude Code's session is derived from pi's history. Where the two differ, pi is right.
- The provider keeps its own state in the pi session.

## The model hears only from pi, and a request is the one pi asked for

- Turn off whatever Claude Code would add or decide on its own, as far as it can be turned off.
- Request settings and tool definitions follow the rules pi-ai uses for Anthropic's API, as far as Claude Code has an option for them.
- What is recorded and what pi shows always agree.

## Only the Agent SDK's normal paths

- Do not patch the SDK. Do not kill processes from outside, such as with a signal; ending a query with the SDK's own methods is fine. Do not intercept or alter API requests.
- Stay inside this line even if it means losing a feature: crossing it risks the Terms of Service.
- Use the documented way when there is one. Choose it even if some behavior changes, as long as the requests to the model stay the same.
- What Claude Code records is its own. Save the SDK's entries as they come and give them back as they were. Reading them is fine; never rebuild, change or make up one.
- What Claude Code did not record goes to the model as text. This is the one case where a request may differ from the one pi asked for.
- Keep custom code to a minimum. Leave to the SDK what the SDK can do.

## A cold start is always correct; everything else is an optimisation

- Every call must give the right result when answered by a cold start.
- Reusing a recorded session only saves time and cache, and keeps the conversation in its own form. When in doubt, start cold.
