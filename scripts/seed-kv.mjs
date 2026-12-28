#!/usr/bin/env node
// Migrate the recipes hard-coded in the legacy single-file index.html into KV.
//
//   node scripts/seed-kv.mjs --legacy legacy/index.html            # writes public/seed.json + seed/kv-bulk.json
//   node scripts/seed-kv.mjs --legacy legacy/index.html --apply --remote   # ...and runs `wrangler kv bulk put`
//   node scripts/seed-kv.mjs --legacy legacy/index.html --apply --local    # same, into local dev storage
//
// Each legacy <article class="recipe"> is converted to Markdown, then run through the same
// parser the Worker uses (src/recipe.js), and the result is checked against the original HTML
// so nothing is lost or reworded. Re-running overwrites those slugs in KV.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecipe, summarize, keywordsOf } from "../src/recipe.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i > -1 ? args[i + 1] : d; };
const flag = (n) => args.includes(n);

const legacyPath = resolve(opt("--legacy", "legacy/index.html"));
const binding = opt("--binding", "RECIPES_KV");
const bulkOut = resolve(root, opt("--bulk-out", "seed/kv-bulk.json"));
const seedOut = resolve(root, opt("--seed-out", "public/seed.json"));

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return String.fromCodePoint(n); }
  return ENT[e.toLowerCase()] ?? m;
});
const text = (h) => decode(h.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
const q = (s) => JSON.stringify(s); // JSON strings are valid YAML double-quoted scalars

function blockOf(html) {
  // Walk h2 / subh / dish / tip / li tokens in order.
  const re = /<h2>([\s\S]*?)<\/h2>|<p class="subh">([\s\S]*?)<\/p>|<p class="dish">([\s\S]*?)<\/p>|<div class="tip">([\s\S]*?)<\/div>|<li>([\s\S]*?)<\/li>/g;
  const out = { note: "", tip: "", ing: [], steps: [], extras: [] };
  let mode = null, group = null, extra = null, m;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) {
      const h = text(m[1]); group = null;
      if (/^ingredients/i.test(h)) mode = "ing";
      else if (/^steps/i.test(h)) mode = "steps";
      else { mode = "extra"; extra = { title: h, items: [] }; out.extras.push(extra); }
    } else if (m[2] !== undefined) group = text(m[2]);
    else if (m[3] !== undefined) out.note = text(m[3]);
    else if (m[4] !== undefined) out.tip = text(m[4]);
    else if (m[5] !== undefined) {
      if (mode === "steps") {
        const t = m[5].match(/<span class="step-title">([\s\S]*?)<\/span>/), n = m[5].match(/<span class="note">([\s\S]*?)<\/span>/);
        out.steps.push({ title: t ? text(t[1]).replace(/^\d+\.\s*/, "") : "", text: n ? text(n[1]) : "" });
      } else {
        const t = m[5].match(/<span class="txt">([\s\S]*?)<\/span><\/label>/);
        const v = text(t ? t[1] : m[5]);
        if (mode === "ing") out.ing.push({ text: v, group });
        else if (mode === "extra") extra.items.push(v);
      }
    }
  }
  return out;
}

function parseSub(sub) {
  const meta = { prep: "", cook: "", servings: "", source: "" };
  let isMeta = false;
  for (const part of sub.split("·").map((p) => p.trim().replace(/\.$/, ""))) {
    let m;
    if ((m = part.match(/^From\s+(.+)$/i))) { meta.source = m[1]; isMeta = true; }
    else if ((m = part.match(/^Prep\s+(.+)$/i))) { meta.prep = m[1]; isMeta = true; }
    else if ((m = part.match(/^Cook\s+(.+)$/i))) { meta.cook = m[1]; isMeta = true; }
    else if ((m = part.match(/^(?:Yields?|Makes)\s+(.+?)(?:\s+servings?)?$/i))) { meta.servings = m[1]; isMeta = true; }
  }
  return { meta, isMeta };
}

function stepMd(s, i) {
  const t = s.title ? `**${s.title}**` : "";
  return `${i + 1}. ${t}${t && s.text ? " — " : ""}${s.text}`;
}

function blockMd(b, h) {
  const lines = [];
  lines.push(`${h} Ingredients`, "");
  let g = null;
  for (const i of b.ing) {
    if (i.group !== g) { g = i.group; if (g) lines.push("", `${h}# ${g}`, ""); }
    lines.push(`- ${i.text}`);
  }
  lines.push("", `${h} Steps`, "", ...b.steps.map(stepMd));
  return lines;
}

