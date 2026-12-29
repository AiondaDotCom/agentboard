import type { Column } from './types.js';

// Rules about column ids that readable projects, encrypted projects and the client share.

/**
 * Columns where a ticket may be while its dependencies are unfinished: all in
 * front of `in_progress`, because clarifying a concept does not depend on other
 * tickets being built. Boards without that column wait in the first one only.
 */
export function waitingColumns(columns: readonly Column[]): Column[] {
  return columns.slice(0, Math.max(columns.indexOf('in_progress'), 1));
}

/**
 * Where a reopened ticket goes: its concept was settled, the work was not. So it
 * resumes in `rework`, else in `backlog`, else in the first column. The finished
 * column is no target, and with unfinished dependencies only waiting columns are.
 */
export function reopenColumn(columns: readonly Column[], hasOpenDependencies: boolean): Column {
  const allowed = hasOpenDependencies ? waitingColumns(columns) : columns.slice(0, -1);
  return ['rework', 'backlog'].find((id) => id !== columns.at(-1) && allowed.includes(id)) ?? columns[0] ?? '';
}
