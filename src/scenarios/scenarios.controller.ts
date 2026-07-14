import { Body, Controller, Param, Post, Put } from '@nestjs/common';
import { envelope } from '../contracts/api-contract';
import { parseSchema } from '../common/parse-schema';
import { upsertScenarioSchema } from '../domain/schemas';
import { ScenariosService } from './scenarios.service';

@Controller()
export class ScenariosController {
  constructor(private readonly scenarios: ScenariosService) {}

  @Put('projects/:projectId/scenarios/:scenarioId')
  upsert(
    @Param('projectId') projectId: string,
    @Param('scenarioId') scenarioId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.scenarios.upsert(projectId, scenarioId, parseSchema(upsertScenarioSchema, body)),
    );
  }

  @Post('scenarios/:scenarioId/validate')
  validate(@Param('scenarioId') scenarioId: string) {
    return envelope(this.scenarios.validateById(scenarioId));
  }
}
