/** The variable that names the file of the steps. */
export const STEPS_ENV = 'STITCHKIT_STEPS';

/**
 * Listens to the steps of this process in `file`, as the environment of an agent does. Such an
 * environment is no test, so `NODE_ENV` goes for that time: under `test` nothing is told.
 * The answer puts both variables back.
 */
export function listenToSteps(file: string): () => void {
  const before = { [STEPS_ENV]: process.env[STEPS_ENV], NODE_ENV: process.env.NODE_ENV };
  process.env[STEPS_ENV] = file;
  delete process.env.NODE_ENV;
  return () => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
