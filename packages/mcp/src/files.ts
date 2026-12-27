import type { ContentPart } from '@oneagento/contracts';
import type { ToolContext } from '@oneagento/engine';
import { describeError } from '@oneagento/kernel';
import { sniffImageType } from '@oneagento/llm';
import { MediaStore } from '@oneagento/store';
import type { MediaItem } from '@oneagento/store';
import type { McpContent } from './classify.ts';

/** Most files kept from one tool result, and the largest one: a server cannot fill the disk or the model's context. */
const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Picture types every vision model takes. Others are kept as attachments the model is only told about. */
const SHOWN = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const EXTENSIONS: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a',
  'video/mp4': '.mp4', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/json': '.json', 'text/csv': '.csv',
};

/** The bytes an item carries, if it carries any. Text resources are not files: the model reads them. */
function fileOf(c: McpContent): { base64: string; mime: string; name?: string } | undefined {
  if ((c.type === 'image' || c.type === 'audio') && c.data) return { base64: c.data, mime: c.mimeType ?? 'application/octet-stream' };
  if (c.type === 'resource' && c.resource?.blob && c.resource.text === undefined) {
    const name = c.resource.uri?.split(/[?#]/)[0]?.split('/').pop();
    return { base64: c.resource.blob, mime: c.resource.mimeType ?? 'application/octet-stream', ...(name ? { name } : {}) };
  }
  return undefined;
}

/**
 * Stores the pictures, sounds and files in a tool result with the conversation. The model sees
 * pictures itself; the person is not sent them (the agent can: save_attachment, then send_file).
 * Each item becomes a line naming its attachment id. An item that cannot be stored says why.
 */
export async function keepFiles(items: McpContent[], ctx: ToolContext, media: MediaStore | undefined): Promise<{ items: McpContent[]; parts: ContentPart[] }> {
  if (!media) return { items, parts: [] };
  const out: McpContent[] = [];
  const parts: ContentPart[] = [];
  const line = (text: string) => out.push({ type: 'text', text });
  for (const c of items) {
    const file = fileOf(c);
    if (!file) {
      out.push(c);
      continue;
    }
    if (parts.length >= MAX_FILES) {
      line(`[${c.type} (${file.mime}) left out: only the first ${MAX_FILES} files of a result are kept]`);
      continue;
    }
    if (file.base64.length * 0.75 > MAX_FILE_BYTES) {
      line(`[${c.type} (${file.mime}) left out: larger than ${MAX_FILE_BYTES / 1048576} MB]`);
      continue;
    }
    const data = new Uint8Array(Buffer.from(file.base64, 'base64'));
    if (data.byteLength === 0) {
      line(`[${c.type} (${file.mime}) left out: it was empty]`);
      continue;
    }
    // The bytes decide what a picture is: a mislabelled one would make the model's provider refuse the whole call.
    const seen = sniffImageType(data);
    const mime = seen ?? (file.mime.startsWith('image/') ? 'application/octet-stream' : file.mime);
    let item: MediaItem;
    try {
      item = await media.put({
        data, mime, filename: file.name ?? `${c.type}-${parts.length + 1}${EXTENSIONS[mime] ?? ''}`,
        ownerUserId: ctx.session.ownerUserId, sessionId: ctx.session.id, turnId: ctx.turnId, direction: 'outbound',
      });
    } catch (err) {
      // The tool has run, perhaps with effects; a full disk must not turn that into a failed call.
      line(`[${c.type} (${file.mime}) could not be stored: ${describeError(err)}]`);
      continue;
    }
    line(`[attachment ${item.id}: ${item.filename} (${item.mime}, ${item.size} bytes)]`);
    parts.push({ ...MediaStore.part(item), inline: seen !== undefined && SHOWN.has(seen), deliver: false });
  }
  return { items: out, parts };
}
