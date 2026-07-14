import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { LocalApiGuard } from './common/local-api.guard';
import { RuntimeConfigService } from './config/runtime-config.service';
import { SystemController } from './system/system.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { ProjectsModule } from './projects/projects.module';
import { JobsModule } from './jobs/jobs.module';
import { DocumentsModule } from './documents/documents.module';
import { AiModule } from './ai/ai.module';
import { CompilerModule } from './compiler/compiler.module';
import { StakeholdersModule } from './stakeholders/stakeholders.module';
import { ScenariosModule } from './scenarios/scenarios.module';
import { SimulationsModule } from './simulations/simulations.module';
import { OperationsModule } from './operations/operations.module';

@Module({
  imports: [
    AiModule,
    PersistenceModule,
    JobsModule,
    ProjectsModule,
    DocumentsModule,
    CompilerModule,
    StakeholdersModule,
    ScenariosModule,
    SimulationsModule,
    OperationsModule,
  ],
  controllers: [SystemController],
  providers: [
    RuntimeConfigService,
    {
      provide: APP_GUARD,
      useClass: LocalApiGuard,
    },
  ],
  exports: [RuntimeConfigService],
})
export class AppModule {}
