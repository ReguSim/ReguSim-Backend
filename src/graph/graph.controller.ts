import { Body, Controller, Get, Param, Patch } from '@nestjs/common';
import { parseSchema } from '../common/parse-schema';
import { envelope } from '../contracts/api-contract';
import { reviewGraphProposalSchema } from '../domain/schemas';
import { ContextPackRegistryService } from '../persistence/context-pack-registry.service';
import { GraphCompositionService } from './graph-composition.service';

@Controller()
export class GraphController {
  constructor(
    private readonly graph: GraphCompositionService,
    private readonly contextPacks: ContextPackRegistryService,
  ) {}

  @Get('context-packs')
  listPacks() {
    return envelope(this.contextPacks.listPacks());
  }

  @Get('context-packs/:packId/versions')
  listPackVersions(@Param('packId') packId: string) {
    return envelope(this.contextPacks.listVersions(packId));
  }

  @Get('projects/:projectId/graph')
  composedGraph(@Param('projectId') projectId: string) {
    return envelope(this.graph.compose(projectId));
  }

  @Get('projects/:projectId/graph-change-sets')
  listChangeSets(@Param('projectId') projectId: string) {
    return envelope(this.graph.listChangeSets(projectId));
  }

  @Patch('projects/:projectId/graph-change-sets/:changeSetId/review')
  reviewChangeSet(
    @Param('projectId') projectId: string,
    @Param('changeSetId') changeSetId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.graph.reviewChangeSet(
        projectId,
        changeSetId,
        parseSchema(reviewGraphProposalSchema, body),
      ),
    );
  }

  @Get('projects/:projectId/focus-regulations')
  listFocusRegulations(@Param('projectId') projectId: string) {
    return envelope(this.graph.listFocusRegulations(projectId));
  }

  @Get('projects/:projectId/policy-deltas')
  listPolicyDeltas(@Param('projectId') projectId: string) {
    return envelope(this.graph.listPolicyDeltas(projectId));
  }

  @Patch('projects/:projectId/policy-deltas/:policyDeltaId/review')
  reviewPolicyDelta(
    @Param('projectId') projectId: string,
    @Param('policyDeltaId') policyDeltaId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.graph.reviewPolicyDelta(
        projectId,
        policyDeltaId,
        parseSchema(reviewGraphProposalSchema, body),
      ),
    );
  }
}
