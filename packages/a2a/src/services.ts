import { token } from '@oneagento/kernel';
import type { A2aClientStore } from './clients.ts';
import type { A2aOAuth } from './oauth.ts';

/** Both A2A OAuth tables: who may call us, and our credentials for calling others. */
export const A2A_CLIENTS = token<A2aClientStore>('a2a-clients');
/** The authorization server and connection protocol. */
export const A2A_OAUTH = token<A2aOAuth>('a2a-oauth');
