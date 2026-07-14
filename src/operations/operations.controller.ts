import { Body, Controller, Get, Param, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { createReadStream } from 'node:fs';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { createBackupSchema, exportProjectSchema, restoreBackupSchema } from '../domain/schemas';
import { ProjectBackupService } from './project-backup.service';
import { ProjectExportService } from './project-export.service';

@Controller('projects/:projectId')
export class OperationsController {
  constructor(
    private readonly backups: ProjectBackupService,
    private readonly exports: ProjectExportService,
  ) {}

  @Post('export')
  async export(@Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parseSchema(exportProjectSchema, body);
    return envelope(await this.exports.export(projectId, input.simulationBatchId, input.formats));
  }

  @Get('artifacts/:artifactId/download')
  download(
    @Param('projectId') projectId: string,
    @Param('artifactId') artifactId: string,
    @Res() reply: FastifyReply,
  ): void {
    const downloaded = this.exports.download(projectId, artifactId);
    void reply
      .header('content-type', downloaded.artifact.contentType)
      .header('content-disposition', `attachment; filename="${downloaded.artifact.filename}"`)
      .header('content-length', downloaded.content.length)
      .header('x-content-sha256', downloaded.artifact.sha256)
      .header('cache-control', 'no-store')
      .send(downloaded.content);
  }

  @Post('backup')
  backup(@Param('projectId') projectId: string, @Body() body: unknown) {
    parseSchema(createBackupSchema, body ?? {});
    return envelope(this.backups.backup(projectId));
  }

  @Get('backups/:backupId/download')
  downloadBackup(
    @Param('projectId') projectId: string,
    @Param('backupId') backupId: string,
    @Res() reply: FastifyReply,
  ): void {
    const downloaded = this.backups.download(projectId, backupId);
    void reply
      .header('content-type', downloaded.backup.contentType)
      .header('content-disposition', `attachment; filename="${downloaded.backup.filename}"`)
      .header('content-length', downloaded.backup.sizeBytes)
      .header('x-content-sha256', downloaded.backup.sha256)
      .header('cache-control', 'no-store')
      .send(createReadStream(downloaded.path));
  }

  @Post('restore')
  restore(@Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parseSchema(restoreBackupSchema, body);
    return envelope(this.backups.restore(projectId, input.backupId));
  }
}
