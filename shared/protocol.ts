import type { PlanId, PlanLimits } from "./plans.js";

export type Op = "upsert" | "delete" | "rename";
export type FileKind = "note" | "blob";

export type Change = {
  seq: number;
  path: string;
  op: Op;
  kind?: FileKind;
  noteId?: string;
  hash?: string;
  size?: number;
  baseHash?: string;
  patch?: string;
  content?: string;
  fromPath?: string;
  toPath?: string;
  tool?: string;
  missing?: boolean;
};

export type Peer = { deviceId: string; device: string; editing: string | null };
export type Holder = { deviceId: string; device: string };

export type ServerMessage =
  | ({ type: "hello"; currentSeq: number; lockTtlMs: number } & HelloExtras)
  | { type: "delta"; changes: Change[] }
  | { type: "presence"; self: string; peers: Peer[] }
  | { type: "lock"; path: string; holder: Holder | null; ttlMs?: number }
  | VaultMismatchMessage;

export type ClientMessage =
  | { type: "pong" }
  | { type: "presence"; device: string; editing: string | null }
  | { type: "lock"; path: string }
  | { type: "unlock"; path: string }
  | { type: "ack"; seq: number }
  | { type: "sync"; seq: number }
  | DeviceInfoMessage;

export type PushRequest = {
  path: string;
  content: string;
  noteId?: string;
  baseHash?: string;
  deviceId: string;
};
export type PushResponse = { seq: number; hash: string };
export type ConflictResponse = {
  error: "conflict";
  path: string;
  hash: string;
  seq: number;
  content: string;
};

export type DeleteRequest = { path: string; noteId?: string; deviceId: string };
export type RenameRequest = { fromPath: string; toPath: string; noteId?: string; deviceId: string };
export type RenameResponse = { seq: number; renamed: boolean };

export type ListEntry = {
  path: string;
  hash: string | null;
  deleted: boolean;
  noteId: string | null;
  kind: FileKind;
  size: number | null;
  missing?: boolean;
};

export type ContentEntry = { path: string; content: string | null; hash: string | null; deleted: boolean };
export type BulkContentRequest = { paths: string[] };
export type BulkContentResponse = { notes: ContentEntry[] };

export const WS_SUBPROTOCOL = "nimbus.v1";
export const MAX_INLINE_BYTES = 1_000_000;
export const MAX_BLOB_BYTES = 50 * 1024 * 1024;
export const BULK_CONTENT_LIMIT = 200;
export const SYNC_PAGE = 500;
export const NOTE_EXTENSIONS = new Set(["md"]);

export function isConflict(value: unknown): value is ConflictResponse {
  return !!value && typeof value === "object" && (value as { error?: unknown }).error === "conflict";
}

export type PlanInfo = { id: PlanId; name: string; limits: PlanLimits };
export type HelloExtras = {
  plan?: PlanInfo;
  account?: { email: string; name: string };
  device?: { id: string; name: string };
  vaultId?: string | null;
};
export type DeviceInfoMessage = {
  type: "device-info";
  name: string;
  platform: string;
  appVersion: string;
  vaultId?: string;
  replaceVault?: boolean;
};
export type VaultMismatchMessage = { type: "vault-mismatch" };

export const SIGNED_OUT_CLOSE_CODE = 4401;
export const SIGNED_OUT_REASON = "signed-out";
export const REJECTED_CLOSE_CODE = 4403;
export const DEVICE_HEADER = "x-nimbus-device";

export const SETTINGS_FILES = ["appearance.json", "hotkeys.json", "core-plugins.json", "community-plugins.json"];
export const SETTINGS_MAX_BYTES = 512 * 1024;
export type SettingsFileEntry = { name: string; hash: string; updatedAt: number };
export type SettingsListResponse = { files: SettingsFileEntry[] };

export function isSyncedSettingsName(name: string): boolean {
  return SETTINGS_FILES.includes(name) || /^snippets\/[^/\\]+\.css$/.test(name);
}

export type ResyncHint = { resync?: boolean };

export const YTEXT_NAME = "content";
export const YDOC_MAX_CHARS = MAX_INLINE_BYTES;
export const YUPDATE_MAX_B64 = 900_000;
export const YSV_MAX_B64 = 65_536;
export const YDOC_IDLE_MS = 60_000;
export const YDOC_CAP = 300;
export const YDOC_FLUSH_MS = 1000;
export const YDOC_FLUSH_MAX_MS = 5000;

export type YPeer = Peer & { yjs?: boolean };
export type YHelloExtras = { yjs?: boolean };
export type HelloMessage = Extract<ServerMessage, { type: "hello" }> & YHelloExtras;

export type CapsMessage = { type: "caps"; yjs: boolean };
export type DocOpenMessage = { type: "doc-open"; path: string; sv: string; noteId?: string; epoch?: string };
export type DocUpdateMessage = { type: "doc-update"; noteId: string; update: string };
export type DocCloseMessage = { type: "doc-close"; noteId: string };
export type DocAwarenessMessage = { type: "doc-awareness"; noteId: string; update: string };
export type YClientMessage = CapsMessage | DocOpenMessage | DocUpdateMessage | DocCloseMessage | DocAwarenessMessage;

export type DocSyncMessage = {
  type: "doc-sync";
  path: string;
  noteId: string;
  epoch: string;
  update: string;
  sv: string;
  hash: string;
};
export type DocClosedReason = "deleted" | "replaced" | "too-large" | "off";
export type DocClosedMessage = { type: "doc-closed"; noteId: string; reason: DocClosedReason };
export type DocRenamedMessage = { type: "doc-renamed"; noteId: string; path: string };
export type DocErrorReason = "off" | "missing" | "too-large" | "not-open" | "invalid";
export type DocErrorMessage = { type: "doc-error"; reason: DocErrorReason; path?: string; noteId?: string };
export type YServerMessage =
  | DocSyncMessage
  | DocUpdateMessage
  | DocClosedMessage
  | DocRenamedMessage
  | DocErrorMessage
  | DocAwarenessMessage;

export type AnyClientMessage = ClientMessage | YClientMessage;
export type AnyServerMessage = Exclude<ServerMessage, { type: "hello" }> | HelloMessage | YServerMessage;
