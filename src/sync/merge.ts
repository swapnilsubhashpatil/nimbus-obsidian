import DiffMatchPatch from 'diff-match-patch';

type Dmp = {
  patch_make(a: string, b: string): unknown[];
  patch_apply(p: unknown[], text: string): [string, boolean[]];
  patch_fromText(t: string): unknown[];
  patch_toText(p: unknown[]): string;
  diff_main(a: string, b: string, checklines?: boolean): [number, string][];
  diff_cleanupSemantic(d: [number, string][]): void;
  diff_linesToChars_(a: string, b: string): { chars1: string; chars2: string; lineArray: string[] };
  diff_charsToLines_(d: [number, string][], lineArray: string[]): void;
  Match_Threshold: number;
  Patch_DeleteThreshold: number;
};

const dmpModule = DiffMatchPatch as unknown as { diff_match_patch?: new () => Dmp } & (new () => Dmp);
export const DmpCtor: new () => Dmp = dmpModule.diff_match_patch ?? dmpModule;

export type MergeResult = { clean: true; text: string } | { clean: false };

export function merge3(base: string, mine: string, theirs: string): MergeResult {
  if (mine === theirs) return { clean: true, text: mine };
  if (base === mine) return { clean: true, text: theirs };
  if (base === theirs) return { clean: true, text: mine };
  const dmp = new DmpCtor();
  dmp.Match_Threshold = 0.3;
  dmp.Patch_DeleteThreshold = 0.3;
  const patches = dmp.patch_make(base, theirs);
  const [merged, results] = dmp.patch_apply(patches, mine);
  if (!results.every(Boolean)) return { clean: false };
  const reverse = dmp.patch_make(base, mine);
  const [check, checkResults] = dmp.patch_apply(reverse, theirs);
  if (!checkResults.every(Boolean) || check !== merged) return { clean: false };
  return { clean: true, text: merged };
}

export function applyPatch(text: string, patchText: string): { text: string; ok: boolean } {
  const dmp = new DmpCtor();
  let patches: unknown[];
  try {
    patches = dmp.patch_fromText(patchText);
  } catch {
    return { text, ok: false };
  }
  if (!patches.length) return { text, ok: true };
  const [result, applied] = dmp.patch_apply(patches, text);
  return { text: result, ok: applied.every(Boolean) };
}

export async function sha256(data: string | ArrayBuffer): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
