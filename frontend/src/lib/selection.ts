export interface ClickMods {
  shift: boolean;
  /** Cmd on macOS, Ctrl elsewhere; also used for checkbox clicks. */
  toggle: boolean;
}

export interface SelectionResult {
  selection: Set<number>;
  anchor: number;
}

/**
 * Finder-style row selection.
 * - plain click: select only this row
 * - toggle click: add or remove this row
 * - shift click: select the range from the anchor to this row (added to the
 *   current selection when `toggle` is also held)
 */
export function applyClick(
  ids: readonly number[],
  selection: ReadonlySet<number>,
  anchor: number | null,
  index: number,
  mods: ClickMods,
): SelectionResult {
  const id = ids[index];
  if (id === undefined) return { selection: new Set(selection), anchor: anchor ?? 0 };

  if (mods.shift && anchor !== null && anchor < ids.length) {
    const [lo, hi] = anchor < index ? [anchor, index] : [index, anchor];
    const next = mods.toggle ? new Set(selection) : new Set<number>();
    for (let i = lo; i <= hi; i++) next.add(ids[i]!);
    return { selection: next, anchor };
  }
  if (mods.toggle) {
    const next = new Set(selection);
    if (!next.delete(id)) next.add(id);
    return { selection: next, anchor: index };
  }
  return { selection: new Set([id]), anchor: index };
}
