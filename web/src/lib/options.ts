export interface Option {
  value: string;
  label: string;
  disabled: boolean;
}

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// Every typed word must appear somewhere, so "gomez ali" finds "Alicia Gómez".
export function filterOptions(options: Option[], query: string): Option[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (!words.length) return options;
  return options.filter((option) => {
    const label = plain(option.label);
    return words.every((word) => label.includes(word));
  });
}

// Rows to draw for a scroll position: what is visible plus a few either side.
export function visibleRange(scrollTop: number, rowHeight: number, viewHeight: number, count: number): [number, number] {
  const first = Math.max(0, Math.min(count, Math.floor(scrollTop / rowHeight)) - 4);
  return [first, Math.min(count, Math.ceil((scrollTop + viewHeight) / rowHeight) + 4)];
}
