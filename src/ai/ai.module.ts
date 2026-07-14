import { Global, Module } from '@nestjs/common';
import { ModelGatewayService } from './model-gateway.service';
import { OllamaModelRegistryService } from './ollama-model-registry.service';

@Global()
@Module({
  providers: [OllamaModelRegistryService, ModelGatewayService],
  exports: [OllamaModelRegistryService, ModelGatewayService],
})
export class AiModule {}
