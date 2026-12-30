import { extname } from 'node:path';
import { newId } from '@oneagento/contracts';
import type { ContentPart } from '@oneagento/contracts';
import type { BlobStore } from './blob.ts';
import type { Db } from './driver.ts';
import type { MediaTable } from './schema.ts';

export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface MediaItem {
  id: string;
  sessionId?: string;
  ownerUserId: string;
  turnId?: string;
  kind: MediaKind;
  mime: string;
  filename: string;
  size: number;
  sha256: string;
  direction: 'inbound' | 'outbound';
  createdAt: number;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html',
  '.zip': 'application/zip', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function guessMime(filename: string): string {
  return MIME_BY_EXT[extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

export function kindOf(mime: string): MediaKind {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'file';
}

/** A filename safe to show and to put in a Content-Disposition header. Never used as a path. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // Control characters and characters that are special in file systems or headers become '_'.
  const cleaned = [...base].map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 || '"<>|:*?'.includes(ch) ? '_' : ch)).join('').trim().slice(0, 200);
  return cleaned || 'file';
}

const toItem = (r: MediaTable): MediaItem => ({
  id: r.id, ...(r.session_id ? { sessionId: r.session_id } : {}), ownerUserId: r.owner_user_id, ...(r.turn_id ? { turnId: r.turn_id } : {}),
  kind: r.kind as MediaKind, mime: r.mime, filename: r.filename, size: r.size, sha256: r.sha256, direction: r.direction as MediaItem['direction'], createdAt: r.created_at,
});

/** Files attached to conversations: bytes in the blob store, a row per file here. */
/** A received file would take its owner past `media.quota_mb_per_user` (spec 09 D10). */
export class MediaQuotaError extends Error {
  readonly usedBytes: number;
  readonly quotaBytes: number;
  constructor(usedBytes: number, quotaBytes: number) {
    super(`this would take your stored files past ${Math.round(quotaBytes / 1048576)} MB (media.quota_mb_per_user; ${Math.round(usedBytes / 1048576)} MB in use): delete a conversation with files, or ask the operator for more room`);
    this.name = 'MediaQuotaError';
    this.usedBytes = usedBytes;
    this.quotaBytes = quotaBytes;
  }
}

export class MediaStore {
  private readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly now: () => number;
  private readonly quotaBytes: () => number;

  /** `quotaBytes`: what one user's files may take in all; 0 = no limit. Read on each put, so it applies live. */
  constructor(db: Db, blobs: BlobStore, now: () => number = Date.now, quotaBytes: () => number = () => 0) {
    this.db = db;
    this.blobs = blobs;
    this.now = now;
    this.quotaBytes = quotaBytes;
  }

  /** The bytes of every file a user has stored or been sent. */
  async usedBytes(ownerUserId: string): Promise<number> {
    const row = await this.db.selectFrom('media').select((eb) => eb.fn.sum<number | string | null>('size').as('total')).where('owner_user_id', '=', ownerUserId).executeTakeFirst();
    return Number(row?.total ?? 0);
  }

  /**
   * Stores a file. A received one (`inbound`: uploads, files sent to a bot) is refused with
   * `MediaQuotaError` when it would take its owner past the quota (spec 09 D10); what the agent
   * sends is not refused (the turn already happened), but counts towards the next upload.
   */
  async put(input: { data: Uint8Array; filename: string; mime?: string; ownerUserId: string; sessionId?: string; turnId?: string; direction: MediaItem['direction'] }): Promise<MediaItem> {
    const quota = input.direction === 'inbound' ? this.quotaBytes() : 0;
    if (quota > 0) {
      const used = await this.usedBytes(input.ownerUserId);
      if (used + input.data.byteLength > quota) throw new MediaQuotaError(used, quota);
    }
    const now = this.now();
    const id = newId('med', now);
    const filename = cleanFilename(input.filename);
    const mime = input.mime || guessMime(filename);
    // The stored name is the id; the given filename is kept only as metadata.
    const blobKey = `${id}${extname(filename).toLowerCase().replace(/[^.a-z0-9]/g, '')}`;
    const info = await this.blobs.put(blobKey, input.data);
    const row: MediaTable = {
      id, session_id: input.sessionId ?? null, owner_user_id: input.ownerUserId, turn_id: input.turnId ?? null, kind: kindOf(mime), mime, filename,
      size: info.size, sha256: info.sha256, blob_key: blobKey, direction: input.direction, created_at: now,
    };
    await this.db.insertInto('media').values(row).execute();
    return toItem(row);
  }

  /** The newest inbound file with exactly these bytes (sha256 hex), if someone sent one. */
  async receivedWith(sha256: string): Promise<MediaItem | undefined> {
    const row = await this.db.selectFrom('media').selectAll().where('sha256', '=', sha256).where('direction', '=', 'inbound').orderBy('created_at', 'desc').limit(1).executeTakeFirst();
    return row ? toItem(row) : undefined;
  }

  async get(id: string): Promise<MediaItem | undefined> {
    const row = await this.db.selectFrom('media').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? toItem(row) : undefined;
  }

  /** Deletes a conversation's files (bytes and rows). Call before deleting the session itself. */
  async removeForSession(sessionId: string): Promise<number> {
    return this.removeRows(await this.db.selectFrom('media').select(['id', 'blob_key']).where('session_id', '=', sessionId).execute());
  }

  /** Deletes one file (bytes and row). */
  async remove(id: string): Promise<boolean> {
    return (await this.removeRows(await this.db.selectFrom('media').select(['id', 'blob_key']).where('id', '=', id).execute())) > 0;
  }

  /** Erasure: every file a user stored or was sent. */
  async removeForUser(userId: string): Promise<number> {
    return this.removeRows(await this.db.selectFrom('media').select(['id', 'blob_key']).where('owner_user_id', '=', userId).execute());
  }

  /** Deletes files stored before `olderThan` (retention). */
  async prune(olderThan: number): Promise<number> {
    return this.removeRows(await this.db.selectFrom('media').select(['id', 'blob_key']).where('created_at', '<', olderThan).execute());
  }

  private async removeRows(rows: { id: string; blob_key: string }[]): Promise<number> {
    for (const r of rows) {
      await this.blobs.delete(r.blob_key).catch(() => false);
      await this.db.deleteFrom('media').where('id', '=', r.id).execute();
    }
    return rows.length;
  }

  async bytes(id: string): Promise<Uint8Array | undefined> {
    const row = await this.db.selectFrom('media').select('blob_key').where('id', '=', id).executeTakeFirst();
    return row ? this.blobs.get(row.blob_key) : undefined;
  }

  /** The transcript of an audio file, if one was made. */
  async transcript(id: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('media').select('transcript').where('id', '=', id).executeTakeFirst();
    return row?.transcript ?? undefined;
  }

  async setTranscript(id: string, text: string): Promise<void> {
    await this.db.updateTable('media').set({ transcript: text }).where('id', '=', id).execute();
  }

  /** Where a stored file is on this machine (local blob store only); for the terminal, which cannot show it. */
  async localPath(id: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('media').select('blob_key').where('id', '=', id).executeTakeFirst();
    return row ? this.blobs.localPath?.(row.blob_key) : undefined;
  }

  /** Files of one conversation, oldest first, restricted to its owner. */
  async forSession(sessionId: string, ownerUserId: string): Promise<MediaItem[]> {
    return (await this.db.selectFrom('media').selectAll().where('session_id', '=', sessionId).where('owner_user_id', '=', ownerUserId).orderBy('created_at').execute()).map(toItem);
  }

  static part(m: MediaItem): Extract<ContentPart, { type: 'media' }> {
    return { type: 'media', mediaId: m.id, mime: m.mime, kind: m.kind, filename: m.filename, size: m.size };
  }
}
