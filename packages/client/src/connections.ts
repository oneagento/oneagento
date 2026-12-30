import { newSecret, page } from './login.ts';
import type { Store } from './login.ts';

export interface AgentoConnection {
  service: string;
  title: string;
  connected: boolean;
  connectedAt?: number;
}

export interface AgentoConnectionsOptions {
  /** Where the agent listens, e.g. https://agent.example.com */
  baseUrl: string;
  /** A request to the agent as the signed-in person: adds their token, e.g. `login.token()`. */
  fetch: (address: string, init?: RequestInit) => Promise<Response>;
  /** The page to come back to. Default: the page that is open now. */
  returnTo?: () => string;
  /** Default: `sessionStorage`. */
  storage?: Store;
  /** Leaves the page. For tests. */
  open?: (address: string) => void;
}

/** `none`: this visit is not the end of connecting an account. */
export type ConnectResult = { result: 'connected'; title: string } | { result: 'none' | 'cancelled' | 'failed' };

/**
 * "Connect Google Calendar" in a browser page:
 *
 *   const connections = createAgentoConnections({ baseUrl, fetch: asThePerson });
 *   await connections.finish();                               // when the page loads, after login.finish()
 *   button.onclick = () => connections.connect('google_calendar', approvalId);
 */
export function createAgentoConnections(options: AgentoConnectionsOptions) {
  const base = options.baseUrl.replace(/\/+$/, '');
  const api = `${base}/api/v2/connections`;
  const store = options.storage ?? sessionStorage;
  const SECRET = `agento_connect_secret:${base}`;
  const post = (address: string, body: unknown) => options.fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const problem = async (res: Response) => new Error(((await res.json().catch(() => ({}))) as { detail?: string }).detail ?? `the agent answered with HTTP ${res.status}`);

  return {
    /** What this person can connect, and what they have connected. */
    async list(): Promise<AgentoConnection[]> {
      const res = await options.fetch(api);
      if (res.status === 403) return []; // this person may not connect accounts
      if (!res.ok) throw await problem(res);
      return ((await res.json()) as { connections: AgentoConnection[] }).connections;
    },

    /** Leaves the page for the other service. `approvalId`: the waiting step this is for; it runs afterwards. */
    async connect(service: string, approvalId?: string): Promise<void> {
      const { secret, challenge } = await newSecret();
      const returnTo = (options.returnTo?.() ?? page.location.href).split('#')[0] ?? '';
      const res = await post(`${api}/${encodeURIComponent(service)}`, { returnTo, challenge, ...(approvalId ? { approvalId } : {}) });
      if (!res.ok) throw await problem(res);
      const { url } = (await res.json()) as { url: string };
      // Only this browser has it, so a link that is sent on to somebody else connects nothing.
      store.setItem(SECRET, secret);
      if (options.open) options.open(url);
      else page.location.assign(url);
    },

    /** Call it when the page loads and the person is signed in. Takes the answer out of the address. */
    async finish(address: string = page.location.href): Promise<ConnectResult> {
      const given = new URLSearchParams(address.split('#')[1] ?? '');
      const code = given.get('agento_connect');
      const error = given.get('agento_connect_error');
      if (!code && !error) return { result: 'none' };
      page.history?.replaceState(null, '', address.split('#')[0]);
      const secret = store.getItem(SECRET);
      store.removeItem(SECRET);
      if (error) return { result: error === 'cancelled' ? 'cancelled' : 'failed' };
      if (!code || !secret) return { result: 'failed' };
      const res = await post(`${api}/finish`, { code, verifier: secret });
      return res.ok ? { result: 'connected', title: ((await res.json()) as { title: string }).title } : { result: 'failed' };
    },

    /** Deletes the key at the agent. False when there was none. */
    async disconnect(service: string): Promise<boolean> {
      const res = await options.fetch(`${api}/${encodeURIComponent(service)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw await problem(res);
      return res.ok;
    },
  };
}
export type AgentoConnections = ReturnType<typeof createAgentoConnections>;
