// @ts-nocheck
import { ACPTask, ACPResult, WorkerAgent } from "../types";
import { SkillRegistry } from "../../skills/registry";
import { KnowledgeGraphManager } from "../../memory/KnowledgeGraphManager";
import { ModelRouter } from "../../core/router";
import { SystemMessage, HumanMessage } from "@langchain/core/messages";
import { ToolExecutionContract } from "../../core/toolExecutionContract";

interface RetrievedSource {
    title: string;
    url: string;
}

function parseRetrievedSources(text: string): RetrievedSource[] {
    const sources: RetrievedSource[] = [];
    const seenUrls = new Set<string>();
    const linkRegex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let match;
    while ((match = linkRegex.exec(text)) !== null) {
        const title = match[1].trim();
        const url = match[2].trim();
        if (!seenUrls.has(url) && url !== "#") {
            seenUrls.add(url);
            sources.push({ title, url });
        }
    }
    return sources;
}

const REQUESTED_FIELD_PATTERNS: Array<{ label: string; requestRegex: RegExp; answerRegex: RegExp }> = [
    {
        label: "version",
        requestRegex: /\b(?:version|release\s+number|latest\s+lts|exact\s+lts)\b/i,
        answerRegex: /\bv?\d+\.\d+(?:\.\d+)?\b/i
    },
    {
        label: "release date",
        requestRegex: /\brelease\s+date\b|\breleased\s+on\b|\bwhen\s+(?:was|did).*\brelease/i,
        answerRegex: /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+\d{4})\b/i
    },
    {
        label: "codename",
        requestRegex: /\bcodename\b|\bcode\s+name\b/i,
        answerRegex: /\bcodename\b|\bcode\s+name\b/i
    },
    {
        label: "LTS status",
        requestRegex: /\blts\s+status\b|\blts\b/i,
        answerRegex: /\blts\b|\blong[- ]term\s+support\b/i
    },
    {
        label: "end of life",
        requestRegex: /\b(?:eol|end[- ]of[- ]life|support\s+end)\b/i,
        answerRegex: /\b(?:eol|end[- ]of[- ]life|maintenance\s+end|support\s+until)\b/i
    },
    {
        label: "official source",
        requestRegex: /\b(?:official\s+sources?|official\s+urls?|official\s+links?)\b/i,
        answerRegex: /https?:\/\/[^\s)]+/i
    }
];

export function extractRequestedFields(originalQuestion: string): string[] {
    const text = String(originalQuestion || "").trim();
    if (!text) return [];
    // Only enforce explicit field checks when the user asks for structured/specific fields
    const hasFieldIntent = /\b(?:provide|include|list|give|tell|return|show|exact|with|output|format|specify)\b/i.test(text);
    if (!hasFieldIntent) return [];
    return REQUESTED_FIELD_PATTERNS
        .filter(f => f.requestRegex.test(text))
        .map(f => f.label);
}

export function validateAnswerCompleteness(
    answerText: string,
    requestedFields: string[]
): { complete: boolean; missingFields: string[] } {
    if (!requestedFields || requestedFields.length === 0) {
        return { complete: true, missingFields: [] };
    }
    const text = String(answerText || "");
    const missingFields: string[] = [];
    for (const label of requestedFields) {
        const def = REQUESTED_FIELD_PATTERNS.find(f => f.label === label);
        if (def && !def.answerRegex.test(text)) {
            missingFields.push(label);
        }
    }
    return {
        complete: missingFields.length === 0,
        missingFields
    };
}

