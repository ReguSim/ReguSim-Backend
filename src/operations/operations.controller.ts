import { Body, Controller, Param, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { createBackupSchema, restoreBackupSchema } from '../domain/schemas';
import { ProjectBackupService } from './project-backup.service';

@Controller('projects/:projectId')
export class OperationsController {
  constructor(private readonly backups: ProjectBackupService) {}

  @Post('backup')
  backup(@Param('projectId') projectId: string, @Body() body: unknown) {
    parseSchema(createBackupSchema, body ?? {});
    return envelope(this.backups.backup(projectId));
  }

  @Post('restore')
  restore(
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    const input = parseSchema(restoreBackupSchema, body);
    return envelope(this.backups.restore(projectId, input.backupId));
  }
}
