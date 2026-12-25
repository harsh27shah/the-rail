// "Never guess a hidden garment", scored against the owner's own answers for six hard photos (2026-12-25).
// Compares today's live instructions with two stricter wordings, twice each. Nothing in the wardrobe changes.
// Photos and cached answers live in eval-data/junk/hard/ (not in git).
//
//   npx tsx --env-file=.env.local --conditions=react-server scripts/eval-hard-photos.ts

import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import Anthropic from "@anthropic-ai/sdk";
import { buildPrompt } from "@/lib/anthropic";
import { shrinkForAi } from "@/lib/ingest";

const DIR = path.resolve(import.meta.dirname, "..", "eval-data", "junk", "hard");
const CAP_USD = 1.8;
const RUNS = 2;

const HALF =
  `Before including a garment, estimate how much of it you can actually see, judging the side that faces the ` +
  `camera. Include it ONLY if at least half of the whole garment is visible in this photo. Count everything ` +
  `missing: parts hidden under another layer, behind a person, an object or furniture, covered by hands or a ` +
  `bag, or cut off by the edge of the frame. Sleeves are part of a top, shirt, knit, jacket or coat: if they ` +
  `are hidden, count them as not visible. Legs are most of a pair of trousers or jeans: if they are cut off ` +
  `above the knee, or hidden by a table or a sitting pose, less than half is usually visible. For footwear, at ` +
  `least one shoe must be mostly visible. If less than half is visible, leave the garment out of "garments" ` +
  `entirely. Never guess at what you can't see. If nothing qualifies, return an empty array.`;

const NEVER_GUESS =
  `Catalogue only garments you can properly SEE. Never guess. Apply these tests to each garment before ` +
  `including it, and leave it out of "garments" entirely if it fails any of them. (1) A layer worn underneath ` +
  `another: if all that shows is a strip or panel between the edges of an open jacket, a neckline or collar, a ` +
  `cuff or a hem, leave it out, even if you can tell its colour or fabric. This applies to T-shirts, tops and ` +
  `knitwear under a jacket, overshirt, fleece or sweater. A layer underneath counts only when most of its ` +
  `front is uncovered, for instance when the outer layer is just hanging off one shoulder. (2) A garment that ` +
  `is tied around the neck or waist, carried, or bunched up, so that its shape can't be seen: leave it out. ` +
  `(3) A garment that is mostly cut off by the frame, or hidden behind a table, furniture or a person, so that ` +
  `less than half of it is in view: leave it out. The garments someone is wearing on the outside and in full ` +
  `view should all still be included.`;

const LIVE = buildPrompt("single-person");
const from = LIVE.indexOf("Before including a garment"), to = LIVE.indexOf(`Set "occluded" to true`);
if (from < 0 || to < from) throw new Error("The live instructions have changed; update this script");
const swap = (note: string) => LIVE.slice(0, from) + note + " " + LIVE.slice(to);
// Fourth version: don't ask the model to leave things out; ask it to say what it can see, and drop in code.
const REPORT_NOTE =
  `For every garment in "garments", also report honestly what you can actually see of it, with two extra ` +
  `fields. "coveredByAnotherLayer": "none" if nothing worn on top of it hides it; "partly" if some of it is ` +
  `hidden but most of its front is in view; "mostly" if only a strip, panel, neckline, cuff or hem of it ` +
  `shows (for example a T-shirt seen between the edges of an open jacket, or at the collar of a fleece). ` +
  `"tiedOrCarried": true if it is not being worn normally (tied round the neck or waist, carried, bunched up).`;
// The prompt ends with the exact shape to reply in, so the new fields have to be in that shape too, or the
// model leaves them out.
const [head, shape] = LIVE.split("shaped exactly like:\n");
if (!shape || !shape.includes(`"name"`)) throw new Error("Couldn't find the reply shape; update this script");
const REPORT =
  head.replace("Return ONLY a JSON object", `${REPORT_NOTE}\n\nReturn ONLY a JSON object`) +
  "shaped exactly like:\n" +
  shape.replace(`"name"`, `"coveredByAnotherLayer":"none|partly|mostly","tiedOrCarried":false,"name"`);
// "flags" is the live instructions again, kept separately so today's "! Check" flag (occluded) gets recorded.
const RULES: Record<string, string> = { live: LIVE, half: swap(HALF), "never-guess": swap(NEVER_GUESS), described: REPORT, flags: LIVE };

interface G { name: string; category: string; coveredByAnotherLayer?: string; tiedOrCarried?: boolean; occluded?: boolean }
/** What the app would keep: for "described", everything except mostly-covered and tied-or-carried pieces. */
const kept = (rule: string, garments: G[]) =>
  rule === "described" ? garments.filter((g) => g.coveredByAnotherLayer !== "mostly" && g.tiedOrCarried !== true) : garments;
