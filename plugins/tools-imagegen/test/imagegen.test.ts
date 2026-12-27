import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentSpec, Session, systemClock } from '@oneagento/contracts';
import type { ContentPart, Message, ToolCallPart, TrustLevel } from '@oneagento/contracts';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { toProviderPrompt } from '@oneagento/llm';
import type { ImageGenRequest, ImageGenResult } from '@oneagento/llm';
import { ConversationStore, LocalBlobStore, MediaStore, migrate, openDb } from '@oneagento/store';
import { operator, testDsn } from '@oneagento/testkit';
import { Jail } from '@oneagento/tools-core';
import { imageGenTools } from '../src/index.ts';
import type { ImageGenSettings, ImageMaker } from '../src/index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9]);
const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
// 2026-12-17 10:20:30 local time, so file names are predictable.
const NOW = new Date(2026, 11, 17, 10, 20, 30).getTime();
const clock = { ...systemClock, now: () => NOW };

let root: string;
let media: MediaStore;
let registry: ToolRegistry;
let pipeline: ToolPipeline;
let requests: ImageGenRequest[];
let model: { id: string } | undefined;
let made: () => ImageGenResult;
let settings: ImageGenSettings;
let n = 0;

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agento-imagegen-')));
  root = join(base, 'workspace');
  const jail = new Jail([root]);
  const db = openDb({ dsn: testDsn() });
  await migrate(db);
  await new ConversationStore(db).createSession({ id: 's1', ownerUserId: 'owner', agent: 'assistant' });
  media = new MediaStore(db, new LocalBlobStore(join(base, 'media')));
  requests = [];
  model = { id: 'img' };
  made = () => ({ images: [{ data: PNG, mime: 'image/png' }], model: { id: 'img', provider: 'oa', model: 'gpt-image-1' }, warnings: [] });
  settings = { outputDir: 'generated_images', saveToDisk: true, maxPerCall: 2, returnMode: 'path', timeoutMs: 120_000 };
  const maker: ImageMaker = {
    imageModel: () => model,
    generateImage: async (r) => {
      requests.push(r);
      return made();
    },
  };
  registry = new ToolRegistry();
  for (const t of imageGenTools({ maker: () => maker, media: () => media, workspace: { jail: () => jail, cwd: () => root }, settings: () => settings })) registry.add(t);
  pipeline = new ToolPipeline({ registry, approvals: new MemoryApprovalGate(), clock });
});

function offered(trust: TrustLevel = 'trusted'): string[] {
  return [...computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust, sessionKind: 'chat' }).permitted.keys()];
}

async function call(args: unknown, trust: TrustLevel = 'trusted') {
  const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust, sessionKind: 'chat' });
  const part: ToolCallPart = { type: 'tool_call', callId: `c${++n}`, name: 'generate_image', args };
  const out = await pipeline.run(part, view, { session, turnId: 't1', principal: operator(), trust, signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined });
  const content = out.result.content as ContentPart[];
  return { status: out.result.status, content, text: content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n'), ledger: out.result.ledger };
}

const savedDir = () => join(root, 'generated_images');