export function extractResearchSearchQuery(
    taskDescription: string,
    dialogueHistory?: any[]
): string | null {
    const raw = String(taskDescription || "").trim();
    if (!raw) return null;

    // Detect meta-instructions with no actual topic (e.g. "use the web search tool and let me know the answer")
    const isMetaSearchInstruction = /^(?:please\s+)?(?:use|run|call|try)\s+(?:the\s+)?(?:web[\s_-]?search|search|internet)\s*(?:tool)?(?:\s+and\s+(?:let\s+me\s+know|tell\s+me|give\s+me|find|get)\s+(?:the\s+)?(?:answer|answerr|result|results|info|information))?[\s!.?]*$/i.test(raw);
    if (isMetaSearchInstruction) {
        if (Array.isArray(dialogueHistory) && dialogueHistory.length > 0) {
            for (let i = dialogueHistory.length - 1; i >= 0; i--) {
                const turn = dialogueHistory[i];
                const prior = (typeof turn === "string" ? turn : (turn?.user || "")).trim();
                if (prior && prior.toLowerCase() !== raw.toLowerCase() && !/^(?:please\s+)?(?:use|run|call)\s+(?:the\s+)?web[\s_-]?search/i.test(prior)) {
                    return prior.replace(/[?.!]+$/, "").trim();
                }
            }
        }
        return null;
    }

    let searchQuery = raw;
    const hadQuestionMark = /\?\s*$/.test(raw);
    // Strip leading research verb and trailing polite/source clauses WITHOUT breaking on dots inside "Node.js", "v22.12.0", etc.
    searchQuery = searchQuery
        .replace(/^(?:please\s+)?(?:re?search(?:\s+(?:the\s+)?(?:web|internet|online))?(?:\s+for|\s+about|\s+on|\s+into)?|look\s+up|search(?:\s+(?:the\s+)?(?:web|internet|online))?(?:\s+for)?|find(?:\s+information)?(?:\s+on|\s+about)?|what\s+is|who\s+is|tell\s+me\s+about)\s+/i, "")
        .replace(/\s+(?:and\s+provide|and\s+tell|and\s+give|and\s+include|and\s+cite|with\s+(?:official\s+)?sources|citing\s+sources?|do\s+not\b)[\s\S]*$/i, "")
        .replace(/[.!?]+$/g, "")
        .trim();

    if (searchQuery.length <= 3) {
        searchQuery = raw.replace(/[.!?]+$/g, "").trim();
    }

    // Resolve contextual follow-ups ONLY for explicit follow-up phrases or standalone anaphoric pronouns
    // (NOT determiners like "this project" or "this release", and NOT arbitrary 2-word topics like "Node.js LTS")
    const isExpandFollowUp = /^(?:tell me more|more details|more info|more information|elaborate|expand on|explain more)\b/i.test(searchQuery);
    const isWhatHowAbout = /^(?:(?:and\s+)?(?:what|how)\s+about)\b/i.test(searchQuery);
    const standalonePronounTest = /\b(?:it|them|those|the\s+former|the\s+latter)\b|\b(?:this|that)(?=$|[?.!,;:]|\s+(?:is|was|are|were|work|works|worked|mean|means|does|do|did|in|on|for|to|with|from|about|please|now|vs|versus|and|or)\b)/i;
    const standalonePronounReplace = /\b(?:it|them|those|the\s+former|the\s+latter)\b|\b(?:this|that)(?=$|[?.!,;:]|\s+(?:is|was|are|were|work|works|worked|mean|means|does|do|did|in|on|for|to|with|from|about|please|now|vs|versus|and|or)\b)/gi;
    const hasStandaloneAnaphora = standalonePronounTest.test(searchQuery);

    if ((isExpandFollowUp || isWhatHowAbout || hasStandaloneAnaphora) && Array.isArray(dialogueHistory) && dialogueHistory.length > 0) {
        const lastTurn = dialogueHistory[dialogueHistory.length - 1];
        const lastUser = typeof lastTurn === "string" ? lastTurn : (lastTurn?.user || "");
        if (lastUser) {
            const cleanPrior = lastUser
                .replace(/^(?:can you\s+)?(?:explain|tell me about|what is|how does|search for|research)\s+/i, "")
                .replace(/[?.!]+$/, "")
                .trim();
            if (cleanPrior) {
                if (isExpandFollowUp) {
                    const remainder = searchQuery
                        .replace(/^(?:tell me more|more details|more info|more information|elaborate|expand on|explain more)(?:\s+(?:about|on))?\s*/i, "")
                        .replace(standalonePronounReplace, "")
                        .replace(/\s{2,}/g, " ")
                        .trim();
                    searchQuery = remainder ? `${cleanPrior} ${remainder}`.trim() : cleanPrior;
                } else if (hasStandaloneAnaphora) {
                    // Replace the standalone pronoun in place so "What about that?" -> "What about Docker?"
                    searchQuery = searchQuery
                        .replace(standalonePronounReplace, cleanPrior)
                        .replace(/\s{2,}/g, " ")
                        .trim();
                    if (hadQuestionMark && !searchQuery.endsWith("?")) {
                        searchQuery = `${searchQuery}?`;
                    }
                } else if (isWhatHowAbout) {
                    // Explicit topic follow-up without pronoun, e.g. "What about security?" -> "Docker security"
                    const followUpTopic = searchQuery
                        .replace(/^(?:and\s+)?(?:what|how)\s+about\s+/i, "")
                        .trim();
                    searchQuery = followUpTopic ? `${cleanPrior} ${followUpTopic}`.trim() : cleanPrior;
                }
            }
        }
    }

    return searchQuery || null;
}

