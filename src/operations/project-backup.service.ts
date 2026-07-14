import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { BackupResponse, ProjectSummary } from '../contracts/api-contract';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { CURRENT_SCHEMA_VERSION } from '../persistence/migrations';
import { ProjectsService } from '../projects/projects.service';

const BACKUP_FORMAT = 'regusim-project-backup';
const BACKUP_FORMAT_VERSION = 1;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
export const MAX_PORTABLE_BACKUP_BYTES = 250 * 1024 * 1024;
const STORED_DOCUMENT_PATTERN = /^[a-f0-9]{64}\.(pdf|txt|md)$/;
const PACKAGE_MAGIC = Buffer.from('REGUSIM_BACKUP_V1\n', 'ascii');
const PACKAGE_METADATA_FILENAME = 'package.json';
const PACKAGE_CONTENT_TYPE = 'application/vnd.regusim.backup' as const;

const backupManifestSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    formatVersion: z.literal(BACKUP_FORMAT_VERSION),
    id: z.string().uuid(),
    projectId: z.string().uuid(),
    createdAt: z.string().min(1).max(100),
    schemaVersion: z.number().int().min(1),
    includesSourceDocuments: z.literal(true),
    database: z
      .object({
        filename: z.literal('project.sqlite'),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        sizeBytes: z.number().int().min(1),
      })
      .strict(),
    sourceDocuments: z
      .array(
        z
          .object({
            filename: z.string().regex(STORED_DOCUMENT_PATTERN),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            sizeBytes: z.number().int().min(0),
          })
          .strict(),
      )
      .max(10_000),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.sourceDocuments.map((document) => document.filename)).size ===
      value.sourceDocuments.length,
    { message: 'Manifest backup memuat nama source document duplikat.' },
  );

type BackupManifest = z.infer<typeof backupManifestSchema>;

const backupPackageMetadataSchema = z
  .object({
    filename: z.string().min(1).max(100),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().min(1),
  })
  .strict();

type BackupPackageMetadata = z.infer<typeof backupPackageMetadataSchema>;

interface VerifiedBackup {
  directory: string;
  manifest: BackupManifest;
}

export interface DownloadedBackup {
  backup: BackupResponse;
  path: string;
}

interface ParsedPortablePackage {
  manifest: BackupManifest;
  manifestBytes: Buffer;
  database: Buffer;
  sourceDocuments: Array<{ filename: string; content: Buffer }>;
}

