/**
 * A file refused for what it holds — its declared type or unreadable metadata. The same file
 * is refused again, so the resolver does not reopen it until its revision changes.
 */
export class GeoIpFileRefusal extends Error {
  override readonly name = 'GeoIpFileRefusal';
}
