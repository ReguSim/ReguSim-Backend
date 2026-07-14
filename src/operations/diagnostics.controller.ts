import { Body, Controller, Get, Param, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { createReadStream } from 'node:fs';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { createDiagnosticsSchema } from '../domain/schemas';
import { DiagnosticsService } from './diagnostics.service';

@Controller()
export class DiagnosticsController {
  constructor(private readonly diagnostics: DiagnosticsService) {}

  @Post('diagnostics')
  create(@Body() body: unknown) {
    return envelope(this.diagnostics.create(parseSchema(createDiagnosticsSchema, body ?? {})));
  }

  @Get('diagnostics/:diagnosticId/download')
  downloadGlobal(@Param('diagnosticId') diagnosticId: string, @Res() reply: FastifyReply): void {
    this.sendDownload(this.diagnostics.download(diagnosticId, null), reply);
  }

  @Get('projects/:projectId/diagnostics/:diagnosticId/download')
  downloadProject(
    @Param('projectId') projectId: string,
    @Param('diagnosticId') diagnosticId: string,
    @Res() reply: FastifyReply,
  ): void {
    this.sendDownload(this.diagnostics.download(diagnosticId, projectId), reply);
  }

  private sendDownload(
    downloaded: ReturnType<DiagnosticsService['download']>,
    reply: FastifyReply,
  ): void {
    void reply
      .header('content-type', downloaded.bundle.contentType)
      .header('content-disposition', `attachment; filename="${downloaded.bundle.filename}"`)
      .header('content-length', downloaded.bundle.sizeBytes)
      .header('x-content-sha256', downloaded.bundle.sha256)
      .header('cache-control', 'no-store')
      .send(createReadStream(downloaded.path));
  }
}
