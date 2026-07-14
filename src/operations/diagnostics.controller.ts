import { Body, Controller, Post } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { createDiagnosticsSchema } from '../domain/schemas';
import { DiagnosticsService } from './diagnostics.service';

@Controller()
export class DiagnosticsController {
  constructor(private readonly diagnostics: DiagnosticsService) {}

  @Post('diagnostics')
  create(@Body() body: unknown) {
    return envelope(
      this.diagnostics.create(parseSchema(createDiagnosticsSchema, body ?? {})),
    );
  }
}