interface Check { label: string; wanted: boolean; match: (g: G) => boolean }
const cat = (c: string) => (g: G) => g.category === c;
const named = (re: RegExp) => (g: G) => re.test(g.name);
// The owner's answers. Anything not listed (the brown knit in photo 1, the draped jacket in photo 6) is not scored.
const EXPECTED: Record<string, Check[]> = {
  "1-restaurant": [{ label: "cream jacket", wanted: true, match: cat("Outerwear") }],
  "2-street-cart": [
    { label: "white tee", wanted: true, match: named(/t-?shirt|tee/i) },
    { label: "black trousers", wanted: true, match: cat("Bottoms") },
    { label: "sneakers", wanted: true, match: cat("Footwear") },
    { label: "tied sweater", wanted: false, match: named(/sweater|jumper|sweatshirt|knit|cardigan|navy/i) },
  ],
  "3-conservatory": [
    { label: "fleece", wanted: true, match: named(/fleece|pullover|quarter|sweatshirt|sweater|half/i) },
    { label: "tee underneath", wanted: false, match: named(/t-?shirt|\btee\b/i) },
  ],
  "4-mirror-black-jacket": [
    { label: "black jacket", wanted: true, match: cat("Outerwear") },
    { label: "sage trousers", wanted: true, match: cat("Bottoms") },
    { label: "top underneath", wanted: false, match: cat("Tops") },
  ],
  "5-mirror-suede": [
    { label: "suede jacket", wanted: true, match: cat("Outerwear") },
    { label: "jeans", wanted: true, match: cat("Bottoms") },
    { label: "sneakers", wanted: true, match: cat("Footwear") },
    { label: "black tee", wanted: false, match: cat("Tops") },
  ],
  "6-bridge-jersey": [
    { label: "jersey", wanted: true, match: named(/jersey|football|germany|soccer/i) },
    { label: "trousers", wanted: true, match: cat("Bottoms") },
    { label: "shoes", wanted: true, match: cat("Footwear") },
  ],
};

const ANSWERS = path.join(DIR, "answers.json");
const answers: Record<string, { garments: G[]; usd: number }> = fs.existsSync(ANSWERS) ? JSON.parse(fs.readFileSync(ANSWERS, "utf8")) : {};
const spent = () => Object.values(answers).reduce((s, a) => s + a.usd, 0);
const anthropic = new Anthropic();

async function read(rule: string, run: number, photo: string, image: { base64: string; mimeType: string }) {
  const key = `${rule}|${run}|${photo}`;
  if (answers[key]) return;
  if (spent() > CAP_USD - 0.1) throw new Error(`stopping at the $${CAP_USD} cap`);
  const m = await anthropic.messages.create({
    model: "claude-sonnet-5",
    max_tokens: 2000,
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: image.mimeType as "image/jpeg", data: image.base64 } },
      { type: "text", text: RULES[rule] },
    ] }],
  });
  const text = m.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
  const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  answers[key] = { garments: (j.garments ?? []).map((g: G) => ({ name: g.name, category: g.category, coveredByAnotherLayer: g.coveredByAnotherLayer, tiedOrCarried: g.tiedOrCarried, occluded: g.occluded })), usd: (m.usage.input_tokens * 3 + m.usage.output_tokens * 15) / 1e6 };
  fs.writeFileSync(ANSWERS, JSON.stringify(answers, null, 1));
}

async function main() {
  const photos = Object.keys(EXPECTED);
  const images = new Map<string, { base64: string; mimeType: string }>();
  for (const p of photos) {
    const b = await sharp(path.join(DIR, `${p}.jpg`)).rotate().jpeg({ quality: 92 }).toBuffer();
    images.set(p, await shrinkForAi({ base64: b.toString("base64"), mimeType: "image/jpeg" }));
  }
  const jobs = Object.keys(RULES).flatMap((rule) => photos.flatMap((p) => Array.from({ length: RUNS }, (_, i) => ({ rule, p, run: i + 1 }))));
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < jobs.length) { const j = jobs[next++]; await read(j.rule, j.run, j.p, images.get(j.p)!); }
  }));

  for (const rule of Object.keys(RULES)) {
    let right = 0, total = 0, badGuess = 0, lost = 0;
    const misses: string[] = [];
    for (const p of photos) for (const check of EXPECTED[p]) for (let run = 1; run <= RUNS; run++) {
      const found = kept(rule, answers[`${rule}|${run}|${p}`].garments).some(check.match);
      total++;
      if (found === check.wanted) right++;
      else { if (check.wanted) lost++; else badGuess++; misses.push(`${p} run ${run}: ${check.wanted ? "MISSED" : "GUESSED"} ${check.label}`); }
    }
    console.log(`\n${rule}: ${right}/${total} right | guessed a hidden piece ${badGuess}x | lost a wanted piece ${lost}x`);
    misses.forEach((m) => console.log("   " + m));
  }
  console.log("\nWhat each rule returned (run 1 | run 2):");
  for (const p of photos) {
    console.log(`\n${p}`);
    for (const rule of Object.keys(RULES)) console.log(`  ${rule.padEnd(12)} ${[1, 2].map((r) => answers[`${rule}|${r}|${p}`].garments.map((g) => g.name).join(", ")).join("  |  ")}`);
  }
  console.log("\nWhat the model said it could see (described version, run 1):");
  for (const p of photos) console.log(`  ${p}: ${answers[`described|1|${p}`].garments.map((g) => `${g.name} [${g.coveredByAnotherLayer}${g.tiedOrCarried ? ", tied" : ""}]`).join("; ")}`);
  console.log("\nToday's ! Check flag, per piece (run 1 | run 2; * = flagged):");
  for (const p of photos) console.log(`  ${p}: ${[1, 2].map((r) => answers[`flags|${r}|${p}`].garments.map((g) => `${g.occluded ? "*" : ""}${g.name}`).join(", ")).join("  |  ")}`);
  console.log(`\nSpent $${spent().toFixed(2)}.`);
}
main().catch((e) => { console.error(String(e)); console.log(`spent so far $${spent().toFixed(2)}`); process.exit(1); });
