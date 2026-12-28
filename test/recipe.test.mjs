import test from "node:test";
import assert from "node:assert/strict";
import { parseRecipe, slugify, ingredientsText } from "../src/recipe.js";

const MD = `---
title: "Lemon Pasta"
tags: [main, one-pot]
servings: 4
prep: 10 min
cook: 15 min
source: Gemini
---
A bright weeknight pasta.

## Ingredients
- 8 oz **spaghetti**
- 1 lemon, zested

### Sauce
- 2 tbsp butter
- Salt & pepper

## Steps
1. **Boil.** Cook the pasta in salted water.
2. Toss with the butter and zest.
   Serve hot.

## Notes
Keeps 2 days.
`;

test("parses front matter, groups, steps, notes", () => {
  const { ok, recipe: r, errors } = parseRecipe(MD);
  assert.deepEqual(errors, []);
  assert.ok(ok);
  assert.equal(r.slug, "lemon-pasta");
  assert.deepEqual(r.tags, ["main", "one-pot"]);
  assert.equal(r.servings, "4");
  assert.equal(r.prepTime, "10 min");
  assert.equal(r.description, "A bright weeknight pasta.");
  assert.deepEqual(r.ingredients.map((i) => [i.text, i.group]), [["8 oz spaghetti", null], ["1 lemon, zested", null], ["2 tbsp butter", "Sauce"], ["Salt & pepper", "Sauce"]]);
  assert.deepEqual(r.steps.map((s) => [s.title, s.text]), [["Boil", "Cook the pasta in salted water."], ["", "Toss with the butter and zest. Serve hot."]]);
  assert.equal(r.tip, "Keeps 2 days.");
  assert.equal(r.rawMarkdown, MD);
});

test("ingredients text strips group labels by default, flags with sections", () => {
  const r = parseRecipe(MD).recipe;
  assert.equal(ingredientsText(r), "8 oz spaghetti\n1 lemon, zested\n2 tbsp butter\nSalt & pepper");
  assert.equal(ingredientsText(r, { sections: true }), "8 oz spaghetti\n1 lemon, zested\n# Sauce\n2 tbsp butter\nSalt & pepper");
});

test("no front matter: H1, meta lines, bold group labels, fenced wrapper", () => {
  const md = "```markdown\n# Quick Eggs\n\n**Prep:** 2 min | **Servings:** 2\nTags: breakfast, eggs\n\n## Ingredients\n**For the eggs:**\n* 4 eggs\n* salt\n\n## Directions\n1. Cook.\n```";
  const { ok, recipe: r, errors } = parseRecipe(md);
  assert.ok(ok, errors.join());
  assert.equal(r.title, "Quick Eggs");
  assert.equal(r.prepTime, "2 min");
  assert.equal(r.servings, "2");
  assert.deepEqual(r.tags, ["breakfast", "eggs"]);
  assert.equal(r.ingredients[0].group, "For the eggs");
  assert.equal(r.steps[0].text, "Cook.");
});

test("variants and shared extras", () => {
  const md = "# Chili\n\n## Batch: Small (1 lb)\nUse a pot.\n### Ingredients\n- beef\n### Steps\n1. Cook\n## Batch: Large (2 lb)\n### Ingredients\n- more beef\n### Steps\n1. Cook longer\n## Garnish\n- cheese\n## Tip\nFreezes well.";
  const { ok, recipe: r, errors } = parseRecipe(md);
  assert.ok(ok, errors.join());
  assert.equal(r.variants.length, 2);
  assert.equal(r.variants[0].sublabel, "1 lb");
  assert.equal(r.variants[0].note, "Use a pot.");
  assert.equal(r.ingredients[0].text, "beef");
  assert.deepEqual(r.extras, [{ title: "Garnish", items: ["cheese"] }]);
  assert.equal(r.tip, "Freezes well.");
  assert.equal(ingredientsText(r, { batch: 2 }), "more beef\ncheese");
});

test("validation errors", () => {
  assert.equal(parseRecipe("").ok, false);
  const r = parseRecipe("# Only a title");
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 2);
  assert.equal(parseRecipe("## Ingredients\n- a\n## Steps\n1. b").errors[0].startsWith("title is required"), true);
  assert.equal(parseRecipe("# T\n## Ingredients\n- a\n## Steps\n1. b", { slug: "Bad Slug" }).ok, false);
});

test("html in markdown is stripped to text", () => {
  const r = parseRecipe("# T\n## Ingredients\n- <script>alert(1)</script>1 cup <b>flour</b>\n## Steps\n1. Mix <img src=x onerror=1>").recipe;
  assert.equal(r.ingredients[0].text, "alert(1)1 cup flour");
  assert.equal(r.steps[0].text, "Mix");
});

test("slugify", () => {
  assert.equal(slugify("Creamy Italian Sausage & Gnocchi Soup"), "creamy-italian-sausage-and-gnocchi-soup");
  assert.equal(slugify("Crème Brûlée!"), "creme-brulee");
  assert.equal(slugify("5-Ingredient Savory Chuck Roast"), "5-ingredient-savory-chuck-roast");
});

test("tolerates Gemini output without --- fences / with headings", () => {
  const body = "\n## Ingredients\n- 1 egg\n## Steps\n1. **Cook** — Fry it.";
  const variants = [
    "## title: Fried Egg\n## tags: [main, breakfast]\n## servings: 1" + body,
    "title: Fried Egg\ntags: main, breakfast\nservings: 1\n---" + body,
    "**title:** Fried Egg\n**tags:** [main, breakfast]\n**servings:** 1\n" + body,
    "---\n## title: Fried Egg\ntags: [main, breakfast]\nservings: 1\n---" + body,
    "## title:\nFried Egg\ntags: [main, breakfast]\nservings: 1" + body,
  ];
  for (const md of variants) {
    const { ok, recipe: r, errors } = parseRecipe(md);
    assert.ok(ok, errors.join() + " <- " + JSON.stringify(md.slice(0, 50)));
    assert.equal(r.title, "Fried Egg");
    assert.deepEqual(r.tags, ["main", "breakfast"]);
    assert.equal(r.servings, "1");
    assert.equal(r.ingredients.length, 1);
  }
});

test("recovers when line breaks were lost in the header", () => {
  const body = "\n\n## Ingredients\n- 12 dates\n- bacon\n\n## Steps\n1. **Wrap** — Wrap and bake.";
  for (const head of [
    "# Bacon-Wrapped Dates with Goat Cheese tags: [appetizer, pork] servings: 24 pieces prep: 15 min cook: 20–25 min",
    "## title: Bacon-Wrapped Dates with Goat Cheese tags: [appetizer, pork] servings: 24 pieces prep: 15 min cook: 20–25 min",
    "Bacon-Wrapped Dates with Goat Cheese\ntags: [appetizer, pork] servings: 24 pieces prep: 15 min cook: 20–25 min",
  ]) {
    const { ok, recipe: r, errors } = parseRecipe(head + body);
    assert.ok(ok, errors.join() + " <- " + head.slice(0, 40));
    assert.equal(r.title, "Bacon-Wrapped Dates with Goat Cheese");
    assert.deepEqual(r.tags, ["appetizer", "pork"]);
    assert.equal(r.servings, "24 pieces");
    assert.equal(r.prepTime, "15 min");
    assert.equal(r.cookTime, "20–25 min");
    assert.equal(r.slug, "bacon-wrapped-dates-with-goat-cheese");
  }
});
