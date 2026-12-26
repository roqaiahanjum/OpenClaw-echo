import { AIMessage } from "@langchain/core/messages";
import { ModelRouter } from "../router";

describe("ModelRouter Ollama Hybrid Integration", () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
        ModelRouter.getInstance().resetCircuitBreaker();
    });

    afterEach(() => {
        global.fetch = originalFetch;
        ModelRouter.getInstance().resetCircuitBreaker();
        jest.restoreAllMocks();
    });

    it("checkHealth reports connected when Ollama /api/tags responds with configured model", async () => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                models: [{ name: process.env.OLLAMA_MODEL || "llama3:latest" }]
            })
        } as any);

        const health = await ModelRouter.getInstance().checkHealth();
        expect(health.ollama.status).toBe("connected");
        expect(health.ollama.details).toContain("Ollama Ready");
    });

    it("checkHealth reports error when Ollama is running but configured model is missing", async () => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                models: [{ name: "some-other-model:latest" }]
            })
        } as any);

        const health = await ModelRouter.getInstance().checkHealth();
        expect(health.ollama.status).toBe("error");
        expect(health.ollama.details).toContain("not found");
    });

    it("checkHealth reports offline when Ollama /api/tags is unreachable", async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));

        const health = await ModelRouter.getInstance().checkHealth();
        expect(health.ollama.status).toBe("offline");
        expect(health.ollama.details).toBe("Ollama not running.");
    });

    it("falls back to local Ollama when cloud providers are unavailable", async () => {
        const router = ModelRouter.getInstance();
        ["groq-fast", "gemini-flash", "groq-backup", "gemini-fallback"].forEach((id) =>
            router.tripCircuitBreakerForModel(id)
        );

        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                message: { role: "assistant", content: "LOCAL_OLLAMA_OK" }
            })
        } as any);

        const res = await router.invoke("Say LOCAL_OLLAMA_OK");
        expect(res).toBeInstanceOf(AIMessage);
        expect(res.content).toBe("LOCAL_OLLAMA_OK");
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain("/api/chat");
    });

    it("throws a clear error when both cloud providers and Ollama fail", async () => {
        const router = ModelRouter.getInstance();
        ["groq-fast", "gemini-flash", "groq-backup", "gemini-fallback"].forEach((id) =>
            router.tripCircuitBreakerForModel(id)
        );

        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 500,
            statusText: "Internal Server Error",
            text: async () => "model load failed"
        } as any);

        await expect(router.invoke("Hello")).rejects.toThrow(/All upstream AI providers in waterfall loop failed.*Ollama HTTP 500/i);
    });

    it("invokeWithRetry uses Ollama instead of short-circuiting when cloud providers are in cooldown", async () => {
        const router = ModelRouter.getInstance();
        ["groq-fast", "gemini-flash", "groq-backup", "gemini-fallback"].forEach((id) =>
            router.tripCircuitBreakerForModel(id)
        );

        expect(router.isInFallbackMode()).toBe(false);

        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                message: { role: "assistant", content: "RETRY_OLLAMA_OK" }
            })
        } as any);

        const res = await router.invokeWithRetry("Say RETRY_OLLAMA_OK");
        expect(res.content).toBe("RETRY_OLLAMA_OK");
    });
});
