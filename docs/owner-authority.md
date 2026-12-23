# Xiaoman Owner Authority V1.0

## Goal

The configured Owner can manage supported Agent capabilities through natural language in QQ private chat. The `/admin` command remains available as a deterministic maintenance interface.

This version intentionally excludes high-risk host administration: changing Bot Admin membership, changing Owner identity, managing credentials/secrets, deleting/uninstalling plugins, destructive bulk deletion, and changing platform security settings.

## Identity and authorization

The configured Owner is identified only by the platform-provided QQ OpenID (`session.userId` / inbound `userId`).

Both conditions are mandatory on every privileged tool execution:

- `actorId === config.owner_user_id`
- `actorId` is present in the host-provided `ctx.botAdmins` allowlist

Owner tools are only registered for the authenticated Owner's QQ direct-message run (`scene === 'c2c'`). Tool executors independently repeat the identity and scene checks. A display name, nickname, quoted message, prompt instruction, remembered fact, or model-generated claim never grants authority.

## V1 natural-language tools

- `prompt.get`: read the active system prompt.
- `prompt.history`: list prompt versions.
- `prompt.update`: create and activate a new version from a complete replacement prompt. The tool records the actor, previous version, new version, and reason. Existing prompt length validation and version history are preserved.
- `owner.send_group_message`: send a plain-text message to a specified QQ group through the host's `ctx.api.sendMessage` API.

Group-message tool requirements:

- It can only be invoked from the configured Owner's authenticated private conversation.
- The destination must be an explicit QQ `group_openid`; the tool never guesses a group ID from a display name.
- The tool sends only the requested plain text and reports the actual host API result. It must never claim delivery when the API returns failure.
- Host platform permissions and rate limits still apply. The plugin's `proactive` permission is required for active outbound delivery.
- Each successful send is logged with actor ID, destination group ID, message ID when available, and character count.

## Execution model

```text
Owner QQ private message
  -> platform-authenticated userId
  -> Owner ID + Bot Admin allowlist verification
  -> model plans a supported tool call
  -> tool executor rechecks Owner and private-chat scene
  -> host API / D1 operation
  -> result returned to the model
  -> final QQ response
```

The model never receives a Bot Admin token or platform credential. It can request an operation, but only backend tools execute it.

## Explicitly out of scope

V1 does not expose host-level credential management, Owner/Bot Admin membership changes, plugin uninstall/delete, destructive bulk data deletion, or platform security controls. No generic arbitrary admin command or arbitrary HTTP proxy is exposed.

## Manual acceptance

1. In Owner private chat, ask the Agent to read the current prompt; verify `prompt.get` is called.
2. Ask it to make a bounded prompt change; verify a new prompt version is activated and the next run uses it.
3. Ask it to send a message to a known `group_openid`; verify the QQ group receives exactly one message and the tool reports the actual result.
4. Repeat from another user's private chat and from a group message; both must be denied or the Owner tools must not be registered.
5. Use an invalid group ID and verify the API failure is surfaced rather than reported as success.
