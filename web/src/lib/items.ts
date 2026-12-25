import "server-only";
import { isCleaning } from "./cleaning";
import type { PieceTags } from "./duplicates";
import { getSupabaseAdmin } from "./supabase";
import { MOCK_ITEMS } from "./mock-data";
import type { Category, Item, Pattern, Season } from "./types";

const BUCKET = "wardrobe-images";

type Row = {
  id: string;
  name: string;
  category: string;
  color: string;
  palette: string[];
  pattern: string;
  material: string;
  formality: number;
  seasons: string[];
  notes: string;
  image_path: string | null;
  original_image_path: string | null;
  previous_state: PreviousState | null;
  needs_review: boolean | null;
  review_note: string | null;
  duplicate_of: string | null;
  duplicate_note: string | null;
  duplicate_confidence: number | null;
  source: string | null;
  added: string;
  /** Waiting under "To check": not on the rail until the person adds it. Absent until the column exists. */
  pending?: boolean;
};

/** Snapshot of an item's full catalogued state taken right before a correction, so the
 * correction can be undone in one step. Stored in `items.previous_state` (jsonb). */
export interface PreviousState {
  name: string;
  category: string;
  color: string;
  palette: string[];
  pattern: string;
  material: string;
  formality: number;
  seasons: string[];
  notes: string;
  needs_review: boolean;
  review_note: string | null;
  image_path: string | null;
}

function rowToItem(row: Row): Item {
  const admin = getSupabaseAdmin();
  const imageUrl =
    row.image_path && admin
      ? admin.storage.from(BUCKET).getPublicUrl(row.image_path).data.publicUrl
      : null;
  const originalImageUrl =
    row.original_image_path && admin
      ? admin.storage.from(BUCKET).getPublicUrl(row.original_image_path).data.publicUrl
      : null;
  return {
    id: row.id,
    name: row.name,
    category: row.category as Category,
    color: row.color,
    palette: row.palette ?? [],
    pattern: row.pattern as Pattern,
    material: row.material,
    formality: row.formality,
    seasons: (row.seasons ?? []) as Season[],
    notes: row.notes,
    imageUrl,
    originalImageUrl,
    canUndo: row.previous_state != null,
    needsReview: row.needs_review ?? false,
    reviewNote: row.review_note,
    duplicateOfId: row.duplicate_of,
    duplicateNote: row.duplicate_note,
    duplicateConfidence: row.duplicate_confidence,
    source: row.source,
    added: new Date(row.added).getTime(),
    cleaning: isCleaning({
      imagePath: row.image_path,
      originalImagePath: row.original_image_path,
      addedMs: new Date(row.added).getTime(),
    }),
  };
}

/** True once Supabase is wired up (env vars set) — used to show a setup notice instead
 * of silently running on mock data forever. */
export function isDatabaseConnected(): boolean {
  return getSupabaseAdmin() !== null;
}

export async function getItems(userId: string): Promise<Item[]> {
  const admin = getSupabaseAdmin();
  if (!admin) return MOCK_ITEMS;

  const { data, error } = await admin.from("items").select("*").eq("user_id", userId).order("added", { ascending: false });
  if (error) throw new Error(error.message);
  // Filtered here rather than in the query, so this still works before the `pending` column exists.
  return (data as Row[]).filter((r) => !r.pending).map(rowToItem);
}

// ── "To check": pieces the app was unsure about, held back until the person decides ─────────────────

/**
 * True once the `items.pending` column exists (supabase/schema.sql, run by hand). Until then nothing is
 * held back and unsure pieces go straight on the rail, as before, so uploads never break.
 */
export async function canHoldPieces(): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;
  const { error } = await admin.from("items").select("pending").limit(1);
  return !error;
}

export async function getPendingItems(userId: string): Promise<Item[]> {
  const admin = getSupabaseAdmin();
  if (!admin) return [];
  const { data, error } = await admin.from("items").select("*").eq("user_id", userId).order("added", { ascending: false });
  if (error) throw new Error(error.message);
  return (data as Row[]).filter((r) => r.pending === true).map(rowToItem);
}

export interface ReleasedPiece {
  name: string;
  category: Category;
  color: string;
  palette: string[];
  pattern: Pattern;
  material: string;
  formality: number;
  originalImagePath: string | null;
}

/**
 * The person said yes to a held piece: it goes on the rail. `added` is reset to now, so the rail treats it
 * as new (the "Cleaning up" placeholder, lib/cleaning.ts) while its clean photo is made. Returns null if
 * the piece isn't theirs or isn't waiting (for example, already added from another tab).
 */
