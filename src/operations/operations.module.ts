import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { OperationsController } from './operations.controller';
import { ProjectBackupService } from './project-backup.service';
import { DiagnosticsController } from './diagnostics.controller';
import { DiagnosticsService } from './diagnostics.service';

@Module({
  imports: [ProjectsModule],
  controllers: [OperationsController, DiagnosticsController],
  providers: [ProjectBackupService, DiagnosticsService],
  exports: [ProjectBackupService, DiagnosticsService],
})
export class OperationsModule {}
