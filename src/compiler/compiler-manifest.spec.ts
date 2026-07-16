import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { DocumentRecord, Passage } from '../domain/model';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { CompilerService } from './compiler.service';

const DIGEST = 'e'.repeat(64);

describe('Compiler model manifest persistence', () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    model: process.env.REGUSIM_OLLAMA_MODEL,
    modelDigest: process.env.REGUSIM_OLLAMA_MODEL_DIGEST,
  };
  let dataDirectory: string | null = null;
  let databases: DatabaseManagerService | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    databases?.onModuleDestroy();
    if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
    dataDirectory = null;
    databases = null;
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_OLLAMA_MODEL', previous.model);
    restore('REGUSIM_OLLAMA_MODEL_DIGEST', previous.modelDigest);
  });

  it('persists exact model and prompt manifests while deterministic fallback candidates stay null', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-compiler-manifest-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_OLLAMA_MODEL = 'qwen3:8b';
    process.env.REGUSIM_OLLAMA_MODEL_DIGEST = DIGEST;
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    const audit = new AuditService(databases);
    const evidenceState = new EvidenceStateService(databases);
    const projects = new ProjectsService(databases, audit, evidenceState);
    const jobs = new JobsService(databases);
    const compiler = new CompilerService(
      databases,
      projects,
      jobs,
      new ModelGatewayService(config),
      audit,
      evidenceState,
    );
    const project = projects.create({
      name: 'Manifest compiler fixture',
      description: 'Synthetic test only.',
      policyQuestion: 'Apa kewajiban implementasi?',
      classification: 'public',
      retentionDays: 30,
    });
    seedDocumentAndPassage(databases, project.id);
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ models: [{ name: 'qwen3:8b', digest: DIGEST }] }), {
            status: 200,
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              model: 'qwen3:8b',
              created_at: '2099-01-01T00:00:00Z',
              response: JSON.stringify({
                clauses: [
                  {
                    modality: 'obligation',
                    actorCandidate: 'Bank Kustodian',
                    action: 'menyimpan bukti pelaporan secara elektronik',
                    object: 'bukti pelaporan',
                    trigger: null,
                    deadline: null,
                    frequency: null,
                    threshold: null,
                    exception: null,
                    sanctionOrConsequence: null,
                    sector: 'keuangan',
                    confidence: 0.88,
                  },
                ],
              }),
            }),
            { status: 200 },
          ),
        ),
    );

    const job = compiler.queue(project.id);
    await vi.waitFor(() => expect(jobs.get(job.id).status).toBe('completed'));
    const candidates = compiler.list(project.id);
    const generated = candidates.find((candidate) => candidate.actorCandidate === 'Bank Kustodian');
    const deterministic = candidates.find(
      (candidate) => candidate.actorCandidate === 'Penyelenggara Sistem',
    );
    expect(generated).toMatchObject({
      extractionModelManifest: { provider: 'ollama', model: 'qwen3:8b', version: DIGEST },
      extractionPromptManifest: { id: 'regulatory-clause-extraction', version: '1.0.0' },
    });
    expect(deterministic).toMatchObject({
      extractionModelManifest: null,
      extractionPromptManifest: null,
    });
    expect(() =>
      compiler.review(project.id, generated!.id, {
        reviewStatus: 'accepted',
        reviewerNote: null,
      }),
    ).toThrow(ConflictException);
    compiler.review(
      project.id,
      generated!.id,
      { reviewStatus: 'accepted', reviewerNote: null },
      'graph_proposal',
    );
    compiler.review(
      project.id,
      deterministic!.id,
      {
        reviewStatus: 'rejected',
        reviewerNote: 'Fixture memilih candidate model.',
      },
      'graph_proposal',
    );

    const evidence = compiler.freezeEvidence(project.id);

    expect(evidence.modelManifest).toEqual({
      provider: 'ollama',
      model: 'qwen3:8b',
      version: DIGEST,
    });
    expect(evidence.promptManifest).toEqual({
      id: 'regulatory-clause-extraction',
      version: '1.0.0',
    });
    expect(evidence.compilerManifests).toEqual([
      {
        modelManifest: evidence.modelManifest,
        promptManifest: evidence.promptManifest,
        candidateIds: [generated!.id],
      },
    ]);
    expect(evidence.embeddingManifest).toBeNull();
    expect(evidence.embeddingCoverage).toMatchObject({ complete: false });
  });
});

function seedDocumentAndPassage(databases: DatabaseManagerService, projectId: string): void {
  const now = '2026-07-14T00:00:00.000Z';
  const documentId = randomUUID();
  const passageId = randomUUID();
  const text = 'Penyelenggara Sistem wajib melaporkan insiden paling lambat 24 jam.';
  const document: DocumentRecord = {
    id: documentId,
    projectId,
    originalName: 'fixture.md',
    storedName: `${documentId}.md`,
    kind: 'md',
    role: 'focus_regulation',
    roleDeclared: true,
    sha256: 'f'.repeat(64),
    sizeBytes: text.length,
    issuer: 'Regulator Fixture',
    title: 'Dokumen Fixture',
    number: 'FIX-1',
    publishedAt: '2026-07-14',
    effectiveAt: null,
    officialStatus: 'draft',
    version: '1',
    language: 'id',
    parserVersion: 'fixture',
    status: 'ready',
    warnings: [],
    passageCount: 1,
    pageCount: null,
    hasTextLayer: true,
    ocrGenerated: false,
    importedAt: now,
  };
  const passage: Passage = {
    id: passageId,
    projectId,
    documentId,
    ordinal: 0,
    text,
    hierarchy: ['Fixture'],
    anchor: {
      documentId,
      page: null,
      section: 'Fixture',
      paragraph: 1,
      startOffset: 0,
      endOffset: text.length,
      excerpt: text,
    },
  };
  const database = databases.get(projectId);
  database
    .prepare(
      `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(document.id, projectId, document.sha256, document.status, json(document), now, now);
  database
    .prepare(
      `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      passage.id,
      projectId,
      documentId,
      0,
      text,
      JSON.stringify(passage.hierarchy),
      JSON.stringify(passage.anchor),
    );
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