export async function releasePendingItem(userId: string, id: string): Promise<ReleasedPiece | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;
  const { data, error } = await admin
    .from("items")
    .update({ pending: false, needs_review: false, review_note: null, added: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", userId)
    .eq("pending", true)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const r = data as Row;
  return {
    name: r.name,
    category: r.category as Category,
    color: r.color,
    palette: r.palette ?? [],
    pattern: r.pattern as Pattern,
    material: r.material,
    formality: r.formality,
    originalImagePath: r.original_image_path,
  };
}

/** The person said no: the held piece is removed, and so are its photo files if nothing else uses them. */
export async function discardPendingItem(userId: string, id: string): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) return;
  const { data, error } = await admin
    .from("items")
    .delete()
    .eq("id", id)
    .eq("user_id", userId)
    .eq("pending", true)
    .select("image_path, original_image_path")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return;

  for (const path of new Set([data.image_path, data.original_image_path].filter(Boolean) as string[])) {
    const { count, error: countError } = await admin
      .from("items")
      .select("id", { count: "exact", head: true })
      .or(`image_path.eq.${path},original_image_path.eq.${path}`);
    if (countError || (count ?? 1) > 0) continue; // unsure or still used: keep the file
    const { error: removeError } = await admin.storage.from(BUCKET).remove([path]);
    if (removeError) console.error("[check] couldn't remove a discarded photo:", removeError.message);
  }
}

export async function getItem(userId: string, id: string): Promise<Item | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return MOCK_ITEMS.find((it) => it.id === id) ?? null;

  const { data, error } = await admin.from("items").select("*").eq("id", id).eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  // A piece still waiting under "To check" isn't on the rail yet, so it has no page of its own.
  return data && !(data as Row).pending ? rowToItem(data as Row) : null;
}

/**
 * Which of these pieces are still having their clean photo made (the same test the rail uses, see
 * lib/cleaning.ts). Only the caller's own pieces are looked at; an id that isn't theirs, or no longer
 * exists, is simply not in the answer. The Add page asks this every few seconds to move each photo's row
 * from "Cleaning up" to "Done".
 */
export async function getCleaningIds(userId: string, ids: string[]): Promise<string[]> {
  const admin = getSupabaseAdmin();
  if (!admin || ids.length === 0) return [];

  const { data, error } = await admin
    .from("items")
    .select("id, image_path, original_image_path, added")
    .eq("user_id", userId)
    .in("id", ids);
  if (error) throw new Error(error.message);
  return (data as Pick<Row, "id" | "image_path" | "original_image_path" | "added">[])
    .filter((r) => isCleaning({ imagePath: r.image_path, originalImagePath: r.original_image_path, addedMs: new Date(r.added).getTime() }))
    .map((r) => r.id);
}

export interface ItemInput {
  name: string;
  category: Category;
  color: string;
  palette: string[];
  pattern: Pattern;
  material: string;
  formality: number;
  seasons: Season[];
  notes: string;
  source?: string | null;
  /** Set at ingestion when the tagger had to infer hidden/occluded details. */
  needsReview?: boolean;
  reviewNote?: string | null;
  /** Hold it under "To check" instead of putting it on the rail. Only set once `canHoldPieces()` is true. */
  pending?: boolean;
}

