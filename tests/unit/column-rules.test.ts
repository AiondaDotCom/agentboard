import { expect, it } from 'vitest';
import { reopenColumn, waitingColumns } from '../../src/columns.js';

// Readable and encrypted projects share these rules.

it('lets a ticket wait in every column in front of the work, else only in the first', () => {
  expect(waitingColumns(['idea', 'backlog', 'in_progress', 'done'])).toEqual(['idea', 'backlog']);
  expect(waitingColumns(['in_progress', 'done'])).toEqual(['in_progress']);
  expect(waitingColumns(['a', 'b', 'c'])).toEqual(['a']);
});

it('reopens where the work goes on, but never in the finished column', () => {
  const columns = ['idea', 'backlog', 'in_progress', 'rework', 'done'];
  expect(reopenColumn(columns, false)).toBe('rework');
  expect(reopenColumn(columns, true)).toBe('backlog');
  expect(reopenColumn(['idea', 'backlog', 'rework'], false)).toBe('backlog');
  expect(reopenColumn(['a', 'b'], false)).toBe('a');
  // A board whose list of columns was lost
  expect(reopenColumn([], false)).toBe('');
});