@Injectable()
export class ProjectBackupService {
  private readonly busyProjects = new Set<string>();

  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
  ) {}

  backup(projectId: string): BackupResponse {
    return this.withProjectLock(projectId, 'backup', () => {
      this.projects.get(projectId);
      this.assertNoActiveJobs(projectId, 'backup');
      const result = this.createBackup(projectId);
      this.audit.append(projectId, {
        action: 'project.backup_created',
        objectType: 'backup',
        objectId: result.id,
        after: result,
        details: {
          schemaVersion: result.schemaVersion,
          includesSourceDocuments: result.includesSourceDocuments,
          sizeBytes: result.sizeBytes,
        },
      });
      return result;
    });
  }

  restore(projectId: string, backupId: string): ProjectSummary {
    return this.withProjectLock(projectId, 'restore', () => {
      this.projects.get(projectId);
      this.assertNoActiveJobs(projectId, 'restore');
      const target = this.loadAndVerify(projectId, backupId);
      const rollback = this.createBackup(projectId);
      const backupRoot = this.databases.projectSubpath(projectId, 'backups');
      const staging = resolve(backupRoot, `.restore-staging-${randomUUID()}`);
      assertContained(backupRoot, staging);
      mkdirSync(staging, { recursive: false, mode: 0o700 });

      const databasePath = this.databases.databasePath(projectId);
      const sourceRoot = this.databases.projectSubpath(projectId, 'source-docs');
      const stagedDatabase = join(staging, 'project.sqlite');
      const stagedSources = join(staging, 'source-docs');
      let databaseStaged = false;
      let sourcesStaged = false;

      this.databases.close(projectId);
      try {
        renameSync(databasePath, stagedDatabase);
        databaseStaged = true;
        moveIfPresent(`${databasePath}-wal`, join(staging, 'project.sqlite-wal'));
        moveIfPresent(`${databasePath}-shm`, join(staging, 'project.sqlite-shm'));
        renameSync(sourceRoot, stagedSources);
        sourcesStaged = true;

        copyFileSync(
          join(target.directory, target.manifest.database.filename),
          databasePath,
          constants.COPYFILE_EXCL,
        );
        chmodSync(databasePath, 0o600);
        mkdirSync(sourceRoot, { recursive: false, mode: 0o700 });
        this.copyVerifiedSources(target, sourceRoot);

        const restored = this.databases.get(projectId);
        assertDatabaseIntegrity(restored, projectId);
        this.audit.append(projectId, {
          action: 'project.restored',
          objectType: 'backup',
          objectId: backupId,
          after: this.projects.get(projectId),
          details: { rollbackBackupId: rollback.id },
        });
        const summary = this.projects.getSummary(projectId);
        removeDirectory(backupRoot, staging);
        return summary;
      } catch (error) {
        this.databases.close(projectId);
        if (databaseStaged) {
          removeFileIfPresent(databasePath);
          removeFileIfPresent(`${databasePath}-wal`);
          removeFileIfPresent(`${databasePath}-shm`);
        }
        if (sourcesStaged) {
          removeDirectoryIfPresent(this.databases.projectDirectory(projectId), sourceRoot);
          renameIfPresent(stagedSources, sourceRoot);
        }
        if (databaseStaged) {
          renameIfPresent(stagedDatabase, databasePath);
          renameIfPresent(join(staging, 'project.sqlite-wal'), `${databasePath}-wal`);
          renameIfPresent(join(staging, 'project.sqlite-shm'), `${databasePath}-shm`);
        }
        removeDirectoryIfPresent(backupRoot, staging);
        try {
          this.databases.get(projectId);
        } catch {
          // The original failure is surfaced below. The retained rollback backup is the recovery path.
        }
        throw new InternalServerErrorException({
          code: 'PROJECT_RESTORE_FAILED',
          message: 'Restore gagal; state sebelumnya telah dipulihkan bila memungkinkan.',
          details: {
            rollbackBackupId: rollback.id,
            reason: safeErrorMessage(error),
          },
        });
      }
    });
  }

  download(projectId: string, backupId: string): DownloadedBackup {
    this.projects.get(projectId);
    const verified = this.loadAndVerify(projectId, backupId);
    const metadata = loadPackageMetadata(verified.directory, verified.manifest);
    const path = resolve(verified.directory, metadata.filename);
    assertContained(verified.directory, path);
    verifyPortablePackage(path, verified.manifest, metadata);
    return {
      backup: responseFromPackage(verified.manifest, metadata),
      path,
    };
  }

  importPortable(content: Buffer, expectedSha256?: string): ProjectSummary {
    assertPortablePackageSize(content.length);
    const packageSha256 = createHash('sha256').update(content).digest('hex');
    if (expectedSha256 && packageSha256 !== expectedSha256.toLowerCase()) {
      throw invalidBackup('Checksum package tidak cocok dengan header x-content-sha256.');
    }
    const parsed = parsePortablePackage(content);
    const projectId = parsed.manifest.projectId;
    const target = this.databases.projectDirectory(projectId);
    if (existsSync(target)) {
      throw new ConflictException({
        code: 'BACKUP_PROJECT_EXISTS',
        message: 'Project tujuan sudah ada; import tidak akan menimpanya.',
      });
    }
    const projectsRoot = resolve(target, '..');
    const staging = resolve(projectsRoot, `.import-${projectId}-${randomUUID()}`);
    assertContained(projectsRoot, staging);
    mkdirSync(staging, { recursive: false, mode: 0o700 });
    let installed = false;
    try {
      materializeImportedProject(staging, parsed, content, packageSha256);
      verifyBackupDatabase(
        join(staging, 'project.sqlite'),
        parsed.manifest,
        parsed.manifest.sourceDocuments.map((document) => document.filename),
      );
      renameSync(staging, target);
      installed = true;
      const database = this.databases.get(projectId);
      assertDatabaseIntegrity(database, projectId);
      this.audit.append(projectId, {
        action: 'project.backup_imported',
        objectType: 'backup',
        objectId: parsed.manifest.id,
        details: {
          packageSha256,
          packageSizeBytes: content.length,
          originalCreatedAt: parsed.manifest.createdAt,
        },
      });
      return this.projects.getSummary(projectId);
    } catch (error) {
      this.databases.close(projectId);
      if (installed && existsSync(target)) removeDirectory(projectsRoot, target);
      if (existsSync(staging)) removeDirectory(projectsRoot, staging);
      if (
        error instanceof ConflictException ||
        error instanceof UnprocessableEntityException ||
        error instanceof PayloadTooLargeException
      ) {
        throw error;
      }
      throw invalidBackup(`Import backup gagal: ${safeErrorMessage(error)}`);
    }
  }

  private createBackup(projectId: string): BackupResponse {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const backupRoot = this.databases.projectSubpath(projectId, 'backups');
    const filename = `${id}.regusim-backup`;
    const directory = resolve(backupRoot, filename);
    assertContained(backupRoot, directory);
    mkdirSync(directory, { recursive: false, mode: 0o700 });
    const backupDatabasePath = join(directory, 'project.sqlite');
    const backupSources = join(directory, 'source-docs');

    try {
      const database = this.databases.get(projectId);
      database.prepare('VACUUM INTO ?').run(backupDatabasePath);
      chmodSync(backupDatabasePath, 0o600);
      mkdirSync(backupSources, { recursive: false, mode: 0o700 });
      const sourceDocuments = copySourceDocuments(
        this.databases.projectSubpath(projectId, 'source-docs'),
        backupSources,
      );
      const databaseStat = statSync(backupDatabasePath);
      const schemaRow = database.prepare('PRAGMA user_version').get() as { user_version: number };
      const manifest: BackupManifest = {
        format: BACKUP_FORMAT,
        formatVersion: BACKUP_FORMAT_VERSION,
        id,
        projectId,
        createdAt,
        schemaVersion: schemaRow.user_version,
        includesSourceDocuments: true,
        database: {
          filename: 'project.sqlite',
          sha256: hashFile(backupDatabasePath),
          sizeBytes: databaseStat.size,
        },
        sourceDocuments,
      };
      verifyBackupDatabase(
        backupDatabasePath,
        manifest,
        sourceDocuments.map((document) => document.filename),
      );
      const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
      const manifestPath = join(directory, 'manifest.json');
      writeFileSync(manifestPath, serialized, { flag: 'wx', mode: 0o600 });
      const manifestBytes = Buffer.from(serialized, 'utf8');
      const packagePath = join(directory, filename);
      const packageResult = writePortablePackage(packagePath, directory, manifest, manifestBytes);
      const metadata: BackupPackageMetadata = {
        filename,
        manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        ...packageResult,
      };
      writeFileSync(
        join(directory, PACKAGE_METADATA_FILENAME),
        `${JSON.stringify(metadata, null, 2)}\n`,
        { flag: 'wx', mode: 0o600 },
      );
      verifyPortablePackage(packagePath, manifest, metadata);
      return responseFromPackage(manifest, metadata);
    } catch (error) {
      removeDirectoryIfPresent(backupRoot, directory);
      throw error;
    }
  }

  private loadAndVerify(projectId: string, backupId: string): VerifiedBackup {
    const backupRoot = this.databases.projectSubpath(projectId, 'backups');
    const directory = resolve(backupRoot, `${backupId}.regusim-backup`);
    assertContained(backupRoot, directory);
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
      throw new NotFoundException({
        code: 'BACKUP_NOT_FOUND',
        message: 'Backup project tidak ditemukan.',
      });
    }
    if (lstatSync(directory).isSymbolicLink()) {
      throw invalidBackup('Direktori backup tidak boleh berupa symbolic link.');
    }
    const manifestPath = join(directory, 'manifest.json');
    assertRegularFile(manifestPath, 'Manifest backup tidak ditemukan.');
    if (statSync(manifestPath).size > MAX_MANIFEST_BYTES) {
      throw invalidBackup('Manifest backup melebihi batas ukuran.');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    } catch {
      throw invalidBackup('Manifest backup bukan JSON yang valid.');
    }
    const parsed = backupManifestSchema.safeParse(raw);
    if (!parsed.success) {
      throw invalidBackup('Struktur manifest backup tidak valid.');
    }
    const manifest = parsed.data;
    if (manifest.id !== backupId || manifest.projectId !== projectId) {
      throw invalidBackup('Identitas backup tidak cocok dengan project tujuan.');
    }
    if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
      throw invalidBackup('Schema backup lebih baru dari versi aplikasi ini.');
    }

    const databasePath = join(directory, manifest.database.filename);
    verifyFile(databasePath, manifest.database.sha256, manifest.database.sizeBytes);
    const sourceRoot = join(directory, 'source-docs');
    if (!existsSync(sourceRoot) || !lstatSync(sourceRoot).isDirectory()) {
      throw invalidBackup('Folder source-docs backup tidak ditemukan.');
    }
    const actualNames = readdirSync(sourceRoot, { withFileTypes: true }).map((entry) => {
      if (!entry.isFile() || entry.isSymbolicLink() || !STORED_DOCUMENT_PATTERN.test(entry.name)) {
        throw invalidBackup('Backup memuat source document yang tidak diizinkan.');
      }
      return entry.name;
    });
    const expectedNames = manifest.sourceDocuments.map((document) => document.filename);
    if (
      actualNames.length !== expectedNames.length ||
      actualNames.some((name) => !expectedNames.includes(name))
    ) {
      throw invalidBackup('Isi folder source-docs tidak cocok dengan manifest.');
    }
    for (const document of manifest.sourceDocuments) {
      verifyFile(join(sourceRoot, document.filename), document.sha256, document.sizeBytes);
    }
    verifyBackupDatabase(databasePath, manifest, expectedNames);
    return { directory, manifest };
  }

  private copyVerifiedSources(backup: VerifiedBackup, destination: string): void {
    const sourceRoot = join(backup.directory, 'source-docs');
    for (const document of backup.manifest.sourceDocuments) {
      const source = resolve(sourceRoot, document.filename);
      const target = resolve(destination, document.filename);
      assertContained(sourceRoot, source);
      assertContained(destination, target);
      copyFileSync(source, target, constants.COPYFILE_EXCL);
      chmodSync(target, 0o600);
    }
  }

  private assertNoActiveJobs(projectId: string, operation: string): void {
    const row = this.databases
      .get(projectId)
      .prepare(
        `SELECT COUNT(*) AS count FROM jobs
         WHERE project_id = ? AND status IN ('queued', 'running')`,
      )
      .get(projectId) as { count: number };
    if (Number(row.count) > 0) {
      throw new ConflictException({
        code: 'PROJECT_HAS_ACTIVE_JOBS',
        message: `Project tidak dapat di-${operation} saat job masih aktif.`,
      });
    }
  }

  private withProjectLock<T>(projectId: string, operation: string, action: () => T): T {
    if (this.busyProjects.has(projectId)) {
      throw new ConflictException({
        code: 'PROJECT_OPERATION_IN_PROGRESS',
        message: `Operasi project lain masih berjalan; ${operation} belum dapat dimulai.`,
      });
    }
    this.busyProjects.add(projectId);
    try {
      return action();
    } finally {
      this.busyProjects.delete(projectId);
    }
  }
}

