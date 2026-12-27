import type { ContentPart } from '@oneagento/contracts';
import { redactValue } from './events.ts';

/**
 * Formats that are a key and nothing else. A password has no format and cannot be recognised;
 * guessing by "long and random" would remove ids, hashes and links from ordinary messages.
 * Every pattern is linear: one run of a character class after a fixed start.
 */
const FORMATS: readonly (readonly [kind: string, pattern: RegExp])[] = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ['Telegram bot token', /(?<![\w-])\d{8,10}:[\w-]{35}(?![\w-])/g],
  ['Discord bot token', /(?<![\w-])[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/g],
  ['model provider key', /(?<![\w-])(?:sk-[\w-]{20,}|gsk_\w{40,}|AIza[\w-]{35}|hf_[A-Za-z0-9]{30,})/g],
  ['GitHub token', /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{40,})/g],
  ['GitLab token', /(?<![\w-])glpat-[\w-]{20,}/g],
  ['package registry token', /(?<![\w-])(?:npm_[A-Za-z0-9]{36}|pypi-[\w-]{50,})/g],
  ['AWS access key', /(?<![\w-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![\w-])/g],
  ['Slack token', /(?<![\w-])(?:xox[abeoprs]|xapp)-[\w-]{20,}/g],
  ['Stripe key', /(?<![\w-])[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g],
];

const MARK = '[removed by OneAgento: ';

/** Replaces every key of a known format, so that neither the store, the logs nor a model ever get it. */
export function maskPastedKeys(text: string): string {
  let out = text;
  for (const [kind, pattern] of FORMATS) out = out.replace(pattern, `${MARK}${kind}]`);
  return out;
}

export function maskKeysInParts(parts: ContentPart[]): ContentPart[] {
  return parts.map((p) => {
    if (p.type === 'text') return { ...p, text: maskPastedKeys(p.text) };
    if (p.type === 'data') return { ...p, ...(p.text === undefined ? {} : { text: maskPastedKeys(p.text) }), ...(p.json === undefined ? {} : { json: redactValue(p.json, maskPastedKeys) }) };
    return p;
  });
}

/** What the model is told next to such a message, or undefined when nothing was removed. */
export function removedKeyNote(parts: readonly { type: string; text?: string }[]): string | undefined {
  if (!parts.some((p) => p.type === 'text' && p.text?.includes(MARK))) return undefined;
  return 'a key or token was removed from this message before it was stored or sent to you. Tell the user that you did not receive it, and never ask for keys in the chat. '
    + 'The owner stores a key with `agento secrets set NAME` in a terminal (it asks for the value) and refers to it in agento.yaml as ${secret:NAME}. A key that was pasted into other chats should be replaced.';
}
