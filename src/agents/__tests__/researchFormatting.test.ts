import {
    ResearchSubAgent,
    extractResearchSearchQuery,
    extractRequestedFields,
    validateAnswerCompleteness
} from "../workers/ResearchSubAgent";
import { BrowserSubAgent } from "../workers/BrowserSubAgent";
import { SkillRegistry } from "../../skills/registry";
import { ModelRouter } from "../../core/router";
import { KnowledgeGraphManager } from "../../memory/KnowledgeGraphManager";
import {
    cleanSnippetText,
    classifySearchResultAuthority,
    formatCleanSearchResults,
    rankSearchResults
} from "../../skills/tools";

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

    it("preserves original user question and requested output fields in synthesis prompt while keeping search query clean", async () => {
        const searchInvoke = jest.fn().mockResolvedValue(
            formatCleanSearchResults({
                results: [
                    {
                        title: "Node.js Previous Releases",
                        url: "https://nodejs.org/en/about/previous-releases",
                        published_date: "2026-12-09",
                        score: 0.91,
                        content: "Node.js v22.14.0 LTS (codename Jod) was released on 2026-12-09."
                    }
                ]
            }, "the latest stable Node.js LTS release")
        );
        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({ name: "web_search", invoke: searchInvoke });
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        const invokeSpy = jest.spyOn(ModelRouter.getInstance(), "invoke").mockResolvedValue({
            content: "Node.js v22.14.0 LTS (codename Jod) was released on 2026-12-09."
        } as any);

        const originalPrompt = "Research the latest stable Node.js LTS release and provide version, release date, codename, and official source URL.";
        const res = await new ResearchSubAgent().execute({
            taskId: "res_orig_prompt_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: originalPrompt,
            contextPayload: { originalPrompt },
            maxDepth: 1,
            dependsOn: []
        });

        expect(res.status).toBe("SUCCESS");
        expect(searchInvoke).toHaveBeenCalledWith({ query: "the latest stable Node.js LTS release" });
        const humanPrompt = String(invokeSpy.mock.calls[0][0][1].content);
        expect(humanPrompt).toContain(originalPrompt);
        expect(humanPrompt).toContain("release date");
        expect(humanPrompt).toContain("codename");
        expect(humanPrompt).toContain("Conflict resolution:");
        expect(humanPrompt).toContain("Unattributed Search Summary");
    });

    it("sends higher max_results to Tavily, preserves longer snippets and published_date, and separates unattributed summary", async () => {
        const origFetch = global.fetch;
        const origKey = process.env.TAVILY_API_KEY;
        process.env.TAVILY_API_KEY = "test-tavily-key";
        try {
            const longText =
                "Python release overview includes standard library updates, packaging notes, and platform builds. ".repeat(3) +
                "Latest Python 3.13.2 was released on 2026-02-04 with critical fixes.";
            expect(cleanSnippetText(longText)).toContain("3.13.2");
            expect(cleanSnippetText(longText).length).toBeGreaterThan(250);
            expect(cleanSnippetText(longText).length).toBeLessThanOrEqual(750);

            const formatted = formatCleanSearchResults({
                answer: "Unverified Tavily blend claiming Python 3.12.",
                results: [
                    {
                        title: "Third-Party Blog",
                        url: "https://example-blog.dev/python",
                        published_date: "2024-01-10",
                        score: 0.95,
                        content: "Older article mentioning Python 3.12."
                    },
                    {
                        title: "Python Releases",
                        url: "https://www.python.org/downloads/",
                        published_date: "2026-02-04",
                        score: 0.85,
                        content: longText
                    }
                ]
            }, "latest Python release");

            expect(formatted.indexOf("python.org/downloads")).toBeLessThan(formatted.indexOf("example-blog.dev"));
            expect(formatted).toContain("Published: 2026-02-04");
            expect(formatted).toContain("[Official]");
            expect(formatted).toContain("Unattributed Search Summary");
            expect(formatted.indexOf("python.org/downloads")).toBeLessThan(formatted.indexOf("Unattributed Search Summary"));

            const fetchMock = jest.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ results: [] })
            });
            global.fetch = fetchMock as any;
            const webTool = SkillRegistry.getToolByName("web_search");
            await webTool.invoke({ query: "latest Python release" });
            const body = JSON.parse(fetchMock.mock.calls[0][1].body);
            expect(body.max_results).toBe(6);
        } finally {
            global.fetch = origFetch;
            if (origKey === undefined) delete process.env.TAVILY_API_KEY;
            else process.env.TAVILY_API_KEY = origKey;
        }
    });

    it("prioritizes recognized official sources over third-party and arbitrary .org domains using topic affinity and recency", () => {
        expect(classifySearchResultAuthority("https://random-untrusted-blog.org/python", "latest Python").isOfficial).toBe(false);
        expect(classifySearchResultAuthority("https://random-school.edu/notes", "latest Python").isOfficial).toBe(false);
        expect(classifySearchResultAuthority("https://www.python.org/downloads/", "latest Python").isOfficial).toBe(true);

        const ranked = rankSearchResults([
            { title: "Random Org", url: "https://random-blog.org/python", published_date: "2026-12-01", score: 0.99 },
            { title: "Node Docs", url: "https://nodejs.org/en/about/previous-releases", published_date: "2026-12-01", score: 0.9 },
            { title: "Old Python Page", url: "https://www.python.org/about/", published_date: "2023-01-01", score: 0.5 },
            { title: "Python Downloads", url: "https://www.python.org/downloads/", published_date: "2026-12-10", score: 0.7 }
        ], "latest Python release");

        expect(ranked[0].url).toBe("https://www.python.org/downloads/");
        expect(ranked[1].url).toBe("https://www.python.org/about/");
        expect(ranked[2].url).toBe("https://nodejs.org/en/about/previous-releases");
        expect(ranked[3].url).toBe("https://random-blog.org/python");
    });

    it("flags missing requested fields honestly without fabricating answers", async () => {
        const fields = extractRequestedFields(
            "Research the latest Node.js LTS release and provide version, release date, codename, and official source URL."
        );
        expect(fields).toEqual(expect.arrayContaining(["version", "release date", "codename", "LTS status", "official source"]));

        const check = validateAnswerCompleteness("Node.js v22.14.0 LTS is available at https://nodejs.org/en.", fields);
        expect(check.complete).toBe(false);
        expect(check.missingFields).toEqual(expect.arrayContaining(["release date", "codename"]));

        jest.spyOn(SkillRegistry, "getToolByName").mockReturnValue({
            name: "web_search",
            invoke: jest.fn().mockResolvedValue(
                "• 📰 [Node.js](https://nodejs.org/en/about/previous-releases) [Official]\n  Node.js v22.14.0 LTS is listed on the official releases page."
            )
        });
        jest.spyOn(ModelRouter.getInstance(), "isInFallbackMode").mockReturnValue(false);
        jest.spyOn(ModelRouter.getInstance(), "invoke").mockResolvedValue({
            content: "Node.js v22.14.0 LTS is listed on the official releases page."
        } as any);

        const res = await new ResearchSubAgent().execute({
            taskId: "res_incomplete_1",
            parentId: "root",
            targetAgent: "research",
            taskDescription: "Research the latest Node.js LTS release and provide version, release date, codename, and official source URL.",
            contextPayload: {
                originalPrompt: "Research the latest Node.js LTS release and provide version, release date, codename, and official source URL."
            },
            maxDepth: 1,
            dependsOn: []
        });

        expect(res.status).toBe("SUCCESS");
        expect(res.verified).toBe(false);
        expect(res.resultData).toContain("Completeness Note");
        expect(res.resultData).toContain("release date");
        expect(res.resultData).toContain("codename");
        expect(res.resultData).toContain("No values were fabricated");
        // Completeness note must appear before ### Sources
        expect(res.resultData.indexOf("Completeness Note")).toBeLessThan(res.resultData.indexOf("### Sources"));
    });
});
