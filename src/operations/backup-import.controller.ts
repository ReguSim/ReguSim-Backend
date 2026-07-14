import { BadRequestException, Controller, Headers, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { envelope } from '../contracts/api-contract';
import { MAX_PORTABLE_BACKUP_BYTES, ProjectBackupService } from './project-backup.service';

@Controller('backups')
export class BackupImportController {
  constructor(private readonly backups: ProjectBackupService) {}

  @Post('import')
  async import(
    @Req() request: FastifyRequest,
    @Headers('x-content-sha256') expectedSha256?: string,
  ) {
    if (!request.isMultipart()) {
      throw new BadRequestException({
        code: 'MULTIPART_BACKUP_REQUIRED',
        message: 'Import backup memerlukan multipart file pada field backup.',
      });
    }
    let content: Buffer | null = null;
    for await (const part of request.parts({
      limits: {
        fileSize: MAX_PORTABLE_BACKUP_BYTES,
        files: 1,
        fields: 0,
        parts: 1,
      },
    })) {
      if (part.type !== 'file' || part.fieldname !== 'backup') {
        throw new BadRequestException({
          code: 'UNEXPECTED_BACKUP_PART',
          message: 'Multipart import hanya boleh memuat satu file pada field backup.',
        });
      }
      if (content) {
        throw new BadRequestException({
          code: 'MULTIPLE_BACKUP_FILES',
          message: 'Import hanya menerima satu file backup.',
        });
      }
      content = await part.toBuffer();
    }
    if (!content) {
      throw new BadRequestException({
        code: 'BACKUP_FILE_REQUIRED',
        message: 'File backup tidak ditemukan.',
      });
    }
    if (expectedSha256 && !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
      throw new BadRequestException({
        code: 'INVALID_BACKUP_CHECKSUM',
        message: 'Header x-content-sha256 harus berupa SHA-256 hex.',
      });
    }
    return envelope(this.backups.importPortable(content, expectedSha256));
  }
}
