import { token } from '@oneagento/kernel';
import type { PeerConversations } from './conversations.ts';
import type { P2pNetwork } from './network.ts';
import type { P2pStore } from './store.ts';

export const P2P_NETWORK = token<P2pNetwork>('p2p-network');
export const P2P_STORE = token<P2pStore>('p2p-store');
export const P2P_CONVERSATIONS = token<PeerConversations>('p2p-conversations');
