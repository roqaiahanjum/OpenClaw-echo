import { AIMessage } from "@langchain/core/messages";
import { ModelRouter } from "../router";
import { ResearchSubAgent } from "../../agents/workers/ResearchSubAgent";
import { BrowserSubAgent } from "../../agents/workers/BrowserSubAgent";
import { SkillRegistry } from "../../skills/registry";
import { KnowledgeGraphManager } from "../../memory/KnowledgeGraphManager";
import { MemoryManager } from "../../memory/manager";
import { getBackupDemoResponse, BACKUP_DEMO_BANNER } from "../demoFallback";

describe("Production reliability failure scenarios", () => {
    const origEnv = { ...process.env };
    const origFetch = global.fetch;

    beforeEach(() => {
        ModelRouter.getInstance().resetCircuitBreaker();
        jest.spyOn(KnowledgeGraphManager, "getInstance").mockReturnValue({
            traverseSubGraph: jest.fn().mockResolvedValue([]),
            formatGraphContextForLLM: jest.fn().mockReturnValue("")
        } as any);
    });

    afterEach(() => {
        process.env = { ...origEnv };
        global.fetch = origFetch;
        ModelRouter.getInstance().resetCircuitBreaker();
        jest.restoreAllMocks();
    });

    it("fails over from primary provider to secondary provider on failure", async () => {
        process.env.GROQ_API_KEY = "test-groq-key";
        process.env.GOOGLE_API_KEY = "test-gemini-key";
        const router = ModelRouter.getInstance();
        const invokeSpy = jest.spyOn(router as any, "invokeProvider").mockImplementation(async (candidate: any) => {
            if (candidate.id === "groq-fast") throw new Error("429 Too Many Requests");
            if (candidate.id === "gemini-flash") return new AIMessage("SECONDARY_OK");
            throw new Error("Should not reach further providers");
        });

        const res = await router.invoke("Hello");
        expect(res.content).toBe("SECONDARY_OK");
        expect(invokeSpy).toHaveBeenCalledTimes(2);
    });

    it("fails over from secondary provider to backup provider", async () => {
        process.env.GROQ_API_KEY = "test-groq-key";
        process.env.GOOGLE_API_KEY = "test-gemini-key";
        const router = ModelRouter.getInstance();
        const invokeSpy = jest.spyOn(router as any, "invokeProvider").mockImplementation(async (candidate: any) => {
            if (candidate.id === "groq-fast" || candidate.id === "gemini-flash") {
                throw new Error("503 Service Unavailable");
            }
            if (candidate.id === "groq-backup") return new AIMessage("BACKUP_OK");
            throw new Error("Unexpected candidate");
        });

        const res = await router.invoke("Hello");
        expect(res.content).toBe("BACKUP_OK");
        expect(invokeSpy).toHaveBeenCalledTimes(3);
    });

    it("returns a controlled degradation alert when all providers fail", async () => {
        process.env.GROQ_API_KEY = "test-groq-key";
        process.env.GOOGLE_API_KEY = "test-gemini-key";
        const router = ModelRouter.getInstance();
        jest.spyOn(router as any, "invokeProvider").mockRejectedValue(new Error("ECONNREFUSED"));

        const res = await router.invokeWithRetry("Hello");
        expect(res.content).toMatch(/All upstream AI providers are currently unreachable/i);
    });

    it("rejects empty/invalid model responses and fails over to the next provider", async () => {
        process.env.GROQ_API_KEY = "test-groq-key";
        process.env.GOOGLE_API_KEY = "test-gemini-key";
        const router = ModelRouter.getInstance();

        // Force Ollama candidate directly with an empty payload to exercise real response validation
        ["groq-fast", "gemini-flash", "groq-backup", "gemini-fallback"].forEach(id =>
            router.tripCircuitBreakerForModel(id)
        );
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ message: { role: "assistant", content: "   " } })
        } as any);

        await expect(router.invoke("Hello")).rejects.toThrow(/InvalidModelResponseError/i);
    });

    it("handles web search timeout honestly without hanging or throwing", async () => {
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockRejectedValue(new Error("Web search timed out after 20000ms"))
        });

        const res = await new ResearchSubAgent().execute({
            taskId: "rel_timeout_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research Node.js LTS",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });

        expect(res.status).toBe("FAILED");
        expect(res.verified).toBe(false);
        expect(res.error).toMatch(/timed out/i);
    });

    it("handles browser scraping failure and mid-scrape cancellation cleanly", async () => {
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockRejectedValue(new Error("HTTP 502 Bad Gateway"))
        });

        const failRes = await new BrowserSubAgent().execute({
            taskId: "rel_brow_fail_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://nodejs.org/en",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(failRes.status).toBe("FAILED");
        expect(failRes.verified).toBe(false);
        expect(failRes.error).toMatch(/502/);

        const ac = new AbortController();
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockImplementation(() => new Promise(() => { /* never settles */ }))
        });
        const cancelPromise = new BrowserSubAgent().execute({
            taskId: "rel_brow_cancel_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://nodejs.org/en",
            contextPayload: { signal: ac.signal },
            maxDepth: 1,
            dependsOn: []
        });
        setTimeout(() => ac.abort(), 15);
        const cancelRes = await cancelPromise;
        expect(cancelRes.status).toBe("FAILED");
        expect(cancelRes.verified).not.toBe(true);
        expect(cancelRes.error).toBe("FLOW_ABORTED");
    });

    it("reports memory storage unavailability cleanly without throwing", async () => {
        const mgr = MemoryManager.getInstance();
        const failingDb: any = {
            getDriverName: () => "turso",
            checkHealth: jest.fn().mockRejectedValue(new Error("Turso unreachable"))
        };
        mgr.setCustomDb(failingDb);
        const health = await mgr.checkHealth();
        expect(health.sqlite.status).toBe("error");
        expect(health.sqlite.details).toContain("Turso unreachable");
        mgr.setCustomDb(undefined);
    });

    it("handles two concurrent requests where one is cancelled and the other succeeds", async () => {
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        jest.spyOn(ModelRouter.getInstance(), "invoke").mockResolvedValue({
            content: "Concurrent synthesis succeeded."
        } as any);
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockImplementation(async (args: any) => {
                if (String(args.query).includes("cancel")) {
                    await new Promise(r => setTimeout(r, 100));
                }
                return "• [Node.js](https://nodejs.org/en)\n  Official Node.js documentation with current LTS release details and guides.";
            })
        });

        const acCancel = new AbortController();
        const agent = new ResearchSubAgent();
        const pCancel = agent.execute({
            taskId: "rel_conc_cancel",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research cancel target",
            contextPayload: { signal: acCancel.signal },
            maxDepth: 1,
            dependsOn: []
        });
        const pOk = agent.execute({
            taskId: "rel_conc_ok",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research Node.js LTS",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });

        setTimeout(() => acCancel.abort(), 15);
        const [rCancel, rOk] = await Promise.all([pCancel, pOk]);

        expect(rCancel.status).toBe("FAILED");
        expect(rCancel.error).toBe("FLOW_ABORTED");
        expect(rOk.status).toBe("SUCCESS");
        expect(rOk.resultData).toContain("Concurrent synthesis succeeded.");
    });

    it("activates backup demo mode only when explicitly enabled and labels output clearly", () => {
        delete process.env.BACKUP_DEMO_MODE;
        expect(getBackupDemoResponse("Hello")).toBeNull();

        process.env.BACKUP_DEMO_MODE = "true";
        const demo = getBackupDemoResponse("Show the OpenClaw Echo architecture", "Provider outage");
        expect(demo).not.toBeNull();
        expect(demo!.isBackupDemo).toBe(true);
        expect(demo!.text).toContain(BACKUP_DEMO_BANNER);
        expect(demo!.text).toContain("NOT A LIVE AI RESPONSE");
        expect(demo!.text).toContain("Provider outage");
    });
});
