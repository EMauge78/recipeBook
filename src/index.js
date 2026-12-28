// M & E Recipes: Cloudflare Worker (Static Assets + KV).
// Bindings: ASSETS (static files), RECIPES_KV (KV namespace), RECIPE_WRITE_KEY (secret).

import { parseRecipe, summarize, keywordsOf, ingredientsText, isValidSlug, normTag, retag, LIMITS } from "./recipe.js";

const PREFIX = "recipe:";
const INDEX_KEY = "_index";
const MAX_BODY = 300 * 1024;
const GROUPS_KEY = "_taggroups";
const TAG_GROUPS = ["section", "meat", "method", "more"];
const TAG_BATCH = 20; // recipes rewritten per request (keeps well under the free-plan subrequest limit)

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
const err = (status, code, message, extra = {}) => json({ ok: false, error: code, message, ...extra }, status);

/* ---------- auth ---------- */

async function sha256(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

// Constant-time comparison: hash both sides to equal length, then XOR-accumulate.
async function keyMatches(provided, expected) {
  const [a, b] = await Promise.all([sha256(provided), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function authorize(request, env) {
  if (!env.RECIPE_WRITE_KEY) return err(503, "write_disabled", "RECIPE_WRITE_KEY is not configured on this Worker.");
  const provided = request.headers.get("x-recipe-key");
  if (!provided || !(await keyMatches(provided, env.RECIPE_WRITE_KEY))) {
    return err(401, "unauthorized", "Missing or invalid x-recipe-key.");
  }
  return null;
}

/* ---------- storage ---------- */

const recipeKey = (slug) => PREFIX + slug;

async function getRecipe(env, slug) {
  return env.RECIPES_KV.get(recipeKey(slug), "json");
}

function indexEntry(r) {
  return { ...summarize(r), keywords: keywordsOf(r) };
}

async function rebuildIndex(env) {
  const entries = [];
  let cursor;
  do {
    const page = await env.RECIPES_KV.list({ prefix: PREFIX, cursor });
    const recipes = await Promise.all(page.keys.map((k) => env.RECIPES_KV.get(k.name, "json")));
    for (const r of recipes) if (r) entries.push(indexEntry(r));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  entries.sort((a, b) => a.title.localeCompare(b.title));
  await env.RECIPES_KV.put(INDEX_KEY, JSON.stringify(entries));
  return entries;
}

async function readIndex(env) {
  const cached = await env.RECIPES_KV.get(INDEX_KEY, "json");
  if (Array.isArray(cached)) return cached;
  // Missing index: self-heal if recipes exist (e.g. after a bulk import); otherwise KV is simply empty.
  const probe = await env.RECIPES_KV.list({ prefix: PREFIX, limit: 1 });
  return probe.keys.length ? rebuildIndex(env) : [];
}

async function upsertIndex(env, recipe) {
  const idx = (await readIndex(env)).filter((e) => e.slug !== recipe.slug);
  idx.push(indexEntry(recipe));
  idx.sort((a, b) => a.title.localeCompare(b.title));
  await env.RECIPES_KV.put(INDEX_KEY, JSON.stringify(idx));
}

async function removeFromIndex(env, slug) {
  const idx = (await readIndex(env)).filter((e) => e.slug !== slug);
  await env.RECIPES_KV.put(INDEX_KEY, JSON.stringify(idx));
}

/* ---------- handlers ---------- */

async function createOrPreview(request, env) {
  const denied = await authorize(request, env);
  if (denied) return denied;

  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY) return err(413, "too_large", "Request body too large.");
  let raw;
  try { raw = await request.text(); } catch { return err(400, "bad_body", "Could not read request body."); }
  if (raw.length > MAX_BODY) return err(413, "too_large", "Request body too large.");

  let body;
  try { body = JSON.parse(raw); } catch { return err(400, "bad_json", "Body must be valid JSON: { markdown, slug?, overwrite?, dryRun? }."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, "bad_json", "Body must be a JSON object.");
  const { markdown, slug, overwrite = false, dryRun = false } = body;
  if (typeof markdown !== "string") return err(400, "bad_request", "`markdown` must be a string.");
  if (slug !== undefined && slug !== null && slug !== "" && typeof slug !== "string") return err(400, "bad_request", "`slug` must be a string.");
  if (typeof overwrite !== "boolean" || typeof dryRun !== "boolean") return err(400, "bad_request", "`overwrite` and `dryRun` must be booleans.");

  const parsed = parseRecipe(markdown, { slug: slug || undefined });
  if (!parsed.ok) return err(422, "invalid_recipe", "Recipe failed validation.", { errors: parsed.errors, warnings: parsed.warnings });

  const recipe = parsed.recipe;
  const existing = await getRecipe(env, recipe.slug);
  const exists = !!existing;
  const now = new Date().toISOString();
  recipe.createdAt = existing?.createdAt || now;
  recipe.updatedAt = now;

  if (dryRun) {
    return json({ ok: true, dryRun: true, slug: recipe.slug, exists, wouldOverwrite: exists && overwrite, recipe, warnings: parsed.warnings });
  }
  if (exists && !overwrite) {
    return err(409, "slug_exists", `A recipe with slug “${recipe.slug}” already exists. Send overwrite: true to replace it, or pass a different slug.`, { slug: recipe.slug, warnings: parsed.warnings });
  }

  await env.RECIPES_KV.put(recipeKey(recipe.slug), JSON.stringify(recipe));
  await upsertIndex(env, recipe);
  return json({ ok: true, slug: recipe.slug, created: !exists, overwritten: exists, url: `/#${recipe.slug}`, recipe: summarize(recipe), warnings: parsed.warnings }, exists ? 200 : 201);
}


async function tagOp(request, env) {
  const denied = await authorize(request, env);
  if (denied) return denied;
  let body;
  try { body = JSON.parse(await request.text()); } catch { return err(400, "bad_json", "Body must be valid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, "bad_json", "Body must be a JSON object.");
  const { op, dryRun = false } = body;
  if (!["rename", "add", "remove"].includes(op)) return err(400, "bad_request", "`op` must be rename, add or remove.");
  if (typeof dryRun !== "boolean") return err(400, "bad_request", "`dryRun` must be a boolean.");
  const tagOf = (v) => (typeof v === "string" ? normTag(v) : "");
  const okTag = (t) => t && t.length <= 30;
  let slugs = null;
  if (body.slugs !== undefined) {
    if (!Array.isArray(body.slugs) || body.slugs.length > 500 || !body.slugs.every(isValidSlug)) return err(400, "bad_request", "`slugs` must be an array of valid slugs.");
    slugs = new Set(body.slugs);
  }
  const idx = await readIndex(env);
  let match, next;
  if (op === "rename") {
    const from = tagOf(body.from), to = tagOf(body.to);
    if (!okTag(from) || !okTag(to)) return err(422, "invalid_tag", "`from` and `to` must be non-empty tags of at most 30 characters.");
    if (from === to) return err(422, "invalid_tag", "The new name is the same as the old one.");
    match = (e) => e.tags.includes(from) && (!slugs || slugs.has(e.slug));
    next = (tags) => [...new Set(tags.map((t) => (t === from ? to : t)))];
  } else {
    const tag = tagOf(body.tag);
    if (!okTag(tag)) return err(422, "invalid_tag", "`tag` must be a non-empty tag of at most 30 characters.");
    if (op === "add") {
      if (!slugs || !slugs.size) return err(422, "invalid_request", "`slugs` is required to add a tag.");
      match = (e) => slugs.has(e.slug) && !e.tags.includes(tag);
      next = (tags) => [...tags, tag];
    } else {
      match = (e) => e.tags.includes(tag) && (!slugs || slugs.has(e.slug));
      next = (tags) => tags.filter((t) => t !== tag);
    }
  }
  const affected = idx.filter(match).map((e) => ({ slug: e.slug, title: e.title, before: e.tags, after: next(e.tags) }));
  if (dryRun) return json({ ok: true, dryRun: true, op, affected, changed: 0, remaining: 0 });

  const batch = affected.slice(0, TAG_BATCH), notes = [], now = new Date().toISOString();
  let changed = 0;
  for (const a of batch) {
    if (a.after.length > LIMITS.tags) { notes.push(`${a.title}: skipped (more than ${LIMITS.tags} tags)`); continue; }
    const r = await getRecipe(env, a.slug);
    if (!r) continue;
    const { recipe, rawUpdated } = retag(r, a.after);
    recipe.updatedAt = now;
    await env.RECIPES_KV.put(recipeKey(a.slug), JSON.stringify(recipe));
    const i = idx.findIndex((e) => e.slug === a.slug);
    if (i > -1) idx[i] = indexEntry(recipe);
    if (!rawUpdated) notes.push(`${a.title}: tags changed, but its saved Markdown could not be rewritten safely; edit it manually if you reopen it.`);
    changed++;
  }
  if (changed) await env.RECIPES_KV.put(INDEX_KEY, JSON.stringify(idx));
  return json({ ok: true, op, changed, remaining: affected.length - batch.length, notes });
}

async function readTagGroups(env) {
  const v = await env.RECIPES_KV.get(GROUPS_KEY, "json");
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

// Which filter category a tag belongs to: section | meat | method | more. "default" removes the override.
async function setTagGroup(request, env) {
  const denied = await authorize(request, env);
  if (denied) return denied;
  let body;
  try { body = JSON.parse(await request.text()); } catch { return err(400, "bad_json", "Body must be valid JSON: { tag, group }."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, "bad_json", "Body must be a JSON object.");
  const tag = typeof body.tag === "string" ? normTag(body.tag) : "";
  if (!tag || tag.length > 30) return err(422, "invalid_tag", "`tag` must be a non-empty tag of at most 30 characters.");
  if (![...TAG_GROUPS, "default"].includes(body.group)) return err(422, "invalid_group", `\`group\` must be one of ${TAG_GROUPS.join(", ")} or default.`);
  const cfg = await readTagGroups(env);
  if (body.group === "default") delete cfg[tag];
  else {
    if (!(tag in cfg) && Object.keys(cfg).length >= 300) return err(422, "too_many", "Too many tag category overrides.");
    cfg[tag] = body.group;
  }
  await env.RECIPES_KV.put(GROUPS_KEY, JSON.stringify(cfg));
  return json({ ok: true, tag, group: body.group, groups: cfg });
}

async function deleteRecipe(request, env, slug) {
  const denied = await authorize(request, env);
  if (denied) return denied;
  if (!(await getRecipe(env, slug))) return err(404, "not_found", "No such recipe.");
  await env.RECIPES_KV.delete(recipeKey(slug));
  await removeFromIndex(env, slug);
  return json({ ok: true, deleted: slug });
}

async function ingredientsResponse(url, env, slug) {
  const r = await getRecipe(env, slug);
  if (!r) return err(404, "not_found", "No such recipe.");
  const batch = parseInt(url.searchParams.get("batch") || "1", 10) || 1;
  const sections = ["1", "true", "yes"].includes((url.searchParams.get("sections") || "").toLowerCase());
  return new Response(ingredientsText(r, { batch, sections }), {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

/* ---------- router ---------- */

async function handleApi(request, env, url) {
  if (!env.RECIPES_KV) return err(500, "no_kv", "RECIPES_KV binding is missing.");
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, "");
  const parts = path.split("/").slice(2); // after "", "api"
  const allow = (...m) =>
    new Response(JSON.stringify({ ok: false, error: "method_not_allowed", message: `Use ${m.join(", ")}.` }), {
      status: 405,
      headers: { ...JSON_HEADERS, allow: m.join(", ") },
    });

  if (parts[0] === "recipes" && parts.length === 1) {
    if (method === "GET" || method === "HEAD") return json(await readIndex(env));
    if (method === "POST") return createOrPreview(request, env);
    return allow("GET", "POST");
  }

  if (parts[0] === "taggroups" && parts.length === 1) {
    if (method === "GET" || method === "HEAD") return json(await readTagGroups(env));
    if (method === "POST") return setTagGroup(request, env);
    return allow("GET", "POST");
  }

  if (parts[0] === "tags" && parts.length === 1) {
    if (method !== "POST") return allow("POST");
    return tagOp(request, env);
  }

  if (parts[0] === "reindex" && parts.length === 1) {
    if (method !== "POST") return allow("POST");
    const denied = await authorize(request, env);
    if (denied) return denied;
    const entries = await rebuildIndex(env);
    return json({ ok: true, count: entries.length });
  }

  if (parts[0] === "recipes" && parts.length >= 2 && parts.length <= 3) {
    let slug;
    try { slug = decodeURIComponent(parts[1]); } catch { return err(404, "not_found", "No such recipe."); }
    if (!isValidSlug(slug)) return err(404, "not_found", "No such recipe.");

    if (parts.length === 3) {
      if (parts[2] !== "ingredients") return err(404, "not_found", "Unknown API route.");
      if (method === "GET" || method === "HEAD") return ingredientsResponse(url, env, slug);
      return allow("GET");
    }
    if (method === "GET" || method === "HEAD") {
      const r = await getRecipe(env, slug);
      return r ? json(r) : err(404, "not_found", "No such recipe.");
    }
    if (method === "DELETE") return deleteRecipe(request, env, slug);
    return allow("GET", "DELETE");
  }
  return err(404, "not_found", "Unknown API route.");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (e) {
        console.error("api error", e && e.stack || e);
        return err(500, "internal", "Unexpected server error.");
      }
    }
    return env.ASSETS.fetch(request);
  },
};
