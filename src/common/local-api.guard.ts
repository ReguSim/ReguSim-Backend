import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { PUBLIC_ROUTE } from './public-route';

@Injectable()
export class LocalApiGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: RuntimeConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const origin = request.headers.origin;
    if (origin && !this.config.allowedOrigins.has(origin)) {
      throw new UnauthorizedException({ code: 'ORIGIN_NOT_ALLOWED', message: 'Origin ditolak.' });
    }
    const provided = request.headers['x-regusim-token'];
    const token = Array.isArray(provided) ? provided[0] : provided;
    if (!token || !constantTimeEqual(token, this.config.sessionToken)) {
      throw new UnauthorizedException({
        code: 'INVALID_LOCAL_TOKEN',
        message: 'Token sesi lokal tidak valid.',
      });
    }
    return true;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
