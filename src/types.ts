export type WidgetAnchor = 'top-right' | 'top-left' | 'top-center' | 'bottom-right' | 'bottom-left';
export type FabAction = 'resync' | 'fixErrors' | 'reconnect' | 'dashboard' | 'pushAll' | 'pullAll' | 'reconcile';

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
  fabEnabled: boolean;
  widgetAnchor: WidgetAnchor;
  fabPos: { x: number; y: number } | null;
  fabActions: Record<FabAction, boolean>;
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
  fabEnabled: false,
  widgetAnchor: 'top-right',
  fabPos: null,
  fabActions: {
    resync: true,
    fixErrors: true,
    reconnect: true,
    dashboard: true,
    pushAll: false,
    pullAll: false,
    reconcile: false,
  },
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
