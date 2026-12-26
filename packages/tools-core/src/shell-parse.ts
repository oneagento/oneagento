import { globSync } from 'node:fs';
import type { Jail } from './jail.ts';

/**
 * Git is deliberately absent (spec 07 D18): even `git status` runs programs a repository's
 * own config names (core.fsmonitor, diff.external, textconv drivers), so a repo written into the
 * workspace could run code without anyone approving it. An operator who trusts every repo there
 * can list git commands in command_tools.auto_approve.
 */
export const DEFAULT_AUTO_APPROVE = ['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'echo', 'which', 'grep', 'rg'];
export const DEFAULT_DENY = ['sudo', 'su', 'rm -rf /', 'rm -rf /*', 'rm -rf ~', 'mkfs*', 'dd', 'shutdown', 'reboot', 'halt', 'poweroff', ':(){'];
const UNSAFE_FLAG_PREFIXES = ['--output', '--pre', '--exec', '-exec', '-execdir', '-ok', '-delete', '--ext-diff', '-fprint', '--upload-pack', '--hostname-bin'];
/** Flags that walk through symlinks, so out of the workspace: `grep -R` and `-S` (BSD), `rg -L`, `ls -RL`. Long names may be shortened (`--deref`). In a group of short flags they can stand anywhere, also after digits (`-1R`). */
const FOLLOWS_LINKS: Record<string, RegExp> = { grep: /^(-(?!-).*[RS]|--der)/, rg: /^(-(?!-).*L|--follow)/, ls: /^(-(?!-).*L|--der)/ };

/** Splits a command line into its separate commands on && || ; | & and newlines, outside quotes. */
export function splitSegments(command: string): string[] {
  const out: string[] = [];
  let buf = '';
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (ch === '\\' && quote !== "'") {
      buf += ch + (command[i + 1] ?? '');
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      out.push(buf);
      buf = '';
      i++;
      continue;
    }
    if (ch === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) {
      buf += ch; // part of a redirection such as 2>&1 or &>
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Shell-style word splitting; falls back to whitespace splitting when quotes do not balance. */
export function tokens(segment: string): string[] {
  const out: string[] = [];
  let buf = '';
  let quote: string | undefined;
  let has = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === '\\' && quote === '"' && i + 1 < segment.length) buf += segment[++i];
      else buf += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < segment.length) {
      buf += segment[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || buf) out.push(buf);
      buf = '';
      has = false;
    } else {
      buf += ch;
      has = true;
    }
  }
  if (quote) return segment.trim().split(/\s+/).filter(Boolean);
  if (has || buf) out.push(buf);
  return out;
}

/** The command without what is quoted or escaped: what the shell may still expand. Undefined when a quote is left open. */
function unquoted(command: string): string | undefined {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (ch === '\\' && quote !== "'") {
      i++;
      out += '_';
    } else if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += '_';
    } else out += ch;
  }
  return quote ? undefined : out;
}

/**
 * Whether the shell would turn a word into something this file does not see: `{a,b}`, `~user`,
 * `~+`, zsh's `=cmd` and glob qualifiers `*(...)`, which can even run code. A plain `~/` is
 * understood by the jail.
 */
function hiddenExpansion(command: string): boolean {
  const bare = unquoted(command);
  // An open quote is an error, or sits in a comment; either way the words below would be guesses.
  if (bare === undefined) return true;
  // A backslash with nothing behind it: shells disagree with each other about the word it leaves.
  if (/(^|[^\\])(\\\\)*\\$/.test(command)) return true;
  return /[{}()]/.test(bare) || /(^|[\s;|&])=/.test(bare) || /~/.test(bare.replace(/(^|[\s;|&])~(?=\/|[\s;|&]|$)/g, '$1'));
}

/**
 * The command without `2>&1`, the one redirection that changes no file. Only as a word of its own
 * and outside quotes: in `x2>&1/y` a shell sees a redirection into the file `1/y`.
 */
function withoutStderrMerge(command: string): string {
  let out = '';
  let quote: string | undefined;
  let wordStart = true;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (ch === '\\' && quote !== "'") {
      out += ch + (command[++i] ?? '');
      wordStart = false;
      continue;
    }
    if (!quote && wordStart && /^2>&1(?=[ \t;|&]|$)/.test(command.slice(i, i + 5))) {
      i += 3;
      continue;
    }
    if (quote) quote = ch === quote ? undefined : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    out += ch;
    wordStart = !quote && /[ \t;|&]/.test(ch);
  }
  return out;
}

const base = (word: string) => word.split('/').pop() ?? word;

