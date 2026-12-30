import { useEffect, useRef } from 'react';

/**
 * Tells of each row that was on screen and is no longer in what was read (`now` is undefined), or says something
 * else under the same id. What a page keeps of a row, a form filled with it, the one a dialog asks about or a choice
 * of a list, ends with it, and does not come back by itself if the row does (MNE-001-1440).
 *
 * A sync that reads the same again gives other objects with the same data: nothing is told then.
 */
export const useRowsGone = <Row extends { id: string }>(rows: readonly Row[], tell: (row: Row, now: Row | undefined) => void): void => {
  const before = useRef(rows);
  const latest = useRef(tell);
  useEffect(() => {
    latest.current = tell;
  });
  useEffect(() => {
    if (before.current === rows) return;
    const now = new Map(rows.map((row) => [row.id, row]));
    const gone = before.current.filter((row) => JSON.stringify(now.get(row.id)) !== JSON.stringify(row));
    before.current = rows;
    for (const row of gone) latest.current(row, now.get(row.id));
  }, [rows]);
};
