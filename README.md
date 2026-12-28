# M & E Recipes — Cloudflare Worker + Static Assets + KV

Same recipe book and look as before, but recipes now live in **Workers KV**. Adding one is a paste-and-save in the app, with no Git commit or rebuild.

```
wrangler.toml          Worker config: assets binding (ASSETS) + KV binding (RECIPES_KV)
src/index.js           API router; falls back to env.ASSETS.fetch(request)
src/recipe.js          Markdown -> recipe parser/validator (shared with the seed script)
public/index.html      The UI (same CSS/branding), now rendered from the API
public/seed.json       Bundled starter recipes (shown only while KV is empty)
scripts/seed-kv.mjs    Imports the recipes that were hard-coded in the old HTML
legacy/index.html      Your original single-file page (input for the seed script)
test/                  node --test suites (parser + Worker API)
```

## Deploy checklist

```bash
npm install
```
```bash
npx wrangler login
```
```bash
npx wrangler kv namespace create RECIPES_KV
```
Paste the printed `id` into `wrangler.toml` (`[[kv_namespaces]] id = "..."`).
```bash
npx wrangler secret put RECIPE_WRITE_KEY
```
Enter a long random passcode when prompted. This is the passcode the Add Recipe drawer asks for.
```bash
npm run seed
```
Parses `legacy/index.html`, verifies every recipe round-trips, and writes `public/seed.json` and `seed/kv-bulk.json`.
```bash
npx wrangler kv bulk put seed/kv-bulk.json --binding RECIPES_KV --remote
```
```bash
npx wrangler deploy
```

Do the bulk import **before** you add your first new recipe. While KV is empty the page shows `seed.json` as a fallback. Once KV has any recipe, only KV is shown. Re-running the import overwrites those 10 slugs, so don't re-run it after editing them.

Local dev: put `RECIPE_WRITE_KEY=anything` in `.dev.vars` (git-ignored), run `npx wrangler kv bulk put seed/kv-bulk.json --binding RECIPES_KV --local`, then `npx wrangler dev`.

Copy your existing `apple-touch-icon*.png` files into `public/`. The `<link>` tags still reference them, and they weren't part of the uploaded HTML.

## Apple Reminders Shortcut

Nothing changes for the existing button. **Add to grocery list → tick items → Add to Reminders** still opens `shortcuts://run-shortcut?name=Add to Groceries&input=text&text=…` (name set by `SHORTCUT` in `public/index.html`).

To pull a whole recipe's ingredients without opening the page, each recipe page shows a copyable link:

```
https://<your-worker>.workers.dev/api/recipes/<slug>/ingredients
```

- Returns `text/plain; charset=utf-8`, one ingredient per line, with no trailing newline.
- Sub-headings (Sauce, Seasoning, …) are dropped. Add `?sections=1` to keep them as `# Sauce` lines instead.
- Recipes with variants (e.g. green bean casserole, beef chili) take `?batch=2` for the second one. The default is batch 1. Shared extras such as the chili's Garnish are included.
- In Shortcuts: **Get Contents of URL** → **Split Text** (New Lines) → **Repeat with Each** → **Add New Reminder**.

## API

| Route | Auth | Notes |
|---|---|---|
| `GET /api/recipes` | – | `[{slug,title,tags,servings,prepTime,cookTime,updatedAt,keywords}]` (`keywords` powers ingredient search) |
| `GET /api/recipes/:slug` | – | Full recipe incl. `rawMarkdown`, `ingredients[]`, `steps[]`, optional `variants[]`, `extras[]` |
| `GET /api/recipes/:slug/ingredients` | – | Plain-text list (see above) |
| `POST /api/recipes` | `x-recipe-key` | `{ markdown, slug?, overwrite?, dryRun? }` → 201 created / 200 overwritten / 200 dry-run preview / 409 `slug_exists` / 422 `invalid_recipe` (with `errors[]`) |
| `DELETE /api/recipes/:slug` | `x-recipe-key` | |
| `POST /api/tags` | `x-recipe-key` | Bulk tags: `{ op: "rename"\|"add"\|"remove", from?, to?, tag?, slugs?, dryRun? }`; updates up to 20 recipes per call and returns `remaining` |
| `GET/POST /api/taggroups` | POST: `x-recipe-key` | Tag categories: `{ tag, group: "section"\|"meat"\|"method"\|"more"\|"default" }`; GET returns the overrides |
| `POST /api/reindex` | `x-recipe-key` | Rebuilds the cached list from the recipe keys (rarely needed) |

```bash
curl -X POST https://<worker>/api/recipes \
  -H "x-recipe-key: $KEY" -H "content-type: application/json" \
  -d "$(jq -n --rawfile md recipe.md '{markdown:$md, dryRun:true}')"
```

The key is compared in constant time. If the secret isn't set, writes return 503 (they never fail open).

## Markdown format (for the Gemini prompt)

```markdown
---
title: Lemon Pasta            # required (or a "# Title" line)
tags: [main, one-pot]
servings: 4
prep: 10 min
cook: 15 min
source: Gemini
slug: lemon-pasta             # optional
---
One-line description.

## Ingredients                # required
- 8 oz spaghetti
### Sauce                     # sub-heading (also accepted: **Sauce** or "Sauce:")
- 2 tbsp butter

## Steps                      # required
1. **Boil** — Cook the pasta.   # "**Title** — text" or plain "text"

## Tip                        # optional (Notes also works)
Keeps 2 days.
```

- **Two sizes or versions:** use `## Batch: Small (1 lb)` and `## Batch: Large (2 lb)`. Each has an optional intro line, then `### Ingredients`, `### Steps` and an optional `### Tip`. This is how the casserole and chili toggles are stored.
- **Shared extra list:** any other `##` heading with bullets, such as `## Garnish`, becomes an extra ingredient list.
- Tags can be anything. The built-in ones keep their filter chips, and new ones get a "More" row.
- HTML and Markdown formatting are reduced to plain text. The page only ever uses `textContent`.

## Notes and limits

- The passcode lives only in the drawer's input (page memory). It is never stored or put in the source, and reloading the page clears it.
- KV is eventually consistent, so a new recipe can take up to about a minute to appear on other devices or regions. Collision checks have the same caveat, which is fine for a single editor.
- `run_worker_first = true` sends all requests through the Worker, which serves static files via `env.ASSETS`. To save Worker invocations you can change it to `["/api/*"]`.
- Tests: `npm test`.
