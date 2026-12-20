import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { BottomSheet } from "./BottomSheet";
import { shouldUseBottomSheet } from "./AdaptivePopover";

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

type ContextMenuEventLike = {
  clientX: number;
  clientY: number;
  pointerType?: string;
  preventDefault: () => void;
  stopPropagation: () => void;
};

interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
  sheet: boolean;
}

interface ContextMenuValue {
  openMenu: (event: ContextMenuEventLike, items: ContextMenuItem[], options?: { sheet?: boolean }) => void;
  closeMenu: () => void;
}

const noopContext: ContextMenuValue = {
  openMenu: () => {},
  closeMenu: () => {},
};

const ContextMenuContext = createContext<ContextMenuValue>(noopContext);

export function useContextMenu(): ContextMenuValue {
  return useContext(ContextMenuContext);
}

const clampInside = (value: number, size: number, viewport: number, margin: number) => {
  const max = viewport - size - margin;
  if (max < margin) return margin;
  return Math.max(margin, Math.min(value, max));
};

const isEditableTarget = (target: EventTarget | null): boolean => {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return Boolean(target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'));
};

/** Universal monochrome right-click menu (Wave 9A): portal-rendered,
 *  viewport-clamped, keyboard navigable and dismissible without owning the
 *  caller's row semantics. */
export function ContextMenuProvider({ children }: { children: React.ReactNode }) {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [activeIndex, setActiveIndex] = useState(-1);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const closeMenu = useCallback(() => setMenu(null), []);
  const openMenu = useCallback((event: ContextMenuEventLike, items: ContextMenuItem[], options?: { sheet?: boolean }) => {
    event.preventDefault();
    event.stopPropagation();
    const sheet = options?.sheet ?? shouldUseBottomSheet(event.pointerType);
    const next = { x: event.clientX, y: event.clientY, items, sheet };
    setPos({ x: next.x, y: next.y });
    setMenu(next);
  }, []);

  useEffect(() => {
    const onNativeContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      closeMenu();
      const selectedText = window.getSelection()?.toString().trim() || "";
      if (isEditableTarget(event.target) || selectedText.length > 0) return;
      event.preventDefault();
    };
    window.addEventListener("contextmenu", onNativeContextMenu);
    return () => window.removeEventListener("contextmenu", onNativeContextMenu);
  }, [closeMenu]);

  const selectable = useMemo(
    () => (menu?.items || [])
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !item.separator && !item.disabled),
    [menu]
  );

  useEffect(() => {
    itemRefs.current = [];
    setActiveIndex(selectable[0]?.index ?? -1);
  }, [menu, selectable]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const el = menuRef.current;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const width = rect.width || el.offsetWidth || 184;
    const height = rect.height || el.offsetHeight || Math.max(36, menu.items.length * 32 + 10);
    let x = menu.x;
    let y = menu.y;
    if (x + width + margin > window.innerWidth) {
      const flipped = x - width;
      x = flipped >= margin ? flipped : window.innerWidth - width - margin;
    }
    if (y + height + margin > window.innerHeight) {
      const flipped = y - height;
      y = flipped >= margin ? flipped : window.innerHeight - height - margin;
    }
    const next = {
      x: clampInside(x, width, window.innerWidth, margin),
      y: clampInside(y, height, window.innerHeight, margin),
    };
    setPos((cur) => (Math.abs(cur.x - next.x) < 0.5 && Math.abs(cur.y - next.y) < 0.5 ? cur : next));
  }, [menu]);

  useEffect(() => {
    if (!menu || activeIndex < 0) return;
    itemRefs.current[activeIndex]?.focus({ preventScroll: true });
  }, [activeIndex, menu]);

  useEffect(() => {
    if (!menu) return;

    const move = (delta: number) => {
      if (!selectable.length) return;
      setActiveIndex((cur) => {
        const positions = selectable.map(({ index }) => index);
        const at = Math.max(0, positions.indexOf(cur));
        return positions[(at + delta + positions.length) % positions.length];
      });
    };

    const activate = (index: number) => {
      const item = menu.items[index];
      if (!item || item.separator || item.disabled) return;
      closeMenu();
      item.onSelect?.();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        move(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        move(-1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (activeIndex >= 0) activate(activeIndex);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      closeMenu();
    };
    const onDismiss = () => closeMenu();

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    if (!menu.sheet) window.addEventListener("scroll", onDismiss, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("scroll", onDismiss, true);
    };
  }, [menu, activeIndex, selectable, closeMenu]);

  const value = useMemo(() => ({ openMenu, closeMenu }), [openMenu, closeMenu]);
  const hasAnyIcon = useMemo(
    () => Boolean(menu?.items.some((item) => !item.separator && Boolean(item.icon))),
    [menu]
  );

  const renderItems = (sheetRows: boolean) => (menu?.items || []).map((item, index) => {
    if (item.separator) {
      return <div key={item.id} role="separator" className="my-1 mx-1 h-px bg-subtle" />;
    }
    const active = index === activeIndex;
    const itemTone = item.disabled
      ? `${item.danger ? "text-danger" : "text-ink-primary"} opacity-45 cursor-not-allowed hover:bg-transparent`
      : item.danger
        ? "text-danger hover:bg-danger/10 focus-visible:bg-danger/10"
        : `${active ? "bg-hover " : ""}text-ink-primary hover:bg-hover focus-visible:bg-hover`;
    return (
      <button
        key={item.id}
        ref={(el) => { itemRefs.current[index] = el; }}
        type="button"
        role="menuitem"
        aria-disabled={item.disabled || undefined}
        data-menu-item={item.id}
        disabled={item.disabled}
        onMouseEnter={() => !item.disabled && setActiveIndex(index)}
        onClick={() => {
          if (item.disabled) return;
          closeMenu();
          item.onSelect?.();
        }}
        className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-[11px] leading-4 outline-none transition-colors ${sheetRows ? "min-h-11 " : ""}${itemTone}`}
      >
        {hasAnyIcon ? (
          <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center ${item.danger ? "text-danger" : "text-ink-muted"}`}>
            {item.icon ?? null}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {item.shortcut ? <kbd className="shrink-0 text-[9px] text-ink-dim">{item.shortcut}</kbd> : null}
      </button>
    );
  });

  return (
    <ContextMenuContext.Provider value={value}>
      {children}
      {menu && typeof document !== "undefined" ? (
        menu.sheet ? (
          <BottomSheet open onOpenChange={(next) => { if (!next) closeMenu(); }} title="Context menu">
            <div
              ref={menuRef}
              role="menu"
              aria-label="Context menu"
              data-testid="context-menu" data-menu-sheet="true"
              onContextMenu={(e) => e.preventDefault()}
              className="py-1"
            >
              {renderItems(true)}
            </div>
          </BottomSheet>
        ) : createPortal(
          <div className="pointer-events-none fixed inset-0 z-[90]" data-testid="context-menu-layer">
            <div
              ref={menuRef}
              role="menu"
              aria-label="Context menu"
              data-testid="context-menu"
              onContextMenu={(e) => e.preventDefault()}
              className="pointer-events-auto absolute min-w-[184px] rounded-lg border border-subtle bg-panel p-1 shadow-lg klanker-menu-enter"
              style={{ left: pos.x, top: pos.y }}
            >
              {renderItems(false)}
            </div>
          </div>,
          document.body
        )
      ) : null}
    </ContextMenuContext.Provider>
  );
}
