import { Module } from '@nestjs/common';
import { CompilerModule } from '../compiler/compiler.module';
import { GraphModule } from '../graph/graph.module';
import { ProjectsModule } from '../projects/projects.module';
import { ScenariosModule } from '../scenarios/scenarios.module';
import { SimulationsModule } from '../simulations/simulations.module';
import { QuickSimulationController } from './quick-simulation.controller';
import { QuickSimulationService } from './quick-simulation.service';

@Module({
  imports: [ProjectsModule, CompilerModule, GraphModule, ScenariosModule, SimulationsModule],
  controllers: [QuickSimulationController],
  providers: [QuickSimulationService],
  exports: [QuickSimulationService],
})
export class QuickSimulationModule {}
