import { join } from 'node:path';
import { databaseFiles } from '../packages/config/src/database';
import { featureFiles } from '../packages/config/src/features';

/**
 * The environment of a local acceptance run: the deployment's own variables,
 * with every address and every path it writes to replaced by this run's.
 *
 * The roles start on ephemeral ports, so an address copied from `.env` names a
 * port this run does not own — and on a machine where another process listens
 * there, the browser under test talks to that process and the gate passes or
 * fails for someone else's reasons.
 */
export interface AcceptanceAddresses {
  readonly apiPort: number;
  readonly webPort: number;
  /** The variables of this run's own database. */
  readonly database?: Readonly<Record<string, string>>;
  /** This run's own directory, outside the source (`acceptance-state.ts`). */
  readonly stateDirectory: string;
  /** The variables that name a file a role writes; what the database and the features declare by default. */
  readonly files?: Readonly<Record<string, string>>;
}

export function acceptanceEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  {
    apiPort,
    webPort,
    database = {},
    stateDirectory,
    files = { ...databaseFiles, ...featureFiles },
  }: AcceptanceAddresses,
): Record<string, string> {
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const webOrigin = `http://127.0.0.1:${webPort}`;
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined) environment[name] = value;
  }
  return Object.assign(environment, {
    NODE_ENV: 'production',
    // The gates read what a production deployment hides; the closed default is
    // proved after them, on the same artifact.
    SERVICE_SURFACES: 'open',
    // The one database every role, every migration and every gate here will see.
    ...database,
    // Every file a role writes belongs to this run too.
    ...Object.fromEntries(
      Object.entries(files).map(([variable, file]) => [
        variable,
        join(stateDirectory, file),
      ]),
    ),
    API_PORT: String(apiPort),
    WEB_PORT: String(webPort),
    API_URL: apiOrigin,
    SMOKE_API_ORIGIN: apiOrigin,
    SMOKE_WEB_ORIGIN: webOrigin,
    PLAYWRIGHT_BASE_URL: webOrigin,
    // Two roles on two loopback ports: the browser dials the socket on the API
    // role directly, and the API role admits the web role's origin.
    API_PUBLIC_URL: apiOrigin,
    WEB_PUBLIC_URL: webOrigin,
    // The portability proof asks this deployment to answer as addresses other
    // than the one it is dialled on. Those addresses belong to the CHECK, so
    // they are supplied here rather than written into the project's own
    // `.env.example`, where they would be policy a deployment carries for real.
    PUBLIC_WEB_HOSTS: `127.0.0.1:${webPort},alpha.example,beta.example:8443`,
  });
}
