# Public site

`index.html` is the landing page. `favicon.svg` is its icon. The embedded sample workspace uses the current React app in `web/src`, rather than a separate mock interface.

Run `npm ci` and `npm run site:build` from the repository root, then serve `site/` as static files. For example: `python3 -m http.server 4398 --directory site`. Open `http://localhost:4398`. GitHub Pages builds the preview before publishing. Other static deployments must do the same and copy the entire generated `site/` folder, including `demo/`.

The preview build substitutes `src/app/demo.ts` for the app’s API client and uses hash navigation inside its iframe. It contains fictional sample data, rejects actions that would change data or start agents, and never reads local agent profiles. Its Content Security Policy blocks every network connection. Keep the production entry and transport separate; never point the public preview at a live ACP server.

Run `npm run typecheck`, `npm run site:build`, and `node --import tsx --test tests/public-demo.test.ts` to check an edit. Inspect the landing-page iframe on desktop and mobile, and navigate through the sample thread, Review, Agents, and Memory. Generated `site/demo/` files are ignored by Git.
