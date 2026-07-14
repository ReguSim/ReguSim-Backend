import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseManagerService } from './database-manager.service';

@Global()
@Module({
  providers: [DatabaseManagerService, AuditService],
  exports: [DatabaseManagerService, AuditService],
})
export class PersistenceModule {}
