"use client";

import { Children, isValidElement, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, Search } from "lucide-react";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n-provider";
import { filterOptions, visibleRange, type Option } from "@/lib/options";

const ROW = 40;
const VIEW = ROW * 7;
const SEARCH_FROM = 8;

function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => (isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : String(child)))
    .join("");
}

function readOptions(children: ReactNode): Option[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement<{ value?: string | number; disabled?: boolean; children?: ReactNode }>(child)) return [];
    if (child.type !== "option") return readOptions(child.props.children);
    const label = textOf(child.props.children);
    return [{ value: String(child.props.value ?? label), label, disabled: !!child.props.disabled }];
  });
}

interface SelectProps {
  value?: string | number;
  onChange?: (event: { target: { value: string } }) => void;
  children?: ReactNode;
  className?: string;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
}

/** Takes <option> children like a native select. Long lists get a search box and only draw the rows in view. */
export function Select({ value = "", onChange, children, className, id, disabled, "aria-label": ariaLabel }: SelectProps) {
  const { t } = useI18n();
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);

  const options = useMemo(() => readOptions(children), [children]);
  const shown = useMemo(() => filterOptions(options, query), [options, query]);
  const selected = options.find((option) => option.value === String(value));
  const searchable = options.length >= SEARCH_FROM;
  const [first, last] = visibleRange(scrollTop, ROW, VIEW, shown.length);

  function show(initialQuery = "") {
    if (disabled) return;
    setQuery(initialQuery);
    setActive(initialQuery ? 0 : Math.max(0, options.findIndex((option) => option.value === String(value))));
    setScrollTop(0);
    setOpen(true);
  }

  function close(refocus = true) {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }

  function choose(option?: Option) {
    if (!option || option.disabled) return;
    close();
    if (option.value !== String(value)) onChange?.({ target: { value: option.value } });
  }

  function step(from: number, by: number) {
    let next = from;
    do next += by;
    while (shown[next]?.disabled);
    if (shown[next]) setActive(next);
  }

  // The popover sits in the top layer, so a dialog's scroll area cannot clip it.
  useLayoutEffect(() => {
    if (!open) return;
    const popup = popupRef.current!;
    const place = () => {
      const rect = triggerRef.current!.getBoundingClientRect();
      const height = popup.offsetHeight;
      const below = window.innerHeight - rect.bottom - 8;
      const top = below < height && rect.top > below ? rect.top - height - 4 : rect.bottom + 4;
      const width = Math.min(Math.max(rect.width, 200), window.innerWidth - 16);
      popup.style.width = `${width}px`;
      popup.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
      popup.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
    };
    popup.showPopover();
    place();
    searchRef.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!popup.contains(target) && !triggerRef.current?.contains(target)) setOpen(false);
    };
    const scrolled = (event: Event) => {
      if (!popup.contains(event.target as Node)) place();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    const top = active * ROW;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW - list.clientHeight;
  }, [open, active, query]);

  function onKeyDown(event: KeyboardEvent) {
    const { key } = event;
    if (event.nativeEvent.isComposing) return;
    const printable = key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(key)) {
        event.preventDefault();
        show();
      } else if (printable && searchable) {
        event.preventDefault();
        show(key);
      }
      return;
    }
    // Focus returns to the trigger first, so Tab carries on from there.
    if (key === "Tab") return close();
    if (printable && (searchable || key !== " ")) {
      if (searchable) return;
      const now = Date.now();
      typed.current = { text: now - typed.current.at < 700 ? typed.current.text + key : key, at: now };
      const match = shown.findIndex((option) => !option.disabled && option.label.toLowerCase().startsWith(typed.current.text.toLowerCase()));
      if (match >= 0) setActive(match);
      return;
    }
    if (searchable && (key === "Home" || key === "End")) return;
    const actions: Record<string, () => void> = {
      Escape: () => close(),
      Enter: () => choose(shown[active]),
      " ": () => choose(shown[active]),
      ArrowDown: () => step(active, 1),
      ArrowUp: () => step(active, -1),
      PageDown: () => setActive(Math.max(0, Math.min(shown.length - 1, active + 7))),
      PageUp: () => setActive(Math.max(0, active - 7)),
      Home: () => step(-1, 1),
      End: () => step(shown.length, -1),
    };
    if (!actions[key]) return;
    event.preventDefault();
    actions[key]();
  }

  const combobox = {
    role: "combobox",
    "aria-expanded": open,
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": open && active >= first && active < last ? `${listId}-${active}` : undefined,
    onKeyDown,
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        {...combobox}
        onClick={() => (open ? close() : show())}
        className={cn("field select-field truncate pr-9 text-left disabled:cursor-not-allowed disabled:opacity-60", !selected && "text-muted", className)}
      >
        {selected?.label || t("select.choose")}
      </button>
      {open && (
        <div
          ref={popupRef}
          popover="manual"
          className="fixed inset-auto m-0 overflow-hidden rounded-xl border border-line-strong bg-surface p-0 text-ink shadow-xl"
        >
          {searchable && (
            <div className="relative border-b border-line">
              <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
              <input
                ref={searchRef}
                type="text"
                {...combobox}
                aria-autocomplete="list"
                aria-label={t("select.search")}
                placeholder={t("select.search")}
                autoComplete="off"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActive(0);
                }}
                className="h-11 w-full bg-transparent pl-9 pr-3 text-base outline-none! placeholder:text-muted sm:text-sm"
              />
            </div>
          )}
          <div
            ref={listRef}
            role="listbox"
            id={listId}
            aria-label={ariaLabel || t("select.options")}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            onPointerDown={(event) => event.pointerType === "mouse" && event.preventDefault()}
            className="overflow-y-auto overscroll-contain"
            style={{ maxHeight: VIEW }}
          >
            <div role="presentation" className="relative" style={{ height: shown.length * ROW }}>
              {shown.slice(first, last).map((option, offset) => {
                const index = first + offset;
                const isSelected = option.value === String(value);
                return (
                  <div
                    key={option.value}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={option.disabled || undefined}
                    aria-setsize={shown.length}
                    aria-posinset={index + 1}
                    onPointerMove={() => index !== active && setActive(index)}
                    onClick={() => choose(option)}
                    className={cn(
                      "absolute inset-x-1 flex cursor-default items-center gap-2 rounded-lg px-2.5 text-sm",
                      index === active && "bg-[#eeeae0]",
                      isSelected && "font-medium",
                      option.disabled && "opacity-50",
                    )}
                    style={{ top: index * ROW, height: ROW }}
                  >
                    <span className="min-w-0 flex-1 truncate" title={option.label}>{option.label}</span>
                    {isSelected && <Check aria-hidden className="size-4 shrink-0 text-accent" />}
                  </div>
                );
              })}
            </div>
          </div>
          <p role="status" className={shown.length ? "sr-only" : "px-3 py-4 text-sm text-muted"}>
            {shown.length ? (query ? t("select.results", { count: shown.length }) : "") : t("select.empty")}
          </p>
        </div>
      )}
    </>
  );
}
