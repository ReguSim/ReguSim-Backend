import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DataDirectoryLock } from './data-directory-lock';

describe('DataDirectoryLock', () => {
  let dataDirectory: string | undefined;

  afterEach(() => {
    if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
  });

  it('rejects a concurrent live instance and preserves the current owner', () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-data-lock-'));
    const first = DataDirectoryLock.acquire(dataDirectory, {
      instanceId: '11111111-1111-4111-8111-111111111111',
      isProcessAlive: () => true,
    });

    expect(() =>
      DataDirectoryLock.acquire(dataDirectory!, {
        instanceId: '22222222-2222-4222-8222-222222222222',
        isProcessAlive: () => true,
      }),
    ).toThrowError(expect.objectContaining({ code: 'DATA_DIRECTORY_LOCKED' }));
    expect(readFileSync(first.receiptPath, 'utf8')).toContain(first.receipt.instanceId);
    expect(first.isHeld).toBe(true);
    expect(first.release()).toBe(true);
  });

  it('removes a dead PID receipt before acquiring ownership', () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-data-lock-'));
    const stale = DataDirectoryLock.acquire(dataDirectory, {
      pid: 41_001,
      instanceId: '33333333-3333-4333-8333-333333333333',
    });

    const recovered = DataDirectoryLock.acquire(dataDirectory, {
      pid: 41_002,
      instanceId: '44444444-4444-4444-8444-444444444444',
      isProcessAlive: (pid) => pid === 41_002,
    });

    expect(() => readFileSync(stale.receiptPath, 'utf8')).toThrow();
    expect(recovered.isHeld).toBe(true);
    expect(recovered.release()).toBe(true);
  });

  it('cleans up its exact receipt once during graceful release', () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-data-lock-'));
    const lock = DataDirectoryLock.acquire(dataDirectory);

    expect(lock.release()).toBe(true);
    expect(lock.isHeld).toBe(false);
    expect(lock.release()).toBe(false);
    expect(() => readFileSync(lock.receiptPath, 'utf8')).toThrow();
  });

  it('does not delete a receipt whose contents no longer prove ownership', () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-data-lock-'));
    const lock = DataDirectoryLock.acquire(dataDirectory);
    const replacement = `${JSON.stringify({ ...lock.receipt, acquiredAt: new Date(0).toISOString() })}\n`;
    writeFileSync(lock.receiptPath, replacement, 'utf8');

    expect(lock.release()).toBe(false);
    expect(readFileSync(lock.receiptPath, 'utf8')).toBe(replacement);
  });

  it('fails closed when another receipt has been tampered with', () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-data-lock-'));
    const existing = DataDirectoryLock.acquire(dataDirectory, {
      instanceId: '55555555-5555-4555-8555-555555555555',
    });
    writeFileSync(existing.receiptPath, '{"version":1}\n', 'utf8');

    expect(() =>
      DataDirectoryLock.acquire(dataDirectory!, {
        instanceId: '66666666-6666-4666-8666-666666666666',
      }),
    ).toThrowError(expect.objectContaining({ code: 'DATA_DIRECTORY_LOCK_INVALID' }));
    expect(readFileSync(existing.receiptPath, 'utf8')).toBe('{"version":1}\n');
  });
});
