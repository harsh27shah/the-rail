"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { addHeldAction, discardHeldAction } from "@/app/check/actions";
import type { Item } from "@/lib/types";

/** One card per held piece: the person's own photo, what the app thinks it saw, and Add or Discard. */
export function CheckList({ items }: { items: Item[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<Record<string, "add" | "discard">>({});
  const [done, setDone] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  async function decide(id: string, what: "add" | "discard") {
    setBusy((b) => ({ ...b, [id]: what }));
    setError(null);
    try {
      const result = await (what === "add" ? addHeldAction(id) : discardHeldAction(id));
      if (result.ok) setDone((d) => new Set(d).add(id));
      else setError(result.error);
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy((b) => {
        const { [id]: _gone, ...rest } = b;
        void _gone;
        return rest;
      });
      router.refresh();
    }
  }

  return (
    <>
      {error && <div className="status err">{error}</div>}
      <ul className="check-list">
        {items
          .filter((item) => !done.has(item.id))
          .map((item) => (
            <li key={item.id} className="check-card">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="check-photo" src={item.originalImageUrl ?? item.imageUrl ?? ""} alt="Your photo" loading="lazy" />
              <div className="check-main">
                <div className="check-name">{item.name}</div>
                <div className="check-meta">{item.category}</div>
                {item.reviewNote && <p className="check-why">Partly hidden: {item.reviewNote}</p>}
                <div className="check-actions">
                  <button type="button" className="btn small" disabled={!!busy[item.id]} onClick={() => void decide(item.id, "add")}>
                    {busy[item.id] === "add" ? "Adding…" : "Add to rail"}
                  </button>
                  <button type="button" className="btn ghost small" disabled={!!busy[item.id]} onClick={() => void decide(item.id, "discard")}>
                    {busy[item.id] === "discard" ? "Discarding…" : "Discard"}
                  </button>
                </div>
              </div>
            </li>
          ))}
      </ul>
    </>
  );
}
