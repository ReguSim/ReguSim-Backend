import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeConfigService } from '../config/runtime-config.service';
import { LocalApiGuard } from './local-api.guard';

describe('LocalApiGuard', () => {
  const sessionToken = 'local-session-token-that-is-long-enough';

  it('allows an explicitly public route without inspecting the request', () => {
    const reflector = createReflector(true);
    const guard = new LocalApiGuard(reflector, createConfig(sessionToken));
    const context = createContext({}, true);

    expect(guard.canActivate(context)).toBe(true);
  });

  it('allows an authenticated request from an approved desktop origin', () => {
    const guard = new LocalApiGuard(createReflector(false), createConfig(sessionToken));
    const context = createContext({
      origin: 'http://tauri.localhost',
      'x-regusim-token': sessionToken,
    });

    expect(guard.canActivate(context)).toBe(true);
  });

  it('allows a token-authenticated loopback request without an Origin header', () => {
    const guard = new LocalApiGuard(createReflector(false), createConfig(sessionToken));
    const context = createContext({ 'x-regusim-token': sessionToken });

    expect(guard.canActivate(context)).toBe(true);
  });

  it('rejects an unapproved browser origin before accepting its token', () => {
    const guard = new LocalApiGuard(createReflector(false), createConfig(sessionToken));
    const context = createContext({
      origin: 'https://attacker.example',
      'x-regusim-token': sessionToken,
    });

    expectGuardError(guard, context, 'ORIGIN_NOT_ALLOWED');
  });

  it.each([
    ['missing', {}],
    ['incorrect', { 'x-regusim-token': 'incorrect-token' }],
  ])('rejects a %s local session token', (_label, headers) => {
    const guard = new LocalApiGuard(createReflector(false), createConfig(sessionToken));

    expectGuardError(guard, createContext(headers), 'INVALID_LOCAL_TOKEN');
  });
});

function createReflector(isPublic: boolean): Reflector {
  return {
    getAllAndOverride: vi.fn().mockReturnValue(isPublic),
  } as unknown as Reflector;
}

function createConfig(sessionToken: string): RuntimeConfigService {
  return {
    allowedOrigins: new Set([
      'http://127.0.0.1:1420',
      'http://localhost:1420',
      'http://tauri.localhost',
      'tauri://localhost',
    ]),
    sessionToken,
  } as unknown as RuntimeConfigService;
}

function createContext(
  headers: Readonly<Record<string, string>>,
  failOnRequestInspection = false,
): ExecutionContext {
  const getRequest = (): { headers: Readonly<Record<string, string>> } => {
    if (failOnRequestInspection) {
      throw new Error('Public route must not inspect request headers.');
    }
    return { headers };
  };

  return {
    getHandler: () => function routeHandler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest }),
  } as unknown as ExecutionContext;
}

function expectGuardError(
  guard: LocalApiGuard,
  context: ExecutionContext,
  expectedCode: string,
): void {
  try {
    guard.canActivate(context);
    throw new Error('Guard unexpectedly allowed the request.');
  } catch (error) {
    expect(error).toBeInstanceOf(UnauthorizedException);
    expect((error as UnauthorizedException).getResponse()).toMatchObject({ code: expectedCode });
  }
}
