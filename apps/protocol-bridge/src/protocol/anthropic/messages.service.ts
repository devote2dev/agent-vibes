import { Injectable, Logger, OnModuleInit } from "@nestjs/common"
import {
  type ContextAttachmentSnapshot,
  ContextManagerService,
  TokenCounterService,
  UnifiedMessage,
} from "../../context"
import type { CodexForwardHeaders } from "../../llm/openai/codex-header-utils"
import { OpenaiCompatService } from "../../llm/openai/openai-compat.service"
import {
  getCodexPublicModelIds,
  getPublicModelMetadata,
  resolveCloudCodeModel,
} from "../../llm/shared/model-registry"
import {
  type ModelRouteResult,
  ModelRouterService,
} from "../../llm/shared/model-router.service"
import type { AnthropicResponse } from "../../shared/anthropic"
import { CreateMessageDto } from "./dto/create-message.dto"

@Injectable()
export class MessagesService implements OnModuleInit {
  private readonly logger = new Logger(MessagesService.name)
  private readonly DEFAULT_HISTORY_MAX_TOKENS = 166_000
  private readonly GENERIC_EXTRA_OVERHEAD_TOKENS = 768
  private readonly EMPTY_ATTACHMENT_SNAPSHOT: ContextAttachmentSnapshot = {
    readPaths: [],
    fileStates: [],
    todos: [],
  }

  constructor(
    private readonly modelRouter: ModelRouterService,
    private readonly tokenCounter: TokenCounterService,
    private readonly contextManager: ContextManagerService,
    private readonly openaiCompatService: OpenaiCompatService
  ) {}

  async onModuleInit(): Promise<void> {
    await this.modelRouter.initializeRouting(
      undefined,
      undefined,
      () => this.openaiCompatService.checkAvailability(),
      undefined
    )
    this.modelRouter.setGptAvailabilityProviders({
      openaiCompat: () => this.openaiCompatService.isAvailable(),
      openaiCompatSupportsModel: () => this.openaiCompatService.isAvailable(),
    })
    this.logger.log("OpenAI-compatible backend availability tests completed")
  }

  private normalizePositiveInteger(value: unknown): number | undefined {
    if (typeof value !== "number") return undefined
    if (!Number.isFinite(value) || value <= 0) return undefined
    return Math.floor(value)
  }

  private countSystemPromptTokens(dto: CreateMessageDto): number {
    if (!dto.system) return 0

    return this.tokenCounter.countMessages([
      { role: "user", content: dto.system } as UnifiedMessage,
    ])
  }

  private resolveContextBudget(dto: CreateMessageDto, route: ModelRouteResult) {
    let maxTokens =
      this.normalizePositiveInteger(dto._contextTokenBudget) ||
      this.DEFAULT_HISTORY_MAX_TOKENS
    const backendLimit = this.openaiCompatService.getConfiguredMaxContextTokens(
      route.model
    )

    if (backendLimit && maxTokens > backendLimit) {
      this.logger.warn(
        `Request context budget ${maxTokens} exceeds backend cap ${backendLimit}, clamping`
      )
      maxTokens = backendLimit
    }

    return {
      maxTokens,
      systemPromptTokens:
        this.countSystemPromptTokens(dto) +
        this.tokenCounter.countJsonValue(dto.tools) +
        this.GENERIC_EXTRA_OVERHEAD_TOKENS,
    }
  }

