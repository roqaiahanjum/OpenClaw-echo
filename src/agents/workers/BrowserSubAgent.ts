// @ts-nocheck
import { ACPTask, ACPResult, WorkerAgent } from "../types";
import { SkillRegistry } from "../../skills/registry";
import { ModelRouter } from "../../core/router";
import { SystemMessage, HumanMessage } from "@langchain/core/messages";
import { isSafePublicUrl } from "../../skills/tools";

export class BrowserSubAgent implements WorkerAgent {
    public readonly agentType = "browser" as const;

    public async execute(task: ACPTask): Promise<ACPResult> {
        const startTime = Date.now();
        console.log(`[BrowserSubAgent] Executing task ${task.taskId}: "${task.taskDescription}"`);

        try {
            // 1. Resolve Target URL
            let targetUrl = task.contextPayload?.url;

            if (!targetUrl) {
                const urlMatch = task.taskDescription.match(/https?:\/\/[^\s"'<>)]+/i);
                if (urlMatch) {
                    targetUrl = urlMatch[0];
                }
            }

            if (!targetUrl && task.contextPayload?.prerequisiteFindings) {
                const prereqUrlMatch = task.contextPayload.prerequisiteFindings.match(/https?:\/\/[^\s"'<>)]+/i);
                if (prereqUrlMatch) {
                    targetUrl = prereqUrlMatch[0];
                }
            }

            // Strict requirement: Never invent or substitute a default URL if the user did not specify one
            if (!targetUrl) {
                const executionTimeMs = Date.now() - startTime;
                console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Tool:scrape_website] [Status:FAILED] [DurationMs:0] [Result:Missing URL]`);
                return {
                    taskId: task.taskId,
                    targetAgent: this.agentType,
                    status: "FAILED",
                    resultData: "⚠️ [BrowserSubAgent Failed]: No URL provided. Please supply a valid HTTP/HTTPS URL to browse or inspect.",
                    error: "No URL provided in task description or context.",
                    executionTimeMs
                };
            }

            // 2. SSRF Safety Check
            const safety = isSafePublicUrl(targetUrl);
            if (!safety.safe) {
                const executionTimeMs = Date.now() - startTime;
                console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Tool:scrape_website] [Status:FAILED] [DurationMs:0] [Result:Blocked - ${safety.reason}]`);
                return {
                    taskId: task.taskId,
                    targetAgent: this.agentType,
                    status: "FAILED",
                    resultData: "",
                    error: `Safety Violation: Access to ${targetUrl} blocked (${safety.reason})`,
                    executionTimeMs
                };
            }

            // 3. Invoke Real Registered Tool: scrape_website
            const scrapeTool = SkillRegistry.getToolByName("scrape_website");
            let scrapeOutput = "";
            let toolSuccess = false;
            const toolStart = Date.now();

            if (scrapeTool) {
                let scrapeTimer: NodeJS.Timeout | undefined;
                const parentSig: AbortSignal | undefined = task.contextPayload?.signal;
                let onScrapeAbort: (() => void) | undefined;
                try {
                    if (parentSig?.aborted) throw new Error("FLOW_ABORTED");
                    const scrapePromise = Promise.resolve(scrapeTool.invoke({ url: targetUrl }));
                    scrapePromise.catch(() => {});
                    const races: Promise<any>[] = [
                        scrapePromise,
                        new Promise<never>((_, reject) => {
                            scrapeTimer = setTimeout(() => reject(new Error("scrape_website timed out after 20000ms")), 20000);
                        })
                    ];
                    if (parentSig) {
                        races.push(new Promise<never>((_, reject) => {
                            onScrapeAbort = () => reject(new Error("FLOW_ABORTED"));
                            parentSig.addEventListener("abort", onScrapeAbort, { once: true });
                        }));
                    }
                    scrapeOutput = String(await Promise.race(races));
                    if (parentSig?.aborted) throw new Error("FLOW_ABORTED");
                    const headerMatch = scrapeOutput.match(/^Scraped content from [^\n]+\((\d+)\s+characters\):\s*\r?\n\r?\n([\s\S]*)$/i);
                    const extractedBody = (headerMatch ? headerMatch[2] : scrapeOutput)
                        .replace(/\r?\n\r?\n\[Content truncated for context safety\]\s*$/i, "")
                        .trim();
                    const reportedChars = headerMatch ? Number(headerMatch[1]) : extractedBody.length;
                    const isJsOnlyShell =
                        extractedBody.length < 300 &&
                        /\b(?:enable javascript|you need to enable javascript|requires javascript|javascript is disabled|turn on javascript|noscript)\b/i.test(extractedBody);
                    const isToolError = /^(?:Safety Error|Failed to scrape|Scrape tool error)/i.test(scrapeOutput.trim());
                    const hasUsableContent = !isToolError && reportedChars >= 50 && extractedBody.length >= 50 && !isJsOnlyShell;

                    toolSuccess = hasUsableContent;
                    if (!isToolError && !hasUsableContent) {
                        scrapeOutput = isJsOnlyShell
                            ? `Page appears to be a JavaScript-only shell with insufficient readable HTML content (${extractedBody.length} chars).`
                            : `Page returned insufficient or empty readable content (${extractedBody.length} chars extracted).`;
                    }
                } catch (e: any) {
                    const errMsg = String(e?.message || e);
                    if (parentSig?.aborted || errMsg.includes("FLOW_ABORTED") || errMsg.includes("Request aborted")) {
                        throw new Error("FLOW_ABORTED");
                    }
                    scrapeOutput = `Scrape tool error: ${errMsg}`;
                    toolSuccess = false;
                } finally {
                    if (scrapeTimer) clearTimeout(scrapeTimer);
                    if (parentSig && onScrapeAbort) parentSig.removeEventListener("abort", onScrapeAbort);
                }
            } else {
                scrapeOutput = "scrape_website tool is not registered in SkillRegistry.";
                toolSuccess = false;
            }

            const toolDuration = Date.now() - toolStart;
            console.log(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Tool:scrape_website] [Status:${toolSuccess ? 'SUCCESS' : 'FAILED'}] [DurationMs:${toolDuration}] [Result:Extracted ${scrapeOutput.length} chars from ${targetUrl}]`);

            // 4. Synthesize Documentation Highlights with LLM
            let synthesis = "";
            let synthesisSucceeded = false;
            const router = ModelRouter.getInstance();
            if (task.contextPayload?.signal?.aborted) {
                throw new Error("FLOW_ABORTED");
            }
            if (!router.isInFallbackMode() && toolSuccess) {
                try {
                    const prompt = `You are BrowserSubAgent. Analyze and extract the key documentation principles from "${targetUrl}" for the query: "${task.taskDescription}".
Raw Scraped Documentation Text:
${scrapeOutput.slice(0, 2500)}

Summarize the core concepts, syntax patterns, or architectural best practices in 3-4 structured bullet points.`;

                    const synthController = new AbortController();
                    const parentSig: AbortSignal | undefined = task.contextPayload?.signal;
                    const onParentAbort = () => synthController.abort();
                    if (parentSig) {
                        if (parentSig.aborted) throw new Error("FLOW_ABORTED");
                        parentSig.addEventListener("abort", onParentAbort, { once: true });
                    }
                    let synthTimer: NodeJS.Timeout | undefined;
                    const timeoutPromise = new Promise((_, reject) => {
                        synthTimer = setTimeout(() => {
                            synthController.abort();
                            reject(new Error('BROWSER_TIMEOUT'));
                        }, 25000);
                    });

                    let response: any;
                    try {
                        const invokePromise = router.invoke([
                            new SystemMessage("You are a specialized browser intelligence subagent."),
                            new HumanMessage(prompt)
                        ], "browser_subagent", { signal: synthController.signal, reqId: task.taskId });
                        invokePromise.catch(() => {});
                        response = await Promise.race([
                            invokePromise,
                            timeoutPromise
                        ]);
                    } finally {
                        if (synthTimer) clearTimeout(synthTimer);
                        if (parentSig) parentSig.removeEventListener("abort", onParentAbort);
                    }
                    const content = typeof response?.content === "string" ? response.content.trim() : "";
                    if (content) {
                        synthesis = content;
                        synthesisSucceeded = true;
                    } else {
                        console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Event:SynthesisFallback] [Reason:EmptyContent]`);
                        synthesis = `⚠️ Note: LLM synthesis returned empty content; showing raw retrieved webpage content below (unverified synthesis).\n\n${scrapeOutput}`;
                    }
                } catch (e: any) {
                    const errMsg = String(e?.message || e);
                    if (
                        task.contextPayload?.signal?.aborted ||
                        errMsg.includes("FLOW_ABORTED") ||
                        errMsg.includes("Request aborted")
                    ) {
                        throw new Error("FLOW_ABORTED");
                    }
                    console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Event:SynthesisFallback] [Error:${errMsg}]`);
                    synthesis = `⚠️ Note: LLM synthesis failed (${errMsg}); showing raw retrieved webpage content below (unverified synthesis).\n\n${scrapeOutput}`;
                }
            } else if (toolSuccess) {
                console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Event:SynthesisFallback] [Reason:RouterInFallbackMode]`);
                synthesis = `⚠️ Note: AI synthesis unavailable (all providers in cooldown); showing raw retrieved webpage content below (unverified synthesis).\n\n${scrapeOutput}`;
            } else {
                synthesis = scrapeOutput || `Browsed ${targetUrl} failed.`;
            }

            const executionTimeMs = Date.now() - startTime;
            const resultData = toolSuccess ? 
