import { CATEGORY_COVERAGE, STARTER_PLAN, STARTER_TOTAL } from "./coverage";
import { eligibleItems } from "./outfits";
import type { Category, Item } from "./types";

/**
 * Where a new person is up to, for the progress panel on the rail (components/OnboardingPanel.tsx;
 * PROJECT.md §5, first-run onboarding step 2). Pure logic, tested in scripts/test-onboarding.ts.
 *
 * Three moments, decided with the owner (2026-11-27):
 *  - building: some pieces, not yet enough for outfits. Shows the split and what unlocks outfits.
 *  - ready: enough for outfits (5 tops and 5 bottoms, i.e. 10 pieces: NOT the full 12), but they
 *    haven't opened a piece's outfits yet. Points at one piece. Outerwear stays a quiet extra, so
 *    nobody is held back from outfits they could already see.
 *  - nothing (null): an empty rail (the welcome handles that) or they have already seen outfits.
 *
 * Counting follows the outfit feature, not the raw total: duplicates and photo-less pieces don't
 * count (`eligibleItems`), and each category counts only up to its target, so 12 tops and no
 * bottoms reads as 5 of 12, never 12 of 12.
 */

export interface CategoryProgress {
  category: Category;
  have: number;
  target: number;
}
export interface SuggestedPiece {
  id: string;
  name: string;
  imageUrl: string;
}
export type OnboardingProgress =
  | { kind: "building"; total: number; target: number; rows: CategoryProgress[]; message: string }
  | { kind: "ready"; total: number; target: number; rows: CategoryProgress[]; piece: SuggestedPiece; roundOut: string | null };

const plural = (n: number, word: string) => `${n} more ${word}${n === 1 ? "" : "s"}`;

/** "3 more bottoms unlock outfits." / "1 more top and 2 more bottoms unlock outfits." */
export function unlockMessage(missingTops: number, missingBottoms: number): string {
  const parts = [missingTops > 0 ? plural(missingTops, "top") : null, missingBottoms > 0 ? plural(missingBottoms, "bottom") : null].filter(Boolean);
  const single = parts.length === 1 && (missingTops === 1 || missingBottoms === 1);
  return `${parts.join(" and ")} ${single ? "unlocks" : "unlock"} outfits.`;
}

export function onboardingProgress(items: Item[], seenOutfits: boolean): OnboardingProgress | null {
  if (items.length === 0 || seenOutfits) return null;

  const eligible = eligibleItems(items);
  const rows: CategoryProgress[] = STARTER_PLAN.map((p) => ({
    category: p.category,
    have: eligible.filter((i) => i.category === p.category).length,
    target: p.min,
  }));
  const total = rows.reduce((n, r) => n + Math.min(r.have, r.target), 0);
  const row = (c: Category) => rows.find((r) => r.category === c)!;

  const missingTops = Math.max(0, (CATEGORY_COVERAGE.Tops?.min ?? 5) - row("Tops").have);
  const missingBottoms = Math.max(0, (CATEGORY_COVERAGE.Bottoms?.min ?? 5) - row("Bottoms").have);

  if (missingTops > 0 || missingBottoms > 0) {
    return { kind: "building", total, target: STARTER_TOTAL, rows, message: unlockMessage(missingTops, missingBottoms) };
  }

  // Ready. Point at the newest top: the piece they have most recently been looking at. Prefer one whose
  // clean photo is ready, so the card never shows a raw original; only if every top is still being
  // cleaned does it fall back to the newest one.
  const tops = eligible.filter((i) => i.category === "Tops").sort((a, b) => b.added - a.added);
  const newestTop = tops.find((i) => !i.cleaning) ?? tops[0];
  const outerwear = row("Outerwear");
  const missingOuterwear = Math.max(0, outerwear.target - outerwear.have);
  return {
    kind: "ready",
    total,
    target: STARTER_TOTAL,
    rows,
    piece: { id: newestTop.id, name: newestTop.name, imageUrl: newestTop.imageUrl! },
    roundOut: missingOuterwear > 0 ? `${missingOuterwear} more outerwear would round out your set.` : null,
  };
}

// ── Step 3: what happens right after an upload ─────────────────────────────────────────────────

export type Destination = { kind: "stay" } | { kind: "go"; href: string };

/**
 * Where to send someone once their photos have been read (components/AddPhotosForm.tsx).
 *
 * While a person is still getting set up (`onboarding`: they haven't seen outfits yet) they always
 * land on the rail, even after a single photo that made one piece, because that is where the
 * progress card lives (a lone piece's own page has no hint of what to do next). The rail then shows a
 * one-line "Hung N pieces" note (`?hung=N`, see HungNote). Everyone else keeps the original rule: one
 * new piece opens its page, anything else goes to the rail. If any photo failed or was skipped they
 * stay on the Add page so they can see which, as before.
 */
export function afterUploadDestination(o: { onboarding: boolean; ids: string[]; failures: number; skipped: number; held?: number }): Destination {
  if (o.failures > 0 || o.skipped > 0) return { kind: "stay" };
  if (o.onboarding && o.ids.length > 0) return { kind: "go", href: `/?hung=${o.ids.length}` };
  // With something waiting under "To check", go to the rail, where that list is, even after a single piece.
  if (o.ids.length === 1 && !o.held) return { kind: "go", href: `/item/${o.ids[0]}` };
  return { kind: "go", href: "/" };
}

/** Reads the `hung` address parameter. Anything that isn't a plain number from 1 to 200 counts as none (0). */
export function parseHung(value: string | string[] | undefined): number {
  const s = Array.isArray(value) ? value[0] : value;
  if (!s || !/^\d{1,3}$/.test(s)) return 0;
  const n = Number(s);
  return n >= 1 && n <= 200 ? n : 0;
}

export function hungMessage(n: number): string {
  return `Hung ${n} piece${n === 1 ? "" : "s"} on your rail.`;
}

// ── Step 4: each person's progress on the owner's Invite page ──────────────────────────────────

/** "12 pieces · saw outfits", "7 pieces · hasn't seen outfits yet", "0 pieces · signed in, added nothing". */
export function friendProgressLine(p: { pieces: number; seenOutfits: boolean; signedIn: boolean }): string {
  const count = `${p.pieces} piece${p.pieces === 1 ? "" : "s"}`;
  if (p.pieces === 0) return p.signedIn ? `${count} · signed in, added nothing` : "No pieces yet";
  return `${count} · ${p.seenOutfits ? "saw outfits" : "hasn't seen outfits yet"}`;
}
