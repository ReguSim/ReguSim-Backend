import { z } from 'zod';
import { isCanonicalScenarioParameterKey } from './factor-catalog';

const nonEmpty = z.string().trim().min(1);
const id = z.string().uuid();
export const documentRoleSchema = z.enum(['context', 'focus_regulation']);

export const quickSimulationOptionsSchema = z
  .object({
    runCount: z.union([z.literal(100), z.literal(200), z.literal(500), z.literal(1000)]).default(200),
    horizonDays: z.union([z.literal(30), z.literal(90), z.literal(180)]).default(90),
    profile: z.enum(['balanced', 'deadline_pressure', 'implementation_stress', 'edge_case_coverage']).default('balanced'),
  })
  .strict();

export const quickSimulationRunSchema = z.object({ preparationId: id }).strict();

export const provenanceSchema = z
  .object({
    kind: z.enum(['evidence', 'analyst', 'template', 'derived']),
    evidenceIds: z.array(z.string()).default([]),
    note: z.string().trim().max(2_000).optional(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .strict()
  .refine((value) => value.kind !== 'evidence' || value.evidenceIds.length > 0, {
    message: 'Provenance evidence memerlukan minimal satu evidence ID.',
    path: ['evidenceIds'],
  });

export const distributionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('fixed'), value: z.number().min(0).max(1) }).strict(),
  z
    .object({
      type: z.literal('uniform'),
      min: z.number().min(0).max(1),
      max: z.number().min(0).max(1),
    })
    .strict()
    .refine((value) => value.min <= value.max, 'min harus <= max'),
  z
    .object({
      type: z.literal('triangular'),
      min: z.number().min(0).max(1),
      mode: z.number().min(0).max(1),
      max: z.number().min(0).max(1),
    })
    .strict()
    .refine((value) => value.min <= value.mode && value.mode <= value.max, {
      message: 'min harus <= mode <= max',
    }),
  z
    .object({
      type: z.literal('categorical'),
      values: z
        .array(
          z
            .object({
              value: z.number().min(0).max(1),
              probability: z.number().min(0).max(1),
            })
            .strict(),
        )
        .min(1),
    })
    .strict()
    .refine(
      (value) =>
        Math.abs(value.values.reduce((sum, entry) => sum + entry.probability, 0) - 1) < 1e-9,
      { message: 'jumlah probability harus 1' },
    ),
]);

export const createProjectSchema = z
  .object({
    name: nonEmpty.max(160),
    description: z.string().trim().max(5_000).default(''),
    policyQuestion: nonEmpty.max(3_000),
    classification: z.enum(['public', 'internal', 'confidential', 'restricted']).default('public'),
    retentionDays: z.number().int().min(1).max(3_650).nullable().default(null),
  })
  .strict();

export const updateProjectSchema = createProjectSchema.partial().strict();

export const projectStatusSchema = z.object({ status: z.enum(['active', 'archived']) }).strict();

export const deleteProjectSchema = z.object({ confirmProjectId: id }).strict();

export const updateDocumentMetadataSchema = z
  .object({
    role: documentRoleSchema.optional(),
    issuer: z.string().trim().max(500).nullable().optional(),
    title: z.string().trim().max(1_000).nullable().optional(),
    number: z.string().trim().max(300).nullable().optional(),
    publishedAt: z.string().date().nullable().optional(),
    effectiveAt: z.string().date().nullable().optional(),
    officialStatus: z.enum(['draft', 'official', 'unknown']).optional(),
    version: nonEmpty.max(100).optional(),
    language: nonEmpty.max(50).optional(),
  })
  .strict();

export const documentUploadSchema = z
  .object({
    filename: nonEmpty.max(500),
    contentBase64: nonEmpty.max(350_000_000),
    role: documentRoleSchema.optional(),
  })
  .strict();

export const documentManifestSchema = z
  .object({
    documents: z
      .array(
        z
          .object({
            filename: nonEmpty.max(500),
            role: documentRoleSchema.optional(),
            metadata: updateDocumentMetadataSchema,
          })
          .strict(),
      )
      .min(1)
      .max(1_000),
  })
  .strict();

