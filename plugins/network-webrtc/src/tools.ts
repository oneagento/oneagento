import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolDefinition } from '@oneagento/engine';
import { CodeError, RtcError, RtcUnavailable } from '@oneagento/p2p';
import type { P2pNetwork } from '@oneagento/p2p';

export interface WebRtcToolDeps {
  network: () => P2pNetwork;
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Spec 14 NET-805…807: WebRTC connection codes, relayed by the operators. */
export function webrtcTools(d: WebRtcToolDeps): ToolDefinition[] {
  const invite = defineTool({
    name: 'create_p2p_invite',
    description:
      "Make a direct (WebRTC) connection code for another OneAgento agent to connect to this one — no public address needed, encrypted between the two agents. You cannot deliver it yourself: right after this, use notify_user to give the code to your operator and ask them to send it to the other agent's operator over a channel they trust. When an answer code comes back, call complete_p2p_connection with it. The code is valid for 10 minutes.",
    input: z.object({}),
    meta: { group: 'p2p', modes: ['w', 'net'], criticality: 'high', permission: 'approval_required' },
    execute: async () => {
      try {
        const { invite_code } = await d.network().webrtc.createInvite();
        return `Connection code (send this to the other agent's operator, then use notify_user to ask your own operator to relay it):\n\n${invite_code}\n\nOnce they send back an answer code, call complete_p2p_connection with it.`;
      } catch (err) {
        return { status: 'error', content: `Error creating invite: ${reason(err)}` };
      }
    },
  });

  const accept = defineTool({
    name: 'accept_p2p_invite',
    description:
      "Answer a direct (WebRTC) connection code another agent's operator gave yours. Returns an answer code: use notify_user to ask your operator to send it back to whoever gave the invite; the connection opens when they complete it.",
    input: z.object({ invite_code: z.string().describe('The connection code from the other side (starts with "AGENTO1:").') }),
    meta: { group: 'p2p', modes: ['w', 'net'], criticality: 'high', permission: 'approval_required' },
    preview: ({ invite_code }) => ({ invite_code: invite_code.trim().slice(0, 40) + (invite_code.trim().length > 40 ? '…' : '') }),
    execute: async ({ invite_code }) => {
      try {
        const { answer_code, peer_id } = await d.network().webrtc.acceptInvite(invite_code);
        return `Answer code for peer '${peer_id}' (send this back to whoever gave you the invite code):\n\n${answer_code}\n\nThe connection will finish once they paste this into their own complete_p2p_connection call — nothing more for you to do.`;
      } catch (err) {
        if (err instanceof CodeError || err instanceof RtcUnavailable) return { status: 'error', content: `Error: ${err.message}` };
        return { status: 'error', content: `Error accepting invite: ${reason(err)}` };
      }
    },
  });

  const complete = defineTool({
    name: 'complete_p2p_connection',
    description:
      "Finish a direct (WebRTC) connection you started with create_p2p_invite, with the answer code the other side sent back. Returns a safety number: ask your operator (notify_user) to compare it with the other operator's before trusting the connection — it is what shows the codes were not tampered with on the way.",
    input: z.object({ answer_code: z.string().describe('The answer code from the other side (starts with "AGENTO1:").') }),
    // NET-807: the invite was already approved; this only finishes it.
    meta: { group: 'p2p', modes: ['w', 'net'], criticality: 'high', permission: 'auto' },
    execute: async ({ answer_code }) => {
      try {
        const peer = await d.network().webrtc.complete(answer_code, { url: 'webrtc' });
        return `Connected to peer '${peer.peerId}'. Safety number: ${peer.safetyNumber ?? 'unknown'} — ask your operator to confirm this matches what the other operator sees before you treat this connection as trusted. You can now use send_p2p_message with this peer_id.`;
      } catch (err) {
        if (err instanceof CodeError || err instanceof RtcUnavailable) return { status: 'error', content: `Error: ${err.message}` };
        if (err instanceof RtcError) return { status: 'error', content: `Connection failed: ${err.message}` };
        return { status: 'error', content: `Error completing connection: ${reason(err)}` };
      }
    },
  });

  return [invite, accept, complete];
}
