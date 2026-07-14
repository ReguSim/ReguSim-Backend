import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { OperationsController } from './operations.controller';
import { ProjectBackupService } from './project-backup.service';
import { DiagnosticsController } from './diagnostics.controller';
import { DiagnosticsService } from './diagnostics.service';
import { ReportingModule } from '../reporting/reporting.module';
import { ProjectExportService } from './project-export.service';

@Module({
  imports: [ProjectsModule, ReportingModule],
  controllers: [OperationsController, DiagnosticsController],
  providers: [ProjectBackupService, DiagnosticsService, ProjectExportService],
  exports: [ProjectBackupService, DiagnosticsService, ProjectExportService],
})
export class OperationsModule {}
