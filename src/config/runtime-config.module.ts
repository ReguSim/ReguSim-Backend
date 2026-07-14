import { Global, Module } from '@nestjs/common';
import { DataDirectoryLockService } from './data-directory-lock.service';
import { RuntimeConfigService } from './runtime-config.service';

@Global()
@Module({
  providers: [RuntimeConfigService, DataDirectoryLockService],
  exports: [RuntimeConfigService, DataDirectoryLockService],
})
export class RuntimeConfigModule {}
