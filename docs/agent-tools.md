# Agent tools

Six tools with plain-text replies: `open`, `look`, `act`, `inspect`, `check`, `close`. One browser, one conversation.

## Naming a control

| `on` | Meaning |
|---|---|
| `"Add order"` | The control with that name: exact, else the only one that starts with or contains it. For `fill`, fields only |
| `button "Add order"` | Role and name |
| `e12` | The ref shown behind a line. Survives a re-render if role and name stay unique |
| `css=#pay` | CSS |
| `"120,340"` | A point in the last screenshot |

Several matches are listed with refs, and nothing is clicked.

## Reading a reply

- `PROBLEM`: a request was refused or got no answer; an error inside a 200; a script crashed; the same change was
  sent twice; nothing happened and there is no handler; a list came back under a name the code never reads.
- `CHECK`: records came back and are not on the page; the backend accepted a change and the page shows no sign of it;
  the handler ran without visible effect.
- `page changed`: `+` new, `-` gone, `~` changed. After a move to another page, the page itself.
- `requests`: `#12` is the name for `inspect`. Behind it is the shape of the answer: `{items: [2 × {id, name}], total}`.
- `from`, `handled at`, `backend failed at`: lines in your project.
- `STILL WAITING`: no answer after 10 seconds. Use `check` with a longer `timeout_s`.

`act` stops at the first step that fails or causes a problem, and says how many steps were left out.

## The app

`open` without a url runs `dev`, `start` or `serve` from `package.json` in `--app` (default: the current directory), and
opens the address it prints. For anything else give the commands:

```bash
abr mcp --app . --start "python app.py" --start "npm --prefix web run dev"
```

If the app runs already, open its url. Its log is then unknown, unless you pass `--log server.log`.

## In your own program

```ts
import { AgentBrowser, DEFAULT_SERVER_CONFIG, SessionManager } from 'agentic-browser-runtime';

const manager = new SessionManager({ ...DEFAULT_SERVER_CONFIG, allow_loopback: true, max_level: 'external_side_effects', write_guard: 'off' });
const browser = new AgentBrowser(manager, { dir: '/path/to/app' });
const { text } = await browser.call('open', {});
await browser.close();
await manager.closeAll();
```

`AGENT_SCHEMAS` (zod) and `AGENT_DESCRIPTIONS` are what a model needs to be told about the tools.
