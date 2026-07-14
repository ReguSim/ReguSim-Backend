import { Module } from '@nestjs/common';
import { JobsModule } from '../jobs/jobs.module';
import { ProjectsModule } from '../projects/projects.module';
import { ScenariosModule } from '../scenarios/scenarios.module';
import { SimulationBatchExecutor } from './simulation-batch.executor';
import { SimulationsController } from './simulations.controller';
import { SimulationsService } from './simulations.service';

@Module({
  imports: [JobsModule, ProjectsModule, ScenariosModule],
  controllers: [SimulationsController],
  providers: [SimulationBatchExecutor, SimulationsService],
  exports: [SimulationsService],
})
export class SimulationsModule {}
