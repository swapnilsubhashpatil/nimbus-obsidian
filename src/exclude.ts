
import { isFolderExcluded } from './folderTree';

export function isExcluded(path: string, configDir: string, patterns: string[], excludeFolders: string[] = []): boolean {
  if (path === '.nimbus' || path.startsWith('.nimbus/')) return true;
  const inConfig = path === configDir || path.startsWith(configDir + '/');
  const inPlugins = path.startsWith(configDir + '/plugins/');
  if (inConfig && !inPlugins) return true;
  for (const id of ['nimbus', 'nimbus-ai-vault', 'nimbus-sync']) {
    const dir = `${configDir}/plugins/${id}`;
    if (path === dir || path.startsWith(dir + '/')) return true;
  }
  if (path === '.smart-env' || path.startsWith('.smart-env/')) return true;
  if (path.startsWith('.smtcmp')) return true;
  if (path.endsWith('.DS_Store')) return true;
  if (path === '.git' || path.startsWith('.git/') || path.includes('/.git/')) return true;
  if (path.includes('node_modules/')) return true;
  if (isFolderExcluded(path, excludeFolders)) return true;
  for (const pat of patterns) {
    if (matchGlob(pat, path)) return true;
  }
  return false;
}

export function matchGlob(pattern: string, path: string): boolean {
  let r = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      r += '.*';
      i++;
    } else if (c === '*') {
      r += '[^/]*';
    } else if (c === '?') {
      r += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      r += '\\' + c;
    } else {
      r += c;
    }
  }
  return new RegExp('^' + r + '$').test(path);
}
