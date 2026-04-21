import { Controller, Get, Post } from "@nestjs/common"
import { ApiOperation, ApiTags } from "@nestjs/swagger"
import { OpenaiCompatService } from "./llm/openai/openai-compat.service"
import { ChatSessionManager } from "./protocol/cursor/session/chat-session.service"
import { UsageStatsService } from "./usage"

@ApiTags("Health")
@Controller()
export class HealthController {
  constructor(
    private readonly openaiCompatService: OpenaiCompatService,
    private readonly usageStats: UsageStatsService,
    private readonly chatSessions: ChatSessionManager
  ) {}

  @Get("health")
  @ApiOperation({ summary: "Health check endpoint" })
  health() {
    return {
      status: "ok",
      timestamp: new Date().toISOString(),
    }
  }

  @Get("pool/status")
  @ApiOperation({ summary: "Get backend pool status" })
  getPoolStatus() {
    return {
      timestamp: new Date().toISOString(),
      backends: {
        openaiCompat: this.openaiCompatService.getPoolStatus(),
      },
    }
  }

  @Get("pool/status/native")
  @ApiOperation({ summary: "Legacy compatibility endpoint" })
  getNativePoolStatus() {
    return {
      timestamp: new Date().toISOString(),
      entries: [],
      available: false,
      total: 0,
      ready: 0,
    }
  }

  @Get("quota/google")
  @ApiOperation({ summary: "Legacy compatibility endpoint" })
  getGoogleQuotaStatus() {
    return {
      timestamp: new Date().toISOString(),
      totalAccounts: 0,
      accounts: [],
    }
  }

  @Get("quota/codex")
  @ApiOperation({ summary: "Legacy compatibility endpoint" })
  getCodexQuotaStatus() {
    return {
      timestamp: new Date().toISOString(),
      totalAccounts: 0,
      accounts: [],
    }
  }

  @Post("pool/check")
  @ApiOperation({ summary: "Check OpenAI-compatible availability" })
  async checkAvailability() {
    const available = await this.openaiCompatService.checkAvailability()
    return {
      timestamp: new Date().toISOString(),
      available,
    }
  }

  @Get("usage/summary")
  @ApiOperation({ summary: "Get persisted usage summary for tracked backends" })
  getUsageSummary() {
    return {
      ...this.usageStats.getSummary(),
      runtimeSessions: this.chatSessions.getAnalyticsSummary(),
    }
  }

  @Get("usage/daily")
  @ApiOperation({ summary: "Get daily token usage for heatmap calendar" })
  getDailyUsage() {
    return this.usageStats.getDailyUsage()
  }
}
