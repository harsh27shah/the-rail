// Test of a proposed cataloguing rule before it goes into the live app (BACKLOG.md): catalogue a garment
// only if at least half of it is visible (hidden sleeves count against it). The first run (2026-12-25) also
// tested skipping hats and other accessories; that rule is now live.
//
// Every source photo behind the owner's pieces (plus any photo given on the command line) is read with
// today's instructions and with the proposed ones, TWICE each, because the model can answer differently
// on the same photo: only a difference that shows up in both runs counts. Nothing in the wardrobe or the
// database changes. Answers are cached, so a re-run costs nothing. Spend stops at CAP_USD.
//
//   npx tsx --env-file=.env.local --conditions=react-server scripts/eval-junk-rules.ts [extra-photo.jpg ...]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import sharp, { type OverlayOptions } from "sharp";
import Anthropic from "@anthropic-ai/sdk";
import { getSupabaseAdmin } from "@/lib/supabase";
import { buildPrompt } from "@/lib/anthropic";
import { shrinkForAi } from "@/lib/ingest";

const DIR = path.resolve(import.meta.dirname, "..", "eval-data", "junk");
const PHOTOS = path.join(DIR, "photos");
fs.mkdirSync(PHOTOS, { recursive: true });
const CAP_USD = 5;

// ── the two sets of instructions ──────────────────────────────────────────────────────────────────
const HALF_VISIBLE_NOTE =
  `Before including a garment, estimate how much of it you can actually see, judging the side that faces ` +
  `the camera. Include it ONLY if at least half of the whole garment is visible in this photo. Count ` +
  `everything missing: parts hidden under another layer, behind a person, an object or furniture, covered ` +
  `by hands or a bag, or cut off by the edge of the frame. Sleeves are part of a top, shirt, knit, jacket ` +
  `or coat: if they are hidden, count them as not visible. Legs are most of a pair of trousers or jeans: ` +
  `if they are cut off above the knee, or hidden by a table or a sitting pose, less than half is usually ` +
  `visible. For footwear, at least one shoe must be mostly visible. If less than half is visible, leave ` +
  `the garment out of "garments" entirely. Never guess at what you can't see. If nothing qualifies, return ` +
  `an empty array.`;
// The accessory/hat skip rule was part of the first run of this test and is now live, so "today's rules"
// already include it; what is left to test is the half-visible rule.
const OLD = buildPrompt("single-person");
const from = OLD.indexOf("Before including a garment"), to = OLD.indexOf(`Set "occluded" to true`);
if (from < 0 || to < from) throw new Error("The live instructions have changed; update this script");
const NEW = OLD.slice(0, from) + HALF_VISIBLE_NOTE + " " + OLD.slice(to);

interface Garment { name: string; category: string; color: string }
interface Answer { garments: Garment[]; usd: number; error?: string }

const ANSWERS = path.join(DIR, "answers.json");
const answers: Record<string, Answer> = fs.existsSync(ANSWERS) ? JSON.parse(fs.readFileSync(ANSWERS, "utf8")) : {};
const spent = () => Object.values(answers).reduce((s, a) => s + a.usd, 0);
const anthropic = new Anthropic();

async function read(id: string, image: { base64: string; mimeType: string }, rule: "old" | "new", run: number) {
  const key = `${rule}|${run}|${id}`;
  if (answers[key] && !answers[key].error) return;
  let usd = answers[key]?.usd ?? 0;
  let error = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (spent() + usd > CAP_USD - 0.1) throw new Error(`stopping at the $${CAP_USD} cap`);
    const m = await anthropic.messages.create({
      model: "claude-sonnet-5",
      max_tokens: 2000,
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: image.mimeType as "image/jpeg", data: image.base64 } },
        { type: "text", text: rule === "old" ? OLD : NEW },
      ] }],
    });
    usd += (m.usage.input_tokens * 3 + m.usage.output_tokens * 15) / 1e6;
    const text = m.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
    try {
      const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      if (!Array.isArray(j.garments)) throw new Error("no garments list");
      answers[key] = { garments: j.garments.map((g: Garment) => ({ name: g.name, category: g.category, color: g.color })), usd };
      fs.writeFileSync(ANSWERS, JSON.stringify(answers));
      return;
    } catch (e) { error = String(e); }
  }
  answers[key] = { garments: [], usd, error };
  fs.writeFileSync(ANSWERS, JSON.stringify(answers));
}

