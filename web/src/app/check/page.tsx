import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPendingItems } from "@/lib/items";
import { CheckList } from "@/components/CheckList";

export const dynamic = "force-dynamic";
// Adding a piece makes its clean photo in the background after the answer is sent, so give it room.
export const maxDuration = 60;

/** "To check": pieces the app was unsure about, waiting for a yes or no. None of them is on the rail yet. */
export default async function CheckPage() {
  const user = await requireUser();
  const items = await getPendingItems(user.id);

  return (
    <div className="form-page" style={{ maxWidth: 720 }}>
      <Link href="/" className="detail-back">
        ← Back to the rail
      </Link>
      <h1>To check</h1>
      <p className="hint">
        {items.length === 0
          ? "Nothing to check. Pieces that are partly hidden in a photo wait here."
          : `${items.length} piece${items.length === 1 ? " was" : "s were"} partly hidden, so ${items.length === 1 ? "it isn't" : "they aren't"} on your rail yet. Add the ones you own; the clean photo is made after you add it.`}
      </p>
      <CheckList items={items} />
    </div>
  );
}
