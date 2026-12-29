import { expect, it, vi } from 'vitest';
import { memoryDb } from './helpers.js';
import { configureKeychain, resolveModelConfig, setModelSetting } from '../src/model-config.js';
import { readKeychain, saveKeychain, deleteKeychain } from '../src/keychain.js';

vi.mock('../src/keychain.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/keychain.js')>(),
  readKeychain: vi.fn(() => 'saved-secret'),
  saveKeychain: vi.fn(() => true),
  deleteKeychain: vi.fn(() => true),
}));

it('only uses a saved key for its configured endpoint and variable, after environment overrides', () => {
  const db = memoryDb();
  setModelSetting(db, 'model-endpoint', 'https://example.org/v1');
  setModelSetting(db, 'model', 'test');
  setModelSetting(db, 'model-api-key-env', 'TEST_KEY');
  expect(configureKeychain(db, 'save', {})).toContain('unset');
  expect(resolveModelConfig(db, {}).env?.apiKey).toBeNull();
  expect(configureKeychain(db, 'save', { TEST_KEY: 'saved-secret' })).toBeNull();
  expect(saveKeychain).toHaveBeenCalledOnce();
  expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toContain('saved-secret');
  expect(resolveModelConfig(db, { TEST_KEY: 'env' }).env?.apiKey).toBe('env');
  expect(resolveModelConfig(db, { REFLUENT_MODEL_API_KEY: 'direct' }).env?.apiKey).toBe('direct');
  expect(resolveModelConfig(db, { REFLUENT_MODEL_ENDPOINT: 'https://other.example' }).env?.apiKey).toBeNull();
  setModelSetting(db, 'model-api-key-env', 'OTHER_KEY');
  expect(resolveModelConfig(db, {}).env?.apiKey).toBeNull();
  expect(readKeychain).not.toHaveBeenCalled();
  setModelSetting(db, 'model-api-key-env', 'TEST_KEY');
  expect(resolveModelConfig(db, {})).toMatchObject({ fromKeychain: true, env: { apiKey: 'saved-secret' } });
  expect(configureKeychain(db, 'remove', {})).toBeNull();
  expect(deleteKeychain).toHaveBeenCalledOnce();
  expect(resolveModelConfig(db, {}).env?.apiKey).toBeNull();
  db.close();
});
