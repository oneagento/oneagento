/** The parts of a browser page used here; this package is also loaded where there is none. */
export const page = globalThis as unknown as {
  location: { href: string; assign(address: string): void };
  history?: { replaceState(state: unknown, title: string, address?: string): void };
};

/** What the browser keeps for the time between two visits. */
interface Kept {
  token: string;
  expiresAt: number;
  renewalToken: string;
}
export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface AgentoLoginOptions {
  /** Where the agent listens, e.g. https://agent.example.com */
  baseUrl: string;
  /** The page to come back to. Default: the page that is open now. */
  returnTo?: () => string;
  /** Default: `localStorage`, so that a person stays signed in. With `sessionStorage` a closed tab signs out. */
  storage?: Store;
  fetch?: typeof fetch;
  /** Leaves the page. For tests. */
  open?: (address: string) => void;
}

/** `none`: this visit is not the end of a sign-in. The others are the reasons the agent gives. */
export type LoginResult = 'signed_in' | 'none' | 'cancelled' | 'failed' | 'unavailable' | 'not_allowed';

/** A token that ends sooner than this is renewed before it is used. */
const RENEW_BEFORE_MS = 60_000;

export const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A secret of this browser, and what is shown of it to begin with. */
export async function newSecret(): Promise<{ secret: string; challenge: string }> {
  if (!globalThis.crypto?.subtle) throw new Error('signing in needs an https page (or one on this computer)');
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { secret, challenge: base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)))) };
}

/**
 * "Sign in with Google" in a browser page:
 *
 *   const login = createAgentoLogin({ baseUrl });
 *   await login.finish();                              // when the page loads
 *   button.onclick = () => login.start('google');
 *   fetch(url, { headers: { authorization: `Bearer ${await login.token()}` } });
 */
export function createAgentoLogin(options: AgentoLoginOptions) {
  const base = options.baseUrl.replace(/\/+$/, '');
  const store = options.storage ?? localStorage;
  const request = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const TOKENS = `agento_login:${base}`;
  const SECRET = `agento_login_secret:${base}`;

  const read = (): Kept | undefined => {
    try {
      const kept = JSON.parse(store.getItem(TOKENS) ?? 'null') as Kept | null;
      return kept && typeof kept.token === 'string' && typeof kept.renewalToken === 'string' ? kept : undefined;
    } catch {
      return undefined;
    }
  };
  const post = (path: string, body: unknown) => request(`${base}/api/v2/auth/login/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const keep = ({ token, expiresAt, renewalToken }: Kept) => store.setItem(TOKENS, JSON.stringify({ token, expiresAt, renewalToken }));
  /** One tab renews at a time; the others then find the new token in the storage. */
  const alone = <T>(what: () => Promise<T>): Promise<T> => (typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(TOKENS, what) as Promise<T> : what());
  let renewing: Promise<string | undefined> | undefined;

  async function renew(refused?: string): Promise<string | undefined> {
    const kept = read();
    if (!kept) return undefined;
    if (kept.expiresAt - Date.now() > RENEW_BEFORE_MS && kept.token !== refused) return kept.token; // another tab was faster
    let res: Response | undefined;
    try {
      res = await post('renew', { renewalToken: kept.renewalToken });
    } catch {
      // no answer: see below
    }
    if (res?.ok) {
      const fresh = (await res.json()) as Kept;
      keep(fresh);
      return fresh.token;
    }
    if (res?.status === 401) {
      store.removeItem(TOKENS);
      return undefined;
    }
    // Nobody can tell now. The old token may still do for a moment, and the sign-in is not over.
    if (kept.expiresAt > Date.now() && kept.token !== refused) return kept.token;
    throw new Error('the agent does not answer; the sign-in is kept');
  }

  return {
    /** The buttons to show. */
    async providers(): Promise<{ id: string; label: string }[]> {
      const res = await request(`${base}/api/v2/auth/login`);
      return res.ok ? ((await res.json()) as { providers: { id: string; label: string }[] }).providers : [];
    },

    /** Leaves the page for the login provider. */
    async start(provider: string): Promise<void> {
      const { secret, challenge } = await newSecret();
      // Only this browser has it, so a code that somebody else gets hold of is worth nothing.
      store.setItem(SECRET, secret);
      const back = (options.returnTo?.() ?? page.location.href).split('#')[0] ?? '';
      const address = `${base}/login/${encodeURIComponent(provider)}?${new URLSearchParams({ return_to: back, challenge }).toString()}`;
      if (options.open) options.open(address);
      else page.location.assign(address);
    },

    /** Call it when the page loads. Takes the answer of a sign-in out of the address and stores the tokens. */
    async finish(address: string = page.location.href): Promise<LoginResult> {
      const given = new URLSearchParams(address.split('#')[1] ?? '');
      const code = given.get('agento_login');
      const error = given.get('agento_login_error');
      if (!code && !error) return 'none';
      page.history?.replaceState(null, '', address.split('#')[0]);
      const secret = store.getItem(SECRET);
      store.removeItem(SECRET);
      if (error) return (['cancelled', 'unavailable', 'not_allowed'] as const).find((e) => e === error) ?? 'failed';
      if (!code || !secret) return 'failed';
      const res = await post('token', { code, verifier: secret });
      if (!res.ok) return res.status === 401 ? 'failed' : 'unavailable';
      keep((await res.json()) as Kept);
      return 'signed_in';
    },

    get signedIn(): boolean {
      return read() !== undefined;
    },

    /**
     * The token for the next request, renewed when it is about to end. Undefined when nobody is signed in (any more).
     * `refused`: a token the agent just answered 401 to; then a new one is asked for even if the old looks good.
     */
    token(refused?: string): Promise<string | undefined> {
      const kept = read();
      if (!kept) return Promise.resolve(undefined);
      if (kept.expiresAt - Date.now() > RENEW_BEFORE_MS && kept.token !== refused) return Promise.resolve(kept.token);
      return (renewing ??= alone(() => renew(refused)).finally(() => (renewing = undefined)));
    },

    /** False when the agent could not be told, so the sign-in still stands there. */
    async signOut(everywhere = false): Promise<boolean> {
      const kept = read();
      store.removeItem(TOKENS);
      if (!kept) return true;
      return post('sign-out', { renewalToken: kept.renewalToken, everywhere }).then((r) => r.ok, () => false);
    },
  };
}
export type AgentoLogin = ReturnType<typeof createAgentoLogin>;
