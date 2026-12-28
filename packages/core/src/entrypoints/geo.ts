/** Server-only GeoIP resolver and offline machine/server country detection. */

export {
  countryCodeToFlag,
  type MachineCountry,
  MachineCountrySchema,
  type MachineCountrySource,
  MachineCountrySourceSchema,
  machineShortName,
} from '../geo/identity';
export * from '../geo/index';
export {
  createMachineCountryDetector,
  type DetectMachineCountryOptions,
  detectMachineCountry,
  type MachineCountryDetector,
  type MachineNetworkAddress,
  type MachineNetworkInterfaces,
} from '../geo/machine-country';
export {
  type LookupServerCountryOptions,
  lookupServerCountry,
  SERVER_COUNTRY_EMBEDDED_FILE,
  type ServerCountryDatabaseOptions,
  serverCountryDatabasePath,
} from '../geo/server-country';
