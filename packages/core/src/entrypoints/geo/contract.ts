/**
 * `stitchkit/geo/contract` — browser-safe geo contracts and pure formatting helpers:
 * `GeoAttributionSchema`, `MachineCountrySchema`, `machineShortName`, and `countryCodeToFlag`.
 * Brings `zod`, no server or Node dependencies.
 */
export {
  countryCodeToFlag,
  type MachineCountry,
  MachineCountrySchema,
  type MachineCountrySource,
  MachineCountrySourceSchema,
  machineShortName,
} from '../../geo/identity';
export { type GeoAttribution, GeoAttributionSchema } from '../../geo/schema';