export class ResearchSubAgent implements WorkerAgent {
    public readonly agentType = "research" as const;

    public async execute(task: ACPTask): Promise<ACPResult> {
        const startTime = Date.now();
        console.log(`[ResearchSubAgent] Executing task ${task.taskId}: "${task.taskDescription}"`);

        try {
            let webResults = "";
            let toolSuccess = false;
            const toolStart = Date.now();

            const originalQuestion = String(task.contextPayload?.originalPrompt || task.taskDescription || "").trim();
            const extractedQuery = extractResearchSearchQuery(task.taskDescription, task.contextPayload?.dialogueHistory);
            if (!extractedQuery) {
                const executionTimeMs = Date.now() - startTime;
                return {
                    taskId: task.taskId,
                    targetAgent: this.agentType,
                    status: "FAILED",
                    toolName: "web_search",
                    verified: false,
                    error: "No search topic provided",
                    resultData: "Please tell me what topic or question you would like me to search the web for.",
                    executionTimeMs
                };
            }
            const searchQuery = extractedQuery;

            const webSearchTool = SkillRegistry.getToolByName("web_search");
            let isErrorSnippet = false;
            if (webSearchTool) {
                let searchTimer: NodeJS.Timeout | undefined;
                const parentSig: AbortSignal | undefined = task.contextPayload?.signal;
                let onParentAbort: (() => void) | undefined;
                try {
                    if (parentSig?.aborted) throw new Error("FLOW_ABORTED");
                    const searchPromise = Promise.resolve(webSearchTool.invoke({ query: searchQuery }));
                    searchPromise.catch(() => { });
                    const races: Promise<any>[] = [
                        searchPromise,
                        new Promise<never>((_, reject) => {
                            searchTimer = setTimeout(() => reject(new Error("Web search timed out after 20000ms")), 20000);
                        })
                    ];
                    if (parentSig) {
                        races.push(new Promise<never>((_, reject) => {
                            onParentAbort = () => reject(new Error("FLOW_ABORTED"));
                            parentSig.addEventListener("abort", onParentAbort, { once: true });
                        }));
                    }
                    webResults = String(await Promise.race(races));
                    if (parentSig?.aborted) throw new Error("FLOW_ABORTED");
                    isErrorSnippet = /^(?:Warning: TAVILY_API_KEY|Web search error:|Web search service returned status |Web search timed out|web_search tool is not registered)/i.test(webResults.trim()) ||
                        webResults.includes("is not configured in environment variables");
                    toolSuccess = !isErrorSnippet && webResults.length > 50;
                } catch (e: any) {
                    const errMsg = String(e?.message || e);
                    if (parentSig?.aborted || errMsg.includes("FLOW_ABORTED") || errMsg.includes("Request aborted")) {
                        throw new Error("FLOW_ABORTED");
                    }
                    webResults = `Web search error: ${errMsg}`;
                    isErrorSnippet = true;
                    toolSuccess = false;
                } finally {
                    if (searchTimer) clearTimeout(searchTimer);
                    if (parentSig && onParentAbort) parentSig.removeEventListener("abort", onParentAbort);
                }
            } else {
                webResults = "web_search tool is not registered in registry.";
                isErrorSnippet = true;
                toolSuccess = false;
            }

            const toolDuration = Date.now() - toolStart;
            console.log(`[StructuredLog] [TaskId:${task.taskId}] [Agent:ResearchSubAgent] [Tool:web_search] [Status:${toolSuccess ? 'SUCCESS' : 'FAILED'}] [DurationMs:${toolDuration}] [Result:Extracted ${webResults.length} chars]`);

            let graphResults = "";
            try {
                const seedKeywords = Array.from(new Set(
                    task.taskDescription
                        .replace(/[^a-zA-Z0-9\s]/g, "")
                        .split(/\s+/)
                        .filter(w => w.length > 3)
                        .concat(["User"])
                ));
                const researchChatId = task.contextPayload?.chatId ? String(task.contextPayload.chatId) : "default";
                const traversal = await KnowledgeGraphManager.getInstance().traverseSubGraph(seedKeywords, 2, researchChatId);
                graphResults = KnowledgeGraphManager.getInstance().formatGraphContextForLLM(traversal);
            } catch (e: any) {
                graphResults = "";
            }

            const retrievedSources = parseRetrievedSources(webResults);
            let synthesis = "";
            let synthesisSucceeded = false;
            let synthesisFallbackNotice = "";
            const router = ModelRouter.getInstance();

            if (task.contextPayload?.signal?.aborted) {
                throw new Error("FLOW_ABORTED");
            }

            if (!router.isInFallbackMode() && toolSuccess) {
                try {
                    const allowedUrlList = retrievedSources.length > 0
                        ? retrievedSources.map(s => `- [${s.title}](${s.url})`).join("\n")
                        : "None (Cite no external URLs)";

                    const prompt = `You are ResearchSubAgent for OpenClaw Echo.
Synthesize a factual answer that directly satisfies the user's ORIGINAL question and all requested output fields.

Original User Question & Instructions:
"${originalQuestion}"

Search Query Used:
"${searchQuery}"

Retrieved Web Search Findings (ranked source-backed results first; not independently claim-verified):
${webResults}

Knowledge Graph Context:
${graphResults}

ALLOWED CITATIONS (You may ONLY cite URLs from this list):
${allowedUrlList}

CRITICAL GROUNDING RULES:
1. Answer ONLY from the text of the source-backed Retrieved Web Search Findings above, NOT from your own memory or training data. Treat any "Unattributed Search Summary" section only as a non-authoritative hint — never cite it or let it override source-backed results.
2. Copy names, version numbers, publication dates, codenames, and release status (e.g., LTS vs. Current/Stable) EXACTLY as they appear in the search findings. Never alter, abbreviate, or guess a value.
3. Prioritize recognized [Official] primary sources (official documentation, download, and release pages) over third-party articles whenever [Official] sources appear in the findings.
4. Conflict resolution: If a newer [Official] primary source clearly disagrees with an older or third-party source, follow the newer [Official] source and briefly note the discrepancy. If two equally authoritative sources disagree, or if authority/publication dates are missing so the conflict cannot be resolved from the retrieved text, state the conflict explicitly and list both claims instead of guessing.
5. Follow every requested output field and constraint in the Original User Question. If a requested field is NOT present in the search findings, state explicitly that it was not found in the retrieved sources — do NOT fabricate it or pad with unrelated release-cycle boilerplate.
6. Do NOT use Markdown tables (no '| col |' pipes) and do NOT use '###' headings in the answer body. Format cleanly with a short direct answer, single-asterisk bold labels (*Key Facts*), and concise bullet points (• ...).
7. Do NOT repeat a sources section inside the body; sources will be appended once at the end under Sources.
8. Do not invent facts, dates, or URLs, and avoid dangling citation numbers at the end of sentences.`;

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
                            reject(new Error('RESEARCH_TIMEOUT'));
                        }, 25000);
                    });