/** Token-prefix match: rule "git status" matches "git status -s"; a trailing * on the last token is a prefix. */
export function matchesRule(words: string[], rule: string): boolean {
  const ruleWords = tokens(rule.replace(/:\*$/, ''));
  if (ruleWords.length === 0 || words.length < ruleWords.length) return false;
  return ruleWords.every((r, i) => {
    const w = i === 0 ? base(words[i] as string) : (words[i] as string);
    if (i === ruleWords.length - 1 && r.endsWith('*')) return w.startsWith(r.slice(0, -1));
    return w === r;
  });
}

/** The first deny rule any part of the command matches. A tripwire against accidents, not a security boundary. */
export function deniedBy(command: string, deny: readonly string[]): string | undefined {
  for (const segment of splitSegments(command)) {
    const words = tokens(segment);
    const rule = deny.find((r) => matchesRule(words, r) || segment.replace(/\s+/g, '').startsWith(r.replace(/\s+/g, '')) && /[^\w\s*-]/.test(r));
    if (rule) return rule;
  }
  return undefined;
}

/**
 * True only for commands that are plainly read-only: every part matches an allow rule, with
 * no substitution, expansion, redirection, risky flag, or path outside the jail.
 */
export function isAutoApproved(command: string, allow: readonly string[], cwd: string, jail: Jail): boolean {
  if (allow.length === 0 || !command.trim()) return false;
  // Blanks that are blanks here and part of a word for a shell (a no-break space, a vertical tab).
  if (/[^\S \t]/.test(command)) return false;
  const plain = withoutStderrMerge(command);
  if (/[`$><]/.test(plain)) return false;
  if (hiddenExpansion(command)) return false;
  for (const segment of splitSegments(plain)) {
    const words = tokens(segment);
    const globs = GLOB.test(unquoted(segment) ?? segment);
    // The program must be named plainly: /tmp/x/cat is whatever someone put there, not cat.
    if ((words[0] ?? '').includes('/')) return false;
    if (!allow.some((rule) => matchesRule(words, rule))) return false;
    for (const word of words.slice(1)) {
      if (UNSAFE_FLAG_PREFIXES.some((p) => word.startsWith(p)) || FOLLOWS_LINKS[words[0] ?? '']?.test(word)) return false;
      let candidates = [word];
      if (word.startsWith('--')) {
        const eq = word.indexOf('=');
        candidates = eq >= 0 ? [word.slice(eq + 1)] : [];
      } else if (word.startsWith('-')) {
        // A value can follow a flag directly too, also behind other flags (-f/etc/passwd, -rf/etc/passwd): check it like any path.
        candidates = Array.from({ length: Math.max(0, word.length - 2) }, (_, i) => word.slice(i + 2));
      }
      // A wildcard in a flag's own name can become any flag a file is named after.
      if (globs && word.startsWith('-') && GLOB.test(word.startsWith('--') ? (word.split('=')[0] as string) : word)) return false;
      // Every word is checked as a path, not only ones with a slash: a plain name can be a symlink
      // out of the workspace, and a glob can expand to one (found by the property test).
      if (!candidates.every((c) => insideJail(c, cwd, jail, globs))) return false;
    }
  }
  return true;
}

const GLOB = /[*?[]/;

/** `globs`: its part of the command has glob characters outside quotes, so words with them are checked as patterns too. */
function insideJail(word: string, cwd: string, jail: Jail, globs: boolean): boolean {
  if (!jail.restricted) return true;
  try {
    jail.resolve(word, { cwd });
    if (!globs || !GLOB.test(word)) return true;
    // Looking these up here holds up everything else, so a pattern that needs long is for a person to judge.
    const steps = word.split('/').filter((part) => GLOB.test(part));
    if (steps.length > 2 || steps.some((part) => part.includes('**') || part.split('*').length > 3)) return false;
    // Every step of the pattern counts, not only its end: `*/` and `*/x` go through whatever `*` matches.
    let prefix = word.startsWith('/') ? '/' : '';
    for (const part of word.split('/').filter(Boolean)) {
      // `.*` matches `..` in sh and bash.
      if (part.startsWith('.') && GLOB.test(part)) return false;
      prefix += part;
      if (GLOB.test(prefix)) {
        for (const match of globSync(prefix, { cwd })) {
          if (match.startsWith('-') && !/^[./]/.test(word)) return false; // a file named --pre=x would be read as a flag
          jail.resolve(match, { cwd });
        }
      }
      prefix += '/';
    }
    return true;
  } catch {
    return false;
  }
}

/** `sleep N` with N ≥ 2 as the first command: waiting in the foreground only burns the turn. */
export function isBlockingSleep(command: string): boolean {
  const words = tokens(splitSegments(command)[0] ?? '');
  if (words.length < 2 || base(words[0] as string) !== 'sleep') return false;
  const n = Number.parseFloat((words[1] as string).replace(/s$/, ''));
  return Number.isFinite(n) && n >= 2;
}

/** Keeps the start and end of long output, dropping the middle. */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n... [${text.length - 2 * half} chars truncated] ...\n\n${text.slice(text.length - half)}`;
}