function responseFromPackage(
  manifest: BackupManifest,
  metadata: BackupPackageMetadata,
): BackupResponse {
  return {
    id: manifest.id,
    projectId: manifest.projectId,
    filename: metadata.filename,
    contentType: PACKAGE_CONTENT_TYPE,
    downloadPath: `/projects/${manifest.projectId}/backups/${manifest.id}/download`,
    sha256: metadata.sha256,
    sizeBytes: metadata.sizeBytes,
    schemaVersion: manifest.schemaVersion,
    includesSourceDocuments: manifest.includesSourceDocuments,
    createdAt: manifest.createdAt,
  };
}

function parsePortablePackage(content: Buffer): ParsedPortablePackage {
  if (content.length < PACKAGE_MAGIC.length + 8) {
    throw invalidBackup('Package backup terlalu pendek.');
  }
  let offset = 0;
  const take = (size: number, label: string): Buffer => {
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > content.length) {
      throw invalidBackup(`${label} dalam package backup terpotong.`);
    }
    const value = content.subarray(offset, offset + size);
    offset += size;
    return value;
  };
  if (!take(PACKAGE_MAGIC.length, 'Magic bytes').equals(PACKAGE_MAGIC)) {
    throw invalidBackup('Magic bytes package backup tidak valid.');
  }
  const manifestLength = take(8, 'Ukuran manifest').readBigUInt64BE();
  if (manifestLength < 1n || manifestLength > BigInt(MAX_MANIFEST_BYTES)) {
    throw invalidBackup('Ukuran manifest dalam package backup tidak valid.');
  }
  const manifestBytes = take(Number(manifestLength), 'Manifest');
  let raw: unknown;
  try {
    raw = JSON.parse(manifestBytes.toString('utf8')) as unknown;
  } catch {
    throw invalidBackup('Manifest dalam package backup bukan JSON yang valid.');
  }
  const parsedManifest = backupManifestSchema.safeParse(raw);
  if (!parsedManifest.success) {
    throw invalidBackup('Struktur manifest dalam package backup tidak valid.');
  }
  const manifest = parsedManifest.data;
  if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw invalidBackup('Schema package backup lebih baru dari versi aplikasi ini.');
  }
  const database = take(manifest.database.sizeBytes, 'Database');
  if (createHash('sha256').update(database).digest('hex') !== manifest.database.sha256) {
    throw invalidBackup('Checksum database dalam package backup tidak cocok.');
  }
  const sourceDocuments = manifest.sourceDocuments.map((document) => {
    const documentContent = take(document.sizeBytes, `Source document ${document.filename}`);
    if (createHash('sha256').update(documentContent).digest('hex') !== document.sha256) {
      throw invalidBackup(`Checksum source document ${document.filename} tidak cocok.`);
    }
    return { filename: document.filename, content: documentContent };
  });
  if (offset !== content.length) {
    throw invalidBackup('Package backup memuat trailing bytes yang tidak terdaftar.');
  }
  return { manifest, manifestBytes, database, sourceDocuments };
}

