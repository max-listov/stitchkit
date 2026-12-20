import {
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  type MaxMindGeoIpPaths,
} from 'stitchkit/geo';

const cityPaths: MaxMindGeoIpPaths = { city: '/geo/GeoLite2-City.mmdb' };
const cityAsnPaths: MaxMindGeoIpPaths = {
  city: '/geo/GeoLite2-City.mmdb',
  asn: '/geo/GeoLite2-ASN.mmdb',
};
const countryPaths: MaxMindGeoIpPaths = { country: '/geo/GeoLite2-Country.mmdb' };
const countryAsnPaths: MaxMindGeoIpPaths = {
  country: '/geo/GeoLite2-Country.mmdb',
  asn: '/geo/GeoLite2-ASN.mmdb',
};
// @ts-expect-error neither city nor country is provided
const missingPaths: MaxMindGeoIpPaths = {};
// @ts-expect-error city and country are mutually exclusive
const bothPaths: MaxMindGeoIpPaths = {
  city: '/geo/GeoLite2-City.mmdb',
  country: '/geo/GeoLite2-Country.mmdb',
};

void [
  createGeoIpResolver,
  createMaxMindGeoIpLoader,
  cityPaths,
  cityAsnPaths,
  countryPaths,
  countryAsnPaths,
  missingPaths,
  bothPaths,
];