/** Uploads a photo to storage and inserts a new item row. Returns the new item's id. */
export async function createItem(userId: string, input: ItemInput, photo?: File | null): Promise<string> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  let imagePath: string | null = null;
  if (photo && photo.size > 0) {
    const ext = photo.type === "image/png" ? "png" : "jpg";
    imagePath = `${crypto.randomUUID()}.${ext}`;
    const { error: uploadError } = await admin.storage
      .from(BUCKET)
      .upload(imagePath, photo, { contentType: photo.type });
    if (uploadError) throw new Error(uploadError.message);
  }

  const { data, error } = await admin
    .from("items")
    .insert({
      user_id: userId,
      name: input.name,
      category: input.category,
      color: input.color,
      palette: input.palette,
      pattern: input.pattern,
      material: input.material,
      formality: input.formality,
      seasons: input.seasons,
      notes: input.notes,
      image_path: imagePath,
      // Set once, here, and never touched again — the ground truth later corrections
      // and re-extractions get checked against, even after image_path is replaced.
      original_image_path: imagePath,
      needs_review: input.needsReview ?? false,
      review_note: input.reviewNote ?? null,
      source: input.source ?? null,
      ...(input.pending ? { pending: true } : {}),
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id as string;
}

/**
 * `clearReview` (default true) wipes the "check this" flag — a manual edit counts as the
 * owner having reviewed the item. The post-correction re-tag path passes `false` and sets
 * the flag itself from the fresh tagging result instead.
 */
export async function updateItem(
  userId: string,
  id: string,
  input: ItemInput,
  { clearReview = true }: { clearReview?: boolean } = {}
): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  const patch: Record<string, unknown> = {
    name: input.name,
    category: input.category,
    color: input.color,
    palette: input.palette,
    pattern: input.pattern,
    material: input.material,
    formality: input.formality,
    seasons: input.seasons,
    notes: input.notes,
    source: input.source ?? null,
  };
  if (clearReview) {
    patch.needs_review = false;
    patch.review_note = null;
  } else if (input.needsReview !== undefined) {
    patch.needs_review = input.needsReview;
    patch.review_note = input.reviewNote ?? null;
  }

  const { error } = await admin.from("items").update(patch).eq("id", id).eq("user_id", userId);
  if (error) throw new Error(error.message);
}

/**
 * Uploads a new image for an already-existing item and points it at that image, leaving
 * the original photo's file untouched in storage (just no longer referenced). Used for the
 * background garment-extraction step after upload, and for the one-off backfill script —
 * see PROJECT.md §5.
 */
export async function replaceItemImage(
  userId: string,
  id: string,
  base64Data: string,
  mimeType: string
): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const imagePath = `${crypto.randomUUID()}.${ext}`;
  const buffer = Buffer.from(base64Data, "base64");
  const { error: uploadError } = await admin.storage
    .from(BUCKET)
    .upload(imagePath, buffer, { contentType: mimeType });
  if (uploadError) throw new Error(uploadError.message);

  const { error } = await admin.from("items").update({ image_path: imagePath }).eq("id", id).eq("user_id", userId);
  if (error) throw new Error(error.message);
}

/**
 * Records the item's current catalogued state into `previous_state` so the correction about
 * to happen can be undone in one step. Call this immediately before a correction mutates
 * anything. Overwrites any prior snapshot — undo is one level deep, on purpose ("simple
 * undo", per PROJECT.md §5).
 */
export async function snapshotForUndo(userId: string, id: string): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  const { data, error } = await admin
    .from("items")
    .select(
      "name, category, color, palette, pattern, material, formality, seasons, notes, needs_review, review_note, image_path"
    )
    .eq("id", id).eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return;

  const snapshot: PreviousState = {
    name: data.name,
    category: data.category,
    color: data.color,
    palette: data.palette ?? [],
    pattern: data.pattern,
    material: data.material,
    formality: data.formality,
    seasons: data.seasons ?? [],
    notes: data.notes,
    needs_review: data.needs_review ?? false,
    review_note: data.review_note ?? null,
    image_path: data.image_path,
  };
  const { error: updateError } = await admin
    .from("items")
    .update({ previous_state: snapshot })
    .eq("id", id).eq("user_id", userId);
  if (updateError) throw new Error(updateError.message);
}

/** Restores the snapshot taken before the last correction (fields + which image is shown)
 * and clears it. Returns false if there was nothing to undo. */
export async function revertLastCorrection(userId: string, id: string): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  const { data, error } = await admin
    .from("items")
    .select("previous_state")
    .eq("id", id).eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const prev = data?.previous_state as PreviousState | null | undefined;
  if (!prev) return false;

  const { error: updateError } = await admin
    .from("items")
    .update({
      name: prev.name,
      category: prev.category,
      color: prev.color,
      palette: prev.palette,
      pattern: prev.pattern,
      material: prev.material,
      formality: prev.formality,
      seasons: prev.seasons,
      notes: prev.notes,
      needs_review: prev.needs_review,
      review_note: prev.review_note,
      image_path: prev.image_path,
      previous_state: null,
    })
    .eq("id", id).eq("user_id", userId);
  if (updateError) throw new Error(updateError.message);
  return true;
}

/** Points the item's shown image back at the untouched original upload. Always safe — the
 * original is immutable — so this doesn't write an undo snapshot. Returns false if there's
 * no distinct original to go back to. */
