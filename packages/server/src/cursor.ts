import { HttpProblem } from './http.ts';

/** Where the next page starts: the sort value and id of the last row sent. Opaque to clients, so it can change. */
export const encodeCursor = (at: number, id: string | number): string => Buffer.from(JSON.stringify([at, id])).toString('base64url');

/** Reads a `cursor` query value; anything not made by `encodeCursor` answers 400. */
export function decodeCursor(cursor: string): { at: number; id: string } {
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[];
    if (Number.isSafeInteger(at) && (typeof id === 'string' || Number.isSafeInteger(id))) return { at: at as number, id: String(id) };
  } catch {
    // not one of ours
  }
  throw new HttpProblem(400, 'Bad Request', 'invalid cursor: pass the nextCursor of the previous page as it was given', { code: 'invalid' });
}

/** Splits rows read with `limit + 1` into one page and the cursor of the next (null on the last page). */
export function page<T>(rows: T[], limit: number, key: (row: T) => [number, string | number]): { rows: T[]; nextCursor: string | null } {
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return { rows: rows.slice(0, limit), nextCursor: last === undefined ? null : encodeCursor(...key(last)) };
}
