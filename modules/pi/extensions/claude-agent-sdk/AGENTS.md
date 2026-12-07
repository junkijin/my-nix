pi-claude-agent-sdk lets pi use Claude models through Claude Code and a Claude subscription. These principles decide what the extension does and does not do.

## pi is in charge; Claude Code is only the way to the model

- pi owns the conversation, the system prompt, the tools, compaction and retries.
- Claude Code's session is derived from pi's history. Where the two differ, pi is right.
- The provider keeps its own state in the pi session.

## The model hears only from pi, and a request is the one pi asked for

- Turn off whatever Claude Code would add or decide on its own, as far as it can be turned off.
- Request settings follow the rules pi-ai uses for Anthropic's API.
- What is recorded and what pi shows always agree.

## Only the Agent SDK's normal paths

- Do not patch the SDK. Do not kill processes. Do not intercept or alter API requests.
- Stay inside this line even if it means losing a feature: crossing it risks the Terms of Service.
- Use the documented way when there is one. Choose it even if some behavior changes, as long as the requests to the model stay the same.
- Keep custom code to a minimum. Leave to the SDK what the SDK can do.

## A cold start is always correct; everything else is an optimisation

- Every call must give the right result when answered by a cold start.
- Reusing a waiting query or a transcript only makes things faster. When in doubt, start cold.
