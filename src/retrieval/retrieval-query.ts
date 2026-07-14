import { z } from 'zod';

const id = z.string().uuid();
const date = z.string().date();

export const retrievalFiltersSchema = z
  .object({
    documentIds: z.array(id).max(500).default([]),
    documentVersions: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
    stakeholderIds: z.array(id).max(500).default([]),
    obligationIds: z.array(id).max(500).default([]),
    sectors: z.array(z.string().trim().min(1).max(300)).max(100).default([]),
    documentStatuses: z
      .array(z.enum(['ready', 'needs_review']))
      .min(1)
      .max(2)
      .default(['ready', 'needs_review']),
    officialStatuses: z
      .array(z.enum(['draft', 'official', 'unknown']))
      .max(3)
      .default([]),
    candidateReviewStatuses: z
      .array(z.enum(['pending', 'accepted', 'rejected']))
      .max(3)
      .default([]),
    publishedFrom: date.optional(),
    publishedTo: date.optional(),
    effectiveFrom: date.optional(),
    effectiveTo: date.optional(),
  })
  .strict()
  .refine(
    (value) =>
      !value.publishedFrom || !value.publishedTo || value.publishedFrom <= value.publishedTo,
    { message: 'publishedFrom harus sebelum atau sama dengan publishedTo.' },
  )
  .refine(
    (value) =>
      !value.effectiveFrom || !value.effectiveTo || value.effectiveFrom <= value.effectiveTo,
    { message: 'effectiveFrom harus sebelum atau sama dengan effectiveTo.' },
  );

export const retrievalQuerySchema = z
  .object({
    text: z.string().max(5_000),
    filters: retrievalFiltersSchema.default({
      documentIds: [],
      documentVersions: [],
      stakeholderIds: [],
      obligationIds: [],
      sectors: [],
      documentStatuses: ['ready', 'needs_review'],
      officialStatuses: [],
      candidateReviewStatuses: [],
    }),
    relationshipExpansionHops: z.number().int().min(0).max(2).default(0),
    semantic: z.boolean().default(true),
    limit: z.number().int().min(1).max(100).default(20),
    lexicalLimit: z.number().int().min(1).max(1_000).default(100),
    semanticLimit: z.number().int().min(1).max(1_000).default(100),
    rrfK: z.number().int().min(1).max(1_000).default(60),
    semanticMinimumCosine: z.number().min(-1).max(1).default(0.25),
    minimumEvidence: z.number().int().min(1).max(100).default(1),
  })
  .strict();

export const retrievalIndexSchema = z
  .object({
    passageIds: z.array(id).max(10_000).optional(),
  })
  .strict();

export type RetrievalQueryInput = z.input<typeof retrievalQuerySchema>;
export type RetrievalQuery = z.output<typeof retrievalQuerySchema>;
export type RetrievalFilters = z.output<typeof retrievalFiltersSchema>;
export type RetrievalIndexInput = z.output<typeof retrievalIndexSchema>;
