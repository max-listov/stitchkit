/**
 * The entrypoints that hold one small part of a larger one, for a program that loads nothing else of it
 * (ADR 0437): each runs with no optional peer installed.
 */
export function smallPeerCases({ minimalPeers }) {
  return [
    {
      id: 'application-admission',
      subpath: './application/admission',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { createBoundedAdmission } from 'stitchkit/application/admission';
const admission = createBoundedAdmission({ policy: { global: { maxConcurrent: 1 } } });
const first = admission.acquire();
const second = admission.acquire();
if (first.outcome !== 'leased' || second.outcome !== 'refused') throw new Error('application/admission execution failed');
console.log('application/admission: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'program-folders',
      subpath: './program/folders',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { programFolders } from 'stitchkit/program/folders';
const { config } = programFolders({ name: 'notes', kind: 'user', root: '/srv/example' });
if (config !== '/srv/example/.config/notes') throw new Error('program/folders execution failed: ' + config);
console.log('program/folders: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'fields',
      subpath: './fields',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { addDecimal, readAs, readFields } from 'stitchkit/fields';
const { fields, problems } = readFields({ fields: [{ name: 'Size', type: 'number', unit: 'mm' }] });
const size = fields[0] && readAs({ type: 'text', value: '0.2' }, fields[0]);
if (problems.length > 0 || size?.unit !== 'mm' || addDecimal(0.1, size.value) !== '0.3') throw new Error('fields execution failed');
console.log('fields: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'program-host',
      subpath: './program-host',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { BroughtInputSchema, createProgramHost } from 'stitchkit/program-host';
const card = { kind: 'card', title: 'Lamp', parts: [], actions: [] };
if (BroughtInputSchema.parse(card).title !== 'Lamp') throw new Error('program-host schema failed');
const host = createProgramHost({ entries: () => [], list: () => ({ entries: [] }) });
let refused;
try { host.handlers.activity.waiting({}); } catch (error) { refused = error.code; }
if (refused !== 'PROGRAM_CALLER_REFUSED') throw new Error('program-host execution failed: ' + refused);
console.log('program-host: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'streams',
      subpath: './streams',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { parseNDJSON, readBoundedBody } from 'stitchkit/streams';
const answer = () => new Response('{"n":1}\\n{"n":2}\\n');
let sum = 0;
for await (const { n } of parseNDJSON(answer())) sum += n;
const bytes = await readBoundedBody(answer().body, { maxBytes: 16, limitError: (seen) => new Error('over ' + seen) });
if (sum !== 3 || bytes.byteLength !== 16) throw new Error('streams execution failed');
console.log('streams: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'primitives-errors',
      subpath: './primitives/errors',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { causesOf, errnoOf } from 'stitchkit/primitives/errors';
const inner = Object.assign(new Error('gone'), { code: 'ENOENT' });
const [, cause] = causesOf(new Error('outer', { cause: inner }));
if (errnoOf(cause) !== 'ENOENT') throw new Error('primitives/errors execution failed');
console.log('primitives/errors: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'files-atomic',
      subpath: './files/atomic',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from 'stitchkit/files/atomic';
const root = mkdtempSync(join(tmpdir(), 'stitchkit-files-atomic-'));
await writeFileAtomic(join(root, 'state'), 'one');
const text = readFileSync(join(root, 'state'), 'utf8');
rmSync(root, { recursive: true });
if (text !== 'one') throw new Error('files/atomic execution failed');
console.log('files/atomic: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
  ];
}
