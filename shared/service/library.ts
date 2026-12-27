/** Wire fields only. Conditional response validators stay on the client. */
export interface LibraryEntry {
  id: string;
  name: string;
  root: string;
  rootIndex?: number;
  size: number;
  lastModified: number;
  version?: string;
  state?: string;
  rootId?: string;
  storage?: 'provider';
  /** Current-recipe cover presence from the browse page; advisory only. */
  thumbnail?: boolean;
  thumbnailEpoch?: number;
  thumbnailRevision?: string;
}

/** Older history entries can lack root or version facts. Live responses include both. */
export type IndexedLibraryEntry = LibraryEntry & Required<Pick<LibraryEntry, 'rootIndex' | 'rootId' | 'version' | 'state'>>;

export type LibraryRoot = {
  id: string;
  name: string;
  state: string;
  error: string | null;
  scannedAt: number | null;
  storage?: 'provider';
  scanRequested: boolean;
  availableBytes: number | null;
  totalBytes: number | null;
};

export type LibraryScanJob = {
  id: number;
  state: string;
  started_at: number;
  finished_at: number | null;
  visited: number;
  files: number;
  errors: number;
  current_root: string | null;
  current_path: string | null;
};

export type LibraryScanStatus = {
  ready: boolean;
  scanning: boolean;
  scanMode: 'full' | 'incremental' | null;
  inventory: { media: number; pending: number };
  job: LibraryScanJob | null;
  roots: LibraryRoot[];
  watch: null | {
    active: number;
    limit: number;
    limited: boolean;
    unavailableRoots: string[];
  };
  queuedDirectories: number;
  errorDetailsTruncated: boolean;
};

export type LibraryFolder = { rootId: string; path: string; name: string };
export interface LibraryBrowsePage extends LibraryScanStatus {
  entries: IndexedLibraryEntry[];
  directories: LibraryFolder[];
  moreDirectories: boolean;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  revision: number;
  directoryChecked: boolean;
  directoryChecking: boolean;
  thumbnailEpoch: number;
  thumbnailRevision: string;
}
