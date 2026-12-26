import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
let lastTime = 0;
let counter = 0;

/**
 * Time-sortable id: `<prefix>_<10 chars of time><4 chars of sequence><10 random chars>`.
 * Ids created in the same process sort in creation order, even within one millisecond.
 */
export function newId(prefix: string, now: number = Date.now()): string {
  if (now <= lastTime) counter++;
  else {
    lastTime = now;
    counter = 0;
  }
  const encode = (n: number, width: number) => {
    let out = '';
    let v = n;
    for (let i = 0; i < width; i++) {
      out = ALPHABET[v % 32] + out;
      v = Math.floor(v / 32);
    }
    return out;
  };
  const random = [...randomBytes(10)].map((b) => ALPHABET[b % 32]).join('');
  return `${prefix}_${encode(lastTime, 10)}${encode(counter, 4)}${random}`;
}
