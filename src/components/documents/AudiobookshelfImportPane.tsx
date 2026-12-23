'use client';

import Image from 'next/image';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useDocuments } from '@/contexts/DocumentContext';
import {
  importAudiobookshelfPdf,
  listAudiobookshelfImportBooks,
  type AudiobookshelfImportBook,
  type AudiobookshelfImportLibrary,
} from '@/lib/client/api/audiobookshelf-import';
import { Button, Input, SegmentedControl } from '@/components/ui';
import {
  CheckIcon,
  DownloadIcon,
  PDFIcon,
  RefreshIcon,
} from '@/components/icons/Icons';

type FilterMode = 'pdf-no-audio' | 'all-pdf' | 'all';

interface AudiobookshelfImportPaneProps {
  onImportingChange?: (isImporting: boolean) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function AudiobookshelfImportPane({
  onImportingChange,
}: AudiobookshelfImportPaneProps) {
  const { refreshDocuments } = useDocuments();
  const [libraries, setLibraries] = useState<AudiobookshelfImportLibrary[]>([]);
  const [libraryId, setLibraryId] = useState<string>('');
  const [books, setBooks] = useState<AudiobookshelfImportBook[]>([]);
  const [configured, setConfigured] = useState<boolean>(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [searchInput, setSearchInput] = useState<string>('');
  const [activeSearch, setActiveSearch] = useState<string>('');
  const [filterMode, setFilterMode] = useState<FilterMode>('pdf-no-audio');
  const [selectedFileByItem, setSelectedFileByItem] = useState<Record<string, string>>({});
  const [importingIds, setImportingIds] = useState<Set<string>>(() => new Set());
  const [importedIds, setImportedIds] = useState<Set<string>>(() => new Set());
  const [failedCovers, setFailedCovers] = useState<Set<string>>(() => new Set());
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    onImportingChange?.(importingIds.size > 0);
  }, [importingIds.size, onImportingChange]);

