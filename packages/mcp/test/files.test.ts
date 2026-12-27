import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationStore, LocalBlobStore, MediaStore, migrate, openDb } from '@oneagento/store';
import type { BlobStore, Db } from '@oneagento/store';
import type { ToolContext } from '@oneagento/engine';
import { testDsn } from '@oneagento/testkit';
import { keepFiles } from '../src/files.ts';

const b64 = (bytes: number[] | string) => Buffer.from(bytes as string).toString('base64');
const PNG = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let dir: string;
let db: Db;
let media: MediaStore;
let ctx: ToolContext;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agento-mcp-files-'));
  db = openDb({ dsn: testDsn() });
  await migrate(db);
  const session = await new ConversationStore(db).createSession({ agent: 'assistant', surface: 'api', ownerUserId: 'ann' });
  media = new MediaStore(db, new LocalBlobStore(dir));
  ctx = { session: { id: session.id, ownerUserId: 'ann' }, turnId: undefined } as unknown as ToolContext;
});
afterEach(async () => {
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

describe('pictures and files in MCP results', () => {
  it('shows a picture to the model, keeps it with the conversation and does not send it to the person', async () => {
    const { items, parts } = await keepFiles([{ type: 'image', data: PNG, mimeType: 'image/png' }, { type: 'text', text: 'a chart' }], ctx, media);
    expect(parts).toMatchObject([{ type: 'media', kind: 'image', mime: 'image/png', filename: 'image-1.png', inline: true, deliver: false }]);
    const id = (parts[0] as { mediaId: string }).mediaId;
    expect(items).toEqual([{ type: 'text', text: `[attachment ${id}: image-1.png (image/png, 8 bytes)]` }, { type: 'text', text: 'a chart' }]);
    expect(await media.get(id)).toMatchObject({ ownerUserId: 'ann', direction: 'outbound' });
  });

  // TST-0227 TST-0230
  it('keeps sounds and binary resources as attachments, and leaves text resources as text', async () => {
    const { items, parts } = await keepFiles([
      { type: 'audio', data: b64('sound'), mimeType: 'audio/wav' },
      { type: 'resource', resource: { uri: 'file:///reports/q3.pdf?x=1', blob: b64('%PDF'), mimeType: 'application/pdf' } },
      { type: 'resource', resource: { uri: 'file:///a.txt', text: 'words' } },
    ], ctx, media);
    expect(parts).toMatchObject([{ kind: 'audio', filename: 'audio-1.wav', inline: false }, { kind: 'file', filename: 'q3.pdf', inline: false }]);
    expect(items[2]).toMatchObject({ resource: { text: 'words' } });
  });

  // TST-0231
  it('goes by the bytes, not the label: what is not a picture is never shown as one', async () => {
    const { parts } = await keepFiles([{ type: 'image', data: b64('<html>'), mimeType: 'image/png' }, { type: 'image', data: PNG, mimeType: 'image/jpeg' }], ctx, media);
    expect(parts).toMatchObject([{ kind: 'file', mime: 'application/octet-stream', inline: false }, { mime: 'image/png', inline: true }]);
  });

  it('leaves out what is empty, too large or too many, and says so', async () => {
    const many = Array.from({ length: 11 }, () => ({ type: 'image', data: PNG, mimeType: 'image/png' }));
    const first = await keepFiles(many, ctx, media);
    expect(first.parts).toHaveLength(10);
    expect(first.items[10]?.text).toContain('only the first 10 files');
    const second = await keepFiles([{ type: 'image', data: '!!', mimeType: 'image/png' }, { type: 'image', data: 'A'.repeat(28_000_000), mimeType: 'image/png' }], ctx, media);
    expect(second.parts).toEqual([]);
    expect(second.items.map((i) => i.text)).toEqual(['[image (image/png) left out: it was empty]', '[image (image/png) left out: larger than 20 MB]']);
  });

  // TST-0228
  it('a file that cannot be stored does not fail a call that already ran', async () => {
    const full = { put: () => Promise.reject(new Error('disk full')) } as unknown as BlobStore;
    const { items, parts } = await keepFiles([{ type: 'image', data: PNG, mimeType: 'image/png' }], ctx, new MediaStore(db, full));
    expect(parts).toEqual([]);
    expect(items[0]?.text).toBe('[image (image/png) could not be stored: disk full]');
  });

  // TST-0224
  it('without a database the model is told the picture was left out', async () => {
    const items = [{ type: 'image', data: PNG, mimeType: 'image/png' }];
    expect(await keepFiles(items, ctx, undefined)).toEqual({ items, parts: [] });
  });
});
