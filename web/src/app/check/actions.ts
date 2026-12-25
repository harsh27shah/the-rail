"use server";

import { addHeldPieceFor } from "@/lib/add-photo";
import { requireUser } from "@/lib/auth";
import { discardPendingItem } from "@/lib/items";

type Result = { ok: true } | { ok: false; error: string };

/** "Add to rail" on the To check page: the piece goes on the rail and its clean photo is made. */
export async function addHeldAction(id: string): Promise<Result> {
  const user = await requireUser();
  try {
    const added = await addHeldPieceFor(user.id, id);
    return added ? { ok: true } : { ok: false, error: "That piece isn't waiting any more." };
  } catch (e) {
    console.error("[check] couldn't add a piece:", e);
    return { ok: false, error: "Couldn't add that just now. Try again in a moment." };
  }
}

/** "Discard" on the To check page: removes the piece and its photo. */
export async function discardHeldAction(id: string): Promise<Result> {
  const user = await requireUser();
  try {
    await discardPendingItem(user.id, id);
    return { ok: true };
  } catch (e) {
    console.error("[check] couldn't discard a piece:", e);
    return { ok: false, error: "Couldn't discard that just now. Try again in a moment." };
  }
}