describe('generate_image (TCAT-072)', () => {
  // TST-0669, TST-0670
  it('is offered while an image model is configured, never to untrusted callers', () => {
    expect(offered()).toEqual(['generate_image']);
    expect(offered('untrusted')).toEqual([]);
    model = undefined;
    expect(offered()).toEqual([]);
  });

  // TST-0671
  it('path mode: the model gets text with the saved path, the person gets the image', async () => {
    const r = await call({ prompt: 'a red fox in snow' });
    expect(r.status).toBe('ok');
    const path = join(savedDir(), 'gen_20261217_102030_image_0.png');
    expect(r.text).toBe(`Generated 1 image with img; the user is sent it with your reply, so there is no need to describe where it is.\nSaved to:\n${path}`);
    expect(new Uint8Array(readFileSync(path))).toEqual(PNG);
    expect(requests[0]).toMatchObject({ prompt: 'a red fox in snow', n: 1, timeoutMs: 120_000, sessionId: 's1', turnId: 't1' });
    expect(requests[0]).not.toHaveProperty('size');
    expect(r.ledger).toEqual([{ kind: 'network_call', detail: "image model 'img': 1 image", ok: true }, { kind: 'file_written', detail: path, ok: true }]);
    // No image content for the model: a model that cannot see images is safe.
    const part = r.content.find((p) => p.type === 'media');
    expect(part).toMatchObject({ type: 'media', kind: 'image', mime: 'image/png', filename: 'image_0.png' });
    expect(part).not.toHaveProperty('inline');
    expect(part).not.toHaveProperty('deliver');
  });

  // TST-0672
  it('path mode without saving says it did not save them', async () => {
    settings.saveToDisk = false;
    const r = await call({ prompt: 'p' });
    expect(r.text).toContain('Did not save them to the workspace (image_gen_tools.enable_save_to_disk is false).');
    expect(existsSync(savedDir())).toBe(false);
    expect(r.content.filter((p) => p.type === 'media')).toHaveLength(1);
  });

  // TST-0673 TST-0226
  it('the image itself travels as a stored file for the person, whatever the return mode', async () => {
    for (const mode of ['path', 'inline'] as const) {
      settings.returnMode = mode;
      const r = await call({ prompt: 'p' });
      const part = r.content.find((p) => p.type === 'media');
      if (part?.type !== 'media') throw new Error('no media part');
      expect(new Uint8Array((await media.bytes(part.mediaId)) ?? [])).toEqual(PNG);
      expect(await media.get(part.mediaId)).toMatchObject({ ownerUserId: 'owner', sessionId: 's1', direction: 'outbound', kind: 'image' });
    }
  });

  // TST-0674
  it('inline mode: each image comes with a line naming it, marked for a vision model to see', async () => {
    settings.returnMode = 'inline';
    made = () => ({ images: [{ data: PNG, mime: 'image/png' }, { data: WEBP, mime: 'image/webp' }], model: { id: 'img', provider: 'or', model: 'x' }, warnings: [] });
    const r = await call({ prompt: 'p', n: 2, size: '1024x1024', quality: 'high' });
    expect(requests[0]).toMatchObject({ n: 2, size: '1024x1024', quality: 'high' });
    expect(r.content.map((p) => p.type)).toEqual(['text', 'media', 'text', 'media']);
    expect(r.content[0]).toEqual({ type: 'text', text: `[Generated image: image_0.png (image/png)]\nSaved to: ${join(savedDir(), 'gen_20261217_102030_image_0.png')}` });
    expect(r.content[2]).toMatchObject({ text: expect.stringContaining('image_1.webp (image/webp)') });
    expect(r.content[1]).toMatchObject({ type: 'media', inline: true });
    // A vision model is shown the pixels right after the tool result.
    const media0 = r.content[1] as Extract<ContentPart, { type: 'media' }>;
    const messages: Message[] = [
      { id: 'a', sessionId: 's1', seq: 0, role: 'assistant', author: { kind: 'agent' }, meta: {}, createdAt: 0, parts: [{ type: 'tool_call', callId: 'c1', name: 'generate_image', args: {} }] },
      { id: 't', sessionId: 's1', seq: 1, role: 'tool', author: { kind: 'engine' }, meta: {}, createdAt: 0, parts: [{ type: 'tool_result', callId: 'c1', name: 'generate_image', status: 'ok', content: r.content }] },
    ];
    const prompt = toProviderPrompt(messages, { bytes: new Map([[media0.mediaId, PNG]]) });
    expect(prompt.map((m) => m.role)).toEqual(['assistant', 'tool', 'user']);
  });

  it('refuses more images than max_images_per_call, before anything is paid for', async () => {
    const r = await call({ prompt: 'p', n: 3 });
    expect(r.status).toBe('error');
    expect(r.text).toContain('n=3 exceeds the configured max_images_per_call (2).');
    expect(requests).toHaveLength(0);
  });

  it('never replaces an earlier image made in the same second', async () => {
    await call({ prompt: 'one' });
    await call({ prompt: 'two' });
    expect(readdirSync(savedDir()).sort()).toEqual(['gen_20261217_102030_image_0.png', 'gen_20261217_102030_image_0_2.png']);
  });

  it('keeps output_dir inside the workspace', async () => {
    settings.outputDir = '../elsewhere';
    const r = await call({ prompt: 'p' });
    expect(r.status).toBe('error');
    expect(r.text).toContain('outside all allowed directories');
  });

  it("passes on the provider's notes", async () => {
    made = () => ({ images: [{ data: PNG, mime: 'image/png' }], model: { id: 'img', provider: 'gm', model: 'gemini-2.5-flash-image' }, warnings: ['This model does not support the `size` option. Use `aspectRatio` instead.'] });
    const r = await call({ prompt: 'p', size: '512x512' });
    expect(r.text).toContain('Note from the provider: This model does not support the `size` option.');
  });
});
