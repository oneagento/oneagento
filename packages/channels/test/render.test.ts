import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@oneagento/contracts';
import { render } from '../src/render.ts';

describe('render: files in tool results', () => {
  it('sends a file a tool produced, but not an image meant only for the model (read_image)', () => {
    const event = {
      type: 'tool.result',
      payload: {
        callId: 'c1', name: 'x', status: 'ok',
        content: [
          { type: 'media', mediaId: 'med_sent', mime: 'image/png', kind: 'image', filename: 'chart.png' },
          { type: 'media', mediaId: 'med_seen', mime: 'image/png', kind: 'image', filename: 'looked-at.png', inline: true, deliver: false },
        ],
      },
    } as unknown as EngineEvent;
    const intents = render(event, { showToolCalls: false, load: async () => undefined });
    expect(intents.map((i) => (i.kind === 'file' ? i.mediaId : i.kind))).toEqual(['med_sent']);
  });
});