`### Official Documentation Insights
🌐 **Source URL**: ${targetUrl}

📖 **Observed Page Content**:
${synthesis.trim()}`
: `⚠️ [BrowserSubAgent Partial - Failed retrieving ${targetUrl}]: ${scrapeOutput}`;

            // Page retrieval and LLM synthesis do not independently verify factual claims.
            const claimsVerified = false;
            const verificationReason = !toolSuccess
                ? "Page retrieval/validation failed (SSRF, fetch, empty, or JS-only page); synthesis skipped; factual claims not verified"
                : synthesisSucceeded
                    ? "Page retrieval succeeded; LLM synthesis succeeded; factual claims not independently verified"
                    : "Page retrieval succeeded; LLM synthesis failed or unavailable (raw fallback shown); factual claims not verified";

            return {
                taskId: task.taskId,
                targetAgent: this.agentType,
                status: toolSuccess ? "SUCCESS" : "FAILED",
                toolName: "scrape_website",
                toolOutput: scrapeOutput,
                verified: claimsVerified,
                verificationReason,
                resultData,
                error: toolSuccess ? undefined : scrapeOutput,
                executionTimeMs
            };

        } catch (err: any) {
            const executionTimeMs = Date.now() - startTime;
            console.error(`[StructuredLog] [TaskId:${task.taskId}] [Agent:BrowserSubAgent] [Tool:scrape_website] [Status:FAILED] [DurationMs:${executionTimeMs}] [Result:Error ${err.message}]`);
            return {
                taskId: task.taskId,
                targetAgent: this.agentType,
                status: "FAILED",
                resultData: "",
                error: err.message || "BrowserSubAgent failed",
                executionTimeMs
            };
        }
    }
}
