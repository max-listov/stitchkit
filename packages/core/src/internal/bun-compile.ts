/**
 * The compiler of a program. Its types are those of Bun, so no published declaration may reach this
 * file: a Node project without the types of Bun would not typecheck.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** What of the code gets smaller. */
export interface ProgramMinify {
  readonly whitespace?: boolean;
  readonly syntax?: boolean;
  readonly identifiers?: boolean;
}

/** What one file is made of. */
export interface ProgramParts {
  readonly entry: string;
  readonly outfile: string;
  readonly target: Bun.Build.CompileTarget | undefined;
  readonly define: Readonly<Record<string, string>>;
  readonly external: readonly string[];
  readonly minify: boolean | ProgramMinify;
  readonly bytecode: boolean;
  readonly splitting: boolean;
  readonly plugins: readonly Bun.BunPlugin[];
  /** Absolute paths of what is put into the program under its own name, unread. */
  readonly assets: readonly string[];
}

/** One file from a program, and what is wrong with it when there is none. */
export type ProgramCompiler = (program: ProgramParts) => Promise<{
  readonly problems: string | undefined;
  /** Absolute paths of the files it read. */
  readonly inputs: readonly string[];
}>;

/** `Bun.build` and not its command line, which takes no plugin. `undefined` off Bun. */
export const compileWithBun: ProgramCompiler | undefined =
  typeof Bun === 'undefined'
    ? undefined
    : async ({ entry, outfile, target, define, external, plugins, assets, ...how }) => {
        const from = process.cwd();
        const { success, logs, metafile } = await Bun.build({
          entrypoints: [entry],
          target: 'bun',
          // Bytecode alone would mean CommonJS, which has no `await` at the top.
          format: 'esm',
          ...how,
          define: { ...define },
          external: [...external],
          plugins: [...plugins],
          compile: {
            outfile,
            ...(target && { target }),
            assets: [...assets],
            autoloadBunfig: false,
            autoloadDotenv: false,
            autoloadTsconfig: false,
            autoloadPackageJson: false,
          },
          metafile: true,
          throw: false,
        });
        return {
          problems: success ? undefined : logs.join('\n'),
          // Bun writes them from the folder it runs in. What a plugin made itself is `namespace:name`, no file.
          inputs: Object.keys(metafile?.inputs ?? {})
            .map((input) => resolve(from, input))
            .filter((input) => existsSync(input)),
        };
      };
