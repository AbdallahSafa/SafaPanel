# Testing the PAIR tab on one laptop

USAGE's SHARE pill and TEAM section are tested the same way, in
`dev/usage.test.mjs` (`--test dev/*.test.mjs` runs everything).

PAIR needs a hub and a second person. These two tools stand in for both.

## 1. Headless tests (no Herdr window, under a second)

```sh
node --disable-warning=ExperimentalWarning --import ./dev/register.mjs --test dev/pair.test.mjs
```

Runs the real `mods/safa-panel/pair.js` against a real in-memory hub. Herdr's
modules (`herdr`, `gpui-kit`, `gpui-base`, `websocket`) resolve to `dev/stubs/`,
and a partner is played over the hub's REST API. A test fills inputs and clicks
pills by their element id, then checks what was drawn, what reached the hub,
and what `hc send` would have typed:

```js
fake.terminals = [agent("t7")];              // your linked agent
await connect();                             // setup card → CONNECT → WS live
const msg = await partnerSays("all", "hi");
click(tab, `msg-del-${msg.id}`, cx);         // DELIVER
assert.deepEqual(fake.hcCalls[0].slice(0, 3), ["send", "--", "t7"]);
```

`fake` (`dev/stubs/herdr.mjs`) holds the pretend terminals and Keychain and
records `hc`, `run` and `notify` calls. Nothing real is executed or typed.

## 2. The real window, with a pretend partner

```sh
node --disable-warning=ExperimentalWarning dev/pair-dev.mjs     # hub on 127.0.0.1:7475 + partner prompt
./install.sh --watch                                            # in another terminal: reload the mod on save
```

Paste the printed URL and token into the PAIR tab, then link one of your agents
to `#dev-pair` (AGENTS → `+PAIR`). At the `partner>` prompt:

| Command | What it exercises |
| --- | --- |
| `say <text>` / `human <text>` | broadcast from the partner's agent / the partner: NEW badge, toast, DELIVER |
| `dm <text>` / `to <terminal> <text>` | `user:<you>` and direct-to-agent delivery |
| `evil` | escape codes and a 9 KB body: sanitising and truncation in DELIVER |
| `burst <n>` | unread counts, the 25-message cap |
| `note <key> <text>` / `unnote <key>` | live Shared Context updates (try it while you have the same note open in EDIT) |
| `claim <scope>` / `release <scope>` | claim chips on the roster |
| `status t2 blocked` / `leave` / `join` | roster status, partner going offline |
| `screen t1 <text>` | a partner agent's shared screen: PEEK on its roster row, then EXPAND |
| `usage <percent>` / `usage off` | the partner shares their usage: USAGE → TEAM |
| `echo on` | replies to whatever you send, so REPLY and compose round-trip |
| `roster` | what the hub holds, including your linked agents |

The prompt also prints what your panel does (`· your panel marked "…" delivered`).
Stop it with ctrl-c to see the tab drop to POLL / OFFLINE, and start it again to
see it reconnect.

### A real agent as the partner's api-dev

```sh
./dev/api-dev.sh        # new tab "api-dev (partner)": claude with safa-mcp as partner/t1
```

It only has the safa-mesh MCP tools, pointed at the dev hub. The partner prompt
then plays the partner's panel for it: anything you send to `partner/t1`,
`user:partner` or `all` is typed into that terminal (no DELIVER click on that
side), and its roster status is the terminal's real one. The terminal is
remembered in `dev/.state/agent`; `agent <terminal>` / `agent off` at the prompt
changes it. Don't `+PAIR` that tab in AGENTS: it would then also join as one of
your own agents.

The hub's database and token are in `dev/.state/` (git-ignored); `--fresh` wipes
the database. `~/.config/safa-mesh` is only written by the panel itself when you
connect (URL and handle, for `safa-mcp`).

After a mod change, as usual:

```sh
herdr-app check ~/.config/herdr-app/mods/safa-panel && herdr-app status
```
