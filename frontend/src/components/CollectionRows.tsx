import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef, type ReactNode } from "react";

export function Rows({ count, children }: { count: number; children: (index: number) => ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({ count, getScrollElement: () => list.current, estimateSize: () => 56, overscan: 5 });
  return (
    <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
      <ul className="relative" style={{ height: rows.getTotalSize() }}>
        {rows.getVirtualItems().map(({ index, start, size }) => (
          <li key={index} style={{ top: start, height: size }}
            className="absolute flex w-full items-center gap-2 rounded-xl px-2 hover:bg-white/[0.06]">
            {children(index)}
          </li>
        ))}
      </ul>
    </div>
  );
}
