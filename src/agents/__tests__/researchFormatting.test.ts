import { ResearchSubAgent, extractResearchSearchQuery } from "../workers/ResearchSubAgent";
import { BrowserSubAgent } from "../workers/BrowserSubAgent";
import { SkillRegistry } from "../../skills/registry";
import { ModelRouter } from "../../core/router";
import { KnowledgeGraphManager } from "../../memory/KnowledgeGraphManager";

describe("ResearchSubAgent and BrowserSubAgent reliability", () => {
    beforeEach(() => {
        jest.spyOn(KnowledgeGraphManager, "getInstance").mockReturnValue({
            traverseSubGraph: jest.fn().mockResolvedValue([])
        } as any);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("keeps Node.js intact and does not prepend unrelated prior chat context", () => {
        const query = extractResearchSearchQuery(
            "Research the latest stable Node.js release and provide official sources.",
            [{ user: "Tell me about OpenClaw Echo production logging.", bot: "..." }]
        );
        expect(query).toBe("the latest stable Node.js release");
        expect(query).not.toMatch(/OpenClaw/i);

        const shortTopic = extractResearchSearchQuery(
            "Node.js LTS",
            [{ user: "OpenClaw Echo", bot: "..." }]
        );
        expect(shortTopic).toBe("Node.js LTS");
        expect(shortTopic).not.toMatch(/OpenClaw/i);

        const detPhrase = extractResearchSearchQuery(
            "Compare Node.js vs Python for this project",
            [{ user: "Explain Docker", bot: "..." }]
        );
        expect(detPhrase).toBe("Compare Node.js vs Python for this project");
        expect(detPhrase).not.toMatch(/Docker/i);

        const detRelease = extractResearchSearchQuery(
            "What are the breaking changes in this release?",
            [{ user: "Explain GraphRAG", bot: "..." }]
        );
        expect(detRelease).toBe("What are the breaking changes in this release");
        expect(detRelease).not.toMatch(/GraphRAG/i);
    });

    it("resolves explicit follow-ups, standalone pronouns, and meta-instructions", () => {
        expect(extractResearchSearchQuery("tell me more", [{ user: "Explain GraphRAG", bot: "..." }]))
            .toBe("GraphRAG");
        expect(extractResearchSearchQuery("tell me more about that", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("Docker");
        expect(extractResearchSearchQuery("tell me more about networking", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("Docker networking");
        expect(extractResearchSearchQuery("more details", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("Docker");
        expect(extractResearchSearchQuery("What about that?", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("What about Docker?");
        expect(extractResearchSearchQuery("How about that?", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("How about Docker?");
        expect(extractResearchSearchQuery("What about that for production?", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("What about Docker for production?");
        expect(extractResearchSearchQuery("And what about it?", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("And what about Docker?");
        expect(extractResearchSearchQuery("What about security?", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("Docker security");
        expect(extractResearchSearchQuery("How does that work?", [{ user: "Explain Docker", bot: "..." }]))
            .toBe("How does Docker work?");

        const resolved = extractResearchSearchQuery(
            "use the web search tool and let me know the answerr",
            [{ user: "What is the latest LTS version of Node.js?", bot: "..." }]
        );
        expect(resolved).toBe("What is the latest LTS version of Node.js");

        const missing = extractResearchSearchQuery("use the web search tool and let me know the answerr", []);
        expect(missing).toBeNull();
    });

    it("propagates FLOW_ABORTED when cancelled during web_search invocation", async () => {
        const ac = new AbortController();
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockImplementation(async () => {
                ac.abort();
                throw new Error("socket hang up");
            })
        });
        const routerSpy = jest.spyOn(ModelRouter.getInstance(), "invoke");

        const agent = new ResearchSubAgent();
        const res = await agent.execute({
            taskId: "res_abort_search_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research the latest stable Node.js release",
            contextPayload: { signal: ac.signal },
            maxDepth: 1,
            dependsOn: []
        });

        expect(res.status).toBe("FAILED");
        expect(res.verified).not.toBe(true);
        expect(res.error).toBe("FLOW_ABORTED");
        expect(routerSpy).not.toHaveBeenCalled();
    });

    it("propagates FLOW_ABORTED immediately if aborted while web_search is still pending", async () => {
        const ac = new AbortController();
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockImplementation(() => new Promise(() => { /* never resolves */ }))
        });

        const agent = new ResearchSubAgent();
        const execPromise = agent.execute({
            taskId: "res_abort_search_pending_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research Docker networking",
            contextPayload: { signal: ac.signal },
            maxDepth: 1,
            dependsOn: []
        });

        setTimeout(() => ac.abort(), 15);
        const res = await execPromise;

        expect(res.status).toBe("FAILED");
        expect(res.verified).not.toBe(true);
        expect(res.error).toBe("FLOW_ABORTED");
    });

    it("distinguishes source retrieval and synthesis success from factual claim verification", async () => {
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        jest.spyOn(ModelRouter.getInstance(), "invoke").mockResolvedValue({
            content: "Node.js 22 is an LTS release."
        } as any);
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockResolvedValue(
                "• [Node.js](https://nodejs.org/en/about/previous-releases)\n  Official Node.js release schedule describing LTS and Current releases."
            )
        });

        const resAgent = new ResearchSubAgent();
        const resOut = await resAgent.execute({
            taskId: "res_claims_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research Node.js LTS releases",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(resOut.status).toBe("SUCCESS");
        expect(resOut.verified).toBe(false);
        expect(resOut.verificationReason).toMatch(/source retrieval succeeded/i);
        expect(resOut.verificationReason).toMatch(/synthesis succeeded/i);
        expect(resOut.verificationReason).toMatch(/not independently verified/i);
        expect(resOut.verificationReason).not.toMatch(/verified sources|synthesized grounded response/i);

        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockResolvedValue(
                "Scraped content from https://nodejs.org/en (140 characters):\n\n" +
                "Node.js is an open-source, cross-platform JavaScript runtime environment designed to build scalable network applications reliably."
            )
        });
        const browAgent = new BrowserSubAgent();
        const browOut = await browAgent.execute({
            taskId: "brow_claims_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://nodejs.org/en",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(browOut.status).toBe("SUCCESS");
        expect(browOut.verified).toBe(false);
        expect(browOut.verificationReason).toMatch(/page retrieval succeeded/i);
        expect(browOut.verificationReason).toMatch(/synthesis succeeded/i);
        expect(browOut.verificationReason).toMatch(/not independently verified/i);
    });

    it("propagates FLOW_ABORTED in ResearchSubAgent instead of returning fake SUCCESS", async () => {
        const ac = new AbortController();
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockResolvedValue(
                "• [Node.js](https://nodejs.org/en/about/previous-releases)\n  Official Node.js release schedule with LTS details and current stable release."
            )
        });
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        jest.spyOn(ModelRouter.getInstance(), "invoke").mockImplementation(async () => {
            ac.abort();
            throw new Error("Request aborted by global timeout");
        });

        const agent = new ResearchSubAgent();
        const res = await agent.execute({
            taskId: "res_abort_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research the latest stable Node.js release",
            contextPayload: { signal: ac.signal },
            maxDepth: 1,
            dependsOn: []
        });

        expect(res.status).toBe("FAILED");
        expect(res.verified).not.toBe(true);
        expect(res.error).toContain("FLOW_ABORTED");
    });

    it("propagates FLOW_ABORTED in BrowserSubAgent instead of returning fake SUCCESS", async () => {
        const ac = new AbortController();
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockResolvedValue(
                "Scraped content from https://nodejs.org/en (180 characters):\n\n" +
                "Node.js is an open-source, cross-platform JavaScript runtime environment for building scalable network applications and services reliably."
            )
        });
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        jest.spyOn(ModelRouter.getInstance(), "invoke").mockImplementation(async () => {
            ac.abort();
            throw new Error("Request aborted by global timeout");
        });

        const agent = new BrowserSubAgent();
        const res = await agent.execute({
            taskId: "brow_abort_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://nodejs.org/en",
            contextPayload: { signal: ac.signal },
            maxDepth: 1,
            dependsOn: []
        });

        expect(res.status).toBe("FAILED");
        expect(res.verified).not.toBe(true);
        expect(res.error).toContain("FLOW_ABORTED");
        expect(res.toolName).not.toBe("browse_webpage");
    });

    it("fails BrowserSubAgent honestly for empty pages and JS-only SPA shells", async () => {
        const agent = new BrowserSubAgent();

        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockResolvedValue("Scraped content from https://example.com (0 characters):\n\n")
        });
        const emptyRes = await agent.execute({
            taskId: "brow_empty_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://example.com",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(emptyRes.status).toBe("FAILED");
        expect(emptyRes.verified).toBe(false);
        expect(emptyRes.toolName).toBe("scrape_website");

        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockResolvedValue(
                "Scraped content from https://spa.example.com (62 characters):\n\nYou need to enable JavaScript to run this app in your browser."
            )
        });
        const spaRes = await agent.execute({
            taskId: "brow_spa_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://spa.example.com",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(spaRes.status).toBe("FAILED");
        expect(spaRes.verified).toBe(false);
        expect(spaRes.error).toMatch(/JavaScript-only/i);
    });

    it("logs and honestly marks synthesis fallback as verified: false in both agents", async () => {
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        jest.spyOn(ModelRouter.getInstance(), "invoke").mockRejectedValue(new Error("Upstream HTTP 503"));

        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockResolvedValue(
                "• [Node.js](https://nodejs.org/en/about/previous-releases)\n  Official Node.js release page describing fatal error handling and LTS schedule."
            )
        });

        const resAgent = new ResearchSubAgent();
        const resOut = await resAgent.execute({
            taskId: "res_fallback_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research Node.js error handling",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(resOut.status).toBe("SUCCESS");
        expect(resOut.verified).toBe(false);
        expect(resOut.verificationReason).toMatch(/source retrieval succeeded/i);
        expect(resOut.verificationReason).toMatch(/synthesis failed or unavailable/i);
        expect(resOut.verificationReason).toMatch(/not verified/i);
        expect(resOut.verificationReason).not.toMatch(/synthesized grounded response|verified sources/i);
        expect(resOut.resultData).toMatch(/LLM synthesis failed/i);
        // Also confirms the word "fatal" in valid content did NOT cause toolSuccess=false
        expect(resOut.resultData).toContain("fatal error handling");
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("res_fallback_1"));

        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "scrape_website",
            invoke: jest.fn().mockResolvedValue(
                "Scraped content from https://nodejs.org/en (140 characters):\n\n" +
                "Node.js is an open-source, cross-platform JavaScript runtime environment designed to build scalable network applications reliably."
            )
        });
        const browAgent = new BrowserSubAgent();
        const browOut = await browAgent.execute({
            taskId: "brow_fallback_1",
            parentId: "root",
            targetAgent: "browser",
            taskDescription: "Inspect https://nodejs.org/en",
            contextPayload: {},
            maxDepth: 1,
            dependsOn: []
        });
        expect(browOut.status).toBe("SUCCESS");
        expect(browOut.verified).toBe(false);
        expect(browOut.toolName).toBe("scrape_website");
        expect(browOut.resultData).toMatch(/LLM synthesis failed/i);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("brow_fallback_1"));
    });
});
