import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

const LOCK_DIRECTORY_NAME = '.regusim-data-dir.lock';
const RECEIPT_VERSION = 1;
const INSTANCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DataDirectoryLockErrorCode =
  'DATA_DIRECTORY_LOCKED' | 'DATA_DIRECTORY_LOCK_INVALID' | 'DATA_DIRECTORY_LOCK_IO_ERROR';

export class DataDirectoryLockError extends Error {
  constructor(
    readonly code: DataDirectoryLockErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DataDirectoryLockError';
  }
}

export interface DataDirectoryLockReceipt {
  readonly version: 1;
  readonly pid: number;
  readonly instanceId: string;
  readonly acquiredAt: string;
}

interface DataDirectoryLockDependencies {
  readonly pid?: number;
  readonly instanceId?: string;
  readonly now?: () => Date;
  readonly isProcessAlive?: (pid: number) => boolean;
}

interface ReceiptRecord {
  readonly path: string;
  readonly raw: string;
  readonly receipt: DataDirectoryLockReceipt;
}

export class DataDirectoryLock {
  readonly lockDirectory: string;
  readonly receiptPath: string;
  readonly receipt: DataDirectoryLockReceipt;

  private held = true;
  private readonly rawReceipt: string;

  private constructor(lockDirectory: string, record: ReceiptRecord) {
    this.lockDirectory = lockDirectory;
    this.receiptPath = record.path;
    this.receipt = record.receipt;
    this.rawReceipt = record.raw;
  }

  static acquire(
    dataDirectory: string,
    dependencies: DataDirectoryLockDependencies = {},
  ): DataDirectoryLock {
    const lockDirectory = join(resolve(dataDirectory), LOCK_DIRECTORY_NAME);
    mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });

    const receipt: DataDirectoryLockReceipt = {
      version: RECEIPT_VERSION,
      pid: dependencies.pid ?? process.pid,
      instanceId: dependencies.instanceId ?? randomUUID(),
      acquiredAt: (dependencies.now ?? (() => new Date()))().toISOString(),
    };
    assertReceipt(receipt);

    const receiptPath = join(lockDirectory, `${receipt.instanceId}.json`);
    const raw = `${JSON.stringify(receipt)}\n`;
    createReceipt(receiptPath, raw);
    const ownRecord = { path: receiptPath, raw, receipt };

    try {
      const isProcessAlive = dependencies.isProcessAlive ?? defaultIsProcessAlive;
      for (const fileName of readdirSync(lockDirectory).sort()) {
        const candidatePath = join(lockDirectory, fileName);
        if (candidatePath === receiptPath) continue;

        const candidate = readReceipt(candidatePath, fileName);
        if (isProcessAlive(candidate.receipt.pid)) {
          throw new DataDirectoryLockError(
            'DATA_DIRECTORY_LOCKED',
            `Direktori data sedang digunakan instance lain (PID ${candidate.receipt.pid}).`,
          );
        }
        removeReceiptIfOwned(candidate);
      }
      return new DataDirectoryLock(lockDirectory, ownRecord);
    } catch (error) {
      removeReceiptIfOwned(ownRecord, false);
      if (error instanceof DataDirectoryLockError) throw error;
      throw new DataDirectoryLockError(
        'DATA_DIRECTORY_LOCK_IO_ERROR',
        'Kepemilikan direktori data tidak dapat diverifikasi; startup ditolak.',
        { cause: error },
      );
    }
  }

  get isHeld(): boolean {
    return this.held;
  }

  release(): boolean {
    if (!this.held) return false;
    const removed = removeReceiptIfOwned(
      { path: this.receiptPath, raw: this.rawReceipt, receipt: this.receipt },
      false,
    );
    if (removed) this.held = false;
    return removed;
  }
}

function createReceipt(path: string, raw: string): void {
  let descriptor: number | undefined;
  let created = false;
  let failure: unknown;
  try {
    descriptor = openSync(path, 'wx', 0o600);
    created = true;
    writeFileSync(descriptor, raw, { encoding: 'utf8' });
    fsyncSync(descriptor);
  } catch (error) {
    failure = error;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  if (failure !== undefined) {
    if (created) {
      try {
        unlinkSync(path);
      } catch {
        // A partial unique receipt remains fail-closed if the filesystem refuses cleanup.
      }
    }
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_IO_ERROR',
      'Receipt lock direktori data tidak dapat dibuat secara atomik.',
      { cause: failure },
    );
  }
}

function readReceipt(path: string, fileName: string): ReceiptRecord {
  if (!INSTANCE_ID_PATTERN.test(fileName.replace(/\.json$/i, '')) || !fileName.endsWith('.json')) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_INVALID',
      'Lock direktori data berisi receipt yang tidak dikenali; startup ditolak.',
    );
  }

  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_INVALID',
      'Receipt lock direktori data tidak dapat dibaca; startup ditolak.',
      { cause: error },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_INVALID',
      'Receipt lock direktori data rusak; startup ditolak.',
      { cause: error },
    );
  }
  assertReceipt(parsed);
  if (`${parsed.instanceId}.json` !== fileName) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_INVALID',
      'Identitas receipt lock tidak cocok dengan nama file; startup ditolak.',
    );
  }
  return { path, raw, receipt: parsed };
}

function assertReceipt(value: unknown): asserts value is DataDirectoryLockReceipt {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== RECEIPT_VERSION ||
    !('pid' in value) ||
    !Number.isSafeInteger(value.pid) ||
    Number(value.pid) <= 0 ||
    !('instanceId' in value) ||
    typeof value.instanceId !== 'string' ||
    !INSTANCE_ID_PATTERN.test(value.instanceId) ||
    !('acquiredAt' in value) ||
    typeof value.acquiredAt !== 'string' ||
    !Number.isFinite(Date.parse(value.acquiredAt))
  ) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_INVALID',
      'Receipt lock direktori data tidak valid; startup ditolak.',
    );
  }
}

function removeReceiptIfOwned(record: ReceiptRecord, required = true): boolean {
  if (!existsSync(record.path)) {
    if (required) {
      throw new DataDirectoryLockError(
        'DATA_DIRECTORY_LOCK_IO_ERROR',
        'Receipt lock berubah saat diverifikasi; startup ditolak.',
      );
    }
    return false;
  }

  let current: string;
  try {
    current = readFileSync(record.path, 'utf8');
  } catch (error) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_IO_ERROR',
      'Receipt lock tidak dapat diverifikasi sebelum cleanup.',
      { cause: error },
    );
  }
  if (current !== record.raw) {
    if (required) {
      throw new DataDirectoryLockError(
        'DATA_DIRECTORY_LOCK_IO_ERROR',
        'Receipt lock berubah saat diverifikasi; startup ditolak.',
      );
    }
    return false;
  }

  try {
    unlinkSync(record.path);
    return true;
  } catch (error) {
    throw new DataDirectoryLockError(
      'DATA_DIRECTORY_LOCK_IO_ERROR',
      'Receipt lock tidak dapat dibersihkan dengan aman.',
      { cause: error },
    );
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasErrorCode(error) && error.code === 'ESRCH') return false;
    return true;
  }
}

function hasErrorCode(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
