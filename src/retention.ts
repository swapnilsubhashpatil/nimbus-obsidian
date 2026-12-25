export const BACKUP_NAME = /^(\d{4}-\d{2}-\d{2})(-pre-restore-\d{6})?\.json$/;

export function localDay(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function expiredBackups(names: string[], today: string, keepDays: number): string[] {
  const dated = names.filter((n) => BACKUP_NAME.test(n)).sort().reverse();
  const cutoff = new Date(`${today}T00:00:00`);
  cutoff.setDate(cutoff.getDate() - (keepDays - 1));
  const limit = localDay(cutoff);
  return dated.slice(1).filter((n) => n.slice(0, 10) < limit);
}
