import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { SimulationsModule } from '../simulations/simulations.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { ChatsController } from './chats.controller';
import { ChatsService } from './chats.service';

@Module({
  imports: [ProjectsModule, RetrievalModule, SimulationsModule],
  controllers: [ReportsController, ChatsController],
  providers: [ReportsService, ChatsService],
  exports: [ReportsService, ChatsService],
})
export class ReportingModule {}
