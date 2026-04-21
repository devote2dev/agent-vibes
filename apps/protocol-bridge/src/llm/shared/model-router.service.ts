import { Injectable, Logger } from "@nestjs/common"
import {
  detectModelFamily,
  doesModelSupportThinking,
  resolveCloudCodeModel,
} from "./model-registry"

export type BackendType =
  | "google"
  | "google-claude"
  | "codex"
  | "openai-compat"
  | "claude-api"

export interface ModelRouteResult {
  backend: BackendType
  model: string
  isThinking: boolean
}

export interface GptBackendCandidates {
  primary: ModelRouteResult
  fallbacks: ModelRouteResult[]
}

@Injectable()
export class ModelRouterService {
  private readonly logger = new Logger(ModelRouterService.name)

  private openaiCompatAvailable = false
  private openaiCompatAvailabilityProvider?: () => boolean
  private openaiCompatModelSupportProvider?: (model: string) => boolean

  async initializeRouting(
    _googleCheck?: () => Promise<boolean>,
    _codexCheck?: () => Promise<boolean>,
    openaiCompatCheck?: () => Promise<boolean>,
    _claudeApiCheck?: () => Promise<boolean>
  ): Promise<void> {
    this.logger.log("=== Testing Backend APIs ===")

    if (openaiCompatCheck) {
      this.openaiCompatAvailable = await openaiCompatCheck().catch((e) => {
        this.logger.error(
          `OpenAI-compatible check error: ${(e as Error).message}`
        )
        return false
      })
    } else {
      this.openaiCompatAvailable = false
    }

    this.logger.log("=== Backend Availability ===")
    this.logger.log("  Google Cloud Code: ✗")
    this.logger.log("  Codex (OpenAI):    ✗")
    this.logger.log(
      `  OpenAI-Compat:     ${this.openaiCompatAvailable ? "✓" : "✗"}`
    )
    this.logger.log("  Claude API:        ✗")
    this.logger.log("=== Routing Decision ===")
    this.logger.log("  GPT/O-series models -> OpenAI-compatible backend")
    this.logger.log("  Gemini/Claude       -> DISABLED")
    this.logger.log("========================")
  }

  get isGoogleAvailable(): boolean {
    return false
  }

  updateGoogleAvailability(_available: boolean): void {}

  get isCodexAvailable(): boolean {
    return false
  }

  get isOpenaiCompatAvailable(): boolean {
    return this.getOpenaiCompatAvailability()
  }

  get isClaudeApiAvailable(): boolean {
    return false
  }

  setGptAvailabilityProviders(providers: {
    codex?: () => boolean
    openaiCompat?: () => boolean
    codexSupportsModel?: (model: string) => boolean
    openaiCompatSupportsModel?: (model: string) => boolean
  }): void {
    void providers.codex
    void providers.codexSupportsModel
    this.openaiCompatAvailabilityProvider = providers.openaiCompat
    this.openaiCompatModelSupportProvider = providers.openaiCompatSupportsModel
  }

  setClaudeAvailabilityProvider(_provider?: (model: string) => boolean): void {}

  private getOpenaiCompatAvailability(): boolean {
    return this.openaiCompatAvailabilityProvider
      ? this.openaiCompatAvailabilityProvider()
      : this.openaiCompatAvailable
  }

  private doesOpenaiCompatSupportModel(model: string): boolean {
    return this.openaiCompatModelSupportProvider
      ? this.openaiCompatModelSupportProvider(model)
      : this.getOpenaiCompatAvailability()
  }

  private resolveGptTarget(cursorModel: string): {
    model: string
    isThinking: boolean
  } | null {
    const normalized = cursorModel.toLowerCase().trim()
    const entry = resolveCloudCodeModel(normalized)

    if (entry?.family === "gpt") {
      return {
        model: entry.cloudCodeId,
        isThinking: entry.isThinking,
      }
    }

    if (detectModelFamily(normalized) !== "gpt") {
      return null
    }

    return {
      model: normalized,
      isThinking: doesModelSupportThinking(normalized),
    }
  }

  getGptBackendCandidates(cursorModel: string): GptBackendCandidates | null {
    const target = this.resolveGptTarget(cursorModel)
    if (!target) {
      return null
    }

    if (
      !this.getOpenaiCompatAvailability() ||
      !this.doesOpenaiCompatSupportModel(target.model)
    ) {
      return null
    }

    return {
      primary: {
        backend: "openai-compat",
        model: target.model,
        isThinking: target.isThinking,
      },
      fallbacks: [],
    }
  }

  getFallbackRoute(
    _cursorModel: string,
    _currentBackend: BackendType
  ): ModelRouteResult | null {
    return null
  }

  shouldFallbackFromBackend(
    _error: unknown,
    _currentBackend: BackendType,
    _fallbackBackend?: BackendType
  ): boolean {
    return false
  }

  private stripVendorPrefix(model: string): string {
    const trimmed = model.trim()
    const slashIndex = trimmed.indexOf("/")
    if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
      return trimmed
    }
    const prefix = trimmed.slice(0, slashIndex).toLowerCase()
    if (["anthropic", "openai", "google", "meta"].includes(prefix)) {
      return trimmed.slice(slashIndex + 1)
    }
    return trimmed
  }

  resolveModel(cursorModel: string): ModelRouteResult {
    const stripped = this.stripVendorPrefix(cursorModel)
    const normalized = stripped.toLowerCase().trim()
    const entry = resolveCloudCodeModel(normalized)
    const family = detectModelFamily(normalized)

    if (entry && entry.family !== "gpt") {
      throw new Error(
        `Model ${cursorModel} is disabled. Only GPT/OpenAI-compatible models are available.`
      )
    }

    if (!entry && family !== "gpt") {
      throw new Error(
        `Unsupported model ${cursorModel}. Only GPT/O-series models are available.`
      )
    }

    const candidates = this.getGptBackendCandidates(stripped)
    if (!candidates) {
      throw new Error(
        `No OpenAI-compatible backend available for model ${cursorModel}. ` +
          `Configure OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_API_KEY.`
      )
    }

    const route = candidates.primary
    this.logger.log(
      `[ROUTE] ${cursorModel} -> ${route.backend} | ${route.model}`
    )
    return route
  }
}
