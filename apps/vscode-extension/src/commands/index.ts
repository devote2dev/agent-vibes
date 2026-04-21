import * as path from "path"
import * as vscode from "vscode"
import { CMD } from "../constants"
import {
  importCodexCpaJsonDirectory,
  syncCodexAccount,
} from "../services/backend-account-sync"
import { BridgeManager } from "../services/bridge-manager"
import { CertManager } from "../services/cert-manager"
import { CertTrustService } from "../services/cert-trust"
import { ConfigManager } from "../services/config-manager"
import { ExtensionUpdateService } from "../services/extension-update"
import { NetworkManager } from "../services/network-manager"
import { logger } from "../utils/logger"
import { executePrivileged } from "../utils/terminal"
import { DashboardPanel } from "../views/dashboard-panel"

async function openJsonFile(filePath: string): Promise<void> {
  const fs = await import("fs")
  const dirPath = path.dirname(filePath)

  fs.mkdirSync(dirPath, { recursive: true })
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify({ accounts: [] }, null, 2) + "\n")
  }

  const document = await vscode.workspace.openTextDocument(filePath)
  await vscode.window.showTextDocument(document)
}

/**
 * Register all extension commands.
 */
export function registerCommands(
  context: vscode.ExtensionContext,
  bridge: BridgeManager,
  config: ConfigManager,
  cert: CertManager,
  network: NetworkManager,
  updater: ExtensionUpdateService
): void {
  const FORWARDING_RELOAD_PROMPTED_KEY = "agentVibes.forwardingReloadPrompted"

  const promptReloadAfterForwardingEnabled = async (): Promise<void> => {
    if (context.globalState.get<boolean>(FORWARDING_RELOAD_PROMPTED_KEY)) {
      return
    }

    const becameActive = await network.waitForForwardingActive()
    if (!becameActive) return

    await context.globalState.update(FORWARDING_RELOAD_PROMPTED_KEY, true)

    const action = await vscode.window.showInformationMessage(
      "Forwarding is enabled. Fully restart Cursor to apply DNS/hosts changes.",
      "Quit Cursor Now",
      "Later"
    )

    if (action === "Quit Cursor Now") {
      await vscode.commands.executeCommand("workbench.action.quit")
    }
  }

  // ── Server lifecycle ──────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.START_SERVER, async () => {
      await bridge.start()

      // Auto-enable TCP relay forwarding once Bridge is healthy
      if (bridge.state === "running") {
        if (network.isForwardingActive()) {
          logger.info("Forwarding already active from previous session")
          vscode.window.showInformationMessage(
            "Bridge started! Forwarding already active."
          )
          return
        }
        // Execute forwarding in terminal (requires sudo)
        executePrivileged(
          network.getEnableCommand(),
          "Agent Vibes — Enable Forwarding"
        )
        void promptReloadAfterForwardingEnabled()
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.STOP_SERVER, async () => {
      // Disable forwarding before stopping Bridge
      if (network.isForwardingActive()) {
        executePrivileged(
          network.getDisableCommand(),
          "Agent Vibes — Disable Forwarding"
        )
      }
      await bridge.stop()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.RESTART_SERVER, async () => {
      await bridge.restart()
    })
  )

  // ── Credential sync ───────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.SYNC_CODEX, () => {
      try {
        const result = syncCodexAccount(config)
        logger.info(result.summary)
        vscode.window.showInformationMessage(
          `${result.summary} → ${path.basename(result.destinationPath)}`
        )
      } catch (err) {
        logger.error("Failed to sync Codex credentials", err)
        vscode.window.showErrorMessage(
          `Codex sync failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.IMPORT_CODEX_CPA_JSONS, async () => {
      try {
        const fs = await import("fs")

        const selected = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Import CPA JSONs",
          filters: {
            JSON: ["json"],
          },
        })

        const selectedPath = selected?.[0]?.fsPath?.trim()
        if (!selectedPath) {
          return
        }

        const sourceStat = fs.statSync(selectedPath)
        const sourceDir = sourceStat.isDirectory()
          ? selectedPath
          : path.dirname(selectedPath)

        const result = importCodexCpaJsonDirectory(config, sourceDir)
        logger.info(result.summary)
        vscode.window.showInformationMessage(
          `${result.summary} → ${path.basename(result.destinationPath)}`
        )
      } catch (err) {
        logger.error("Failed to import Codex CPA JSON directory", err)
        vscode.window.showErrorMessage(
          `Codex CPA import failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.OPEN_OPENAI_COMPAT_ACCOUNTS,
      async () => {
        try {
          await openJsonFile(config.openaiCompatAccountsPath)
        } catch (err) {
          logger.error("Failed to open OpenAI-compatible accounts file", err)
          vscode.window.showErrorMessage(
            `Open OpenAI-compatible accounts file failed: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    )
  )

  // ── SSL certificates ──────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.GENERATE_CERT, async () => {
      try {
        // Step 1: Generate certificates (pure JS, no sudo)
        cert.generateCertificates()
        logger.info("SSL certificates generated")

        // Step 2: Check if trust is FULLY configured (both system + Node.js)
        const nodeCaOk = CertTrustService.isNodeCaConfigured(config.caCertPath)
        const systemTrustOk = CertTrustService.isCaTrustedMacOS(
          config.caCertPath
        )

        if (nodeCaOk && systemTrustOk) {
          vscode.window.showInformationMessage(
            "SSL certificates regenerated. CA is already trusted (system + Node.js)."
          )
          return
        }

        // Step 3: Offer one-click trust setup
        const action = await vscode.window.showInformationMessage(
          "SSL certificates generated. Trust the CA now? " +
            "(Requires password — configures system trust + Cursor environment)",
          "Trust CA Now",
          "Skip"
        )

        if (action === "Trust CA Now") {
          const scriptPath = CertTrustService.generateTrustScript(
            config.caCertPath
          )
          if (process.platform === "win32") {
            // Windows: Run PowerShell script elevated
            executePrivileged(
              `powershell -ExecutionPolicy Bypass -File "${scriptPath}"`,
              "Agent Vibes — Trust CA"
            )
          } else {
            executePrivileged(scriptPath, "Agent Vibes — Trust CA")
          }
        }
      } catch (err) {
        logger.error("Failed to generate certificates", err)
        vscode.window.showErrorMessage(
          `Failed to generate SSL certificates: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })
  )

  // ── TCP relay forwarding ─────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.ENABLE_FORWARDING, () => {
      if (network.isForwardingActive()) {
        vscode.window.showInformationMessage("Forwarding is already active.")
        return
      }

      executePrivileged(
        network.getEnableCommand(),
        "Agent Vibes — Enable Forwarding"
      )
      void promptReloadAfterForwardingEnabled()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.DISABLE_FORWARDING, () => {
      executePrivileged(
        network.getDisableCommand(),
        "Agent Vibes — Disable Forwarding"
      )
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.FORWARDING_STATUS, () => {
      const forwarding = network.getForwardingStatus()
      const loopbackSummary =
        forwarding.hasLoopbackAlias === null
          ? ""
          : ` | Loopback: ${forwarding.hasLoopbackAlias ? "✓" : "✗"}`
      vscode.window.showInformationMessage(
        `Forwarding: ${forwarding.active ? "✅ Active" : "❌ Inactive"} | Hosts: ${forwarding.hasHosts ? "✓" : "✗"}${loopbackSummary} | ${forwarding.backendLabel}: ${forwarding.backendConfigured ? "✓" : "✗"}`
      )
    })
  )

  // ── Utility commands ──────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.OPEN_DASHBOARD, () => {
      DashboardPanel.createOrShow(context.extensionUri, config, bridge, network)
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.CHECK_UPDATES, async () => {
      try {
        await updater.checkForUpdates({ userInitiated: true })
      } catch (err) {
        logger.error("Failed to check for extension updates", err)
        vscode.window.showErrorMessage(
          `Update check failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.OPEN_CONFIG, () => {
      vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "agentVibes"
      )
    })
  )
}
