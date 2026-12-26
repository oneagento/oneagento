import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export interface BlobInfo {
  key: string;
  size: number;
  sha256: string;
}

/** Where bytes live (media, attachments). Local disk by default; S3-compatible later. */
export interface BlobStore {
  put(key: string, data: Uint8Array): Promise<BlobInfo>;
  get(key: string): Promise<Uint8Array | undefined>;
  stat(key: string): Promise<{ size: number } | undefined>;
  delete(key: string): Promise<boolean>;
  /** The file on this machine holding a blob, for stores that keep them on local disk. */
  localPath?(key: string): string | undefined;
}

export class BlobKeyError extends Error {
  constructor(key: string) {
    super(`invalid blob key '${key}'`);
    this.name = 'BlobKeyError';
  }
}

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export class LocalBlobStore implements BlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** Keys are relative paths of plain segments; anything that could leave the root is refused. */
  private pathFor(key: string): string {
    if (!SAFE_KEY.test(key) || key.includes('..')) throw new BlobKeyError(key);
    const full = resolve(join(this.root, key));
    if (!full.startsWith(this.root + sep)) throw new BlobKeyError(key);
    return full;
  }

  localPath(key: string): string | undefined {
    try {
      return this.pathFor(key);
    } catch {
      return undefined;
    }
  }

  async put(key: string, data: Uint8Array): Promise<BlobInfo> {
    const file = this.pathFor(key);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, file);
    return { key, size: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') };
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return await readFile(this.pathFor(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  async stat(key: string): Promise<{ size: number } | undefined> {
    try {
      return { size: (await stat(this.pathFor(key))).size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  async delete(key: string): Promise<boolean> {
    const file = this.pathFor(key);
    const existed = (await this.stat(key)) !== undefined;
    await rm(file, { force: true });
    return existed;
  }
}
