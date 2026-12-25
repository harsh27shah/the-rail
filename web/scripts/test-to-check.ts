// "To check" against the real database and storage: a held piece stays off the rail, only its owner can add
// or discard it, adding moves it over, and discarding removes its photo file. No AI calls.
// Needs the `pending` column (supabase/schema.sql). Creates two throwaway accounts and cleans them up.
//   npx tsx --env-file=.env.local --conditions=react-server scripts/test-to-check.ts

import {
  canHoldPieces, createItem, deleteItems, discardPendingItem, findDuplicateCandidates, getItem, getItems, getPendingItems,
  releasePendingItem, type ItemInput,
} from "@/lib/items";
import { memberProgress } from "@/lib/invites";
import { getSupabaseAdmin } from "@/lib/supabase";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : detail ? `  — ${detail}` : ""}`);
}

const admin = getSupabaseAdmin()!;
const made: string[] = [];
async function user(tag: string) {
  const { data, error } = await admin.auth.admin.createUser({ email: `check-test-${tag}-${crypto.randomUUID().slice(0, 6)}@example.com`, email_confirm: true });
  if (error || !data.user) throw new Error(error?.message);
  made.push(data.user.id);
  return data.user.id;
}
const input = (name: string, pending: boolean): ItemInput => ({
  name, category: "Tops", color: "white", palette: ["#ffffff"], pattern: "solid", material: "cotton",
  formality: 2, seasons: [], notes: "", needsReview: pending, reviewNote: pending ? "sleeves hidden" : null, pending,
});
const photo = () => new File([Buffer.from("not really a photo")], "p.jpg", { type: "image/jpeg" });
async function fileExists(path: string) {
  const { data } = await admin.storage.from("wardrobe-images").download(path);
  return !!data;
}
async function pathOf(id: string) {
  const { data } = await admin.from("items").select("original_image_path").eq("id", id).single();
  return data!.original_image_path as string;
}

async function main() {
  if (!(await canHoldPieces())) {
    console.log("The `pending` column isn't there yet. Run the new line in supabase/schema.sql first.");
    process.exit(2);
  }
  const a = await user("a"), b = await user("b");
  try {
    const normal = await createItem(a, input("On the rail", false), photo());
    const held = await createItem(a, input("Held tee", true), photo());
    const held2 = await createItem(a, input("Held knit", true), photo());

    const rail = await getItems(a);
    check("the rail shows only the normal piece", rail.length === 1 && rail[0].id === normal);
    check("To check lists both held pieces", (await getPendingItems(a)).map((i) => i.id).sort().join() === [held, held2].sort().join());
    check("a held piece has no page of its own", (await getItem(a, held)) === null);
    check("held pieces are not duplicate candidates", (await findDuplicateCandidates(a, "Tops", normal)).every((c) => c.id !== held && c.id !== held2));
    check("the Invite page's count leaves held pieces out", (await memberProgress([a])).get(a)!.pieces === 1);

    check("another account sees nothing to check", (await getPendingItems(b)).length === 0);
    check("another account can't add it", (await releasePendingItem(b, held)) === null);
    await discardPendingItem(b, held2);
    check("another account can't discard it", (await getPendingItems(a)).length === 2);
    await discardPendingItem(a, normal);
    check("Discard can't remove a piece that is already on the rail", (await getItem(a, normal)) !== null);

    const released = await releasePendingItem(a, held);
    check("adding returns what is needed to finish it", !!released && released.name === "Held tee" && !!released.originalImagePath);
    const after = await getItem(a, held);
    check("an added piece is on the rail, unflagged, and counts as new", !!after && !after.needsReview && Date.now() - after.added < 60_000);
    check("adding it twice does nothing the second time", (await releasePendingItem(a, held)) === null);

    const path = await pathOf(held2);
    check("the held photo is stored", await fileExists(path));
    await discardPendingItem(a, held2);
    check("discarding removes the piece", (await getPendingItems(a)).length === 0);
    check("…and its photo file", !(await fileExists(path)));
  } finally {
    for (const id of made) {
      const all = await admin.from("items").select("id, original_image_path").eq("user_id", id);
      const paths = (all.data ?? []).map((r) => r.original_image_path).filter(Boolean) as string[];
      await deleteItems(id, (all.data ?? []).map((r) => r.id as string));
      if (paths.length) await admin.storage.from("wardrobe-images").remove(paths);
      await admin.auth.admin.deleteUser(id);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