export const reviewCandidateSchema = z
  .object({
    reviewStatus: z.enum(['accepted', 'rejected']),
    reviewerNote: z.string().trim().max(2_000).nullable().default(null),
    actorCandidate: nonEmpty.max(500).optional(),
    action: nonEmpty.max(2_000).optional(),
    object: z.string().trim().max(2_000).nullable().optional(),
    trigger: z.string().trim().max(2_000).nullable().optional(),
    deadline: z.string().trim().max(500).nullable().optional(),
    frequency: z.string().trim().max(500).nullable().optional(),
    threshold: z.string().trim().max(500).nullable().optional(),
    exception: z.string().trim().max(2_000).nullable().optional(),
    sanctionOrConsequence: z.string().trim().max(2_000).nullable().optional(),
    sector: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const reviewGraphProposalSchema = z
  .object({
    reviewStatus: z.enum(['approved', 'rejected']),
    reviewerNote: z.string().trim().max(2_000).nullable().default(null),
  })
  .strict();

export const stakeholderSchema = z
  .object({
    name: nonEmpty.max(500),
    aliases: z.array(nonEmpty.max(500)).max(50).default([]),
    type: nonEmpty.max(200).default('entitas'),
    sector: z.string().trim().max(300).nullable().default(null),
    jurisdiction: z.string().trim().max(300).nullable().default(null),
    roles: z
      .array(
        z.enum([
          'regulator',
          'supervisor',
          'implementer',
          'regulated_entity',
          'intermediary',
          'dependency_provider',
          'affected_group',
        ]),
      )
      .min(1),
    attributes: z
      .array(
        z
          .object({
            key: nonEmpty.max(200),
            distribution: distributionSchema.nullable(),
            provenance: provenanceSchema,
          })
          .strict(),
      )
      .default([]),
    provenance: provenanceSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const seen = new Set<string>();
    for (const [index, attribute] of value.attributes.entries()) {
      if (seen.has(attribute.key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Attribute ${attribute.key} tidak boleh duplikat.`,
          path: ['attributes', index, 'key'],
        });
      }
      seen.add(attribute.key);
    }
  });

export const relationshipSchema = z
  .object({
    sourceStakeholderId: id,
    targetStakeholderId: id,
    type: z.enum([
      'regulates',
      'supervises',
      'depends_on',
      'supplies',
      'reports_to',
      'represents',
      'affects',
      'competes_with',
      'shares_infrastructure_with',
      'receives_service_from',
    ]),
    strength: distributionSchema,
    bidirectional: z.boolean().default(false),
    provenance: provenanceSchema,
  })
  .strict()
  .refine((value) => value.sourceStakeholderId !== value.targetStakeholderId, {
    message: 'Relasi harus menghubungkan dua stakeholder berbeda.',
  });

export const stakeholderObligationSchema = z
  .object({
    initialState: z.enum([
      'not_assessed',
      'assessing',
      'clarification_requested',
      'preparing',
      'compliant',
      'partially_compliant',
      'delayed',
      'objecting',
      'non_compliant',
      'exempt',
    ]),
    mandatoryPrerequisiteAssignmentIds: z.array(id).max(100).default([]),
    exemptionConfirmed: z.boolean().default(false),
    provenance: provenanceSchema,
  })
  .strict();

export const obligationUpdateSchema = z
  .object({
    name: nonEmpty.max(500),
    modality: z
      .enum([
        'obligation',
        'prohibition',
        'right',
        'authority',
        'definition',
        'exception',
        'sanction',
        'other',
      ])
      .optional(),
    action: nonEmpty.max(2_000),
    object: z.string().trim().max(2_000).nullable(),
    trigger: z.string().trim().max(2_000).nullable(),
    deadline: z.string().trim().max(500).nullable(),
    frequency: z.string().trim().max(500).nullable().optional(),
    threshold: z.string().trim().max(500).nullable().optional(),
    sector: z.string().trim().max(500).nullable().optional(),
    exception: z.string().trim().max(2_000).nullable(),
    sanctionOrConsequence: z.string().trim().max(2_000).nullable(),
    provenance: provenanceSchema,
  })
  .strict();

const assumptionFields = {
  key: nonEmpty.max(200),
  distribution: distributionSchema,
  provenance: provenanceSchema.refine((value) => value.kind !== 'evidence', {
    message: 'Assumption harus berprovenance analyst, template, atau derived.',
  }),
  status: z.enum(['active', 'superseded', 'rejected']).default('active'),
};

export const assumptionSchema = z.discriminatedUnion('scopeType', [
  z.object({ scopeType: z.literal('stakeholder'), scopeId: id, ...assumptionFields }).strict(),
  z.object({ scopeType: z.literal('relationship'), scopeId: id, ...assumptionFields }).strict(),
  z.object({ scopeType: z.literal('scenario'), scopeId: id, ...assumptionFields }).strict(),
  z.object({ scopeType: z.literal('event'), scopeId: id, ...assumptionFields }).strict(),
  z
    .object({
      scopeType: z.literal('rule'),
      scopeId: z.literal('regusim-baseline-v1'),
      ...assumptionFields,
    })
    .strict(),
]);

export const scenarioEventSchema = z
  .object({
    id: id.optional(),
    atDay: z.number().int().min(0).max(36_500),
    type: z.enum([
      'regulation_published',
      'consultation_opened',
      'guidance_issued',
      'deadline_approaching',
      'effective_date_reached',
      'enforcement_notice',
      'sanction_applied',
      'budget_approved',
      'vendor_ready',
      'vendor_delayed',
      'system_failure',
      'peer_adoption_signal',
      'public_concern_signal',
      'exemption_granted',
      'external_shock',
    ]),
    sourceStakeholderId: id.nullable().default(null),
    targetStakeholderIds: z.array(id).default([]),
    targetObligationIds: z.array(id).default([]),
    severity: distributionSchema.default({ type: 'fixed', value: 0.5 }),
    payload: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .default({}),
    provenance: provenanceSchema,
  })
  .strict();

export const upsertScenarioSchema = z
  .object({
    name: nonEmpty.max(500),
    policyObjective: nonEmpty.max(3_000),
    startDate: z.string().date(),
    horizonDays: z.number().int().min(1).max(3_650),
    selectedDocumentIds: z.array(id).min(1),
    stakeholderIds: z.array(id).min(1),
    obligationIds: z.array(id).min(1),
    assignmentIds: z.array(id).min(1),
    parameters: z.array(
      z
        .object({
          key: nonEmpty.max(200),
          distribution: distributionSchema,
          provenance: provenanceSchema,
        })
        .strict(),
    ),
    events: z.array(scenarioEventSchema).max(1_000),
    ruleSetVersion: nonEmpty.max(100).default('1.0.0'),
    randomSeed: z.number().int().min(0).max(2_147_483_647),
    runCount: z.number().int().min(1).max(1_000),
    author: nonEmpty.max(300),
  })
  .strict()
  .superRefine((value, context) => {
    const parameterKeys = new Set<string>();
    for (const [index, parameter] of value.parameters.entries()) {
      if (!isCanonicalScenarioParameterKey(parameter.key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter ${parameter.key} tidak digunakan oleh engine.`,
          path: ['parameters', index, 'key'],
        });
      }
      if (parameterKeys.has(parameter.key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter ${parameter.key} tidak boleh duplikat.`,
          path: ['parameters', index, 'key'],
        });
      }
      parameterKeys.add(parameter.key);
    }
    const eventIds = new Set<string>();
    for (const [index, event] of value.events.entries()) {
      if (event.id && eventIds.has(event.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Event ${event.id} tidak boleh duplikat.`,
          path: ['events', index, 'id'],
        });
      }
      if (event.id) eventIds.add(event.id);
    }
  });

export const runSimulationSchema = z
  .object({
    runCount: z.number().int().min(1).max(1_000).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .strict();

export const createReportSchema = z.object({}).strict();

export const chatMessageSchema = z
  .object({
    message: nonEmpty.max(5_000),
  })
  .strict();

export const exportProjectSchema = z
  .object({
    simulationBatchId: id,
    formats: z
      .array(z.enum(['markdown', 'pdf']))
      .min(1)
      .max(2)
      .default(['markdown', 'pdf']),
  })
  .strict()
  .refine((value) => new Set(value.formats).size === value.formats.length, {
    message: 'Format export tidak boleh duplikat.',
    path: ['formats'],
  });

export const createBackupSchema = z
  .object({
    includeSourceDocuments: z.literal(true).default(true),
  })
  .strict();

export const restoreBackupSchema = z
  .object({
    backupId: id,
  })
  .strict();

export const createDiagnosticsSchema = z
  .object({
    projectId: id.nullable().default(null),
    includeRawContent: z.boolean().default(false),
    consent: z.boolean().default(false),
  })
  .strict()
  .refine((value) => !value.includeRawContent || value.consent, {
    message: 'Raw content hanya dapat disertakan setelah consent eksplisit.',
    path: ['consent'],
  });
