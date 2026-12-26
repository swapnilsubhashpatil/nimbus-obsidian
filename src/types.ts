export type WidgetAnchor = 'top-right' | 'top-left' | 'top-center' | 'bottom-right' | 'bottom-left';

export interface NeoSettings {
  excludePaths: string[];
  excludeFolders: string[];
  onboarded: boolean;
  realtimeEnabled: boolean;
  realtimeUrl: string;
  realtimeToken: string;
  realtimeSeq: number;
  deviceId: string;
  deviceName: string;
  lastSyncedAt: number;
  syncAttachments: boolean;
  conflictBackups: boolean;
  barEnabled: boolean;
  barCompact: boolean;
  widgetAnchor: WidgetAnchor;
  fabEnabled: boolean;
  fabSide: 'left' | 'right';
  fabPos: { x: number; y: number } | null;
  backupEnabled: boolean;
  backupRetentionDays: number;
  tourDone: boolean;
  seenVersion: string;
  settingsSync: boolean;
  settingsSyncHashes: Record<string, string>;
  account: AccountInfo | null;
}

export interface AccountInfo {
  email: string;
  name: string;
  planId: string;
  planName: string;
  settingsSync: boolean | null;
  attachmentMb: number | null;
  backupDays: number | null;
}

export const DEFAULT_SETTINGS: NeoSettings = {
  excludePaths: [
    '.smart-env/**',
    '.smtcmp*',
    '.git/**',
    '**/.DS_Store',
    '**/node_modules/**',
    '.nimbus/**',
  ],
  excludeFolders: [],
  onboarded: false,
  realtimeEnabled: false,
  realtimeUrl: '',
  realtimeToken: '',
  realtimeSeq: 0,
  deviceId: '',
  deviceName: '',
  lastSyncedAt: 0,
  syncAttachments: true,
  conflictBackups: true,
  barEnabled: true,
  barCompact: false,
  widgetAnchor: 'top-right',
  fabEnabled: false,
  fabSide: 'right',
  fabPos: null,
  backupEnabled: true,
  backupRetentionDays: 7,
  tourDone: false,
  seenVersion: '',
  settingsSync: false,
  settingsSyncHashes: {},
  account: null,
};

export interface SnapshotEntry {
  mtime: number;
  size: number;
}
export interface Snapshot {
  [localPath: string]: SnapshotEntry;
}

export type OpType = 'create' | 'modify' | 'delete';
export interface PendingOps {
  [localPath: string]: OpType;
}

export type SyncPhase = 'idle' | 'connecting' | 'reconciling' | 'pulling' | 'pushing' | 'offline';

export interface SyncProgress {
  phase: SyncPhase;
  done: number;
  total: number;
  pending: number;
  conflicts: number;
  stuck: { path: string; reason: string }[];
}

export interface Conflict {
  path: string;
  noteId: string;
  base: string;
  mine: string;
  theirs: string;
  theirsHash: string;
}
