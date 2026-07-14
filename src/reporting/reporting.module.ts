import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { SimulationsModule } from '../simulations/simulations.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({
  imports: [ProjectsModule, RetrievalModule, SimulationsModule],
  controllers: [ReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportingModule {}
