import { Module } from '@nestjs/common';
import { CompilerModule } from '../compiler/compiler.module';
import { ProjectsModule } from '../projects/projects.module';
import { GraphCompositionService } from './graph-composition.service';
import { GraphController } from './graph.controller';

@Module({
  imports: [ProjectsModule, CompilerModule],
  controllers: [GraphController],
  providers: [GraphCompositionService],
  exports: [GraphCompositionService],
})
export class GraphModule {}
