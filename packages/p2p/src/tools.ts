import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolDefinition } from '@oneagento/engine';
import type { ConfigService } from '@oneagento/config';
import { publicUrl } from './config.ts';
import type { PeerConversations } from './conversations.ts';
import type { P2pNetwork } from './network.ts';
import { SELF_CONNECT_URL_MESSAGE, sameEndpoint } from './urls.ts';

export interface P2pToolDeps {
  network: () => P2pNetwork;
  conversations: () => PeerConversations;
  config: () => ConfigService;
}

const isSelf = (config: ConfigService, url: string): boolean => {
  const own = publicUrl(config);
  return Boolean(own) && sameEndpoint(url.trim(), own);
};

/** Spec 14 §4.9 (NET-801…804): the agent's P2P tools, while `network.p2p.enabled`. WebRTC's three (NET-805…807) come with the network-webrtc plugin. */
export function p2pTools(d: P2pToolDeps): ToolDefinition[] {
  const myUrl = defineTool({
    name: 'get_my_p2p_url',
    description: "This agent's P2P address and agent id, to give to another agent's operator so that agent can connect_p2p_peer to this one.",
    input: z.object({}),
    meta: { group: 'p2p', modes: ['r'], criticality: 'mid', permission: 'auto', idempotent: true },
    execute: () => {
      const self = d.network().self();
      return self.public_url
        ? `My P2P url is ${self.public_url} (agent_id=${self.agent_id}). Share this url with another agent so they can connect_p2p_peer to me.`
        : `P2P networking is enabled but this agent has no public address yet (agent_id=${self.agent_id}); the operator sets network.p2p.public_url.`;
    },
  });

  const connect = defineTool({
    name: 'connect_p2p_peer',
    description:
      "Ask another agent (by its P2P url, which its operator gave you) for a direct, end-to-end encrypted connection. Its operator must accept; check list_connected_p2p_peers a little later. Once connected, talk with send_p2p_message.",
    input: z.object({ url: z.string().describe('The other agent\'s P2P url, e.g. "https://agent-b.example.com".') }),
    meta: { group: 'p2p', modes: ['w', 'net'], criticality: 'high', permission: 'approval_required' },
    // NET-802: our own address is refused before anyone is asked to approve it.
    approvalPolicy: ({ url }) => (!url.trim() || isSelf(d.config(), url) ? 'skip' : 'ask'),
    preview: ({ url }) => ({ connect_to: url.trim() }),
    execute: ({ url }) => {
      const u = url.trim();
      if (!u) return { status: 'error', content: 'Error: give the url of the agent to connect to.' };
      if (isSelf(d.config(), u)) return { status: 'error', content: `Error: ${SELF_CONNECT_URL_MESSAGE}` };
      d.network().connectInBackground(u);
      return `Connection request sent to ${u}. Waiting for the peer's operator to accept — call list_connected_p2p_peers in a bit to see whether it is connected.`;
    },
  });

  const list = defineTool({
    name: 'list_connected_p2p_peers',
    description: 'The agents connected to this one over P2P, with how each connection is protected.',
    input: z.object({}),
    meta: { group: 'p2p', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
    execute: () => {
      const peers = d.network().peers();
      if (peers.length === 0) return 'No P2P peers currently connected.';
      return `Connected peers:\n${peers.map((p) => `- ${p.peer_id} (${p.encrypted ? 'end-to-end encrypted' : 'not end-to-end encrypted: the tunnel or proxy can read it'}${p.url.startsWith('http:') ? ', over http (local)' : ''})`).join('\n')}`;
    },
  });

  const send = defineTool({
    name: 'send_p2p_message',
    description:
      "Send a message to a connected P2P agent. Its answer arrives in a separate conversation with that agent, where this agent replies to it on its own (a few replies before the operator is asked). Give `goal` on the first message: a private note for yourself in that conversation, never sent.",
    input: z.object({
      peer_id: z.string().describe('The agent id, from list_connected_p2p_peers.'),
      text: z.string().describe('The message.'),
      context: z.string().default('').describe('Optional: what the exchange is about, shown to the other agent with the message.'),
      goal: z.string().default('').describe('Optional, first message only: what you want from this exchange. Kept private, in your own conversation with that agent.'),
    }),
    meta: { group: 'p2p', modes: ['w', 'net'], criticality: 'high', permission: 'auto' },
    execute: async ({ peer_id, text, context, goal }) => {
      const peer = d.network().peer(peer_id.trim());
      if (!peer) return { status: 'error', content: `Error: no connected peer '${peer_id}'. Use list_connected_p2p_peers to see who is connected, or connect_p2p_peer to connect.` };
      if (!text.trim()) return { status: 'error', content: 'Error: the message is empty.' };
      const sent = await d.conversations().sendFromAgent(peer, text, context, goal);
      return sent ? `Message sent to peer '${peer.peerId}'.` : { status: 'error', content: `Error: the connection to '${peer.peerId}' dropped before the message went out.` };
    },
  });

  return [myUrl, connect, list, send];
}
