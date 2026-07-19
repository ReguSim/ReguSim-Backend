import { Body, Controller, Headers, Param, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { quickSimulationOptionsSchema, quickSimulationRunSchema } from '../domain/schemas';
import { QuickSimulationService } from './quick-simulation.service';

@Controller('projects/:projectId/quick-simulation')
export class QuickSimulationController {
  constructor(private readonly quick: QuickSimulationService) {}

  @Post('prepare')
  prepare(@Param('projectId') projectId: string, @Body() body: unknown) {
    return envelope(this.quick.prepare(projectId, parseSchema(quickSimulationOptionsSchema, body ?? {})));
  }

  @Post('run')
  run(
    @Param('projectId') projectId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Body() body?: unknown,
  ) {
    const input = parseSchema(quickSimulationRunSchema, body ?? {});
    return envelope(this.quick.run(projectId, input.preparationId, idempotencyKey));
  }
}
