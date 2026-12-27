import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** Reads the text in an image. Swappable so tests need no OCR engine. */
export interface Ocr {
  recognize(image: Uint8Array): Promise<string>;
  close(): Promise<void>;
}

const require = createRequire(import.meta.url);

/** Where a language's data is: the `@tesseract.js-data/<code>` package, so nothing is downloaded at run time. */
function langDir(code: string): string {
  try {
    return join(dirname(require.resolve(`@tesseract.js-data/${code}/package.json`)), '4.0.0_best_int');
  } catch {
    throw new Error(`OCR language '${code}' is not installed: add the npm package @tesseract.js-data/${code} next to @oneagento/tools-image (\`npm i @tesseract.js-data/${code}\` in the instance's plugins folder).`);
  }
}

/**
 * tesseract.js: Tesseract compiled to WebAssembly, so there is no system binary to install
 * (spec 07 §8). One worker per language set, started on first use and reused; its language
 * data comes from local packages and nothing is cached to disk.
 */
export function tesseractOcr(languages: readonly string[]): Ocr {
  let worker: Promise<{ recognize(image: Buffer): Promise<{ data: { text: string } }>; terminate(): Promise<unknown> }> | undefined;
  const start = async () => {
    const dirs = [...new Set(languages.map(langDir))];
    if (dirs.length > 1) throw new Error('OCR with several languages needs their data in one folder; use one language for now.');
    const { createWorker } = (await import('tesseract.js')) as unknown as { createWorker: (langs: string, oem: number, options: Record<string, unknown>) => Promise<{ recognize(image: Buffer): Promise<{ data: { text: string } }>; terminate(): Promise<unknown> }> };
    return createWorker(languages.join('+'), 1, { langPath: dirs[0], gzip: true, cacheMethod: 'none' });
  };
  return {
    async recognize(image) {
      worker ??= start();
      let w;
      try {
        w = await worker;
      } catch (err) {
        worker = undefined;
        throw err;
      }
      const { data } = await w.recognize(Buffer.from(image));
      return data.text;
    },
    async close() {
      const w = worker;
      worker = undefined;
      if (w) await (await w.catch(() => undefined))?.terminate();
    },
  };
}
