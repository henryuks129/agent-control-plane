# acp app v3 — candidate

Codex's workspace (thread, agent panel, composer, `tokens.css` unchanged) with the earlier app's
structure brought back as quiet sidebar pages. Sample data only; no backend.

Serve this folder (`python3 -m http.server 4419 --directory design-library/candidates/app-v3`)
and open `index.html`. Add `?controls=1` to show a preview strip that switches:

- **Memory & usage** — `?mem=1` panel + full pages, `?mem=2` panel only (Henry asked to compare).
- **State** — per page: thread working / plan / blocked / review / offline / voice / new; empty and loading for pages.
- **Logo** — `?logo=fan|handoff|lens`. All three side by side in `logos.html`.

Decided with Henry (3 Dec): sidebar = threads, Review, Agents (with usage), Memory, Library, Saved;
Settings in the account row; Git activity and Runs live inside Review; Saved has its own entry;
dark by default. Both side panels can be hidden.

Still open: where memory lives (option 1 above, option 2, or full memory under Settings with
the thread's memory in the agent panel), and the final logo (Fan is the default here).

Provider marks: `assets/claude-mark.svg` is the spark from Codex's official Claude wordmark file
(viewBox crop, paths unchanged); `assets/openai-mark.svg` is the Blossom path from Codex's
OpenAI brand-sheet file (the sheet rendered as two dots at tile size); `assets/opencode-light.svg`
unchanged. Shown on white tiles, never recoloured, never in acp's logo.