  private applyContextCompaction(
    dto: CreateMessageDto,
    route: ModelRouteResult
  ): CreateMessageDto {
    const originalTokens = this.contextManager.countMessages(
      dto.messages as UnifiedMessage[]
    )
    const budget = this.resolveContextBudget(dto, route)
    const result = this.contextManager.buildBackendMessagesFromMessages(
      dto.messages as UnifiedMessage[],
      this.EMPTY_ATTACHMENT_SNAPSHOT,
      {
        maxTokens: budget.maxTokens,
        systemPromptTokens: budget.systemPromptTokens,
        pendingToolUseIds: dto._pendingToolUseIds,
        strategy: "auto",
      }
    )

    if (result.wasCompacted) {
      this.logger.log(
        `Applied context compaction for ${route.backend}: ${originalTokens} -> ` +
          `${result.estimatedTokens} tokens (${dto.messages.length} -> ${result.messages.length} messages)`
      )
    }
    if (result.snipCompaction?.changed) {
      this.logger.log(
        `Applied snip compaction for ${route.backend}: ` +
          `${result.snipCompaction.removedRecords} live records summarized, ` +
          `${result.snipCompaction.retainedRecords} retained`
      )
    }
    if (result.microcompactCompaction?.changed) {
      this.logger.log(
        `Applied ${result.microcompactCompaction.trigger} microcompact for ${route.backend}: ` +
          `${result.microcompactCompaction.clearedToolResults} results across ` +
          `${result.microcompactCompaction.compactedRounds} API rounds`
      )
    }

    return {
      ...dto,
      messages: result.messages as typeof dto.messages,
    }
  }

  private prepareDtoForRoute(
    dto: CreateMessageDto,
    route: ModelRouteResult
  ): CreateMessageDto {
    const routedDto = {
      ...dto,
      model: route.model,
      _requestedModel: dto._requestedModel || dto.model,
    }

    return this.applyContextCompaction(routedDto, route)
  }

  private shouldEnforceDocProhibition(): boolean {
    const raw = process.env.ENFORCE_DOC_PROHIBITION?.toLowerCase()
    return raw === "true" || raw === "1"
  }

  private injectDocProhibition(dto: CreateMessageDto): CreateMessageDto {
    const docProhibition =
      "\n\n[CRITICAL SYSTEM RULE] You are ABSOLUTELY FORBIDDEN from " +
      "creating any documentation files (*.md, *.txt, README, CHANGELOG, etc.) unless the user " +
      "EXPLICITLY requests it. Do NOT create documentation proactively. Ask for permission first."

    let systemText: string
    if (typeof dto.system === "string") {
      systemText = dto.system
    } else if (Array.isArray(dto.system)) {
      systemText = dto.system
        .filter(
          (block): block is { type: string; text: string } =>
            typeof block === "object" && block !== null && block.type === "text"
        )
        .map((block) => block.text)
        .join("\n")
    } else {
      systemText = ""
    }

    return {
      ...dto,
      system: systemText + docProhibition,
    }
  }

  async createMessage(
    dto: CreateMessageDto,
    _forwardHeaders?: Record<string, string>,
    _codexForwardHeaders?: CodexForwardHeaders
  ): Promise<AnthropicResponse> {
    if (this.shouldEnforceDocProhibition()) {
      dto = this.injectDocProhibition(dto)
    }

    const route = this.modelRouter.resolveModel(dto.model)
    const routedDto = this.prepareDtoForRoute(dto, route)
    this.logger.log(`[ROUTE] OpenAI-compat backend | model: ${route.model}`)
    return this.openaiCompatService.sendClaudeMessage(routedDto)
  }

  async *createMessageStream(
    dto: CreateMessageDto,
    _forwardHeaders?: Record<string, string>,
    _codexForwardHeaders?: CodexForwardHeaders
  ): AsyncGenerator<string, void, unknown> {
    if (this.shouldEnforceDocProhibition()) {
      dto = this.injectDocProhibition(dto)
    }

    const route = this.modelRouter.resolveModel(dto.model)
    const routedDto = this.prepareDtoForRoute(dto, route)
    this.logger.log(
      `[ROUTE] OpenAI-compat backend | model: ${route.model} | stream: true`
    )
    yield* this.openaiCompatService.sendClaudeMessageStream(routedDto)
  }

  listModels() {
    const now = Math.floor(Date.now() / 1000)
    const data = this.openaiCompatService.isAvailable()
      ? getCodexPublicModelIds().map((id) => {
          const metadata = getPublicModelMetadata(id)
          const resolved = resolveCloudCodeModel(id)
          return {
            id,
            object: "model",
            created_at: metadata?.createdAt || now,
            owned_by: metadata?.ownedBy || "openai",
            type: "model",
            display_name: metadata?.displayName || resolved?.displayName,
          }
        })
      : []

    return {
      data,
      has_more: false,
      first_id: data[0]?.id || "",
      last_id: data[data.length - 1]?.id || "",
    }
  }
}
