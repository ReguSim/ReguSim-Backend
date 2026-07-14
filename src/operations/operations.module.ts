import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { OperationsController } from './operations.controller';
import { ProjectBackupService } from './project-backup.service';

@Module({
  imports: [ProjectsModule],
  controllers: [OperationsController],
  providers: [ProjectBackupService],
  exports: [ProjectBackupService],
})
export class OperationsModule {}