export async function resetToOriginalImage(userId: string, id: string): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  const { data, error } = await admin
    .from("items")
    .select("image_path, original_image_path")
    .eq("id", id).eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.original_image_path || data.original_image_path === data.image_path) return false;

  const { error: updateError } = await admin
    .from("items")
    .update({ image_path: data.original_image_path })
    .eq("id", id).eq("user_id", userId);
  if (updateError) throw new Error(updateError.message);
  return true;
}

export interface ItemImagePaths {
  currentPath: string | null;
  originalPath: string | null;
}

/** Fetches the two storage paths a correction needs: what's currently shown, and the true
 * source photo it should be checked against. */
export async function getItemImagePaths(userId: string, id: string): Promise<ItemImagePaths | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  const { data, error } = await admin
    .from("items")
    .select("image_path, original_image_path")
    .eq("id", id).eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return { currentPath: data.image_path, originalPath: data.original_image_path };
}

export interface DownloadedImage {
  base64: string;
  mimeType: string;
}

/** Downloads a stored image's bytes, for feeding back into Gemini (extraction/correction
 * both need to read an image out of storage, not just write one). */
export async function downloadImage(path: string): Promise<DownloadedImage> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  const { data, error } = await admin.storage.from(BUCKET).download(path);
  if (error) throw new Error(error.message);
  const buffer = Buffer.from(await data.arrayBuffer());
  return { base64: buffer.toString("base64"), mimeType: data.type || "image/jpeg" };
}

// --- Duplicate detection (PROJECT.md §5) ---------------------------------------------

export interface DuplicateCandidate extends PieceTags {
  id: string;
  imagePath: string;
  originalImagePath: string;
}

/**
 * Every same-category piece a newly-added item could be a twin of: all of them, not a pre-filtered few. Which
 * few are actually looked at is decided afterwards by ranking (`shortlist` in lib/duplicates.ts). This used
 * to keep only pieces sharing a colour or name word and then the first 5 in database order, which dropped
 * real twins before any comparison (PROJECT.md §5 item 38). Pieces already flagged as a duplicate of
 * something are left out: their twin is in the pool already, so comparing against both is wasted money.
 *
 * Returns both of a candidate's photos — `compareGarmentPhotos` (lib/anthropic.ts) uses
 * both together, on both sides of the comparison. See that function's comment for the full
 * story: comparing only `image_path` (which can be stale mid-extraction) or only
 * `original_image_path` (which, for a photo showing several garments, is a full copy of that
 * whole scene shared by every garment detected in it — comparing two such "originals" can
 * end up comparing the wrong garment entirely) were each tried and found wanting on their
 * own. A candidate whose own extraction hasn't finished yet (`image_path` still equals
 * `original_image_path`) is skipped for now rather than compared with a stand-in — the
 * periodic backfill script catches it later once it's ready.
 */
export async function findDuplicateCandidates(
  userId: string,
  category: Category,
  excludeId: string
): Promise<DuplicateCandidate[]> {
  const admin = getSupabaseAdmin();
  if (!admin) return [];

  const { data, error } = await admin
    .from("items")
    .select("*")
    .eq("user_id", userId)
    .eq("category", category)
    .neq("id", excludeId)
    .is("duplicate_of", null)
    .not("image_path", "is", null);
  if (error) throw new Error(error.message);

  return (data as Row[])
    .filter((row) => !row.pending && row.image_path && row.original_image_path && row.image_path !== row.original_image_path)
    .map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      palette: row.palette ?? [],
      pattern: row.pattern,
      material: row.material,
      formality: row.formality,
      imagePath: row.image_path as string,
      originalImagePath: row.original_image_path as string,
    }));
}

/** Every id in `ids` must belong to `userId`. Used where a write names *two* rows (a
 * duplicate pair): scoping only the row being updated would still let one user point their
 * item at another user's. */
async function assertOwnsAll(
  admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>,
  userId: string,
  ids: string[]
): Promise<void> {
  const unique = [...new Set(ids)];
  const { data, error } = await admin.from("items").select("id").eq("user_id", userId).in("id", unique);
  if (error) throw new Error(error.message);
  if ((data?.length ?? 0) !== unique.length) throw new Error("That piece isn't on your rail");
}

/** Flags `newItemId` as a suspected duplicate of `originalItemId` — set on the newer item,
 * pointing at the earlier one. */
export async function flagDuplicate(
  userId: string,
  newItemId: string,
  originalItemId: string,
  note: string,
  confidence: number
): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");
  await assertOwnsAll(admin, userId, [newItemId, originalItemId]);

  const { error } = await admin
    .from("items")
    .update({ duplicate_of: originalItemId, duplicate_note: note, duplicate_confidence: confidence })
    .eq("id", newItemId).eq("user_id", userId);
  if (error) throw new Error(error.message);
}

