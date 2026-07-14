import 'reflect-metadata';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/api-exception.filter';
import { RuntimeConfigService } from './config/runtime-config.service';

async function bootstrap(): Promise<void> {
  const adapter = new FastifyAdapter({
    logger: {
      level: process.env.NODE_ENV === 'production' ? 'info' : 'warn',
      redact: ['req.headers.x-regusim-token', 'headers.x-regusim-token'],
    },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: false,
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    bufferLogs: true,
  });
  const config = app.get(RuntimeConfigService);
  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin || config.allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error('Origin ditolak.'), false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['content-type', 'x-regusim-token', 'idempotency-key', 'x-content-sha256'],
    exposedHeaders: ['content-disposition', 'content-length', 'x-content-sha256'],
    credentials: false,
    maxAge: 600,
  });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  });
  await app.register(multipart, {
    limits: { fileSize: config.maxFileBytes, files: 20, fields: 40, parts: 60 },
  });
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableShutdownHooks();
  await app.listen({ host: config.host, port: config.port });
}

void bootstrap();
