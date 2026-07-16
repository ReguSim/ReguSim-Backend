import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { ScenariosController } from './scenarios.controller';
import { ScenariosService } from './scenarios.service';
import { GraphModule } from '../graph/graph.module';

@Module({
  imports: [ProjectsModule, RetrievalModule, GraphModule],
  controllers: [ScenariosController],
  providers: [ScenariosService],
  exports: [ScenariosService],
})
export class ScenariosModule {}
