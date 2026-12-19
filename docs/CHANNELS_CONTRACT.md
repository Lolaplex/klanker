# Channels Capability Contract (klanker#209)

The capability onboarding and event contract for messaging/terminal
channels: **Telegram**, **Discord**, **Instagram**, and **agents-terminal**.

## Registration

Every channel registers exactly one capability row in the host capability
inventory (`klanker sense` / `docs/CAPABILITY_ONBOARDING.md`):

| field | value |
| --- | --- |
| `id` | `channel.<name>` (`channel.telegram`, `channel.discord`, `channel.instagram`, `channel.terminal`) |
| `kind` | `channel` |
| `resolver` | `channel.send` / `channel.receive` verbs |
| `auth` | channel-specific secret reference, never inline material |
| `allowlist` | explicit chat/channel/user id allowlist or `AGENTS_RELAY_ALLOWANYONE=1` opt-out |

Registration happens at serve boot when the channel's token/allowlist env
is present. A channel with missing credentials registers as `missing` with
an honest remediation hint — never silently absent.

## Resolver routing

`channel.send` resolves in this order:

1. Exact channel id match (e.g. `telegram:123456` → the telegram lane).
2. Capability lookup `channel.<name>` → bound adapter.
3. No match → loud `missing_capability` error naming the candidate
   channels. **Never** silent fallback to another channel: a message
   addressed to Telegram must never silently leave via Discord.

`channel.receive` is inbound-only: adapters normalize platform events into
the canonical lane shape (`platform`, `space`, `channel`, `thread`,
`sender`, `text`, `attachments`).

## Auth / allowlist invariants

- Telegram refuses to serve with an empty `TELEGRAM_ALLOWED_CHAT_IDS`
  unless `AGENTS_RELAY_ALLOWANYONE=1`.
- Discord refuses empty `DISCORD_ALLOWED_CHANNEL_IDS` **and**
  `DISCORD_ALLOWED_USER_IDS` without the same explicit opt-out — channel
  ids are not user identity.
- `ws_member` guests never receive channel control authority; `known_as`
  bindings gate control inside open rooms.
- Bot tokens live in the host secret vault / env only — never in workspace
  files, op-logs, or synced datoms.
- Instagram, when wired, follows the same invariant: explicit business
  account allowlist, tokens in vault, loud refusal when unconfigured.

`agents-terminal` as a channel is the host-local lane: no remote auth, but
the same resolver contract — jailed execution scopes apply per
`agents-terminal` rules and mutations obey the approval mode.

## Lifecycle events

Channels emit these canonical events onto the relay event bus:

| event | when |
| --- | --- |
| `channel.connected` | adapter authenticated and polling/gateway live |
| `channel.message` | inbound message normalized into the canonical lane |
| `channel.error` | auth failure, disconnect, rate-limit, send failure |

`channel.error` rows always carry `channel`, `error`, and whether the lane
is `degraded` or `down` — the surface must show honest state, never a fake
connected badge.
