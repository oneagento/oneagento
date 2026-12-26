/* global Buffer, URL */
// A small npm registry on this machine: serves the packages of a release build, and sends npm to
// the real registry for everything else. With it `npm install agento` can be tried before anything
// is published.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const UPSTREAM = 'https://registry.npmjs.org';

/** `dir` is the output folder of build.mjs. `asked` lists the requests for our own packages. */
export async function startRegistry(dir) {
  const release = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
  const ours = new Map(release.packages.map((p) => [p.name, p]));
  const asked = [];
  let url = '';
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, url).pathname).slice(1);
    const tarball = release.packages.find((p) => path === `tarballs/${p.file}`);
    if (tarball) {
      const file = join(dir, 'tarballs', tarball.file);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': statSync(file).size });
      return void createReadStream(file).pipe(res);
    }
    const p = ours.get(path);
    if (!p) return void res.writeHead(302, { location: UPSTREAM + req.url }).end();
    asked.push(p.name);
    const manifest = JSON.parse(readFileSync(join(dir, p.dir, 'package.json'), 'utf8'));
    delete manifest.private;
    const body = Buffer.from(JSON.stringify({
      name: p.name,
      'dist-tags': { latest: p.version },
      versions: { [p.version]: { ...manifest, dist: { tarball: `${url}/tarballs/${p.file}`, integrity: p.integrity, shasum: p.shasum } } },
    }));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length }).end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  return { url, release, asked, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}