export interface DuplicatePair {
  flagged: Item;
  original: Item;
}

/** Every pending suspected-duplicate pair, most recently flagged first — what the
 * "Review duplicates" pill opens onto. */
export async function getDuplicateQueue(userId: string): Promise<DuplicatePair[]> {
  const admin = getSupabaseAdmin();
  if (!admin) return [];

  const { data: flaggedRows, error } = await admin
    .from("items")
    .select("*")
    .eq("user_id", userId)
    .not("duplicate_of", "is", null)
    .order("added", { ascending: false });
  if (error) throw new Error(error.message);
  if (!flaggedRows || flaggedRows.length === 0) return [];

  const originalIds = [
    ...new Set((flaggedRows as Row[]).map((r) => r.duplicate_of).filter((v): v is string => !!v)),
  ];
  const { data: originalRows, error: origError } = await admin
    .from("items")
    .select("*")
    .in("id", originalIds)
    .eq("user_id", userId);
  if (origError) throw new Error(origError.message);

  const originalsById = new Map((originalRows as Row[]).map((r) => [r.id, rowToItem(r)]));

  const pairs: DuplicatePair[] = [];
  for (const row of flaggedRows as Row[]) {
    const original = row.duplicate_of ? originalsById.get(row.duplicate_of) : undefined;
    if (!original) continue; // stale reference (shouldn't happen given the FK) — skip rather than crash
    pairs.push({ flagged: rowToItem(row), original });
  }
  return pairs;
}

/**
 * Resolves one suspected-duplicate pair. "dismiss" clears the flag on both without deleting
 * anything (not actually a duplicate). "remove-flagged"/"remove-original" delete the chosen
 * item — deleting the original auto-clears the flagged item's `duplicate_of` (the column's
 * `on delete set null`), leaving `duplicate_note`/`duplicate_confidence` stale but harmless
 * since the UI only reads them when `duplicate_of` is set.
 */
export async function resolveDuplicate(
  userId: string,
  flaggedId: string,
  action: "dismiss" | "remove-flagged" | "remove-original"
): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");

  if (action === "remove-flagged") {
    await deleteItems(userId, [flaggedId]);
    return;
  }

  if (action === "remove-original") {
    const { data, error } = await admin
      .from("items")
      .select("duplicate_of")
      .eq("id", flaggedId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data?.duplicate_of) return;
    await deleteItems(userId, [data.duplicate_of]);
    return;
  }

  const { error } = await admin
    .from("items")
    .update({ duplicate_of: null, duplicate_note: null, duplicate_confidence: null })
    .eq("id", flaggedId)
      .eq("user_id", userId);
  if (error) throw new Error(error.message);
}

/**
 * Owner-initiated duplicate flag — the counterpart to the automatic AI check above.
 * Detection will never be foolproof (occluded photos give it too little to compare, and
 * two independent AI-generated shots of the same real garment can render differently
 * enough to miss each other, see PROJECT.md §5) — the owner can always link two items
 * directly from the item detail page instead of waiting on a match that might never come.
 * Reuses the exact same `duplicate_of`/`duplicate_note`/`duplicate_confidence` columns and
 * the same /duplicates review queue as the automatic path — once made, a manual flag is
 * indistinguishable from an automatic one except for its note text, and goes through the
 * same keep-both/remove-either review rather than deleting anything immediately.
 */
export async function markManualDuplicate(userId: string, itemId: string, duplicateOfId: string): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");
  if (itemId === duplicateOfId) throw new Error("An item can't be a duplicate of itself");
  await assertOwnsAll(admin, userId, [itemId, duplicateOfId]);

  const { error } = await admin
    .from("items")
    .update({
      duplicate_of: duplicateOfId,
      duplicate_note: "Marked as a duplicate by you.",
      duplicate_confidence: 1,
    })
    .eq("id", itemId).eq("user_id", userId);
  if (error) throw new Error(error.message);
}

/** Bulk delete — P0 in the PRD, so bad ingestions can be cleared quickly. */
export async function deleteItems(userId: string, ids: string[]): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("Database not connected yet — see .env.local.example");
  if (ids.length === 0) return;

  const { error } = await admin.from("items").delete().in("id", ids).eq("user_id", userId);
  if (error) throw new Error(error.message);
}
