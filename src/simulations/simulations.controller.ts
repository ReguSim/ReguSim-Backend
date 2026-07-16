import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Body,
} from '@nestjs/common';
import { envelope } from '../contracts/api-contract';
import { parseSchema } from '../common/parse-schema';
import { runSimulationSchema } from '../domain/schemas';
import { SimulationsService } from './simulations.service';

@Controller()
export class SimulationsController {
  constructor(private readonly simulations: SimulationsService) {}

  @Post('scenarios/:scenarioId/simulations')
  start(
    @Param('scenarioId') scenarioId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    return envelope(
      this.simulations.start(
        scenarioId,
        parseSchema(runSimulationSchema, body ?? {}),
        idempotencyKey,
      ),
    );
  }

  @Get('simulations/:simulationId/progress')
  progress(@Param('simulationId') simulationId: string) {
    return envelope(this.simulations.getProgress(simulationId));
  }

  @Get('simulations/:simulationId/results')
  results(@Param('simulationId') simulationId: string) {
    return envelope(this.simulations.getResults(simulationId));
  }

  @Post('simulations/:simulationId/cancel')
  cancel(@Param('simulationId') simulationId: string) {
    return envelope(this.simulations.requestCancel(simulationId));
  }

  @Get('simulations/:simulationId/traces')
  traces(
    @Param('simulationId') simulationId: string,
    @Query('runIndex') runIndex: string | undefined,
  ) {
    return envelope(this.simulations.getTrace(simulationId, parseRunIndex(runIndex)));
  }

  @Post('simulations/:simulationId/traces/:runIndex/regenerate')
  regenerateTrace(
    @Param('simulationId') simulationId: string,
    @Param('runIndex') runIndex: string,
  ) {
    return envelope(this.simulations.regenerateTrace(simulationId, parseRunIndex(runIndex)));
  }
}

function parseRunIndex(value: string | undefined): number {
  if (value === undefined) {
    return 0;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BadRequestException({
      code: 'INVALID_RUN_INDEX',
      message: 'runIndex harus berupa integer non-negatif.',
    });
  }
  return parsed;
}
