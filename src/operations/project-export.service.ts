import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import PDFDocument from 'pdfkit';
import type { ExportArtifactResponse } from '../contracts/api-contract';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { ReportsService } from '../reporting/reports.service';

export interface DownloadedArtifact {
  artifact: ExportArtifactResponse;
  content: Buffer;
}

@Injectable()
export class ProjectExportService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly reports: ReportsService,
    private readonly audit: AuditService,
  ) {}

  async export(
    projectId: string,
    simulationBatchId: string,
    formats: Array<'markdown' | 'pdf'>,
  ): Promise<ExportArtifactResponse[]> {
    this.projects.get(projectId);
    const report =
      this.reports.latestForBatch(projectId, simulationBatchId) ??
      (await this.reports.create(simulationBatchId, `export-report:${simulationBatchId}`));
    if (report.structured.projectId !== projectId) {
      throw new NotFoundException({
        code: 'SIMULATION_NOT_FOUND',
        message: 'Simulation batch tidak ditemukan pada project ini.',
      });
    }
    const createdAt = new Date().toISOString();
    const exportsRoot = this.databases.projectSubpath(projectId, 'exports');
    const artifacts: ExportArtifactResponse[] = [];
    const createdPaths: string[] = [];
    try {
      for (const format of formats) {
        const id = randomUUID();
        const filename = `ria-${report.id}-${id}.${format === 'markdown' ? 'md' : 'pdf'}`;
        const path = resolve(exportsRoot, filename);
        assertContained(exportsRoot, path);
        const content =
          format === 'markdown'
            ? Buffer.from(report.markdown, 'utf8')
            : await renderPdf(report.markdown, report.structured.title);
        validateExportBytes(format, content);
        writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
        createdPaths.push(path);
        artifacts.push({
          id,
          projectId,
          simulationBatchId,
          reportId: report.id,
          kind: format,
          filename,
          contentType:
            format === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/pdf',
          downloadPath: `/projects/${projectId}/artifacts/${id}/download`,
          sha256: createHash('sha256').update(content).digest('hex'),
          sizeBytes: content.length,
          createdAt,
        });
      }
      const database = this.databases.get(projectId);
      transaction(database, () => {
        const insert = database.prepare(
          `INSERT INTO artifacts(id, project_id, kind, data_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const artifact of artifacts) {
          insert.run(artifact.id, projectId, artifact.kind, json(artifact), createdAt);
        }
      });
      this.audit.append(projectId, {
        action: 'report.exported',
        objectType: 'report',
        objectId: report.id,
        details: {
          simulationBatchId,
          artifactCount: artifacts.length,
          totalSizeBytes: artifacts.reduce((sum, artifact) => sum + artifact.sizeBytes, 0),
        },
      });
      return artifacts;
    } catch (error) {
      for (const path of createdPaths) {
        if (existsSync(path)) rmSync(path, { force: false });
      }
      throw error;
    }
  }

  download(projectId: string, artifactId: string): DownloadedArtifact {
    this.projects.get(projectId);
    const artifact = readJsonRow<ExportArtifactResponse>(
      this.databases.get(projectId),
      `SELECT data_json FROM artifacts
       WHERE id = ? AND project_id = ? AND kind IN ('markdown', 'pdf')`,
      artifactId,
      projectId,
    );
    if (!artifact || !/^[a-zA-Z0-9._-]+$/.test(artifact.filename)) {
      throw new NotFoundException({
        code: 'ARTIFACT_NOT_FOUND',
        message: 'Artifact export tidak ditemukan.',
      });
    }
    const exportsRoot = this.databases.projectSubpath(projectId, 'exports');
    const path = resolve(exportsRoot, artifact.filename);
    assertContained(exportsRoot, path);
    if (!existsSync(path)) {
      throw new NotFoundException({
        code: 'ARTIFACT_FILE_NOT_FOUND',
        message: 'File artifact tidak ditemukan di penyimpanan lokal.',
      });
    }
    const stat = statSync(path);
    if (!stat.isFile() || stat.size !== artifact.sizeBytes || hashFile(path) !== artifact.sha256) {
      throw new UnprocessableEntityException({
        code: 'ARTIFACT_INTEGRITY_FAILED',
        message: 'Ukuran atau checksum artifact tidak cocok.',
      });
    }
    return { artifact, content: readFileSync(path) };
  }
}

async function renderPdf(markdown: string, title: string): Promise<Buffer> {
  return new Promise<Buffer>((resolvePromise, reject) => {
    const document = new PDFDocument({
      size: 'A4',
      margins: { top: 54, right: 54, bottom: 54, left: 54 },
      info: { Title: title, Author: 'ReguSim NewGen', Subject: 'Draft RIA' },
      compress: true,
    });
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.on('error', reject);
    document.on('end', () => resolvePromise(Buffer.concat(chunks)));
    let inCode = false;
    for (const rawLine of markdown.split(/\r?\n/)) {
      const line = rawLine.replaceAll(/[`*_]/g, '');
      if (rawLine.startsWith('```')) {
        inCode = !inCode;
        continue;
      }
      if (line.startsWith('# ')) {
        document.moveDown(0.5).font('Helvetica-Bold').fontSize(18).text(line.slice(2));
      } else if (line.startsWith('## ')) {
        document.moveDown(0.6).font('Helvetica-Bold').fontSize(14).text(line.slice(3));
      } else if (line.startsWith('### ')) {
        document.moveDown(0.4).font('Helvetica-Bold').fontSize(12).text(line.slice(4));
      } else if (line.startsWith('- ')) {
        document.font('Helvetica').fontSize(9.5).text(`- ${line.slice(2)}`, { indent: 12 });
      } else if (line.trim() === '') {
        document.moveDown(0.35);
      } else {
        document
          .font(inCode ? 'Courier' : 'Helvetica')
          .fontSize(inCode ? 7.5 : 9.5)
          .text(line, { lineGap: 2 });
      }
    }
    document.end();
  });
}

function validateExportBytes(format: 'markdown' | 'pdf', content: Buffer): void {
  if (content.length === 0) throw new Error('Artifact export kosong.');
  if (format === 'pdf') {
    if (!content.subarray(0, 5).equals(Buffer.from('%PDF-')) || !content.includes(Buffer.from('%%EOF'))) {
      throw new Error('Renderer tidak menghasilkan bytes PDF yang valid.');
    }
  }
}

function hashFile(path: string): string {
  const descriptor = openSync(path, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let read = 0;
    do {
      read = readSync(descriptor, buffer, 0, buffer.length, null);
      if (read > 0) hash.update(buffer.subarray(0, read));
    } while (read > 0);
    return hash.digest('hex');
  } finally {
    closeSync(descriptor);
  }
}

function assertContained(root: string, target: string): void {
  const relativePath = relative(resolve(root), resolve(target));
  if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error('Path artifact keluar dari exports root yang diizinkan.');
  }
}
