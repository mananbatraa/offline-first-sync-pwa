// Entry point without Node-only modules (no node:sqlite, node:http), so the real
// sync service can run in-process in browser-environment tests.
export { MemoryStore } from './memory-store.ts';
export type {
  OpStore,
  PushItem,
  AppendResult,
  Refusal,
  StoreStats,
  CompactResult,
  SpaceInfo,
  PresenceUpdate,
  StoredPresence,
} from './store-types.ts';
export { compactSpaces, type CompactionPolicy } from './compaction.ts';
export { AccessControl, AccessError } from './access.ts';
export { SyncService, BadRequestError } from './sync-service.ts';
