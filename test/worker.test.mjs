import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function fakeKV() {
  const m = new Map();
  return {
    m,
    async get(k, type) { const v = m.get(k); if (v === undefined) return null; return type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "", limit = 1000 } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}
const env = () => ({ RECIPES_KV: fakeKV(), RECIPE_WRITE_KEY: "s3cret", ASSETS: { fetch: async (r) => new Response("asset:" + new URL(r.url).pathname) } });
const call = (e, path, init = {}) => worker.fetch(new Request("https://x.test" + path, init), e);
const post = (e, body, key = "s3cret") => call(e, "/api/recipes", { method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-recipe-key": key } : {}) }, body: JSON.stringify(body) });
const MD = "---\ntitle: Toast\ntags: [breakfast]\nservings: 1\n---\n## Ingredients\n- bread\n### Spread\n- butter\n## Steps\n1. **Toast** — toast it.";

test("assets fallback for non-API routes", async () => {
  const r = await call(env(), "/index.html");
  assert.equal(await r.text(), "asset:/index.html");
});

test("empty list, then auth, dry run, create, collision, overwrite, read, delete", async () => {
  const e = env();
  assert.deepEqual(await (await call(e, "/api/recipes")).json(), []);

  assert.equal((await post(e, { markdown: MD }, null)).status, 401);
  assert.equal((await post(e, { markdown: MD }, "wrong")).status, 401);
  assert.equal((await post({ ...e, RECIPE_WRITE_KEY: undefined }, { markdown: MD })).status, 503);

  const dry = await post(e, { markdown: MD, dryRun: true });
  assert.equal(dry.status, 200);
  const dj = await dry.json();
  assert.equal(dj.dryRun, true);
  assert.equal(dj.slug, "toast");
  assert.equal(e.RECIPES_KV.m.size, 0, "dry run must not write");

  const c = await post(e, { markdown: MD });
  assert.equal(c.status, 201);
  assert.equal((await post(e, { markdown: MD })).status, 409);
  assert.equal((await post(e, { markdown: MD, overwrite: true })).status, 200);
  assert.equal((await post(e, { markdown: MD, slug: "toast-2" })).status, 201);

  const list = await (await call(e, "/api/recipes")).json();
  assert.deepEqual(list.map((x) => x.slug), ["toast", "toast-2"]);
  assert.deepEqual(Object.keys(list[0]).filter((k) => k !== "keywords").sort(), ["cookTime", "prepTime", "servings", "slug", "tags", "title", "updatedAt"]);

  const full = await (await call(e, "/api/recipes/toast")).json();
  assert.equal(full.rawMarkdown, MD);
  assert.equal(full.ingredients.length, 2);
  assert.equal(full.steps.length, 1);

  const ing = await call(e, "/api/recipes/toast/ingredients");
  assert.equal(ing.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await ing.text(), "bread\nbutter");
  assert.equal(await (await call(e, "/api/recipes/toast/ingredients?sections=1")).text(), "bread\n# Spread\nbutter");

  assert.equal((await call(e, "/api/recipes/toast", { method: "DELETE" })).status, 401);
  assert.equal((await call(e, "/api/recipes/toast", { method: "DELETE", headers: { "x-recipe-key": "s3cret" } })).status, 200);
  assert.equal((await call(e, "/api/recipes/toast")).status, 404);
  assert.deepEqual((await (await call(e, "/api/recipes")).json()).map((x) => x.slug), ["toast-2"]);
});

test("validation and bad input", async () => {
  const e = env();
  const bad = await post(e, { markdown: "# No body" });
  assert.equal(bad.status, 422);
  assert.ok((await bad.json()).errors.length >= 2);
  assert.equal((await call(e, "/api/recipes", { method: "POST", headers: { "x-recipe-key": "s3cret" }, body: "nope" })).status, 400);
  assert.equal((await post(e, { markdown: MD, overwrite: "yes" })).status, 400);
  assert.equal((await call(e, "/api/recipes/../x")).status, 404);
  assert.equal((await call(e, "/api/recipes/BAD_SLUG")).status, 404);
  assert.equal((await call(e, "/api/nope")).status, 404);
});

test("index self-heals after a bulk import without _index", async () => {
  const e = env();
  await post(e, { markdown: MD });
  e.RECIPES_KV.m.delete("_index");
  assert.equal((await (await call(e, "/api/recipes")).json()).length, 1);
});

const mk = (title, tags) => `---\ntitle: ${title}\ntags: [${tags}]\n---\n## Ingredients\n- a\n## Steps\n1. b`;
const tagpost = (e, body, key = "s3cret") => call(e, "/api/tags", { method: "POST", headers: { ...(key ? { "x-recipe-key": key } : {}) }, body: JSON.stringify(body) });

test("bulk tags: rename, add, remove, dry run, auth, validation", async () => {
  const e = env();
  await post(e, { markdown: mk("Ribs", "main, pork") });
  await post(e, { markdown: mk("Dates", "appetizer, pork") });
  await post(e, { markdown: mk("Salad", "side") });

  assert.equal((await tagpost(e, { op: "rename", from: "pork", to: "bacon" }, null)).status, 401);
  assert.equal((await tagpost(e, { op: "nope" })).status, 400);
  assert.equal((await tagpost(e, { op: "rename", from: "pork", to: "pork" })).status, 422);
  assert.equal((await tagpost(e, { op: "add", tag: "x" })).status, 422);

  const dry = await (await tagpost(e, { op: "rename", from: "pork", to: "Bacon", dryRun: true })).json();
  assert.deepEqual(dry.affected.map((a) => [a.slug, a.after.join()]).sort(), [["dates", "appetizer,bacon"], ["ribs", "main,bacon"]]);
  assert.equal((await (await call(e, "/api/recipes/ribs")).json()).tags.includes("pork"), true, "dry run must not write");

  const res = await (await tagpost(e, { op: "rename", from: "pork", to: "Bacon" })).json();
  assert.equal(res.changed, 2);
  assert.equal(res.remaining, 0);
  const ribs = await (await call(e, "/api/recipes/ribs")).json();
  assert.deepEqual(ribs.tags, ["main", "bacon"]);
  assert.match(ribs.rawMarkdown, /tags: \[main, bacon\]/);
  assert.match(ribs.rawMarkdown, /title: Ribs/);
  const idx = await (await call(e, "/api/recipes")).json();
  assert.deepEqual(idx.find((x) => x.slug === "dates").tags, ["appetizer", "bacon"]);

  await tagpost(e, { op: "add", tag: "quick", slugs: ["salad", "ribs"] });
  assert.deepEqual((await (await call(e, "/api/recipes/salad")).json()).tags, ["side", "quick"]);
  await tagpost(e, { op: "remove", tag: "quick", slugs: ["ribs"] });
  assert.deepEqual((await (await call(e, "/api/recipes/ribs")).json()).tags, ["main", "bacon"]);
  await tagpost(e, { op: "remove", tag: "quick" });
  assert.deepEqual((await (await call(e, "/api/recipes/salad")).json()).tags, ["side"]);
});

test("bulk tags: markdown without front matter, merge duplicates, batching", async () => {
  const e = env();
  await post(e, { markdown: "# Plain\n\n## Ingredients\n- a\n## Steps\n1. b" });
  await post(e, { markdown: mk("Both", "pork, bacon") });
  await tagpost(e, { op: "add", tag: "pork", slugs: ["plain"] });
  const plain = await (await call(e, "/api/recipes/plain")).json();
  assert.deepEqual(plain.tags, ["pork"]);
  assert.match(plain.rawMarkdown, /^---\ntags: \[pork\]\n---\n# Plain/);
  await tagpost(e, { op: "rename", from: "pork", to: "bacon" });
  assert.deepEqual((await (await call(e, "/api/recipes/both")).json()).tags, ["bacon"]);

  for (let i = 0; i < 25; i++) await post(e, { markdown: mk("R" + i, "old"), slug: "r" + i });
  const r1 = await (await tagpost(e, { op: "rename", from: "old", to: "new" })).json();
  assert.equal(r1.changed, 20);
  assert.equal(r1.remaining, 5);
  const r2 = await (await tagpost(e, { op: "rename", from: "old", to: "new" })).json();
  assert.equal(r2.changed, 5);
  assert.equal(r2.remaining, 0);
});

test("tag categories: get, set, reset, auth, validation", async () => {
  const e = env();
  const g = (body, key = "s3cret") => call(e, "/api/taggroups", { method: "POST", headers: key ? { "x-recipe-key": key } : {}, body: JSON.stringify(body) });
  assert.deepEqual(await (await call(e, "/api/taggroups")).json(), {});
  assert.equal((await g({ tag: "bacon", group: "meat" }, null)).status, 401);
  assert.equal((await g({ tag: "bacon", group: "nope" })).status, 422);
  assert.equal((await g({ tag: "", group: "meat" })).status, 422);
  assert.equal((await g({ tag: "Bacon", group: "meat" })).status, 200);
  assert.equal((await g({ tag: "pork", group: "more" })).status, 200);
  assert.deepEqual(await (await call(e, "/api/taggroups")).json(), { bacon: "meat", pork: "more" });
  await g({ tag: "pork", group: "default" });
  assert.deepEqual(await (await call(e, "/api/taggroups")).json(), { bacon: "meat" });
});
