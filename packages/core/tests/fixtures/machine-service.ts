/** Run by root: one call of a service of the machine. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createMacosService } from '../../src/entrypoints/service-host/macos';

const [call = '', runAs = '', home = '', program = '', command = ''] =
  process.argv.slice(2);
const service = createMacosService({
  label: `com.example.stitchkit-machine.${runAs}`,
  runAs,
  homeDirectory: home,
  program: { path: program, args: ['-c', command] },
  umask: '0077',
  logPath: join(home, 'service.log'),
  ready: async () => (existsSync(join(home, 'started')) ? 'current' : 'outdated'),
  readyTimeoutMs: 20_000,
});
const calls: Record<string, () => Promise<unknown>> = {
  install: () => service.install(),
  status: () => service.status(),
  uninstall: () => service.uninstall(),
};
try {
  console.log(JSON.stringify(await calls[call]?.()));
} catch (error) {
  console.log(JSON.stringify({ refused: String(error) }));
}
