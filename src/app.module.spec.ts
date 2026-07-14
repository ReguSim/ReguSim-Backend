import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import { AppModule } from './app.module';
import { DataDirectoryLockService } from './config/data-directory-lock.service';
import { DatabaseManagerService } from './persistence/database-manager.service';

describe('AppModule bootstrap', () => {
  let app: INestApplication | undefined;
  let dataDirectory: string | undefined;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  afterEach(async () => {
    await app?.close();
    if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('resolves global runtime configuration for imported modules', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-bootstrap-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-bootstrap';
    const testingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = testingModule.createNestApplication(new FastifyAdapter());

    await app.init();

    expect(app.get(DatabaseManagerService)).toBeInstanceOf(DatabaseManagerService);
    const dataDirectoryLock = app.get(DataDirectoryLockService);
    expect(dataDirectoryLock.isHeld).toBe(true);

    await app.close();
    app = undefined;
    expect(dataDirectoryLock.isHeld).toBe(false);
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
