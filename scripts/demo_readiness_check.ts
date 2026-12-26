import * as dotenv from "dotenv";
import * as fs from "fs/promises";
import * as path from "path";

dotenv.config();

type CheckLevel = "PASS" | "WARN" | "FAIL" | "OPTIONAL";

interface CheckItem {
    category: string;
    status: CheckLevel;
    details: string;
}

function parseUrlArg(): string | null {
    const idx = process.argv.indexOf("--url");
    if (idx !== -1 && process.argv[idx + 1]) {
        return process.argv[idx + 1].replace(/\/+$/, "");
    }
    return null;
}

function printResult(item: CheckItem): void {
    const icon =
        item.status === "PASS" ? "✅" :
        item.status === "WARN" ? "⚠️ " :
        item.status === "OPTIONAL" ? "ℹ️ " : "❌";
    console.log(`${icon} [${item.status.padEnd(8)}] ${item.category}: ${item.details}`);
}

async function probeEndpoint(url: string, timeoutMs = 6000): Promise<{ ok: boolean; status: number; body: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal });
        const body = await res.text().catch(() => "");
        return { ok: res.ok, status: res.status, body: body.slice(0, 200) };
    } catch (e: any) {
        return { ok: false, status: 0, body: e?.message || "Network error" };
    } finally {
        clearTimeout(timer);
    }
}

