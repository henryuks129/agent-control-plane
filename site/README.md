# Public site

`index.html` is the landing page. `favicon.svg` is its icon. The embedded sample workspace uses the current React app in `web/src`, rather than a separate mock interface.

`download.js` puts the visitor's system first among the desktop downloads; the page works without it. The downloads stay hidden while `<html>` has `data-release="none"`. Once the first release is published, change that one word to `published` and deploy the page. The links name fixed files in the latest release, so later releases need no change here. `docs/guides/desktop.md` has the steps.

For local development, run `npm ci` and `npm run site:build` in the repository root. Serve with `python3 -m http.server 4398 --bind 127.0.0.1 --directory site` and open `http://127.0.0.1:4398`.

For publishing, use two isolated jobs at the same reviewed commit. Build in a disposable checkout without deployment credentials. Export only `site/demo/assets/preview.js`. In a fresh checkout that never runs npm, install that regular file at the same path and publish the clean `site/` tree. Reject symlinks and serve the bundle as JavaScript. Never publish the build checkout or its generated HTML. The checked-in landing page embeds the bundle only inside a sandboxed frame.

The preview build substitutes `src/app/demo.ts` for the app’s API client and keeps navigation in memory inside its sandboxed iframe. It contains fictional sample data, rejects actions that would change data or start agents, and never reads local agent profiles. Its Content Security Policy blocks API connections, but the frame can still navigate itself. Keep the production entry and transport separate; never point the public preview at a live ACP server.

Run `npm run typecheck`, `npm run site:build`, and `node --import tsx --test tests/public-demo.test.ts` to check an edit. Inspect the landing-page iframe on desktop and mobile, and navigate through the sample thread, Review, Agents, and Memory. Generated `site/demo/` files are ignored by Git.