/** Every distinct source photo behind the owner's pieces, downloaded once and kept locally. */
async function ownerPhotos(): Promise<string[]> {
  const listed = path.join(DIR, "photos.json");
  if (fs.existsSync(listed)) return JSON.parse(fs.readFileSync(listed, "utf8"));
  const admin = getSupabaseAdmin()!;
  const { data: users } = await admin.auth.admin.listUsers({ perPage: 200 });
  const owner = users!.users.find((u) => u.app_metadata?.role === "owner")!;
  const { data: items, error } = await admin.from("items").select("original_image_path").eq("user_id", owner.id);
  if (error) throw new Error(error.message);
  const files: string[] = [];
  // Remember which stored photo became which local file, so a dropped connection doesn't start over.
  const progressFile = path.join(DIR, "downloaded.json");
  const done: Record<string, string> = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile, "utf8")) : {};
  for (const it of items!) {
    const stored = it.original_image_path as string;
    let file = done[stored];
    for (let attempt = 1; !file; attempt++) {
      try {
        const dl = await admin.storage.from("wardrobe-images").download(stored);
        if (dl.error) throw new Error(dl.error.message);
        const buf = Buffer.from(await dl.data!.arrayBuffer());
        file = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 12) + ".jpg";
        fs.writeFileSync(path.join(PHOTOS, file), buf);
        done[stored] = file;
        fs.writeFileSync(progressFile, JSON.stringify(done));
      } catch (e) {
        if (attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (!files.includes(file)) files.push(file);
  }
  fs.writeFileSync(listed, JSON.stringify(files));
  return files;
}

// ── comparing the answers ─────────────────────────────────────────────────────────────────────────
const words = (g: Garment) => new Set(`${g.name} ${g.color}`.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2));
interface Cluster { category: string; name: string; seen: { old: number; new: number }; runs: Set<string>; words: Set<string> }
function clusters(id: string): Cluster[] {
  const out: Cluster[] = [];
  for (const rule of ["old", "new"] as const) for (const run of [1, 2]) {
    for (const g of answers[`${rule}|${run}|${id}`]?.garments ?? []) {
      const tag = `${rule}${run}`, w = words(g);
      const best = out.filter((c) => c.category === g.category && !c.runs.has(tag))
        .map((c) => ({ c, n: [...w].filter((x) => c.words.has(x)).length }))
        .sort((a, b) => b.n - a.n)[0];
      const c = best && best.n > 0 ? best.c : (out.push({ category: g.category, name: g.name, seen: { old: 0, new: 0 }, runs: new Set(), words: new Set() }), out[out.length - 1]);
      c.runs.add(tag); c.seen[rule]++; w.forEach((x) => c.words.add(x));
    }
  }
  return out;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

async function main() {
  const extra = process.argv.slice(2);
  const owned = await ownerPhotos();
  const photos = [
    ...owned.map((f) => ({ id: f, file: path.join(PHOTOS, f) })),
    ...extra.map((f) => ({ id: path.basename(f), file: path.resolve(f) })),
  ];
  console.log(`${owned.length} source photos from your wardrobe, ${extra.length} extra. Reading each 4 times.`);

  const jobs = photos.flatMap((p) => (["old", "new"] as const).flatMap((rule) => [1, 2].map((run) => ({ p, rule, run }))));
  let next = 0;
  const cache = new Map<string, Promise<{ base64: string; mimeType: string }>>();
  const imageOf = (p: { id: string; file: string }) => {
    if (!cache.has(p.id)) cache.set(p.id, (async () => {
      const upright = await sharp(p.file).rotate().jpeg({ quality: 92 }).toBuffer();
      return shrinkForAi({ base64: upright.toString("base64"), mimeType: "image/jpeg" });
    })());
    return cache.get(p.id)!;
  };
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < jobs.length) { const j = jobs[next++]; await read(j.p.id, await imageOf(j.p), j.rule, j.run); }
  }));

  const rows = photos.map((p) => ({ p, c: clusters(p.id) }));
  const all = rows.flatMap((r) => r.c);
  const dropped = all.filter((c) => c.seen.old === 2 && c.seen.new === 0);
  const added = all.filter((c) => c.seen.old === 0 && c.seen.new === 2);
  const count = (rule: "old" | "new") => [1, 2].map((run) => photos.reduce((s, p) => s + (answers[`${rule}|${run}|${p.id}`]?.garments.length ?? 0), 0));
  const failed = Object.values(answers).filter((a) => a.error).length;
  console.log(`\npieces found, today's rules: ${count("old").join(" and ")} (two runs)`);
  console.log(`pieces found, new rules:     ${count("new").join(" and ")} (two runs)`);
  console.log(`dropped by the new rules in both runs: ${dropped.length} | newly added in both runs: ${added.length} | unreadable answers: ${failed}`);
  console.log(`flickers on the SAME rules (found in one run only): today's ${all.filter((c) => c.seen.old === 1).length}, new ${all.filter((c) => c.seen.new === 1).length}`);
  console.log("\nhats and caps:");
  for (const r of rows) for (const c of r.c) if (/\b(beanie|cap|hat)\b/i.test(c.name)) console.log(`  ${r.p.id}: "${c.name}" (${c.category}) today ${c.seen.old}/2, new ${c.seen.new}/2`);
  for (const p of photos.slice(owned.length)) {
    console.log(`\n${p.id}:`);
    for (const c of clusters(p.id)) console.log(`  ${c.category.padEnd(10)} ${c.name.slice(0, 40).padEnd(40)} today ${c.seen.old}/2, new ${c.seen.new}/2`);
  }

  // ── picture sheets of what changes, for the owner to mark right or wrong ──
  const changed = rows.map((r) => ({ p: r.p, lines: [
    ...r.c.filter((c) => c.seen.old === 2 && c.seen.new === 0).map((c) => ({ drop: true, c })),
    ...r.c.filter((c) => c.seen.old === 0 && c.seen.new === 2).map((c) => ({ drop: false, c })),
  ] })).filter((r) => r.lines.length);
  let n = 0;
  const review: { n: number; photo: string; action: string; name: string; category: string }[] = [];
  const W = 1200, ROW = 430, PER = 6;
  for (let s = 0; s * PER < changed.length; s++) {
    const slice = changed.slice(s * PER, (s + 1) * PER);
    const layers: OverlayOptions[] = [];
    const H = 90 + Math.ceil(slice.length / 2) * ROW;
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="90" font-family="Helvetica"><text x="16" y="40" font-size="28" font-weight="bold">What the new rules would change (sheet ${s + 1})</text><text x="16" y="70" font-size="20" fill="#555">For each number: is the new rule right? Reply like 1Y 2N 3?</text></svg>`), left: 0, top: 0 });
    for (let i = 0; i < slice.length; i++) {
      const x = (i % 2) * (W / 2), y = 90 + Math.floor(i / 2) * ROW;
      const thumb = await sharp(slice[i].p.file).rotate().resize(300, 410, { fit: "contain", background: "#e6e4dd" }).jpeg().toBuffer();
      layers.push({ input: thumb, left: x + 12, top: y });
      const text = slice[i].lines.map((l, k) => {
        n++;
        review.push({ n, photo: slice[i].p.id, action: l.drop ? "drop" : "add", name: l.c.name, category: l.c.category });
        const parts = l.c.name.match(/.{1,22}(\s|$)/g) ?? [l.c.name];
        const top = 30 + k * 92;
        return `<text x="0" y="${top}" font-size="24" font-weight="bold" fill="${l.drop ? "#b3261e" : "#1a6b2f"}">${n}. ${l.drop ? "DROP" : "ADD"}</text>` +
          parts.slice(0, 2).map((t, q) => `<text x="0" y="${top + 28 + q * 24}" font-size="20">${esc(t.trim())}</text>`).join("");
      }).join("");
      layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="270" height="410" font-family="Helvetica">${text}</svg>`), left: x + 322, top: y });
    }
    const out = path.join(DIR, `review-${s + 1}.jpg`);
    await sharp({ create: { width: W, height: H, channels: 3, background: "#f7f6f2" } }).composite(layers).jpeg({ quality: 85 }).toFile(out);
    console.log("sheet:", out);
  }
  fs.writeFileSync(path.join(DIR, "review.json"), JSON.stringify(review, null, 1));
  console.log(`\n${review.length} changes to check. Spent $${spent().toFixed(2)} of the $${CAP_USD} cap.`);
}
main().catch((e) => { console.error(String(e)); console.log(`spent so far $${spent().toFixed(2)}`); process.exit(1); });
