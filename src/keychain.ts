import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const security = '/usr/bin/security';
const options = { encoding: 'utf8', timeout: 3000, env: { PATH: '/usr/bin:/bin' } } as const;

// Only a fixed prefix and hex enter security's interactive command parser.
export function keychainService(endpoint: string, variable: string): string {
  return 'refluent-' + createHash('sha256').update(JSON.stringify([endpoint, variable])).digest('hex');
}

export function readKeychain(service: string): string | null {
  const result = spawnSync(security, ['find-generic-password', '-s', service, '-a', 'refluent', '-w'], options);
  return result.status === 0 ? result.stdout.trim() || null : null;
}

export function saveKeychain(service: string, key: string): boolean {
  // Keep credentials out of command arguments, logs and shell history.
  const hex = Buffer.from(key).toString('hex');
  const result = spawnSync(security, ['-i'], {
    ...options,
    input: `add-generic-password -U -s ${service} -a refluent -X ${hex}\n`,
  });
  return result.status === 0 && readKeychain(service) === key;
}

export function deleteKeychain(service: string): boolean {
  const result = spawnSync(security, ['delete-generic-password', '-s', service, '-a', 'refluent'], options);
  return result.status === 0 || result.status === 44;
}
