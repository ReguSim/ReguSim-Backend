import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  type ExceptionFilter,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { API_CONTRACT_VERSION, type ApiErrorEnvelope } from '../contracts/api-contract';

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const reply = context.getResponse<FastifyReply>();
    const request = context.getRequest<FastifyRequest>();
    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const response = exception instanceof HttpException ? exception.getResponse() : null;
    const normalized = normalizeException(response, status);
    const body: ApiErrorEnvelope = {
      apiContractVersion: API_CONTRACT_VERSION,
      error: {
        code: normalized.code,
        message: normalized.message,
        details: normalized.details,
        requestId: request.id,
      },
    };
    void reply.status(status).send(body);
  }
}

function normalizeException(
  response: string | object | null,
  status: number,
): { code: string; message: string; details: unknown } {
  if (typeof response === 'string') {
    return { code: `HTTP_${status}`, message: response, details: null };
  }
  if (response && 'code' in response && 'message' in response) {
    const record = response as { code: unknown; message: unknown; details?: unknown };
    return {
      code: String(record.code),
      message: String(record.message),
      details: record.details ?? null,
    };
  }
  if (response && 'message' in response) {
    const record = response as { message: unknown; error?: unknown };
    return {
      code: `HTTP_${status}`,
      message: Array.isArray(record.message) ? record.message.join('; ') : String(record.message),
      details: record.error ?? null,
    };
  }
  return {
    code: status === 500 ? 'INTERNAL_ERROR' : `HTTP_${status}`,
    message: status === 500 ? 'Terjadi kesalahan internal.' : 'Permintaan tidak dapat diproses.',
    details: null,
  };
}