                    let response: any;
                    try {
                        const invokePromise = router.invoke([
                            new SystemMessage("You are a specialized factual research agent."),
                            new HumanMessage(prompt)
                        ], "research_subagent", { signal: synthController.signal, reqId: task.taskId });
                        invokePromise.catch(() => { });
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
                        synthesisFallbackNotice = "⚠️ Note: LLM synthesis returned empty content; showing raw retrieved search results below (unverified synthesis).";
                        console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:ResearchSubAgent] [Event:SynthesisFallback] [Reason:EmptyContent]`);
                        synthesis = `${synthesisFallbackNotice}\n\n${webResults}`;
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
                    console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:ResearchSubAgent] [Event:SynthesisFallback] [Error:${errMsg}]`);
                    synthesisFallbackNotice = `⚠️ Note: LLM synthesis failed (${errMsg}); showing raw retrieved search results below (unverified synthesis).`;
                    synthesis = `${synthesisFallbackNotice}\n\n${webResults}`;
                }
            } else if (toolSuccess) {
                console.warn(`[StructuredLog] [TaskId:${task.taskId}] [Agent:ResearchSubAgent] [Event:SynthesisFallback] [Reason:RouterInFallbackMode]`);
                synthesisFallbackNotice = "⚠️ Note: AI synthesis unavailable (all providers in cooldown); showing raw retrieved search results below (unverified synthesis).";
                synthesis = `${synthesisFallbackNotice}\n\n${webResults}`;
            } else {
                synthesis = webResults || "Research completed with basic search results.";
            }

            // --- Grounding & Anti-Hallucination Post-Processing ---
            if (synthesis && toolSuccess) {
                // 1. Clean dangling reference numbers at end of lines or sentences (e.g. "...data-driven insights. 23" -> "...data-driven insights.")
                synthesis = synthesis.replace(/(\.|\?|!)\s+\d{1,2}\s*$/gm, "$1");
                synthesis = synthesis.replace(/\s+\d{1,2}\s*$/gm, "");

                // 2. Validate all URLs in synthesis against retrievedSources whitelist (URL provenance check only, not factual claim verification)
                const allowedUrls = new Set(retrievedSources.map(s => s.url));
                const urlRegex = /https?:\/\/[^\s)\]'"]+/g;
                const foundUrls = synthesis.match(urlRegex) || [];

                for (const rawUrl of foundUrls) {
                    if (!allowedUrls.has(rawUrl)) {
                        console.warn(`[ResearchSubAgent] Stripping unretrieved/hallucinated URL: ${rawUrl}`);
                        synthesis = synthesis.split(rawUrl).join("");
                    }
                }

                // Clean up empty markdown links caused by stripped URLs
                synthesis = synthesis.replace(/\[([^\]]+)\]\(\s*\)/g, "$1");

                // 3. Ensure each retrieved source appears once under a single ### Sources block
                if (retrievedSources.length > 0) {
                    synthesis = synthesis.replace(
                        /(?:\r?\n)+(?:#{1,6}\s*|\*\*)?(?:verified\s+)?(?:sources|references)(?:\s*:|\*\*:?)?\s*(?:\r?\n)+[\s\S]*$/i,
                        ""
                    ).trim();
                    // Guard against duplicate inline heading left behind
                    synthesis = synthesis.replace(/(?:\r?\n)+#{1,6}\s*Sources\s*$/gi, "").trim();
                    const sourcesBlock = "\n\n### Sources\n" + retrievedSources.map((s, idx) => `${idx + 1}. [${s.title}](${s.url})`).join("\n");
                    synthesis = synthesis + sourcesBlock;
                }

                // 4. Lightweight completeness check against explicitly requested fields in the original question
                if (synthesisSucceeded) {
                    const requestedFields = extractRequestedFields(originalQuestion);
                    const completeness = validateAnswerCompleteness(synthesis, requestedFields);
                    if (!completeness.complete) {
                        const missingNotice = `\n\n⚠️ *Completeness Note*: Requested detail(s) not clearly found in retrieved sources: ${completeness.missingFields.join(", ")}. (No values were fabricated.)`;
                        if (synthesis.includes("\n\n### Sources\n")) {
                            synthesis = synthesis.replace("\n\n### Sources\n", `${missingNotice}\n\n### Sources\n`);
                        } else {
                            synthesis = synthesis + missingNotice;
                        }
                    }
                }
            }

            const executionTimeMs = Date.now() - startTime;
            ToolExecutionContract.logExecution({
                requestId: task.taskId,
                selectedAgent: this.agentType,
                selectedTool: "web_search",
                executionStatus: toolSuccess ? "SUCCESS" : "FAILED",
                durationMs: executionTimeMs,
                errorCategory: toolSuccess ? "NONE" : ToolExecutionContract.categorizeError(webResults),
                details: toolSuccess
                    ? `Source retrieval succeeded (${retrievedSources.length} retrieved URL(s)); synthesis ${synthesisSucceeded ? "succeeded" : "fell back to raw results"} (${synthesis.length} chars); claims not independently verified`
                    : webResults
            });

            // Source retrieval and LLM synthesis do not independently verify factual claims.
            const claimsVerified = false;
            const verificationReason = !toolSuccess
                ? "Source retrieval failed (web search unavailable or returned empty/error result); synthesis skipped; factual claims not verified"
                : synthesisSucceeded
                    ? `Source retrieval succeeded (${retrievedSources.length} retrieved URL(s)); LLM synthesis succeeded; factual claims not independently verified`
                    : `Source retrieval succeeded (${retrievedSources.length} retrieved URL(s)); LLM synthesis failed or unavailable (raw fallback shown); factual claims not verified`;

            return {
                taskId: task.taskId,
                targetAgent: this.agentType,
                status: toolSuccess ? "SUCCESS" : "FAILED",
                toolName: "web_search",
                toolOutput: webResults,
                verified: claimsVerified,
                verificationReason,
                resultData: toolSuccess
                    ? synthesis.trim()
                    : (isErrorSnippet
                        ? `⚠️ [ResearchSubAgent Execution Error]: Search tool returned an error: ${webResults}`
                        : `No live web search results found for this query.`),
                error: toolSuccess ? undefined : webResults,
                executionTimeMs
            };
        } catch (err: any) {
            const executionTimeMs = Date.now() - startTime;
            return {
                taskId: task.taskId,
                targetAgent: this.agentType,
                status: "FAILED",
                resultData: "",
                error: err.message || "ResearchSubAgent failed",
                executionTimeMs
            };
        }
    }
}
