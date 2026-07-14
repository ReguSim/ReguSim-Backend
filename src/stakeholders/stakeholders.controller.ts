import { Body, Controller, Param, Post, Put } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import {
  assumptionSchema,
  obligationUpdateSchema,
  relationshipSchema,
  stakeholderObligationSchema,
  stakeholderSchema,
} from '../domain/schemas';
import { StakeholdersService } from './stakeholders.service';

@Controller('projects/:projectId')
export class StakeholdersController {
  constructor(private readonly stakeholders: StakeholdersService) {}

  @Post('stakeholders')
  createStakeholder(@Param('projectId') projectId: string, @Body() body: unknown) {
    return envelope(
      this.stakeholders.createStakeholder(projectId, parseSchema(stakeholderSchema, body)),
    );
  }

  @Put('stakeholders/:stakeholderId')
  updateStakeholder(
    @Param('projectId') projectId: string,
    @Param('stakeholderId') stakeholderId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.stakeholders.updateStakeholder(
        projectId,
        stakeholderId,
        parseSchema(stakeholderSchema, body),
      ),
    );
  }

  @Post('relationships')
  createRelationship(@Param('projectId') projectId: string, @Body() body: unknown) {
    return envelope(
      this.stakeholders.createRelationship(projectId, parseSchema(relationshipSchema, body)),
    );
  }

  @Put('relationships/:relationshipId')
  updateRelationship(
    @Param('projectId') projectId: string,
    @Param('relationshipId') relationshipId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.stakeholders.updateRelationship(
        projectId,
        relationshipId,
        parseSchema(relationshipSchema, body),
      ),
    );
  }

  @Put('obligations/:obligationId')
  updateObligation(
    @Param('projectId') projectId: string,
    @Param('obligationId') obligationId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.stakeholders.updateObligation(
        projectId,
        obligationId,
        parseSchema(obligationUpdateSchema, body),
      ),
    );
  }

  @Put('assignments/:assignmentId')
  updateAssignment(
    @Param('projectId') projectId: string,
    @Param('assignmentId') assignmentId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.stakeholders.updateAssignment(
        projectId,
        assignmentId,
        parseSchema(stakeholderObligationSchema, body),
      ),
    );
  }

  @Post('assumptions')
  createAssumption(@Param('projectId') projectId: string, @Body() body: unknown) {
    return envelope(
      this.stakeholders.createAssumption(projectId, parseSchema(assumptionSchema, body)),
    );
  }

  @Put('assumptions/:assumptionId')
  updateAssumption(
    @Param('projectId') projectId: string,
    @Param('assumptionId') assumptionId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.stakeholders.updateAssumption(
        projectId,
        assumptionId,
        parseSchema(assumptionSchema, body),
      ),
    );
  }
}