  const loadBooks = useCallback(async (opts?: { libraryId?: string; search?: string }) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsLoading(true);
    setLoadError(null);
    setStatusMessage(null);

    try {
      const result = await listAudiobookshelfImportBooks({
        libraryId: opts?.libraryId,
        search: opts?.search,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      setConfigured(result.configured);
      setLibraries(result.libraries || []);
      if (result.libraryId) {
        setLibraryId(result.libraryId);
      }
      setBooks(result.items || []);
      if (!result.configured && result.message) {
        setStatusMessage(result.message);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : 'Failed to load Audiobookshelf library';
      setLoadError(message);
    } finally {
      if (!controller.signal.aborted) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadBooks();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadBooks]);

  const counts = useMemo(() => {
    let pdfNoAudio = 0;
    let allPdf = 0;
    for (const book of books) {
      if (book.hasPdf) {
        allPdf += 1;
        if (!book.hasAudio) pdfNoAudio += 1;
      }
    }
    return { pdfNoAudio, allPdf, all: books.length };
  }, [books]);

  const filteredBooks = useMemo(() => {
    const query = searchInput.trim().toLowerCase();
    return books.filter((book) => {
      if (filterMode === 'pdf-no-audio' && (!book.hasPdf || book.hasAudio)) return false;
      if (filterMode === 'all-pdf' && !book.hasPdf) return false;
      if (query) {
        const titleMatch = book.title.toLowerCase().includes(query);
        const authorMatch = book.author.toLowerCase().includes(query);
        if (!titleMatch && !authorMatch) return false;
      }
      return true;
    });
  }, [books, filterMode, searchInput]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    setActiveSearch(trimmed);
    void loadBooks({ libraryId: libraryId || undefined, search: trimmed || undefined });
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setActiveSearch('');
    void loadBooks({ libraryId: libraryId || undefined });
  };

  const handleLibraryChange = (nextLibraryId: string) => {
    setLibraryId(nextLibraryId);
    void loadBooks({ libraryId: nextLibraryId, search: activeSearch || undefined });
  };

  const handleRefresh = () => {
    void loadBooks({ libraryId: libraryId || undefined, search: activeSearch || undefined });
  };

  const handleImport = async (book: AudiobookshelfImportBook) => {
    if (!book.hasPdf || importingIds.has(book.id)) return;

    const chosenIno = selectedFileByItem[book.id] || book.pdfFiles[0]?.ino || undefined;
    setImportingIds((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });

    try {
      const result = await importAudiobookshelfPdf({
        itemId: book.id,
        fileIno: chosenIno,
      });
      await refreshDocuments();
      setImportedIds((prev) => {
        const next = new Set(prev);
        next.add(book.id);
        return next;
      });
      toast.success(`Imported "${result.document.name}" into your library`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to import PDF';
      toast.error(message);
    } finally {
      setImportingIds((prev) => {
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 min-h-0 animate-fade-in">
      <p className="text-xs text-soft leading-relaxed shrink-0">
        Browse books from Audiobookshelf and pull their PDF directly into your personal OpenReader library to generate an audiobook.
      </p>

      <div className="flex flex-col gap-2 shrink-0">
        <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            <Input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search title or author in Audiobookshelf..."
              controlSize="sm"
              className="w-full"
            />
          </div>
          <Button type="submit" variant="secondary" size="sm" disabled={isLoading || !configured}>
            Search
          </Button>
          {activeSearch && (
            <Button type="button" variant="ghost" size="sm" onClick={handleClearSearch} disabled={isLoading}>
              Clear
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleRefresh}
            disabled={isLoading || !configured}
            title="Refresh Audiobookshelf library"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </Button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl<FilterMode>
            ariaLabel="Filter Audiobookshelf items"
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { value: 'pdf-no-audio', label: `PDFs (No Audio) (${counts.pdfNoAudio})` },
              { value: 'all-pdf', label: `All PDFs (${counts.allPdf})` },
              { value: 'all', label: `All Books (${counts.all})` },
            ]}
            className="grid-cols-3"
          />

          {libraries.length > 1 && (
            <select
              aria-label="Audiobookshelf library"
              value={libraryId}
              onChange={(e) => handleLibraryChange(e.target.value)}
              className="h-8 rounded-md border border-line bg-surface px-2 text-xs text-foreground"
            >
              {libraries.map((lib) => (
                <option key={lib.id} value={lib.id}>
                  {lib.name}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pr-1">
        {!configured && !isLoading && (
          <div className="rounded-lg border border-line bg-surface-sunken p-4 text-xs text-soft">
            {statusMessage || 'Audiobookshelf is not configured. Please enter your server URL and API token in Admin Settings.'}
          </div>
        )}

        {loadError && (
          <div className="rounded-lg border border-danger bg-danger-wash p-3 text-xs text-danger">
            {loadError}
          </div>
        )}

        {isLoading && (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-soft">
            <RefreshIcon className="h-4 w-4 animate-spin text-accent" />
            <span>Loading Audiobookshelf library...</span>
          </div>
        )}

        {configured && !isLoading && !loadError && filteredBooks.length === 0 && (
          <div className="rounded-lg border border-line bg-surface-sunken p-6 text-center text-xs text-soft">
            {activeSearch
              ? `No matching books found for "${activeSearch}" under this filter.`
              : 'No books match the selected filter.'}
          </div>
        )}

        {configured && !isLoading && !loadError && filteredBooks.map((book) => {
          const isImporting = importingIds.has(book.id);
          const isImported = importedIds.has(book.id);
          const selectedIno = selectedFileByItem[book.id] || book.pdfFiles[0]?.ino || '';
          const selectedPdf = book.pdfFiles.find((file) => file.ino === selectedIno) || book.pdfFiles[0];
          const showCover = Boolean(book.coverUrl) && !failedCovers.has(book.id);

          return (
            <div
              key={book.id}
              className="flex items-start gap-3 rounded-lg border border-line bg-surface-sunken p-2.5 transition-colors duration-base hover:bg-surface-solid"
            >
              <div className="relative h-14 w-10 shrink-0 overflow-hidden rounded border border-line bg-surface flex items-center justify-center">
                {showCover && book.coverUrl ? (
                  <Image
                    src={book.coverUrl}
                    alt=""
                    fill
                    unoptimized
                    sizes="40px"
                    className="object-cover"
                    onError={() => {
                      setFailedCovers((prev) => {
                        const next = new Set(prev);
                        next.add(book.id);
                        return next;
                      });
                    }}
                  />
                ) : (
                  <PDFIcon className="h-5 w-5 text-faint" />
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-xs font-semibold text-foreground line-clamp-2 leading-snug">
                  {book.title}
                </div>
                <div className="text-[11px] text-soft truncate">
                  {book.author}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                  {book.hasPdf && (
                    <span className="rounded border border-accent-line bg-accent-wash px-1.5 py-0.5 font-medium text-accent">
                      PDF{selectedPdf?.size ? ` · ${formatBytes(selectedPdf.size)}` : ''}
                    </span>
                  )}
                  {book.hasEpub && (
                    <span className="rounded border border-line bg-surface px-1.5 py-0.5 font-medium text-soft">
                      EPUB
                    </span>
                  )}
                  {book.hasAudio && (
                    <span className="rounded border border-line bg-surface px-1.5 py-0.5 font-medium text-soft">
                      AUDIO ({book.numAudioFiles})
                    </span>
                  )}
                  {isImported && (
                    <span className="inline-flex items-center gap-1 rounded border border-accent-line bg-accent-wash px-1.5 py-0.5 font-medium text-accent">
                      <CheckIcon className="h-2.5 w-2.5" />
                      Imported
                    </span>
                  )}
                </div>

                {book.pdfFiles.length > 1 && (
                  <select
                    aria-label={`Select PDF file for ${book.title}`}
                    value={selectedIno}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSelectedFileByItem((prev) => ({ ...prev, [book.id]: val }));
                    }}
                    disabled={isImporting}
                    className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 text-[11px] text-foreground"
                  >
                    {book.pdfFiles.map((file, idx) => (
                      <option key={file.ino || `${file.filename}-${idx}`} value={file.ino}>
                        {file.filename}{file.size ? ` (${formatBytes(file.size)})` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="shrink-0 pt-0.5">
                <Button
                  type="button"
                  variant={book.hasPdf ? (isImported ? 'secondary' : 'primary') : 'ghost'}
                  size="sm"
                  disabled={!book.hasPdf || isImporting}
                  onClick={() => void handleImport(book)}
                >
                  {isImporting ? (
                    <span className="inline-flex items-center gap-1.5">
                      <RefreshIcon className="h-3.5 w-3.5 animate-spin" />
                      Importing
                    </span>
                  ) : !book.hasPdf ? (
                    'No PDF'
                  ) : (
                    <span className="inline-flex items-center gap-1.5">
                      <DownloadIcon className="h-3.5 w-3.5" />
                      {isImported ? 'Re-import' : 'Import PDF'}
                    </span>
                  )}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
