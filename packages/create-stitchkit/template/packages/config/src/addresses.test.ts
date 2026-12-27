import { describe, expect, test } from 'bun:test';
import { apiPublicUrl, apiUrl, webHosts, webOrigins } from './addresses';

describe('the addresses of the application', () => {
  test('follow from the two ports when nobody names one', () => {
    const env = { API_PORT: 3211, WEB_PORT: 3210 };
    expect(apiUrl(env)).toBe('http://127.0.0.1:3211');
    expect(apiPublicUrl(env)).toBe('http://127.0.0.1:3211');
    expect(webOrigins(env)).toEqual(['http://127.0.0.1:3210', 'http://localhost:3210']);
    expect(webHosts(env)).toEqual(['127.0.0.1:3210', 'localhost:3210']);
  });

  test('come from the stand, whatever ports .env still names', () => {
    const env = {
      API_PORT: 3211,
      WEB_PORT: 3210,
      API_URL: 'http://127.0.0.1:41000',
      API_PUBLIC_URL: 'http://127.0.0.1:41000',
      WEB_PUBLIC_URL: 'http://127.0.0.1:41001',
    };
    expect(apiUrl(env)).toBe('http://127.0.0.1:41000');
    expect(apiPublicUrl(env)).toBe('http://127.0.0.1:41000');
    expect(webOrigins(env)).toEqual(['http://127.0.0.1:41001', 'http://localhost:41001']);
  });

  test('a release behind one address keeps the socket on the origin of the page', () => {
    const env = {
      API_PORT: 3211,
      WEB_PORT: 3210,
      API_URL: 'http://127.0.0.1:3211',
      WEB_PUBLIC_URL: 'https://app.example',
    };
    expect(apiPublicUrl(env)).toBeUndefined();
    expect(webOrigins(env)).toEqual(['https://app.example']);
    expect(webHosts(env)).toEqual(['app.example']);
  });

  test('a release on several hosts answers for those and for no name of the machine', () => {
    const env = { WEB_PORT: 3210, PUBLIC_WEB_HOSTS: 'App.example, www.app.example:8443' };
    expect(webHosts(env)).toEqual(['app.example', 'www.app.example:8443']);
    expect(webOrigins(env)).toEqual([]);
    expect(webHosts({ WEB_PORT: 3210, PUBLIC_WEB_HOSTS: ' ' })).toEqual([]);
  });

  test('a web role that cannot find the API role says which variables name it', () => {
    expect(() => apiUrl({ WEB_PORT: 3210 })).toThrow('API_URL or API_PORT');
  });
});