function legacyToMarkdown(a) {
  const sub = (a.html.match(/<p class="sub">([\s\S]*?)<\/p>/) || [])[1];
  const subText = sub ? text(sub) : "";
  const { meta, isMeta } = parseSub(subText);
  const heading = text((a.html.match(/<header><h2[^>]*>([\s\S]*?)<\/h2>/) || [])[1] || "");
  const fm = ["---", `title: ${q(a.title)}`];
  if (heading && heading !== a.title) fm.push(`heading: ${q(heading)}`);
  fm.push(`tags: [${a.tags.join(", ")}]`);
  if (meta.servings) fm.push(`servings: ${q(meta.servings)}`);
  if (meta.prep) fm.push(`prep: ${q(meta.prep)}`);
  if (meta.cook) fm.push(`cook: ${q(meta.cook)}`);
  if (meta.source) fm.push(`source: ${q(meta.source)}`);
  if (subText && isMeta) fm.push(`subtitle: ${q(subText)}`); // verbatim line shown under the title
  else if (subText) fm.push(`description: ${q(subText)}`);
  fm.push("---", "");

  const secs = [...a.html.matchAll(/<section class="batch b\d">([\s\S]*?)<\/section>/g)];
  const body = [];
  if (secs.length) {
    const labels = [...a.html.matchAll(/<label for="[^"]+"><b>([\s\S]*?)<\/b><span>([\s\S]*?)<\/span><\/label>/g)];
    secs.forEach((s, i) => {
      const b = blockOf(s[1]);
      body.push(`## Batch: ${text(labels[i][1])} (${text(labels[i][2])})`, "");
      if (b.note) body.push(b.note, "");
      body.push(...blockMd(b, "###"), "");
      if (b.tip) body.push("### Tip", "", b.tip, "");
    });
    const tail = blockOf(a.html.slice(a.html.lastIndexOf("</section>")));
    for (const e of tail.extras) body.push(`## ${e.title}`, "", ...e.items.map((x) => `- ${x}`), "");
    if (tail.tip) body.push("## Tip", "", tail.tip, "");
  } else {
    const b = blockOf(a.html);
    body.push(...blockMd(b, "##"), "");
    for (const e of b.extras) body.push(`## ${e.title}`, "", ...e.items.map((x) => `- ${x}`), "");
    if (b.tip) body.push("## Tip", "", b.tip, "");
  }
  return fm.join("\n") + body.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// ---------- main ----------
const html = readFileSync(legacyPath, "utf8");
const articles = [...html.matchAll(/<article class="recipe" id="([^"]+)" data-title="([^"]*)" data-tags="([^"]*)">([\s\S]*?)<\/article>/g)]
  .map((m) => ({ id: m[1], title: decode(m[2]), tags: m[3].split(/\s+/).filter(Boolean), html: m[4] }));
if (!articles.length) { console.error(`No <article class="recipe"> blocks found in ${legacyPath}`); process.exit(1); }

const now = new Date().toISOString();
const recipes = [];
let problems = 0;
for (const a of articles) {
  const md = legacyToMarkdown(a);
  const res = parseRecipe(md, { slug: a.id });
  if (!res.ok) { console.error(`✗ ${a.id}: ${res.errors.join("; ")}`); problems++; continue; }
  const r = res.recipe;
  r.createdAt = r.updatedAt = now;

  // Round-trip check against the original HTML.
  const secs = [...a.html.matchAll(/<section class="batch b\d">([\s\S]*?)<\/section>/g)];
  const orig = secs.length ? secs.map((s) => blockOf(s[1])) : [blockOf(a.html)];
  const got = r.variants || [r];
  const same = orig.length === got.length && orig.every((o, i) =>
    JSON.stringify(o.ing.map((x) => [x.text, x.group || null])) === JSON.stringify(got[i].ingredients.map((x) => [x.text, x.group || null])) &&
    JSON.stringify(o.steps.map((s) => [s.title, s.text])) === JSON.stringify(got[i].steps.map((s) => [s.title, s.text])));
  if (!same) { console.error(`✗ ${a.id}: parsed recipe differs from the original HTML`); problems++; continue; }
  recipes.push(r);
  const n = got.map((g) => `${g.ingredients.length} ing/${g.steps.length} steps`).join(" + ");
  console.log(`✓ ${a.id.padEnd(44)} ${n}${r.variants ? " (variants)" : ""}`);
}
if (problems) { console.error(`\n${problems} recipe(s) failed; nothing written.`); process.exit(1); }

recipes.sort((x, y) => x.title.localeCompare(y.title));
mkdirSync(dirname(bulkOut), { recursive: true });
mkdirSync(dirname(seedOut), { recursive: true });
writeFileSync(seedOut, JSON.stringify(recipes, null, 1) + "\n");
const index = recipes.map((r) => ({ ...summarize(r), keywords: keywordsOf(r) }));
const bulk = [...recipes.map((r) => ({ key: `recipe:${r.slug}`, value: JSON.stringify(r) })), { key: "_index", value: JSON.stringify(index) }];
writeFileSync(bulkOut, JSON.stringify(bulk, null, 1) + "\n");
console.log(`\nWrote ${recipes.length} recipes → ${seedOut}\nWrote KV bulk file → ${bulkOut}`);

if (flag("--apply")) {
  const target = flag("--local") ? "--local" : "--remote";
  const cmd = ["wrangler", "kv", "bulk", "put", bulkOut, "--binding", binding, target];
  console.log(`\n$ npx ${cmd.join(" ")}`);
  execFileSync("npx", cmd, { stdio: "inherit", cwd: root });
} else {
  console.log(`\nTo import:  npx wrangler kv bulk put ${bulkOut.replace(root + "/", "")} --binding ${binding} --remote`);
}
