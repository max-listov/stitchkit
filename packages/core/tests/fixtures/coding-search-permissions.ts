import { writeFileSync } from 'node:fs';
import { createAgentCodingTools } from '../../src/entrypoints/agent-runtime/coding-tools';
import { mountAgent } from '../../src/entrypoints/tools/agent';
import { dropToUnprivileged } from '../support/unprivileged';

const [, , root, pidFile] = process.argv;
if (!root || !pidFile) throw new Error('Missing probe arguments');
writeFileSync(pidFile, String(process.pid));
dropToUnprivileged();
const tools = mountAgent([], {
  access: { open: 'local-operator' },
  runtimeTools: createAgentCodingTools({ root, authorize: () => true }),
});
const execute = tools.search_files?.execute;
if (!execute) throw new Error('Missing search_files');
console.log(
  JSON.stringify(
    await execute(
      { query: 'needle' },
      { toolCallId: 'permissions', messages: [], context: undefined },
    ),
  ),
);
