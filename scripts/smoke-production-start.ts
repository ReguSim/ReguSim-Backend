import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function main(): Promise<void> {
  const host = '127.0.0.1';
  const port = await reservePort(host);
  const token = randomBytes(32).toString('hex');
  const dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-production-smoke-'));
  const output: string[] = [];
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      REGUSIM_HOST: host,
      REGUSIM_PORT: String(port),
      REGUSIM_SESSION_TOKEN: token,
      REGUSIM_DATA_DIR: dataDirectory,
      REGUSIM_ALLOWED_ORIGINS: 'http://127.0.0.1:1420',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdout.on('data', (chunk: Buffer) => output.push(String(chunk)));
  child.stderr.on('data', (chunk: Buffer) => output.push(String(chunk)));

  try {
    await waitUntilReady(`http://${host}:${port}/health`, child, output);

    const unauthorized = await fetch(`http://${host}:${port}/runtime`);
    assert(unauthorized.status === 401, `runtime tanpa token mengembalikan ${unauthorized.status}`);

    const runtime = await fetch(`http://${host}:${port}/runtime`, {
      headers: { 'x-regusim-token': token },
    });
    assert(runtime.status === 200, `runtime dengan token mengembalikan ${runtime.status}`);

    const preflight = await fetch(`http://${host}:${port}/projects`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://127.0.0.1:1420',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-regusim-token,idempotency-key',
      },
    });
    assert(preflight.ok, `CORS preflight mengembalikan ${preflight.status}`);
    assert(
      preflight.headers.get('access-control-allow-origin') === 'http://127.0.0.1:1420',
      'CORS preflight tidak mengembalikan origin desktop yang tepat',
    );
    const allowedHeaders = (
      preflight.headers.get('access-control-allow-headers') ?? ''
    ).toLowerCase();
    for (const header of ['content-type', 'x-regusim-token', 'idempotency-key']) {
      assert(allowedHeaders.includes(header), `CORS preflight tidak mengizinkan ${header}`);
    }

    process.stdout.write(`Production startup smoke passed on ${host}:${port}.\n`);
  } finally {
    child.kill();
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    rmSync(dataDirectory, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

async function reservePort(host: string): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  const selectedPort = typeof address === 'object' && address ? address.port : null;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!selectedPort) throw new Error('Tidak dapat memilih port smoke test.');
  return selectedPort;
}

async function waitUntilReady(
  url: string,
  processHandle: ChildProcess,
  output: string[],
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (processHandle.exitCode !== null) {
      throw new Error(`Backend production berhenti sebelum siap.\n${output.join('')}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Expected while the local listener is starting.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Backend production tidak siap dalam 15 detik.\n${output.join('')}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
