import { closest } from '@oneagento/config';
import { builtinProfiles } from './app.ts';

/** Every command with what it does. `agento --help` and the documentation are made from this list. */
export const COMMANDS: readonly (readonly [usage: string, description: string])[] = [
  ['setup', 'Choose a model, try it and get started: asks a few questions (--here: keep the agent in this folder instead of your user folder)'],
  ['run', 'Start the instance (default)'],
  ['chat', 'Talk to the agent in this terminal; Esc or Ctrl+C stops an answer'],
  ['tui', 'The full-screen terminal app (optional @oneagento/tui); --connect URL --token T for another agent, --theme dark, light, terminal or mono'],
  ['task "<text>"', 'Run one request and print the answer (exit code 1 if it failed)'],
  ['init', 'Create an instance folder with a starter agento.yaml'],
  ['doctor', 'Check configuration and report what is ready or degraded'],
  ['validate', 'Check agento.yaml; --strict also fails on warnings. Keys, plugins and prompt files: see doctor'],
  ['mcp serve-stdio', 'Serve this agent to an MCP client over stdin/stdout'],
  ['mcp import <file>', 'Add the servers from a Claude Desktop / Cursor mcpServers file (--workers: as worker agents)'],
  ['memory status', 'Searchable collections: size, embedding model, problems'],
  ['memory reindex', 'Re-embed collections with the configured model (--collection NAME, --all); stop the agent first'],
  ['eval [file or folder]', 'Try the agent on test cases, in a throwaway copy (--model ID, --filter TEXT, --repeat N, --min-pass 0.8, --junit FILE, --json, --list)'],
  ['security check', 'Look for dangerous combinations of settings'],
  ['backup <dir>', 'Copy this instance (config, keys, secrets, SQLite database, media) into a new folder; run it with --home <dir>, restore by copying it back while stopped'],
  ['migrate config --from <dir>', 'Convert a Python AgentO configuration into agento.yaml (a preview; --apply writes, --quiet leaves the YAML out, --force replaces settings that are there). Run it before migrate import'],
  ['migrate import --from <dir>', 'Bring a Python AgentO instance across (a preview; --apply imports). Stop the agent first. --memory-export FILE: its exported memory; --user OLD=NEW: another name for a user; --replace-key: take its identity although this instance has one; --no-workspace: leave its files; --engine-db, --scheduler-db, --sessions-db FILE and --memory-dir DIR: data kept elsewhere'],
  ['identity', "This agent's id and public key, and the roster entry for a team admin"],
  ['auth public-key', 'The public key other systems check the tokens of this agent with (`auth: { mode: identity }`)'],
  ['auth rotate-key', 'Sign with a new key; the one before stays published for a day'],
  ['auth new-secret', 'Make a shared secret for signed requests (`auth: { mode: signature }`); it is printed, not stored'],
  ['plugin list', 'Optional plugins: which are on, which this build includes'],
  ['plugin add <name|path>', 'Turn on an optional plugin (installs it into <instance>/plugins if needed)'],
  ['plugin remove <name>', 'Turn a plugin off (and uninstall it if `plugin add` installed it)'],
  ['pair [--admin]', 'A one-time code that signs in a browser or phone, valid for 5 minutes. It may chat; --admin: full control. Turns pairing on if it is off (--force: also when devices paired earlier could then sign in again)'],
  ['devices list', 'Signed-in browsers and phones'],
  ['devices revoke <id>', 'Sign a device out; its access ends at once'],
  ['team keygen <file>', 'Make a team admin key (prints the public key members list)'],
  ['team sign <roster.yaml> --key <admin.pem> [--valid-days <n>]', 'Sign a team roster (--valid-days: it expires; Node agents only)'],
  ['p2p self', "This agent's P2P id and address (to give to another operator)"],
  ['p2p connect <url>', 'Connect to another agent over P2P (waits until its operator accepts)'],
  ['p2p pending', 'P2P connection requests waiting for you'],
  ['p2p accept|reject <request_id>', 'Answer a connection request'],
  ['p2p peers', 'Connected agents, with safety numbers to compare'],
  ['p2p disconnect <peer_id>', 'Close the connection; the contact stays known'],
  ['p2p forget <peer_id>', 'Disconnect and forget a contact (it must be accepted again)'],
  ['p2p held', 'Replies and task requests waiting for you'],
  ['p2p send <held_id> [--always]', 'Send a held reply (--always: no limit for that agent until restart) or allow a task request'],
  ['p2p drop <held_id>', 'Drop a held reply or task request'],
  ['p2p invite', 'Make a WebRTC connection code for another operator (plugin @oneagento/network-webrtc)'],
  ['p2p answer <code>', "Answer another agent's WebRTC code; prints the answer code to send back"],
  ['p2p complete <code>', 'Finish your invite with the answer code; prints the safety number'],
  ['p2p invites', 'Your WebRTC invites still waiting for an answer'],
  ['a2a token issue <name>', 'Make an A2A token for one remote agent (shown once)'],
  ['a2a token list', 'Live A2A tokens'],
  ['a2a token revoke <id>', 'Revoke an A2A token'],
  ['a2a connections list [--status S]', 'Agents that asked to call this one'],
  ['a2a connections approve|reject|revoke <client_id>', 'Decide about an agent that asked, or take its access back'],
  ['a2a peers list', 'Agents this one registered with'],
  ['a2a peers connect <url>', 'Ask another agent to let this one call it'],
  ['a2a peers add <url> <client_id>', "Store credentials another agent's operator gave you (secret on stdin)"],
  ['a2a peers forget <url>', 'Drop our credentials for another agent'],
  ['config show', 'Print the effective configuration (--source adds where each value comes from)'],
  ['config get <path>', 'Print one value'],
  ['config explain <path>', 'Value, source layer, who may change it and what a change requires'],
  ['config set <path> <v>', 'Change a setting at runtime'],
  ['config unset <path>', 'Remove a runtime change'],
  ['config reset', 'Remove all runtime changes'],
  ['config reload', 'Make the running agent read agento.yaml again; a file with a mistake in the YAML changes nothing'],
  ['secrets list', 'List secret names (never values)'],
  ['secrets set <NAME>', 'Store a secret: asks for the value without showing it, or reads it from a pipe'],
  ['secrets rm <NAME>', 'Remove a secret'],
  ['version', 'Print the version'],
];

