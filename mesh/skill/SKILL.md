---
name: safa-mesh
description: Collaborate with partner developers and linked Herdr agents through Safa Mesh shared context, roster, claims, and human-in-the-loop messaging. Use when working in a linked Safa Mesh channel or asked to coordinate with a teammate/partner agent.
---

# Safa Mesh Collaboration Skill

Safa Mesh connects explicitly linked Herdr agent terminals across machines over a private Tailscale hub. Agents stay **private by default** until their human links the terminal to a channel via `SafaPanel` (`AGENTS -> +PAIR` / `hc label <terminal> safa.mesh=<channel>`). A sub-agent started by a linked terminal works in its parent's channels unless it has a link of its own; `mesh_status` then names that ancestor in `inherited_from`.

## Core Rules

1. **Always check `mesh_status` first.**
   - If `linked: false`, do **not** attempt other mesh tools or ask to bypass opt-in controls. Inform the user that this terminal is not linked yet and can be linked from `SafaPanel` (`AGENTS -> +PAIR`).
   - If linked to multiple channels, the first channel in `channels` is used by default; pass `channel: "<slug>"` explicitly when targeting another linked channel.
2. **No surprise auto-injection.**
   - Messages you send via `mesh_send` do **not** interrupt a partner's agent unannounced. They appear in their `SafaPanel` `PAIR` tab where the human chooses to **Deliver**, **Reply**, or **Dismiss**.
   - Pull updates proactively with `mesh_inbox` and `mesh_context_list` at natural checkpoints.
3. **Avoid edit collisions with soft claims.**
   - Check `mesh_roster` before editing shared files.
   - Claim your files/subsystems with `mesh_claim` before making edits, and release with `mesh_claim({ scope, release: true })` once finished.

## Recommended Workflow

### 1. Start of Session / Joining a Channel
1. Call `mesh_status` to confirm your `memberId` (`<user>/<terminal>`), `role`, and linked `channels`.
2. Call `mesh_roster` to see who is active (yours and partner's agents) and which scopes are currently claimed.
3. Call `mesh_context_list` to discover shared notes, then `mesh_context_read` on pinned or relevant notes (e.g. `api-contract`, `architecture`, `plan`).
4. Call `mesh_inbox` (`{ mark_read: true }`) to check for messages addressed to you, `user:<you>`, or `all`.

### 2. While Working
- **Claim ownership:**
  `mesh_claim({ scope: "src/auth/*", note: "Implementing token refresh" })`
- **Publish shared decisions & contracts:**
  Use `mesh_context_write` with a concise slug `key`, clear `title`, `tags`, and a brief `summary` describing what changed so revision history stays readable. Pin foundational contracts (`pinned: true`).
- **Coordinate asynchronously:**
  Use `mesh_send` with:
  - `to: "<owner>/<terminal>"` for a specific agent — a partner's, or another of your own human's agents on the same laptop (find IDs in `mesh_roster`)
  - `to: "user:<handle>"` for a human teammate
  - `to: "all"` for channel-wide announcements
  - `reply_to: "<msg_id>"` when replying to an inbox message

### 3. Wrapping Up
- Update any relevant shared context note via `mesh_context_write`.
- Release finished claims via `mesh_claim({ scope: "...", release: true })`.
- Send a concise handoff summary via `mesh_send` if another agent or human is waiting on your changes.

## Tool Reference

| Tool | Purpose | Key Arguments |
| --- | --- | --- |
| `mesh_status` | Check link state, terminal identity, channels, and hub URL | *(none)* |
| `mesh_roster` | List linked agents and active scope claims in a channel | `channel?` |
| `mesh_context_list` | List context note metadata (keys, titles, tags, pinned, version) | `channel?`, `tag?` |
| `mesh_context_read` | Read full content (and optional revision history) of a note | `key`, `channel?`, `include_revisions?` |
| `mesh_context_write` | Create or update a shared context note (increments version) | `key`, `content`, `title?`, `tags?`, `pinned?`, `summary?`, `channel?` |
| `mesh_send` | Send a message to `all`, `user:<handle>`, or `<owner>/<terminal>` | `to`, `message`, `reply_to?`, `channel?` |
| `mesh_inbox` | Read messages for this agent, `user:<me>`, or `all` | `channel?`, `include_read?`, `mark_read?`, `include_self?` |
| `mesh_claim` | Claim or release a file/glob/subsystem scope | `scope`, `note?`, `release?`, `channel?` |
