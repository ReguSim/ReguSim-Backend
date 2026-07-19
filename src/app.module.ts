import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { LocalApiGuard } from './common/local-api.guard';
import { RuntimeConfigModule } from './config/runtime-config.module';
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
import { RetrievalModule } from './retrieval/retrieval.module';
import { ReportingModule } from './reporting/reporting.module';
import { GraphModule } from './graph/graph.module';
import { QuickSimulationModule } from './quick-simulation/quick-simulation.module';

@Module({
  imports: [
    RuntimeConfigModule,
    AiModule,
    PersistenceModule,
    JobsModule,
    ProjectsModule,
    DocumentsModule,
    RetrievalModule,
    CompilerModule,
    GraphModule,
    QuickSimulationModule,
    StakeholdersModule,
    ScenariosModule,
    SimulationsModule,
    ReportingModule,
    OperationsModule,
  ],
  controllers: [SystemController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: LocalApiGuard,
    },
  ],
})
export class AppModule {}
