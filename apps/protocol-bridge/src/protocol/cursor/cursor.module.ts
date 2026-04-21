import { Module } from "@nestjs/common"
import { ContextModule } from "../../context/context.module"
import { ModelModule } from "../../llm/shared/model.module"
import { OpenaiCompatModule } from "../../llm/openai/openai-compat.module"
import { MessagesService } from "../anthropic/messages.service"
import { CursorAuthService } from "./cursor-auth.service"
import { AiserverMockController } from "./controllers/aiserver-mock.controller"
import { AuthController } from "./controllers/auth.controller"
import { CursorAdapterController } from "./controllers/cursor-adapter.controller"
import { KnowledgeBaseService } from "./knowledge-base.service"
import { KvStorageService } from "./kv-storage.service"
import { SemanticSearchProviderService } from "./semantic-search-provider.service"
import { CursorGrpcService } from "./cursor-grpc.service"
import { ChatSessionManager } from "./session/chat-session.service"
import { CursorConnectStreamService } from "./cursor-connect-stream.service"
import { ClientSideToolV2ExecutorService } from "./tools/client-side-tool-v2-executor.service"

@Module({
  imports: [ContextModule, ModelModule, OpenaiCompatModule],
  controllers: [
    CursorAdapterController,
    AuthController,
    AiserverMockController,
  ],
  providers: [
    ChatSessionManager,
    ClientSideToolV2ExecutorService,
    CursorAuthService,
    CursorConnectStreamService,
    CursorGrpcService,
    KvStorageService,
    SemanticSearchProviderService,
    KnowledgeBaseService,
    MessagesService,
  ],
  exports: [CursorAuthService, CursorConnectStreamService, ChatSessionManager],
})
export class CursorModule {}
