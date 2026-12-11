# mcp-memory

`mcp-memory` is a cross-agent memory server built on Cloudflare Workers, [`@modelcontextprotocol/server` v2](https://ts.sdk.modelcontextprotocol.io/v2/), Clerk OAuth, Workers AI, Per-User SQLite Durable Objects, and Cloudflare Vectorize, paired with the Bun-native `mem` CLI.

## Quick start with `mem`

Compile and install the standalone `mem` binary to `~/.local/bin/mem` and configure Codex, Claude Code, Grok, Antigravity, and Pi:

```bash
mise run cli:install
mem agent setup
```

`mise run cli:install` builds a native `mem` executable via `bun build --compile` so agents and lifecycle hooks invoke `mem` directly without requiring Bun at runtime. `mem agent setup` completes browser OAuth once, saves refreshable credentials in `~/.config/mem/` with `0600` permissions, registers `mem mcp` as a local stdio MCP proxy, installs the `memory` skill, and wires lifecycle hooks or extensions for each selected agent.

### CLI commands

```bash
mem agent setup [--agents codex,claude,grok,antigravity,pi] [--project] [--url <url>] [--yes]
mem agent status [--project] [--json]
mem agent remove [--agents codex,claude,grok,antigravity,pi] [--project]

mem login [--url <url>]
mem logout
mem whoami

mem capture "Run wrangler types before tsc when bindings change." --type procedural --scope project
mem recall "wrangler types"
mem ls [--project <slug>] [--include-history]
mem forget <id>

mem projects ls
mem projects pin <slug>
mem projects rename <old-slug> <new-slug>
mem projects alias <canonical-slug> <alias>
```

## Memory model

Each memory belongs to one content type and one scope tier:

- `episodic`: Records a specific past incident, debugging session, or decision event.
- `semantic`: Records a durable fact, user preference, relationship, or active architectural decision.
- `procedural`: Records a reusable check, command sequence, or workflow rule.

Scopes separate `global` user-wide preferences from `project` labels. When `type`, `scope`, or `project` is omitted on `capture`, the Worker runs `@cf/cloudflare/clairic-flash` against the user's project registry and leaves uncertain fields unset based on `p_null` thresholds.

## Storage and hybrid search

Each authenticated user gets an isolated `UserMemoryDO` SQLite Durable Object with an FTS5 index alongside a `SHA-256(userId)` Vectorize namespace powered by `@cf/qwen/qwen3-embedding-0.6b`. `recall` merges FTS5 keyword matches and Vectorize semantic matches via Reciprocal Rank Fusion while enforcing authoritative active state from SQLite.

## Tools and access control

Listing tools and calling `whoami` without `requireAuth` remain public actions per [acl.ts](./acl.ts). Authenticated tools challenge unauthenticated callers via Clerk OAuth (`@clerk/backend` >= 3.19.0 for `audience` verification).

| Tool | Requires Auth | Description |
| :--- | :--- | :--- |
| `whoami` | No | Displays subject info, returning empty fields when unauthenticated. |
| `capture` | Yes | Persists one atomic memory with secret scanning, deduplication, and Clairic classification fallback. |
| `recall` | Yes | Hybrid FTS5 and Vectorize search returning untrusted-framed historical notes. |
| `supersede` | Yes | Replaces an outdated memory ID with a new statement while preserving lineage. |
| `forget` | Yes | Soft-deletes a memory from active recall and removes its vector from Vectorize. |

## Server deployment

Provision the Vectorize metadata indexes once before deploying typed writes:

```bash
mise run vectorize:setup
mise run test
mise run deploy
```
