# Owner Authority & System Prompt Manager

## Identity model

The configured Owner is identified by the platform-provided QQ OpenID (`session.userId` / inbound `userId`), not by display name, nickname, message text, or model output.

To enable Owner features:

1. Add the Owner's QQ OpenID to the QFlareBot host-level Bot Admin allowlist.
2. In the Agent plugin configuration, set **Owner QQ OpenID** to exactly the same OpenID.
3. Keep the value blank until the host allowlist is configured. A blank value fails closed.
4. Restart/reload the plugin if the host does not hot-reload configuration.

The Owner check requires both:
- `identity.userId === config.owner_user_id`
- `identity.userId` is present in `ctx.botAdmins`

The `/admin` command is accepted only in QQ direct messages (`c2c`). Every invocation is re-authenticated; there is no persistent admin-mode flag. Other Bot Admins retain existing general Admin Shortcut permissions, but only the configured Owner can use system prompt management.

## What the Owner can do

- Manage global core memories and global persona fragments using `/admin`.
- Read the active system prompt and its version history.
- Ask the Agent to draft a complete replacement prompt through the model-callable `prompt.propose_update` tool.
- Review a proposal and explicitly activate it with `/admin prompt apply <proposal-id> --confirm`.
- Directly set a complete prompt through `/admin prompt set <content> --confirm`.
- Roll back to an existing version with `/admin prompt rollback <version> --confirm`.

The active prompt override is stored in D1. If no override exists, the Agent continues to use the plugin's configured `system_prompt`. Prompt versions are retained for rollback.

## Model-assisted update flow

1. The backend authenticates the current private-message sender as the configured Owner.
2. Only for that Owner's private-message run, the Agent registers `prompt.get`, `prompt.history`, and `prompt.propose_update`.
3. The model reads the current prompt, prepares a full replacement, and stores it as a pending proposal.
4. The proposal tool does not activate the prompt.
5. The Owner reviews the proposal and confirms it with `/admin prompt apply <proposal-id> --confirm`.
6. The next new Agent run reads the new active prompt. Existing runs and persisted checkpoints retain the prompt messages with which they started.

## Security boundaries

- System prompt text is not an authorization source.
- The model cannot set or impersonate `owner_user_id`.
- Owner prompt tools are not registered in group chats or for non-Owner users.
- Every prompt tool execution rechecks `scene`, `actorId`, configured Owner ID, and the host Bot Admin allowlist.
- Prompt changes cannot modify the host Bot Admin allowlist, tool permission resolver, framework permissions, or platform security.
- Prompt instructions may request authorized actions; backend tools must still enforce their own permissions.
- Prompt proposals are pending until explicit Owner confirmation.
- The system prompt has a 24,000-character limit.
