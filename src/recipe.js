// Deterministic Markdown (+ optional YAML front matter) -> normalized recipe.
// Pure functions, no dependencies, no I/O: shared by the Worker and scripts/seed-kv.mjs.

export const LIMITS = {
  markdown: 256 * 1024,
  title: 200,
  item: 1000,
  ingredients: 300,
  steps: 150,
  variants: 6,
  tags: 20,
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const isValidSlug = (s) => typeof s === "string" && s.length <= 80 && SLUG_RE.test(s);

export function slugify(s) {
  return String(s || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

/* ---------- small helpers ---------- */

const clean = (s) => String(s).replace(/\s+/g, " ").trim();

// Strip inline Markdown/HTML to plain text. Output is only ever rendered via textContent.
export function plain(s) {
  return clean(
    String(s)
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
      .replace(/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=$|[\s).,;:!?])/g, "$1$2")
      .replace(/(^|[\s(])_(?=\S)([^_]*?\S)_(?=$|[\s).,;:!?])/g, "$1$2")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/\\([*_`#\[\]()>~|\\-])/g, "$1")
  );
}

function stripFence(md) {
  const m = md.trim().match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  return m ? m[1] : md;
}

/* ---------- tiny YAML subset: scalars, quoted strings, [a, b], "- item" lists, | and > blocks ---------- */

function yamlScalar(v) {
  v = v.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'");
  return v.replace(/\s+#\s.*$/, "");
}

function splitFlow(s) {
  const out = [];
  let cur = "", q = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; }
    else if (ch === '"' || ch === "'") { q = ch; cur += ch; }
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map(yamlScalar).filter((x) => x !== "");
}

export function parseFrontMatter(text) {
  const m = text.match(/^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/);
  if (!m) return { data: {}, body: text, found: false };
  const lines = m[1].split("\n");
  const data = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\s*#{2,6}\s+/, "").replace(/^(\*\*|__)/, "").replace(/(\*\*|__)(\s*:)/, "$2");
    if (!line.trim() || /^\s*#(?!#)\s/.test(line)) continue;
    const kv = line.match(/^([A-Za-z0-9_ -]+?)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase().replace(/[\s-]+/g, "_");
    let val = kv[2];
    if (/^[|>][+-]?$/.test(val.trim())) {
      const fold = val.trim()[0] === ">";
      const buf = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) buf.push(lines[++i].replace(/^\s+/, ""));
      data[key] = (fold ? buf.join(" ") : buf.join("\n")).trim();
    } else if (val.trim() === "") {
      const items = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) items.push(yamlScalar(lines[++i].replace(/^\s*-\s+/, "")));
      data[key] = items.length ? items : "";
    } else if (val.trim().startsWith("[") && val.trim().endsWith("]")) {
      data[key] = splitFlow(val.trim().slice(1, -1));
    } else {
      data[key] = yamlScalar(val);
    }
  }
  return { data, body: text.slice(m[0].length), found: true };
}


// When line breaks get lost ("Title tags: [a] servings: 4 prep: 5 min"), split the run back apart.
const INLINE_KEY = /\s+(?=(?:tags?|categories|servings?|serves|yields?|makes|prep(?:aration)?(?:\s+time)?|cook(?:ing)?(?:\s+time)?|total(?:\s+time)?|source|slug)\s*:\s)/gi;
function explodeInlineMeta(text) {
  const lines = text.split("\n");
  let seen = 0;
  for (let i = 0; i < lines.length && seen < 8; i++) {
    if (!lines[i].trim()) continue;
    seen++;
    const parts = lines[i].split(INLINE_KEY);
    if (parts.length >= 3 || (parts.length === 2 && /^\s*(?:#{1,6}\s*)?(?:\*\*)?title\b/i.test(parts[0]))) lines[i] = parts.join("\n");
  }
  return lines.join("\n");
}

// Gemini sometimes drops the --- fences or turns "title: X" into a heading ("## title: X").
// If there is no real front matter, lift leading "key: value" lines into one.
const LOOSE_KEYS = "title|slug|heading|tags?|categories|servings?|serves|yields?|makes|prep(?:aration)?(?:[ _]time)?|cook(?:ing)?(?:[ _]time)?|total(?:[ _]time)?|source|description|summary|subtitle";
const LOOSE_RE = new RegExp("^\\s*(?:#{1,6}\\s*)?(?:[-*]\\s+)?(?:\\*\\*|__)?(" + LOOSE_KEYS + ")(?:\\*\\*|__)?\\s*:\\s*(.*?)\\s*$", "i");

function liftLooseFrontMatter(text) {
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && (!lines[i].trim() || /^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i]))) i++;
  const start = i, meta = [];
  // Bare title line directly followed by "key: value" lines.
  if (start < lines.length && !LOOSE_RE.test(lines[start]) && !/^\s*(?:#|[-*+]\s|\d+[.)]\s)/.test(lines[start])) {
    let j = start + 1; while (j < lines.length && !lines[j].trim()) j++;
    if (j < lines.length && LOOSE_RE.test(lines[j])) lines[start] = "title: " + plainLine(lines[start]);
  }
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      let j = i; while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && LOOSE_RE.test(lines[j]) && meta.length) { i = j; continue; }
      break;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { i++; break; }
    const m = l.match(LOOSE_RE);
    if (!m) break;
    let val = m[2].replace(/^(\*\*|__)|(\*\*|__)$/g, "").trim();
    if (!val && /^title$/i.test(m[1])) {
      let j = i + 1; while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && !LOOSE_RE.test(lines[j]) && !/^\s*#/.test(lines[j])) { val = plainLine(lines[j]); i = j; }
    }
    meta.push([m[1].toLowerCase().replace(/[ ]+/g, "_"), val]);
    i++;
  }
  if (!meta.some(([k, v]) => k === "title" && v)) return text;
  const fm = meta.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n");
  return `---\n${fm}\n---\n` + lines.slice(i).join("\n");
}
const plainLine = (s) => s.replace(/^\s*#+\s*/, "").replace(/(\*\*|__)/g, "").trim();

/* ---------- body parsing ---------- */

const KIND = [
  ["ing", /^(?:ingredients?|ingredient list|what you(?:'|’)?ll need|you will need)\b/i],
  ["steps", /^(?:steps?|directions?|instructions?|method|preparation|procedure)\b/i],
  ["tip", /^(?:tips?|notes?|chef(?:'|’)?s notes?|storage|make[- ]ahead)\b/i],
];
const VARIANT_RE = /^(?:variant|batch|version|option)\s*\d*\s*[:\-–—]\s*(.+)$/i;

function headingKind(text) {
  const t = plain(text).replace(/[:：]\s*$/, "");
  for (const [k, re] of KIND) if (re.test(t)) return k;
  return null;
}

const newDoc = () => ({ pre: [], ing: [], steps: [], tip: [], extras: [] });

function tokenize(body) {
  const out = [];
  let inFence = false;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) { out.push({ t: "line", text: line }); continue; }
    const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) out.push({ t: "h", level: h[1].length, text: h[2] });
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue; // horizontal rule
    else out.push({ t: "line", text: line });
  }
  return out;
}

function splitDoc(tokens, ctx) {
  const shared = newDoc();
  const variants = [];
  let cur = shared, variantLevel = null, section = null, title = null;
  for (const tok of tokens) {
    if (tok.t === "h") {
      const name = plain(tok.text);
      if (tok.level === 1 && title === null && !section && cur === shared && !shared.pre.some((l) => l.trim())) {
        title = name; continue;
      }
      const vm = name.match(VARIANT_RE);
      if (vm && (variantLevel === null || tok.level <= variantLevel)) {
        const v = { label: vm[1], doc: newDoc() };
        variants.push(v); cur = v.doc; variantLevel = tok.level; section = null; continue;
      }
      if (variantLevel !== null && tok.level <= variantLevel) { cur = shared; variantLevel = null; section = null; }
      const kind = headingKind(name);
      if (kind) { section = { kind, level: tok.level, lines: cur[kind] }; continue; }
      if (section && tok.level > section.level) { section.lines.push({ group: name.replace(/[:：]\s*$/, "") }); continue; }
      const extra = { title: name.replace(/[:：]\s*$/, ""), lines: [] };
      cur.extras.push(extra);
      section = { kind: "extra", level: tok.level, lines: extra.lines };
      continue;
    }
    (section ? section.lines : cur.pre).push(tok.text);
  }
  return { title, shared, variants };
}

const BULLET = /^(\s*)(?:[-*+•▪◦]|\d+[.)])\s+(.*)$/;
const GROUP_LINE = /^(?:\*\*|__)([^*_]+?)(?:\*\*|__)\s*:?\s*$|^([^\-*+•▪◦\d][^.!?]{0,80}):\s*$/;

function stripCheckbox(s) {
  return s.replace(/^\[[ xX]\]\s*/, "");
}

function parseIngredients(lines) {
  const items = [];
  let group = null, last = null;
  for (const l of lines) {
    if (typeof l === "object") { group = plain(l.group) || null; last = null; continue; }
    if (!l.trim()) { last = null; continue; }
    const b = l.match(BULLET);
    if (b) {
      const text = plain(stripCheckbox(b[2]));
      if (text) { last = { text, group }; items.push(last); }
      continue;
    }
    const g = l.match(GROUP_LINE);
    if (g && !/^\s/.test(l)) { group = plain(g[1] || g[2]).replace(/[:：]\s*$/, "") || null; last = null; continue; }
    if (/^\s{2,}\S/.test(l) && last) { last.text = clean(last.text + " " + plain(l)); continue; }
    const text = plain(stripCheckbox(l));
    if (text) { last = { text, group }; items.push(last); }
  }
  return items;
}

const NUM = /^(?:step\s*)?\d+\s*[.):]\s*/i;

function parseStep(raw) {
  let s = raw.trim().replace(NUM, "");
  let title = "", text = s;
  const m = s.match(/^(\*\*|__)(.+?)\1\s*([:.\-–—]*)\s*([\s\S]*)$/);
  if (m) {
    title = plain(m[2]).replace(NUM, "").replace(/[\s:.\-–—]+$/, "");
    text = m[4];
  }
  return { title, text: plain(text) };
}

function parseSteps(lines) {
  const steps = [];
  let group = null, buf = null, blank = true;
  const flush = () => {
    if (buf === null) return;
    const st = parseStep(buf);
    if (st.title || st.text) steps.push({ title: st.title, text: st.text, group });
    buf = null;
  };
  for (const l of lines) {
    if (typeof l === "object") { flush(); group = plain(l.group) || null; blank = true; continue; }
    if (!l.trim()) { blank = true; continue; }
    const b = l.match(BULLET);
    if (b) { flush(); buf = stripCheckbox(b[2]); blank = false; continue; }
    if (buf !== null && !blank) { buf += " " + l.trim(); continue; }
    if (buf !== null && /^\s{2,}\S/.test(l)) { buf += " " + l.trim(); continue; }
    flush(); buf = l.trim(); blank = false;
  }
  flush();
  return steps;
}

function paragraphs(lines) {
  const out = [];
  let cur = [];
  for (const l of lines) {
    if (typeof l === "object") continue;
    if (!l.trim()) { if (cur.length) out.push(cur.join(" ")); cur = []; continue; }
    const t = l.replace(/^\s*>\s?/, "").replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "");
    cur.push(t.trim());
  }
  if (cur.length) out.push(cur.join(" "));
  return out.map(plain).filter(Boolean);
}

const META_KEYS = [
  ["prep", /^prep(?:aration)?(?:\s*time)?$/i],
  ["cook", /^cook(?:ing)?(?:\s*time)?$/i],
  ["total", /^total(?:\s*time)?$/i],
  ["servings", /^(?:servings?|serves|yields?|makes)$/i],
  ["source", /^(?:source|from|author|credit)$/i],
  ["tags", /^(?:tags?|categories|category)$/i],
];

function metaFromPreamble(lines, meta) {
  const rest = [];
  for (const l of lines) {
    if (typeof l === "object" || !l.trim()) { rest.push(l); continue; }
    const parts = l.replace(/^\s*>\s?/, "").split(/\s+\|\s+|\s+·\s+/);
    const found = [];
    for (const p of parts) {
      const m = plain(p).match(/^([A-Za-z ]{2,20}?)\s*[:：]\s*(.+)$/);
      const k = m && META_KEYS.find(([, re]) => re.test(m[1].trim()));
      if (k) found.push([k[0], m[2].trim()]);
    }
    if (found.length && found.length === parts.length) for (const [k, v] of found) { if (meta[k] === undefined || meta[k] === "") meta[k] = v; }
    else rest.push(l);
  }
  return rest;
}

export const normTag = (t) => String(t).toLowerCase().replace(/^#/, "").trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function toStr(v) {
  if (v === undefined || v === null) return "";
  if (Array.isArray(v)) return v.map(String).join(", ");
  return clean(String(v));
}

const pick = (d, ...keys) => { for (const k of keys) if (d[k] !== undefined && d[k] !== "") return d[k]; return undefined; };

/**
 * Parse Markdown into a normalized recipe. Never throws for bad input.
 * @returns {{ ok: boolean, recipe: object|null, errors: string[], warnings: string[] }}
 */
export function parseRecipe(markdown, opts = {}) {
  const errors = [], warnings = [];
  if (typeof markdown !== "string" || !markdown.trim()) return { ok: false, recipe: null, errors: ["markdown is required"], warnings };
  if (markdown.length > LIMITS.markdown) return { ok: false, recipe: null, errors: [`markdown exceeds ${LIMITS.markdown} characters`], warnings };

  const raw = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").normalize("NFC");
  const text = explodeInlineMeta(stripFence(raw));
  let fm = parseFrontMatter(text.trimStart());
  if (!fm.found) fm = parseFrontMatter(liftLooseFrontMatter(text.trimStart()));
  const d = fm.data;
  const tokens = tokenize(fm.body);
  const { title: h1, shared, variants } = splitDoc(tokens);

  const meta = {
    prep: toStr(pick(d, "prep", "prep_time", "preptime")),
    cook: toStr(pick(d, "cook", "cook_time", "cooktime")),
    total: toStr(pick(d, "total", "total_time", "totaltime")),
    servings: toStr(pick(d, "servings", "serves", "yield", "yields", "makes")),
    source: toStr(pick(d, "source", "from", "author", "url")),
    tags: pick(d, "tags", "tag", "categories", "category"),
  };
  const preRest = metaFromPreamble(shared.pre, meta);

  const title = clean(plain(toStr(d.title) || h1 || ""));
  if (!title) errors.push("title is required (front matter `title:` or a `# Heading`)");
  if (title.length > LIMITS.title) errors.push(`title exceeds ${LIMITS.title} characters`);

  let tags = Array.isArray(meta.tags) ? meta.tags : String(meta.tags || "").split(/[,\s]+/);
  tags = [...new Set(tags.map(normTag).filter(Boolean))];
  if (tags.length > LIMITS.tags) { warnings.push(`only the first ${LIMITS.tags} tags were kept`); tags = tags.slice(0, LIMITS.tags); }
  if (!tags.length) warnings.push("no tags found; the recipe will be listed under “Other”");

  const buildBlock = (doc, label) => {
    const ingredients = parseIngredients(doc.ing);
    const steps = parseSteps(doc.steps);
    const tip = paragraphs(doc.tip).join("\n\n");
    const prefix = label ? `${label}: ` : "";
    if (!ingredients.length) errors.push(`${prefix}no ingredients found (add an \`## Ingredients\` section with a list)`);
    if (!steps.length) errors.push(`${prefix}no steps found (add a \`## Steps\` section with a list)`);
    if (ingredients.length > LIMITS.ingredients) errors.push(`${prefix}too many ingredients (max ${LIMITS.ingredients})`);
    if (steps.length > LIMITS.steps) errors.push(`${prefix}too many steps (max ${LIMITS.steps})`);
    for (const i of ingredients) if (i.text.length > LIMITS.item) { errors.push(`${prefix}an ingredient exceeds ${LIMITS.item} characters`); break; }
    for (const s of steps) if ((s.title + s.text).length > LIMITS.item * 4) { errors.push(`${prefix}a step is too long`); break; }
    return { ingredients, steps, tip };
  };

  // Extra sections (e.g. "## Garnish") hold ingredient-like lists shared by all variants.
  const extras = [];
  const takeExtras = (doc) => {
    for (const e of doc.extras) {
      const items = parseIngredients(e.lines).map((i) => i.text);
      if (items.length) extras.push({ title: plain(e.title), items });
      else if (e.lines.some((l) => typeof l === "string" && l.trim())) warnings.push(`ignored section “${e.title}” (no list items)`);
    }
  };
  takeExtras(shared);

  let recipeVariants;
  let base;
  if (variants.length) {
    if (variants.length > LIMITS.variants) errors.push(`too many variants (max ${LIMITS.variants})`);
    if (shared.ing.length || shared.steps.length) warnings.push("top-level Ingredients/Steps ignored because variants are present");
    recipeVariants = variants.slice(0, LIMITS.variants).map((v, i) => {
      takeExtras(v.doc);
      const lm = v.label.match(/^(.*?)\s*(?:\(([^)]*)\)|\|\s*(.*))\s*$/);
      const label = plain(lm ? lm[1] : v.label), sublabel = plain(lm ? lm[2] || lm[3] || "" : "");
      const b = buildBlock(v.doc, label || `variant ${i + 1}`);
      return { label: label || `Option ${i + 1}`, sublabel, note: paragraphs(v.doc.pre).join(" "), ingredients: b.ingredients, steps: b.steps, tip: b.tip };
    });
    if (variants.length === 1) warnings.push("only one variant found; add a second or drop the Variant heading");
    base = recipeVariants[0] || { ingredients: [], steps: [], tip: "" };
  } else {
    base = buildBlock(shared, "");
  }

  const descParas = paragraphs(preRest);
  const description = toStr(d.description || d.summary) || descParas.join(" ");
  const recipe = {
    slug: opts.slug || "",
    title,
    heading: toStr(d.heading),
    description: clean(plain(description)),
    subtitle: toStr(d.subtitle),
    tags,
    servings: meta.servings,
    prepTime: meta.prep,
    cookTime: meta.cook,
    totalTime: meta.total,
    source: meta.source,
    ingredients: base.ingredients,
    steps: base.steps,
    ...(recipeVariants ? { variants: recipeVariants } : {}),
    ...(extras.length ? { extras } : {}),
    tip: recipeVariants ? paragraphs(shared.tip).join("\n\n") : base.tip,
    rawMarkdown: raw,
  };
  if (!recipe.tip) delete recipe.tip;

  // Slug: explicit option > front matter > derived from title.
  const wanted = opts.slug || toStr(d.slug) || slugify(title);
  if (title || wanted) {
    if (!isValidSlug(wanted)) errors.push(`invalid slug “${wanted}” (use lowercase letters, numbers and single hyphens, max 80)`);
    recipe.slug = wanted;
  }
  return { ok: errors.length === 0, recipe: errors.length ? null : recipe, errors, warnings };
}

/* ---------- derived views ---------- */

export function summarize(r) {
  return {
    slug: r.slug,
    title: r.title,
    tags: r.tags,
    servings: r.servings || "",
    prepTime: r.prepTime || "",
    cookTime: r.cookTime || "",
    updatedAt: r.updatedAt,
  };
}

const STOP = new Set(["and", "with", "the", "for", "cup", "cups", "tbsp", "tsp", "can", "cans", "oz", "lb", "lbs", "into", "plus", "diced", "minced", "chopped", "fresh", "about", "optional", "needed", "more", "taste"]);

export function keywordsOf(r) {
  const all = [...r.ingredients, ...(r.variants || []).flatMap((v) => v.ingredients), ...(r.extras || []).flatMap((e) => e.items.map((text) => ({ text })))];
  const set = new Set();
  for (const i of all) for (const w of (i.text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z]+/g) || [])) if (w.length > 2 && !STOP.has(w)) set.add(w);
  return [...set].sort().join(" ");
}

/** Newline-separated ingredient list for Apple Shortcuts. Group labels are dropped unless sections=true. */
export function ingredientsText(r, { batch = 1, sections = false } = {}) {
  const v = r.variants && r.variants[Math.min(Math.max(batch, 1), r.variants.length) - 1];
  const list = v ? v.ingredients : r.ingredients;
  const lines = [];
  let group = null;
  for (const i of list) {
    if (sections && i.group && i.group !== group) lines.push(`# ${i.group}`);
    group = i.group;
    lines.push(i.text);
  }
  for (const e of r.extras || []) {
    if (sections) lines.push(`# ${e.title}`);
    lines.push(...e.items);
  }
  return lines.join("\n");
}

/* ---------- bulk tag editing ---------- */

/** Rewrite (or add) the tags line in a recipe's Markdown, leaving everything else untouched. */
export function setTagsInMarkdown(md, tags) {
  const line = `tags: [${tags.join(", ")}]`;
  const text = String(md || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const m = text.match(/^(\s*)---[ \t]*\n([\s\S]*?)\n(---|\.\.\.)[ \t]*(\n|$)/);
  if (!m) return `---\n${line}\n---\n` + text;
  const lines = m[2].split("\n"), out = [];
  let done = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:tags?|categories|category)\s*:/i.test(lines[i])) {
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) i++;
      if (!done) { out.push(line); done = true; }
      continue;
    }
    out.push(lines[i]);
  }
  if (!done) out.push(line);
  return `${m[1]}---\n${out.join("\n")}\n---${m[4]}` + text.slice(m[0].length);
}

/** Returns { recipe, rawUpdated }. rawMarkdown is only changed if it re-parses to exactly the new tags. */
export function retag(recipe, tags) {
  const md = setTagsInMarkdown(recipe.rawMarkdown, tags);
  const chk = parseRecipe(md, { slug: recipe.slug });
  const rawUpdated = chk.ok && JSON.stringify(chk.recipe.tags) === JSON.stringify(tags);
  return { recipe: { ...recipe, tags, rawMarkdown: rawUpdated ? md : recipe.rawMarkdown }, rawUpdated };
}