function materializeImportedProject(
  staging: string,
  parsed: ParsedPortablePackage,
  packageContent: Buffer,
  packageSha256: string,
): void {
  const sourceRoot = join(staging, 'source-docs');
  const exportsRoot = join(staging, 'exports');
  const backupsRoot = join(staging, 'backups');
  const diagnosticsRoot = join(staging, 'diagnostics');
  for (const directory of [sourceRoot, exportsRoot, backupsRoot, diagnosticsRoot]) {
    assertContained(staging, directory);
    mkdirSync(directory, { recursive: false, mode: 0o700 });
  }
  const databasePath = join(staging, 'project.sqlite');
  writeFileSync(databasePath, parsed.database, { flag: 'wx', mode: 0o600 });
  for (const document of parsed.sourceDocuments) {
    const path = resolve(sourceRoot, document.filename);
    assertContained(sourceRoot, path);
    writeFileSync(path, document.content, { flag: 'wx', mode: 0o600 });
  }

  const filename = `${parsed.manifest.id}.regusim-backup`;
  const retainedBackup = resolve(backupsRoot, filename);
  assertContained(backupsRoot, retainedBackup);
  mkdirSync(retainedBackup, { recursive: false, mode: 0o700 });
  const retainedSources = join(retainedBackup, 'source-docs');
  mkdirSync(retainedSources, { recursive: false, mode: 0o700 });
  copyFileSync(databasePath, join(retainedBackup, 'project.sqlite'), constants.COPYFILE_EXCL);
  chmodSync(join(retainedBackup, 'project.sqlite'), 0o600);
  for (const document of parsed.sourceDocuments) {
    const retained = resolve(retainedSources, document.filename);
    assertContained(retainedSources, retained);
    copyFileSync(resolve(sourceRoot, document.filename), retained, constants.COPYFILE_EXCL);
    chmodSync(retained, 0o600);
  }
  writeFileSync(join(retainedBackup, 'manifest.json'), parsed.manifestBytes, {
    flag: 'wx',
    mode: 0o600,
  });
  const packagePath = join(retainedBackup, filename);
  writeFileSync(packagePath, packageContent, { flag: 'wx', mode: 0o600 });
  const metadata: BackupPackageMetadata = {
    filename,
    manifestSha256: createHash('sha256').update(parsed.manifestBytes).digest('hex'),
    sha256: packageSha256,
    sizeBytes: packageContent.length,
  };
  writeFileSync(
    join(retainedBackup, PACKAGE_METADATA_FILENAME),
    `${JSON.stringify(metadata, null, 2)}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  verifyPortablePackage(packagePath, parsed.manifest, metadata);
}

function loadPackageMetadata(directory: string, manifest: BackupManifest): BackupPackageMetadata {
  const path = join(directory, PACKAGE_METADATA_FILENAME);
  assertRegularFile(path, 'Metadata package backup tidak ditemukan.');
  if (statSync(path).size > MAX_MANIFEST_BYTES) {
    throw invalidBackup('Metadata package backup melebihi batas ukuran.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw invalidBackup('Metadata package backup bukan JSON yang valid.');
  }
  const parsed = backupPackageMetadataSchema.safeParse(raw);
  if (!parsed.success || parsed.data.filename !== `${manifest.id}.regusim-backup`) {
    throw invalidBackup('Metadata package backup tidak valid.');
  }
  return parsed.data;
}

function writePortablePackage(
  target: string,
  backupDirectory: string,
  manifest: BackupManifest,
  manifestBytes: Buffer,
): Pick<BackupPackageMetadata, 'sha256' | 'sizeBytes'> {
  assertContained(backupDirectory, target);
  const descriptor = openSync(target, 'wx', 0o600);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const append = (content: Buffer) => {
    assertPortablePackageSize(sizeBytes + content.length);
    writeAll(descriptor, content);
    hash.update(content);
    sizeBytes += content.length;
  };
  try {
    const length = Buffer.allocUnsafe(8);
    length.writeBigUInt64BE(BigInt(manifestBytes.length));
    append(PACKAGE_MAGIC);
    append(length);
    append(manifestBytes);
    appendFileToPackage(join(backupDirectory, manifest.database.filename), append);
    for (const document of manifest.sourceDocuments) {
      appendFileToPackage(join(backupDirectory, 'source-docs', document.filename), append);
    }
  } catch (error) {
    closeSync(descriptor);
    removeFileIfPresent(target);
    throw error;
  }
  closeSync(descriptor);
  chmodSync(target, 0o600);
  return { sha256: hash.digest('hex'), sizeBytes };
}

export function assertPortablePackageSize(
  sizeBytes: number,
  maximumBytes = MAX_PORTABLE_BACKUP_BYTES,
): void {
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    sizeBytes > maximumBytes
  ) {
    throw new PayloadTooLargeException({
      code: 'BACKUP_TOO_LARGE',
      message: `Package backup melebihi ${maximumBytes} bytes.`,
    });
  }
}

function appendFileToPackage(path: string, append: (content: Buffer) => void): void {
  const descriptor = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) append(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(descriptor);
  }
}

function writeAll(descriptor: number, content: Buffer): void {
  let offset = 0;
  while (offset < content.length) {
    const written = writeSync(descriptor, content, offset, content.length - offset);
    if (written <= 0) throw new Error('Gagal menulis package backup secara lengkap.');
    offset += written;
  }
}

function verifyPortablePackage(
  path: string,
  expectedManifest: BackupManifest,
  metadata: BackupPackageMetadata,
): void {
  verifyFile(path, metadata.sha256, metadata.sizeBytes);
  const descriptor = openSync(path, 'r');
  try {
    const magic = readExactly(descriptor, PACKAGE_MAGIC.length);
    if (!magic.equals(PACKAGE_MAGIC))
      throw invalidBackup('Magic bytes package backup tidak valid.');
    const manifestLength = readExactly(descriptor, 8).readBigUInt64BE();
    if (manifestLength < 1n || manifestLength > BigInt(MAX_MANIFEST_BYTES)) {
      throw invalidBackup('Ukuran manifest dalam package backup tidak valid.');
    }
    const manifestBytes = readExactly(descriptor, Number(manifestLength));
    if (createHash('sha256').update(manifestBytes).digest('hex') !== metadata.manifestSha256) {
      throw invalidBackup('Manifest package backup tidak cocok dengan metadata.');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(manifestBytes.toString('utf8')) as unknown;
    } catch {
      throw invalidBackup('Manifest dalam package backup bukan JSON yang valid.');
    }
    const parsed = backupManifestSchema.safeParse(raw);
    if (!parsed.success || JSON.stringify(parsed.data) !== JSON.stringify(expectedManifest)) {
      throw invalidBackup(
        'Manifest dalam package backup tidak cocok dengan snapshot terverifikasi.',
      );
    }
    if (
      hashNextBytes(descriptor, expectedManifest.database.sizeBytes) !==
      expectedManifest.database.sha256
    ) {
      throw invalidBackup('Database dalam package backup gagal verifikasi checksum.');
    }
    for (const document of expectedManifest.sourceDocuments) {
      if (hashNextBytes(descriptor, document.sizeBytes) !== document.sha256) {
        throw invalidBackup(
          `Source document ${document.filename} dalam package gagal diverifikasi.`,
        );
      }
    }
    if (readSync(descriptor, Buffer.allocUnsafe(1), 0, 1, null) !== 0) {
      throw invalidBackup('Package backup memuat trailing bytes yang tidak terdaftar.');
    }
  } finally {
    closeSync(descriptor);
  }
}

function readExactly(descriptor: number, size: number): Buffer {
  const content = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const bytesRead = readSync(descriptor, content, offset, size - offset, null);
    if (bytesRead <= 0) throw invalidBackup('Package backup terpotong.');
    offset += bytesRead;
  }
  return content;
}

function hashNextBytes(descriptor: number, size: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(size, 1)));
  let remaining = size;
  while (remaining > 0) {
    const bytesRead = readSync(descriptor, buffer, 0, Math.min(buffer.length, remaining), null);
    if (bytesRead <= 0) throw invalidBackup('Payload package backup terpotong.');
    hash.update(buffer.subarray(0, bytesRead));
    remaining -= bytesRead;
  }
  return hash.digest('hex');
}

function copySourceDocuments(
  sourceRoot: string,
  destinationRoot: string,
): BackupManifest['sourceDocuments'] {
  return readdirSync(sourceRoot, { withFileTypes: true })
    .map((entry) => {
      if (!entry.isFile() || entry.isSymbolicLink() || !STORED_DOCUMENT_PATTERN.test(entry.name)) {
        throw new Error('Folder source-docs memuat file yang tidak dikelola ReguSim.');
      }
      const source = resolve(sourceRoot, entry.name);
      const destination = resolve(destinationRoot, entry.name);
      assertContained(sourceRoot, source);
      assertContained(destinationRoot, destination);
      copyFileSync(source, destination, constants.COPYFILE_EXCL);
      chmodSync(destination, 0o600);
      return {
        filename: entry.name,
        sha256: hashFile(destination),
        sizeBytes: statSync(destination).size,
      };
    })
    .sort((left, right) => left.filename.localeCompare(right.filename));
}

function verifyBackupDatabase(
  path: string,
  manifest: BackupManifest,
  expectedSourceNames: string[],
): void {
  const database = new DatabaseSync(path, {
    open: true,
    readOnly: true,
    enableForeignKeyConstraints: true,
  });
  try {
    database.exec('PRAGMA trusted_schema = OFF;');
    assertDatabaseIntegrity(database, manifest.projectId);
    const schema = database.prepare('PRAGMA user_version').get() as { user_version: number };
    if (schema.user_version !== manifest.schemaVersion) {
      throw invalidBackup('Schema database tidak cocok dengan manifest.');
    }
    const databaseSourceNames = (
      database
        .prepare(
          `SELECT json_extract(data_json, '$.storedName') AS stored_name
           FROM documents ORDER BY stored_name`,
        )
        .all() as unknown as Array<{ stored_name: string }>
    ).map((row) => row.stored_name);
    const expected = [...expectedSourceNames].sort();
    if (
      databaseSourceNames.length !== expected.length ||
      databaseSourceNames.some((name, index) => name !== expected[index])
    ) {
      throw invalidBackup('Source document database tidak cocok dengan manifest.');
    }
  } finally {
    database.close();
  }
}

function assertDatabaseIntegrity(database: DatabaseSync, projectId: string): void {
  const integrity = database.prepare('PRAGMA integrity_check').get() as {
    integrity_check: string;
  };
  if (integrity.integrity_check !== 'ok') {
    throw invalidBackup('Pemeriksaan integritas SQLite gagal.');
  }
  const foreignKeyErrors = database.prepare('PRAGMA foreign_key_check').all();
  if (foreignKeyErrors.length > 0) {
    throw invalidBackup('Pemeriksaan foreign key SQLite gagal.');
  }
  const projects = database
    .prepare(
      `SELECT id, json_extract(data_json, '$.id') AS json_id
       FROM projects`,
    )
    .all() as unknown as Array<{ id: string; json_id: string | null }>;
  if (projects.length !== 1 || projects[0]?.id !== projectId || projects[0].json_id !== projectId) {
    throw invalidBackup('Database backup tidak memuat project yang sesuai.');
  }
  const executableSchemaObjects = database
    .prepare("SELECT type, name FROM sqlite_schema WHERE type IN ('trigger', 'view')")
    .all();
  if (executableSchemaObjects.length > 0) {
    throw invalidBackup('Database backup memuat trigger atau view yang tidak diizinkan.');
  }
  const activeJobs = database
    .prepare("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running')")
    .get() as { count: number };
  if (Number(activeJobs.count) > 0) {
    throw invalidBackup('Database backup memuat job aktif yang tidak aman untuk dipulihkan.');
  }
}

function verifyFile(path: string, expectedHash: string, expectedSize: number): void {
  assertRegularFile(path, 'File backup tidak ditemukan.');
  const stat = statSync(path);
  if (stat.size !== expectedSize || hashFile(path) !== expectedHash) {
    throw invalidBackup('Checksum atau ukuran file backup tidak cocok.');
  }
}

function assertRegularFile(path: string, message: string): void {
  if (!existsSync(path)) throw invalidBackup(message);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw invalidBackup(message);
}

function hashFile(path: string): string {
  const descriptor = openSync(path, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
    return hash.digest('hex');
  } finally {
    closeSync(descriptor);
  }
}

function assertContained(root: string, target: string): void {
  const relativePath = relative(resolve(root), resolve(target));
  if (
    relativePath === '' ||
    relativePath.startsWith('..') ||
    isAbsolute(relativePath) ||
    basename(resolve(root)) === ''
  ) {
    throw new Error('Path operasi keluar dari direktori project yang diizinkan.');
  }
}

function removeDirectory(root: string, target: string): void {
  assertContained(root, target);
  rmSync(target, { recursive: true, force: false });
}

function removeDirectoryIfPresent(root: string, target: string): void {
  if (existsSync(target)) removeDirectory(root, target);
}

function removeFileIfPresent(path: string): void {
  if (existsSync(path)) rmSync(path, { force: false });
}

function moveIfPresent(source: string, target: string): void {
  if (existsSync(source)) renameSync(source, target);
}

function renameIfPresent(source: string, target: string): void {
  if (existsSync(source)) renameSync(source, target);
}

function invalidBackup(message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ code: 'INVALID_BACKUP', message });
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error)
    return error.message.replaceAll(/[A-Z]:\\[^\s]+/gi, '[path]').slice(0, 500);
  return 'unknown_restore_error';
}
