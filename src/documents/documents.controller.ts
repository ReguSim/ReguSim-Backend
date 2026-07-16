import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  PayloadTooLargeException,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { envelope, type DocumentImportBatchResponse } from '../contracts/api-contract';
import { parseSchema } from '../common/parse-schema';
import {
  documentManifestSchema,
  documentUploadSchema,
  updateDocumentMetadataSchema,
} from '../domain/schemas';
import { DocumentsService } from './documents.service';

@Controller('projects/:projectId')
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get('documents')
  list(@Param('projectId') projectId: string) {
    return envelope(this.documents.list(projectId));
  }

  @Post('documents')
  async importDocument(
    @Param('projectId') projectId: string,
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (request.isMultipart()) {
      const files: Awaited<ReturnType<DocumentsService['stageUpload']>>[] = [];
      let manifestBody: unknown = null;
      let manifestSeen = false;
      try {
        for await (const part of request.parts()) {
          if (part.type === 'file') {
            const staged = await this.documents.stageUpload(
              projectId,
              part.filename,
              part.mimetype,
              part.file,
            );
            files.push(staged);
            if (part.file.truncated) {
              throw new PayloadTooLargeException({
                code: 'FILE_TOO_LARGE',
                message: 'Ukuran file melebihi batas upload yang dikonfigurasi.',
              });
            }
          } else if (
            part.fieldname === 'manifest' &&
            typeof part.value === 'string' &&
            !manifestSeen
          ) {
            manifestSeen = true;
            try {
              manifestBody = JSON.parse(part.value) as unknown;
            } catch {
              throw new BadRequestException({
                code: 'INVALID_DOCUMENT_MANIFEST',
                message: 'Field manifest bukan JSON yang valid.',
              });
            }
          } else {
            throw new BadRequestException({
              code: 'UNEXPECTED_MULTIPART_PART',
              message: 'Multipart hanya boleh memuat file dan satu field manifest.',
            });
          }
        }
        if (files.length === 0) {
          throw new BadRequestException({
            code: 'FILE_REQUIRED',
            message: 'Multipart request tidak berisi file.',
          });
        }
        const parsedManifest =
          manifestBody === null ? null : parseSchema(documentManifestSchema, manifestBody);
        const jobs: DocumentImportBatchResponse['jobs'] = files.map((file, fileIndex) =>
          this.documents.queueStagedImport(
            file,
            idempotencyKey ? `${idempotencyKey}:${fileIndex}` : undefined,
            (() => {
              const entry = parsedManifest?.documents.find(
                (candidate) => candidate.filename === file.originalName,
              );
              return entry?.role ?? entry?.metadata.role;
            })(),
          ),
        );
        const manifest = parsedManifest
          ? this.documents.applyManifest(projectId, parsedManifest)
          : null;
        return envelope<DocumentImportBatchResponse>({ jobs, manifest });
      } finally {
        for (const file of files) this.documents.discardStagedUpload(file);
      }
    }
    const input = parseSchema(documentUploadSchema, request.body);
    if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(input.contentBase64)) {
      throw new BadRequestException({
        code: 'INVALID_BASE64',
        message: 'contentBase64 tidak valid.',
      });
    }
    return envelope<DocumentImportBatchResponse>({
      jobs: [
        this.documents.queueImport(
          projectId,
          input.filename,
          Buffer.from(input.contentBase64, 'base64'),
          idempotencyKey,
          input.role,
        ),
      ],
      manifest: null,
    });
  }

  @Patch('documents/:documentId')
  updateMetadata(
    @Param('projectId') projectId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ) {
    return envelope(
      this.documents.updateMetadata(
        projectId,
        documentId,
        parseSchema(updateDocumentMetadataSchema, body),
      ),
    );
  }

  @Post('document-manifest')
  applyManifest(@Param('projectId') projectId: string, @Body() body: unknown) {
    return envelope(
      this.documents.applyManifest(projectId, parseSchema(documentManifestSchema, body)),
    );
  }

  @Get('passages/:passageId')
  passage(@Param('projectId') projectId: string, @Param('passageId') passageId: string) {
    return envelope(this.documents.getPassage(projectId, passageId));
  }

  @Get('search')
  search(
    @Param('projectId') projectId: string,
    @Query('q') query = '',
    @Query('limit') rawLimit?: string,
  ) {
    const limit = rawLimit ? Number(rawLimit) : 20;
    return envelope(this.documents.search(projectId, query, Number.isFinite(limit) ? limit : 20));
  }
}