export const OPTIONS: readonly (readonly [usage: string, description: string])[] = [
  ['--home <dir>', 'Instance folder (default: AGENTO_HOME, nearest .agento, or the user data folder)'],
  ['--mode <desktop|server>', 'Run mode (default: AGENTO_MODE or desktop)'],
  ['--profile <name>', `With init: ${builtinProfiles().join(', ')} (default personal)`],
  ['--force', 'With init: overwrite an existing agento.yaml'],
  ['--no-telegram, --no-discord', 'With run: keep that bot off for this run (alerts to it still go out)'],
  ['--json', 'Answer as JSON, where a command can'],
  ['--source', 'With config show: where each value comes from'],
  ['--strict', 'With validate: warnings fail too'],
  ['--help', 'Print this list'],
  ['--version', 'Print the version'],
];

const WIDTH = 23;
const row = ([usage, description]: readonly [string, string]) => `  ${usage.length < WIDTH ? usage.padEnd(WIDTH) : `${usage}  `}${description}`;

export const HELP = `agento — one agent runtime, configured into any agent

Usage: agento [command] [options]

Commands:
${COMMANDS.map(row).join('\n')}

Options:
${OPTIONS.map(row).join('\n')}
`;

/** The command somebody probably meant: the only one that starts like this, or one spelt almost the same. */
export function closestCommand(typed: string): string | undefined {
  const names = [...new Set(COMMANDS.map(([usage]) => usage.split(' ')[0] as string))];
  const starts = names.filter((n) => typed.length > 1 && n.startsWith(typed));
  return starts.length === 1 ? starts[0] : closest(typed, names);
}
