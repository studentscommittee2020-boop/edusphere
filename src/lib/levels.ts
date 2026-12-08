/**
 * Level (semester) codes used by documents.semester and the pickers.
 * Keep in sync with supabase/migrations/105_more_levels.sql.
 */
export interface LevelOption {
  code: string;
  label: string;
  group: 'Licence' | 'Master' | 'Other';
}

export const LEVELS: readonly LevelOption[] = [
  { code: 'LS1', label: 'LS1 · Licence 1, semester 1', group: 'Licence' },
  { code: 'LS2', label: 'LS2 · Licence 1, semester 2', group: 'Licence' },
  { code: 'LS3', label: 'LS3 · Licence 2, semester 3', group: 'Licence' },
  { code: 'LS4', label: 'LS4 · Licence 2, semester 4', group: 'Licence' },
  { code: 'LS5', label: 'LS5 · Licence 3, semester 5', group: 'Licence' },
  { code: 'LS6', label: 'LS6 · Licence 3, semester 6', group: 'Licence' },
  { code: 'MS1', label: 'MS1 · Master 1, semester 1', group: 'Master' },
  { code: 'MS2', label: 'MS2 · Master 1, semester 2', group: 'Master' },
  { code: 'MS3', label: 'MS3 · Master 2, semester 1', group: 'Master' },
  { code: 'MS4', label: 'MS4 · Master 2, semester 2', group: 'Master' },
  { code: 'CONCOURS', label: 'Concours', group: 'Other' },
  { code: 'OLD', label: 'Old sessions', group: 'Other' },
] as const;

const BY_CODE = new Map(LEVELS.map((level) => [level.code, level]));

/** Human label for a level code; unknown codes are returned unchanged. */
export function levelLabel(code: string): string {
  return BY_CODE.get(code)?.label ?? code;
}

/** Short label (code only for LS/MS, plain words otherwise). */
export function levelShort(code: string): string {
  if (code === 'CONCOURS') return 'Concours';
  if (code === 'OLD') return 'Old sessions';
  return code;
}

export function isLevelCode(code: string): boolean {
  return BY_CODE.has(code) || /^(LS|MS)[1-9]$/.test(code);
}
