import React from "react";

/** Library + epub/pdf reader surface over workspace blobs (klanker#307).
 *  Reading progress (`trigger:book.progress`) and search-inside hook.
 *  Lazy-loaded only. */

export interface BookEntry {
  book_id: string;
  title: string;
  author?: string;
  format: "epub" | "pdf" | "other";
  blob_digest: string;
  progress: number; // 0..1
  total_units?: number; // pages or spine items
}

export interface BookProgressEvent {
  trigger: "book.progress";
  book_id: string;
  progress: number;
  unit: number;
}

export function makeProgressEvent(book: BookEntry, unit: number, totalUnits: number): BookProgressEvent {
  return {
    trigger: "book.progress",
    book_id: book.book_id,
    progress: totalUnits > 0 ? Math.min(1, unit / totalUnits) : 0,
    unit,
  };
}

export function formatProgress(progress: number): string {
  return `${Math.round(progress * 100)}%`;
}

/** Search-inside: pure filter over extracted text chunks. */
export function searchInside(chunks: string[], query: string): Array<{ index: number; excerpt: string }> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: Array<{ index: number; excerpt: string }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const idx = chunks[i].toLowerCase().indexOf(q);
    if (idx >= 0) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(chunks[i].length, idx + q.length + 40);
      hits.push({ index: i, excerpt: chunks[i].slice(start, end) });
    }
  }
  return hits;
}

export default function PluginBooks({
  books,
  activeBook,
  chapters,
  currentUnit = 0,
  onOpenBook,
  onProgress,
  onSearch,
}: {
  books: BookEntry[];
  activeBook?: string;
  chapters?: string[];
  currentUnit?: number;
  onOpenBook?: (bookId: string) => void;
  onProgress?: (ev: BookProgressEvent) => void;
  onSearch?: (query: string) => void;
}) {
  const [query, setQuery] = React.useState("");
  const active = books.find((b) => b.book_id === activeBook) ?? null;

  if (!active) {
    return (
      <div className="flex h-full flex-col gap-2 overflow-y-auto p-3" data-testid="plugin-books">
        <h2 className="text-[14px] font-medium text-ink">Library</h2>
        {books.map((book) => (
          <button
            key={book.book_id}
            type="button"
            className="flex items-center justify-between rounded-md border border-strong bg-main px-3 py-2 text-left hover:bg-panel"
            onClick={() => onOpenBook?.(book.book_id)}
            data-book={book.book_id}
          >
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-[12px] text-ink">{book.title}</span>
              {book.author && <span className="truncate text-[10px] text-ink-muted">{book.author}</span>}
            </div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[9px] uppercase text-ink-muted">{book.format}</span>
              <div className="h-1 w-16 overflow-hidden rounded-full bg-panel">
                <div className="h-full bg-ink" style={{ width: `${book.progress * 100}%` }} />
              </div>
              <span className="font-mono text-[10px] text-ink-muted">{formatProgress(book.progress)}</span>
            </div>
          </button>
        ))}
        {books.length === 0 && (
          <span className="text-[12px] text-ink-muted">no books yet — drop epub/pdf files into workspace blobs</span>
        )}
      </div>
    );
  }

  const total = active.total_units ?? (chapters?.length || 1);
  return (
    <div className="flex h-full flex-col gap-2 p-3" data-testid="plugin-books-reader">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-[13px] font-medium text-ink">{active.title}</span>
          <span className="font-mono text-[9px] uppercase text-ink-muted">{active.format}</span>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSearch?.(query);
          }}
        >
          <input
            className="rounded-sm border border-strong bg-panel px-2 py-0.5 text-[11px]"
            placeholder="search inside…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            data-testid="book-search"
          />
        </form>
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-panel" data-testid="book-progress-bar">
        <div className="h-full bg-ink" style={{ width: `${active.progress * 100}%` }} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto rounded-md border border-strong bg-main p-3" data-testid="book-content">
        {chapters && chapters.length > 0 ? (
          chapters.map((chunk, i) => (
            <p key={i} className="mb-2 whitespace-pre-wrap text-[13px] leading-relaxed text-ink" data-chapter={i}>
              {chunk}
            </p>
          ))
        ) : (
          <span className="text-[12px] text-ink-muted">reader surface — blob content streams here</span>
        )}
      </div>
      <div className="flex items-center justify-between">
        <span className="font-mono text-[10px] text-ink-muted">
          unit {currentUnit + 1}/{total} · {formatProgress(active.progress)}
        </span>
        <button
          type="button"
          className="rounded-md border border-strong px-2 py-0.5 text-[11px] hover:bg-panel"
          onClick={() => onProgress?.(makeProgressEvent(active, Math.min(total, currentUnit + 1), total))}
          data-testid="book-mark-progress"
        >
          mark progress
        </button>
      </div>
    </div>
  );
}
