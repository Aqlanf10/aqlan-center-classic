import { afterEach, expect, it, vi } from 'vitest';
import { allowLocalDemoData, allowLocalSeed, isCiPlaceholderDatabase } from '../lib/database-scope';
it('seeds demo accounts and stock only for explicitly local, non-production storage', () => {
  expect(allowLocalDemoData({})).toBe(false);
  expect(allowLocalDemoData({ NODE_ENV: 'production', USE_LOCAL_DB: 'true' })).toBe(false);
  expect(allowLocalDemoData({ RAILWAY_PROJECT_ID: 'project', USE_LOCAL_DB: 'true' })).toBe(false);
  expect(allowLocalDemoData({ NODE_ENV: 'development', USE_LOCAL_DB: 'true' })).toBe(false);
  expect(allowLocalDemoData({ NODE_ENV: 'development', USE_LOCAL_DB: 'true', ENABLE_LOCAL_SEED: 'true' })).toBe(true);
  expect(allowLocalSeed({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://127.0.0.1/test' })).toBe(true);
  for (const target of ['postgresql://remote.invalid/test','postgresql://127.0.0.1/test?host=remote.invalid']) {
    expect(allowLocalSeed({ NODE_ENV: 'test', DATABASE_URL: target })).toBe(false);
  }
});
afterEach(() => vi.unstubAllEnvs());
async function freshPool() {
  vi.resetModules();
  return (await import('../lib/db')).getPool;
}
it('does not silently create an in-memory database with no connection', async () => {
  for (const name of ['DATABASE_URL','POSTGRES_URL','POSTGRES_PRISMA_URL','POSTGRES_URL_NON_POOLING','USE_LOCAL_DB','RAILWAY_PROJECT_ID']) vi.stubEnv(name,'');
  const getPool = await freshPool();
  expect(getPool).toThrow('DATABASE_URL');
});
it('rejects explicit in-memory storage in production', async () => {
  vi.stubEnv('NODE_ENV','production'); vi.stubEnv('USE_LOCAL_DB','true'); vi.stubEnv('RAILWAY_PROJECT_ID','');
  expect(await freshPool()).toThrow('الإنتاج');
});
it('does not swallow the wrong-project guard with a local fallback', async () => {
  vi.stubEnv('RAILWAY_PROJECT_ID','wrong-project'); vi.stubEnv('USE_LOCAL_DB','true');
  expect(await freshPool()).toThrow('مشروع');
});

it('treats CI build and service identities as offline outside the owned HTTP fixture', () => {
  const local = 'postgresql://ci@127.0.0.1/';
  const fixture = { CI: 'false', SECURITY_HTTP_TEST_SEED: 'provided-by-isolated-runner' };
  expect(isCiPlaceholderDatabase(local + 'aqlan_center_ci', fixture)).toBe(true);
  expect(isCiPlaceholderDatabase(local + 'ordinary', fixture)).toBe(true);
  expect(isCiPlaceholderDatabase(local + 'aqlan_sec_http', {})).toBe(true);
  expect(isCiPlaceholderDatabase(local + 'aqlan_sec_http', fixture)).toBe(false);
  expect(isCiPlaceholderDatabase(local + 'aqlan_sec_http', { ...fixture, RAILWAY_PROJECT_ID: 'identity' })).toBe(true);
  expect(isCiPlaceholderDatabase(local + 'aqlan_sec_http?host=elsewhere', fixture)).toBe(true);
  expect(isCiPlaceholderDatabase('postgresql://ci@elsewhere/aqlan_sec_http', fixture)).toBe(true);
});