async function main(): Promise<void> {
    const targetUrl = parseUrlArg();
    const results: CheckItem[] = [];

    console.log("==============================================================");
    console.log("     OPENCLAW ECHO — DEMO READINESS CHECK (SECRET-SAFE)       ");
    console.log("==============================================================\n");

    // 1. Required & Optional Environment Variables (presence only — NEVER prints values)
    const hasGemini = !!(process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || process.env.GEMINI_KEY);
    const hasGroq = !!(process.env.GROQ_API_KEY || process.env.GROQ_PRIMARY_API_KEY || process.env.GROQ_KEY);
    const hasTelegram = !!(process.env.TELEGRAM_TOKEN || process.env.TELEGRAM_BOT_TOKEN);
    const hasTavily = !!process.env.TAVILY_API_KEY;
    const dbDriver = (process.env.DATABASE_DRIVER || "sqlite").toLowerCase();
    const hasTurso = !!(process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN);

    results.push({
        category: "Env: TELEGRAM_TOKEN",
        status: hasTelegram ? "PASS" : "FAIL",
        details: hasTelegram ? "Present (value redacted)" : "Missing — Telegram bot cannot connect"
    });
    results.push({
        category: "Env: GOOGLE_API_KEY",
        status: hasGemini ? "PASS" : "FAIL",
        details: hasGemini ? "Present (value redacted)" : "Missing — Gemini fallback & embeddings unavailable"
    });
    results.push({
        category: "Env: GROQ_API_KEY",
        status: hasGroq ? "PASS" : "WARN",
        details: hasGroq ? "Present (value redacted)" : "Missing — primary fast Groq provider unavailable (Gemini/Ollama only)"
    });
    results.push({
        category: "Env: TAVILY_API_KEY",
        status: hasTavily ? "PASS" : "WARN",
        details: hasTavily ? "Present (value redacted)" : "Missing — live web_search disabled"
    });
    if (dbDriver === "turso") {
        results.push({
            category: "Env: Turso Config",
            status: hasTurso ? "PASS" : "FAIL",
            details: hasTurso ? "TURSO_DATABASE_URL and TURSO_AUTH_TOKEN present (redacted)" : "DATABASE_DRIVER=turso but Turso credentials missing"
        });
    } else {
        results.push({
            category: "Env: DATABASE_DRIVER",
            status: "PASS",
            details: `Configured as '${dbDriver}' (local SQLite)`
        });
    }

    // 2. Database / Storage Availability
    try {
        const { DatabaseConnectionFactory } = await import("../src/memory/dbAdapter");
        const { SANDBOX_DIR } = await import("../src/core/storage");
        const conn = DatabaseConnectionFactory.getConnection();
        const dbHealth = await conn.checkHealth();
        results.push({
            category: `Database (${conn.getDriverName()})`,
            status: dbHealth.status === "connected" ? "PASS" : "FAIL",
            details: dbHealth.details || dbHealth.status
        });

        await fs.mkdir(SANDBOX_DIR, { recursive: true });
        const probeFile = path.join(SANDBOX_DIR, `.demo_probe_${Date.now()}.tmp`);
        await fs.writeFile(probeFile, "ok", "utf-8");
        await fs.unlink(probeFile);
        results.push({
            category: "Storage: Sandbox Dir",
            status: "PASS",
            details: "Writable"
        });
    } catch (e: any) {
        results.push({
            category: "Database / Storage",
            status: "FAIL",
            details: e?.message || "Failed to initialize"
        });
    }

    // 3. Memory Availability
    try {
        const { MemoryManager } = await import("../src/memory/manager");
        const memHealth = await MemoryManager.getInstance().checkHealth();
        results.push({
            category: "Memory: SQL Layer",
            status: memHealth.sqlite.status === "connected" ? "PASS" : "WARN",
            details: memHealth.sqlite.details
        });
        results.push({
            category: "Memory: Vector Store",
            status: memHealth.chroma.status === "connected" ? "PASS" : "WARN",
            details: memHealth.chroma.details
        });
    } catch (e: any) {
        results.push({
            category: "Memory Availability",
            status: "WARN",
            details: `Degraded: ${e?.message || "Check failed"}`
        });
    }

    // 4. AI Provider & Fallback Readiness
    try {
        const { ModelRouter } = await import("../src/core/router");
        const health = await ModelRouter.getInstance().checkHealth();
        const activeCloud: string[] = [];
        const activeAll: string[] = [];

        if (health.groq.status === "connected" && !health.groq.fallbackMode) {
            activeCloud.push("Groq");
            activeAll.push("Groq");
        }
        if (health.gemini.status === "connected" && !health.gemini.fallbackMode) {
            activeCloud.push("Gemini");
            activeAll.push("Gemini");
        }
        if (health.ollama.status === "connected" && !health.ollama.fallbackMode) {
            activeAll.push("Ollama");
        }

        results.push({
            category: "AI: Groq",
            status: health.groq.status === "connected" ? "PASS" : "WARN",
            details: health.groq.details
        });
        results.push({
            category: "AI: Gemini",
            status: health.gemini.status === "connected" ? "PASS" : "FAIL",
            details: health.gemini.details
        });
        results.push({
            category: "AI: Ollama (Optional)",
            status: health.ollama.status === "connected" ? "PASS" : "OPTIONAL",
            details: health.ollama.status === "connected" ? health.ollama.details : `${health.ollama.details} (optional local fallback)`
        });
        results.push({
            category: "Model Fallback Readiness",
            status: activeAll.length >= 2 ? "PASS" : activeAll.length === 1 ? "WARN" : "FAIL",
            details: activeAll.length >= 2
                ? `Failover ready (${activeAll.length} providers: ${activeAll.join(" -> ")})`
                : activeAll.length === 1
                    ? `Single provider only (${activeAll[0]}) — no backup if it fails`
                    : "No active AI providers available"
        });
    } catch (e: any) {
        results.push({
            category: "AI Provider Readiness",
            status: "FAIL",
            details: e?.message || "Router check failed"
        });
    }

    // 5. Research Tools Availability
    try {
        const { SkillRegistry } = await import("../src/skills/registry");
        const tools = SkillRegistry.getTools();
        const hasWebSearch = !!SkillRegistry.getToolByName("web_search");
        const hasScrape = !!SkillRegistry.getToolByName("scrape_website");
        const hasTime = !!SkillRegistry.getToolByName("get_current_time");
        results.push({
            category: "Research & Core Tools",
            status: hasWebSearch && hasScrape && hasTime ? (hasTavily ? "PASS" : "WARN") : "FAIL",
            details: `${tools.length} tools registered (web_search=${hasWebSearch}, scrape_website=${hasScrape}, get_current_time=${hasTime}, liveSearchKey=${hasTavily})`
        });
    } catch (e: any) {
        results.push({
            category: "Research & Core Tools",
            status: "FAIL",
            details: e?.message || "SkillRegistry check failed"
        });
    }

    // 6. Optional Live Server Health Probe (--url https://your-app.onrender.com)
    if (targetUrl) {
        const healthz = await probeEndpoint(`${targetUrl}/healthz`);
        results.push({
            category: `Server /healthz`,
            status: healthz.ok ? "PASS" : "FAIL",
            details: healthz.ok ? `HTTP ${healthz.status} (${targetUrl}/healthz)` : `HTTP ${healthz.status || "ERR"}: ${healthz.body}`
        });
        const readyz = await probeEndpoint(`${targetUrl}/readyz`);
        results.push({
            category: `Server /readyz`,
            status: readyz.ok ? "PASS" : "WARN",
            details: readyz.ok ? `HTTP ${readyz.status}` : `HTTP ${readyz.status || "ERR"}: ${readyz.body}`
        });
    } else {
        results.push({
            category: "Server Health (Live URL)",
            status: "OPTIONAL",
            details: "Skipped — pass --url https://openclaw-echo.onrender.com to probe /healthz and /readyz"
        });
    }

    // 7. Backup Demo Mode Status
    const { isBackupDemoEnabled, listBackupDemoScenarios } = await import("../src/core/demoFallback");
    const scenarios = listBackupDemoScenarios();
    results.push({
        category: "Backup Demo Mode",
        status: "PASS",
        details: isBackupDemoEnabled()
            ? `ENABLED (${scenarios.length} labelled fallback scenarios active)`
            : `Standby (${scenarios.length} labelled scenarios ready if BACKUP_DEMO_MODE=true)`
    });

    // Print Summary
    results.forEach(printResult);
    const failCount = results.filter(r => r.status === "FAIL").length;
    const warnCount = results.filter(r => r.status === "WARN").length;
    console.log("\n--------------------------------------------------------------");
    console.log(`Summary: ${results.filter(r => r.status === "PASS").length} PASS, ${warnCount} WARN, ${failCount} FAIL`);
    if (failCount > 0) {
        console.log("Result: NOT READY — resolve FAIL items above before live demo.");
        console.log("Emergency fallback: set BACKUP_DEMO_MODE=true only to show clearly labelled sample outputs.");
        process.exit(1);
    }
    console.log(warnCount > 0 ? "Result: DEMO READY WITH WARNINGS (review WARN items above)." : "Result: DEMO READY.");
    console.log("==============================================================");
    process.exit(0);
}

main().catch((err) => {
    console.error("Readiness check failed unexpectedly:", err?.message || err);
    process.exit(1);
});
