// Main AgentStorage class
export { AgentStorage } from './agent-storage.ts';

// Types
export type {
  NamedAdapter,
  AgentStorageParams,
  StorageReadOptions,
  StorageWriteOptions,
  StorageWriteResult,
  AdapterWriteResult,
  StorageFileMetadata,
  AdapterFileMetadata,
  RawFileMetadata,
} from './types.ts';

// Errors
export {
  StorageError,
  StorageFileNotFoundError,
  StorageAdapterNotFoundError,
  StorageNoWritableAdapterError,
  StorageApiError,
  StorageLocalError,
} from './types.ts';

// Adapters
export {
  AbstractStorageAdapter,
  AgentPlaceApiAdapter,
  LocalFileSystemAdapter,
  InMemoryAdapter,
  SessionHistoryAdapter,
  type AgentPlaceApiAdapterParams,
  type LocalFileSystemAdapterParams,
} from './adapters/index.ts';

// Cache (for advanced use cases)
export { StorageCache, type StorageCacheParams } from './storage-cache.ts';

// Utilities
export { getMimeType } from './mime-utils.ts';
export type {
  SearchResponse,
  SearchCoverage,
  SearchOptions,
  SearchResult,
  SearchFileResult,
  PathRoutingConfig,
} from './types.ts';
export {
  searchTextFiles,
  searchPathMatches,
  searchResponse,
  textSearch,
  truncateMatchContent,
} from './search-utils.ts';
export {
  listBranchRelativePaths,
  listDirRelativePaths,
  isDirectoryWithin,
} from './storage-tree.ts';
