// A local MCP server that needs an OAuth sign-in, for trying the sign-in by hand.
// It shows an Allow / Deny page instead of asking for a password, and offers one tool, `whoami`.
//
//   node packages/mcp/scripts/oauth-test-server.ts            # listens on 127.0.0.1:14199
//   node packages/mcp/scripts/oauth-test-server.ts 15000      # another port
import { startOAuthMcpServer } from '../test/fixtures/oauth-server.ts';

const port = Number(process.argv[2] ?? 14199);
const server = await startOAuthMcpServer({ port, consent: true });
console.log(`OAuth test MCP server: ${server.url}`);
console.log('Add it in OneAgento with transport http, that URL, and OAuth. Ctrl+C stops it.');
process.on('SIGINT', () => void server.close().then(() => process.exit(0)));
