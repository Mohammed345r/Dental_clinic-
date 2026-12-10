#!/usr/bin/env node
import { createAgent, defaultHome, pair, VERSION } from '../agent.mjs';

const [cmd, ...args] = process.argv.slice(2);
const log = (level, msg) => console[level === 'error' ? 'error' : 'log'](`${new Date().toISOString()} ${level.toUpperCase()} ${msg}`);

try {
  if (cmd === 'pair') {
    const [server, code, ...name] = args;
    if (!server || !code) throw new Error('Usage: holool-bridge pair <server address> <code> [computer name]');
    const r = await pair({ server, code, name: name.join(' ') || undefined });
    console.log(`Paired with ${r.clinic} (${r.branch}). Choose this computer for each device in the clinic settings, then run "holool-bridge run".`);
  } else if (cmd === 'run') {
    const agent = await createAgent({ log });
    log('info', `HOLOOL bridge ${VERSION} for ${agent.config.clinic} (${agent.config.branch}); data in ${defaultHome()}`);
    const stop = agent.run();
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop(); process.exit(0); });
  } else if (cmd === 'status') {
    const agent = await createAgent({ log });
    await agent.refresh();
    console.log(JSON.stringify({ clinic: agent.config.clinic, branch: agent.config.branch, watches: agent.watches, waiting: agent.pending }, null, 2));
  } else {
    console.log(`HOLOOL Dental device bridge ${VERSION}\n\n  holool-bridge pair <server> <code> [name]   pair this computer (code from Settings > Imaging devices)\n  holool-bridge run                           watch the device folders and upload captures\n  holool-bridge status                        show folders and files waiting`);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
