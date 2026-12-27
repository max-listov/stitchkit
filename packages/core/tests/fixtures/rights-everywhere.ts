/** Asks every way to start a command for `rights: 'own'`, as a service on a Mac without the bootstrap. */
import { z } from 'zod';
import { createApplication } from '../../src/entrypoints/application';
import {
  managedSubprocessResource,
  runNativeCommand,
  streamNativeCommand,
} from '../../src/entrypoints/process';
import {
  launchWork,
  startDetachedCommand,
  workCommand,
} from '../../src/entrypoints/service-host/work';

Object.defineProperty(process, 'platform', { value: 'darwin' });
process.env.STITCHKIT_SERVICE_PROGRAMS = '/x/home';

const command = { executable: '/bin/true', env: {}, rights: 'own' } as const;
const owner = {
  ...{ launcher: 'home', id: 'x', label: 'X', project: null, agent: null, parent: null },
};
const placement = { kind: 'process-root' } as const;
const ways: Record<string, () => Promise<unknown>> = {
  runNativeCommand: () => runNativeCommand({ ...command, timeoutMs: 5_000 }),
  streamNativeCommand: async () =>
    streamNativeCommand({ ...command, timeoutMs: 5_000 }).result,
  startDetachedCommand: () => startDetachedCommand(command),
  workCommand: () => workCommand({ owner, placement, ...command }),
  launchWork: () =>
    launchWork({ owner, placement, command: { ...command, timeoutMs: 5_000 } }),
  managedSubprocessResource: async () => {
    const resource = managedSubprocessResource({ id: 'x', required: true, command });
    await createApplication({ id: 'home', resources: [resource] }).start();
  },
};
const REFUSAL = 'needs bootstrapPackageProcess()';
const ErrorSchema = z.object({ message: z.string(), cause: z.unknown().optional() });
/** The refusal, or what was said instead of it, from the error or one that caused it. */
function said(error: unknown): string {
  const { message, cause } = ErrorSchema.parse(error);
  if (message.includes(REFUSAL)) return REFUSAL;
  return cause === undefined ? message : said(cause);
}
const answers: Record<string, string> = {};
for (const [name, start] of Object.entries(ways))
  answers[name] = await start().then(() => 'STARTED', said);
console.log(JSON.stringify(answers));
process.exit(0);
