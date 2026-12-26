import { ACPTask, ACPResult, WorkerAgent } from "../types";
import { SubAgentManager } from "../SubAgentManager";
import { decomposeIntoACPTasks, generateSmartPlan } from "../../core/planner";
import { SkillRegistry } from "../../skills/registry";
import { DashboardLogger } from "../../core/logger";
import { FactExtractionEngine } from "../../memory/FactExtractionEngine";

interface StepTelemetry {
    subtask: string;
    agent: string;
    toolName: string;
    status: "SUCCESS" | "FAILED" | "SKIPPED";
    durationMs: number;
    resultSummary: string;
    failureReason?: string;
}

function logStep(requestId: string, step: StepTelemetry): void {
    console.log(
        `[StructuredLog] [RequestId:${requestId}] [Subtask:${step.subtask}] [Agent:${step.agent}] [Tool:${step.toolName}] [Status:${step.status}] [DurationMs:${step.durationMs}] [Summary:${step.resultSummary.replace(/\r?\n/g, " ").slice(0, 120)}]${step.failureReason ? ` [FailureReason:${step.failureReason.replace(/\r?\n/g, " ").slice(0, 120)}]` : ""}`
    );
}

function extractResearchQuery(description: string): string {
    const lines = description.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const searchLine = lines.find(l => /\b(search|research|find|latest)\b/i.test(l)) || lines[0] || description;
    const cleaned = searchLine
        .replace(/^\d+[.)]\s*/, "")
        .replace(/^(?:please\s+)?(?:search(?:\s+for|\s+the\s+web\s+for)?|research|find|look\s+up)\s+/i, "")
        .replace(/\b(?:and\s+)?(?:summarize|save|store|retrieve|confirm|verify)\b[\s\S]*$/i, "")
        .replace(/[.,;]+$/, "")
        .trim();
    return cleaned || description.slice(0, 120).trim();
}

function makeFactKey(query: string): string {
    const key = FactExtractionEngine.toCleanSnakeCase(query, 32);
    return key || "research_summary";
}

function isToolErrorText(output: string): boolean {
    const t = output.trim();
    return (
        !t ||
        /^error\b/i.test(t) ||
        /^failed\b/i.test(t) ||
        /^warning:\s*tavily_api_key/i.test(t) ||
        t.includes("Web search error:") ||
        t.includes("Web search service returned status") ||
        t.includes("Web search timed out") ||
        t.includes("Save Fact Error") ||
        t.includes("Memory search refused")
    );
}

/**
 * PlannerSubAgent
 *
 * Decomposes complex, multi-step user prompts into a directed acyclic graph (DAG)
 * of subagent tasks, orchestrates their execution across specialized workers
 * with dependency resolution, and aggregates verified outputs.
 */
export class PlannerSubAgent implements WorkerAgent {
    public readonly agentType = "planner" as const;

    public async executeResearchSaveRetrieveWorkflow(task: ACPTask): Promise<ACPResult> {
        const startTime = Date.now();
        const requestId = task.taskId;
        const chatId = task.contextPayload?.chatId ? String(task.contextPayload.chatId).trim() : "";
        const steps: StepTelemetry[] = [];
        const executedSignatures = new Set<string>();
        const query = extractResearchQuery(task.taskDescription);
        const factKey = makeFactKey(query);
        const factCategory = "research_summary";

        let researchOutput = "";
        let savedValue = "";
        let retrievedRecord: any = null;
        let verifyMatches = false;

        const runToolOnce = async (toolName: string, args: Record<string, any>, timeoutMs = 20000): Promise<{ ok: boolean; output: string; durationMs: number; duplicate?: boolean }> => {
            const sig = `${toolName}:${JSON.stringify(args)}`;
            if (executedSignatures.has(sig)) {
                return { ok: false, output: `Duplicate tool execution blocked for '${toolName}'.`, durationMs: 0, duplicate: true };
            }
            executedSignatures.add(sig);

            const tool = SkillRegistry.getToolByName(toolName);
            if (!tool) {
                return { ok: false, output: `Error: tool '${toolName}' is not registered.`, durationMs: 0 };
            }
            const t0 = Date.now();
            let timer: NodeJS.Timeout | undefined;
            try {
                const timeoutPromise = new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`TOOL_TIMEOUT_${timeoutMs}MS`)), timeoutMs);
                });
                const raw = String(await Promise.race([tool.invoke(args), timeoutPromise]));
                const durationMs = Date.now() - t0;
                return { ok: !isToolErrorText(raw), output: raw, durationMs };
            } catch (err: any) {
                return { ok: false, output: `Error: ${err.message || String(err)}`, durationMs: Date.now() - t0 };
            } finally {
                if (timer) clearTimeout(timer);
            }
        };

        // STAGE 1: Research via ResearchSubAgent (web_search + official source grounding)
        const s1Start = Date.now();
        try {
            const researchWorker = SubAgentManager.getInstance().getWorker("research");
            if (researchWorker) {
                const res = await researchWorker.execute({
                    taskId: `${requestId}_research`,
                    parentId: requestId,
                    targetAgent: "research",
                    taskDescription: query,
                    contextPayload: {
                        originalPrompt: task.taskDescription,
                        chatId: chatId || undefined,
                        signal: task.contextPayload?.signal
                    },
                    maxDepth: 1,
                    dependsOn: []
                });
                const s1Dur = Date.now() - s1Start;
                const ok = res.status === "SUCCESS" && !isToolErrorText(res.resultData || "");
                researchOutput = res.resultData || "";
                const step: StepTelemetry = {
                    subtask: "1_research_and_summarize",
                    agent: "research",
                    toolName: res.toolName || "web_search",
                    status: ok ? "SUCCESS" : "FAILED",
                    durationMs: s1Dur,
                    resultSummary: ok ? `Retrieved and summarized ${researchOutput.length} chars for "${query}"` : "Research stage failed",
                    failureReason: ok ? undefined : (res.error || researchOutput.slice(0, 140))
                };
                steps.push(step);
                logStep(requestId, step);
            } else {
                const fallback = await runToolOnce("web_search", { query }, 15000);
                researchOutput = fallback.output;
                const step: StepTelemetry = {
                    subtask: "1_research_and_summarize",
                    agent: "research",
                    toolName: "web_search",
                    status: fallback.ok ? "SUCCESS" : "FAILED",
                    durationMs: fallback.durationMs,
                    resultSummary: fallback.ok ? `Web search returned ${researchOutput.length} chars` : "Web search failed",
                    failureReason: fallback.ok ? undefined : researchOutput.slice(0, 140)
                };
                steps.push(step);
                logStep(requestId, step);
            }
        } catch (err: any) {
            const step: StepTelemetry = {
                subtask: "1_research_and_summarize",
                agent: "research",
                toolName: "web_search",
                status: "FAILED",
                durationMs: Date.now() - s1Start,
                resultSummary: "Research threw exception",
                failureReason: err.message || String(err)
            };
            steps.push(step);
            logStep(requestId, step);
        }

        const stage1Ok = steps[0]?.status === "SUCCESS";

        // STAGE 2: Save summary via save_knowledge (only if Stage 1 succeeded and chatId present)
        if (!stage1Ok) {
            const skippedSave: StepTelemetry = {
                subtask: "2_save_knowledge",
                agent: "memory",
                toolName: "save_knowledge",
                status: "SKIPPED",
                durationMs: 0,
                resultSummary: "Skipped because research step failed",
                failureReason: "Prerequisite step 1_research_and_summarize failed"
            };
            const skippedGet: StepTelemetry = {
                subtask: "3_get_all_knowledge",
                agent: "memory",
                toolName: "get_all_knowledge",
                status: "SKIPPED",
                durationMs: 0,
                resultSummary: "Skipped because save step did not run",
                failureReason: "Prerequisite step 2_save_knowledge skipped"
            };
            const skippedVerify: StepTelemetry = {
                subtask: "4_verify_match",
                agent: "planner",
                toolName: "verify_knowledge_match",
                status: "SKIPPED",
                durationMs: 0,
                resultSummary: "Skipped because memory retrieval did not run",
                failureReason: "Prerequisite step 3_get_all_knowledge skipped"
            };
            steps.push(skippedSave, skippedGet, skippedVerify);
            [skippedSave, skippedGet, skippedVerify].forEach(s => logStep(requestId, s));
        } else if (!chatId) {
            const failSave: StepTelemetry = {
                subtask: "2_save_knowledge",
                agent: "memory",
                toolName: "save_knowledge",
                status: "FAILED",
                durationMs: 0,
                resultSummary: "Refused: no chatId scope provided",
                failureReason: "Missing server-enforced chatId"
            };
            const skipGet: StepTelemetry = {
                subtask: "3_get_all_knowledge",
                agent: "memory",
                toolName: "get_all_knowledge",
                status: "SKIPPED",
                durationMs: 0,
                resultSummary: "Skipped because save step failed",
                failureReason: "Missing chatId scope"
            };
            const skipVerify: StepTelemetry = {
                subtask: "4_verify_match",
                agent: "planner",
                toolName: "verify_knowledge_match",
                status: "SKIPPED",
                durationMs: 0,
                resultSummary: "Skipped because retrieval did not run",
                failureReason: "Prerequisite step skipped"
            };
            steps.push(failSave, skipGet, skipVerify);
            [failSave, skipGet, skipVerify].forEach(s => logStep(requestId, s));
        } else {
            savedValue = researchOutput.trim();
            const saveRes = await runToolOnce("save_knowledge", {
                category: factCategory,
                key: factKey,
                value: savedValue,
                confidence: 1.0,
                chatId
            });
            const saveStep: StepTelemetry = {
                subtask: "2_save_knowledge",
                agent: "memory",
                toolName: "save_knowledge",
                status: saveRes.ok ? "SUCCESS" : "FAILED",
                durationMs: saveRes.durationMs,
                resultSummary: saveRes.ok ? `Saved [${factCategory}] ${factKey} (${savedValue.length} chars) for chat ${chatId}` : "save_knowledge failed",
                failureReason: saveRes.ok ? undefined : saveRes.output.slice(0, 140)
            };
            steps.push(saveStep);
            logStep(requestId, saveStep);

            if (!saveRes.ok) {
                const skipGet: StepTelemetry = {
                    subtask: "3_get_all_knowledge",
                    agent: "memory",
                    toolName: "get_all_knowledge",
                    status: "SKIPPED",
                    durationMs: 0,
                    resultSummary: "Skipped because save_knowledge failed",
                    failureReason: "Prerequisite step 2_save_knowledge failed"
                };
                const skipVerify: StepTelemetry = {
                    subtask: "4_verify_match",
                    agent: "planner",
                    toolName: "verify_knowledge_match",
                    status: "SKIPPED",
                    durationMs: 0,
                    resultSummary: "Skipped because retrieval did not run",
                    failureReason: "Prerequisite step 3_get_all_knowledge skipped"
                };
                steps.push(skipGet, skipVerify);
                [skipGet, skipVerify].forEach(s => logStep(requestId, s));
            } else {
                // STAGE 3: Retrieve via get_all_knowledge scoped to chatId
                const getRes = await runToolOnce("get_all_knowledge", { chatId });
                let parsedFacts: any[] = [];
                let parseError = "";
                if (getRes.ok && !getRes.output.includes("No knowledge facts stored")) {
                    try {
                        const parsed = JSON.parse(getRes.output);
                        if (Array.isArray(parsed)) parsedFacts = parsed;
                        else parseError = "get_all_knowledge did not return a JSON array";
                    } catch (e: any) {
                        parseError = `Failed to parse get_all_knowledge JSON: ${e.message}`;
                    }
                } else if (getRes.ok) {
                    parseError = "No knowledge facts stored for this chat";
                }

                const getOk = getRes.ok && !parseError;
                const getStep: StepTelemetry = {
                    subtask: "3_get_all_knowledge",
                    agent: "memory",
                    toolName: "get_all_knowledge",
                    status: getOk ? "SUCCESS" : "FAILED",
                    durationMs: getRes.durationMs,
                    resultSummary: getOk ? `Retrieved ${parsedFacts.length} fact(s) for chat ${chatId}` : "get_all_knowledge failed",
                    failureReason: getOk ? undefined : (parseError || getRes.output.slice(0, 140))
                };
                steps.push(getStep);
                logStep(requestId, getStep);

                // STAGE 4: Verify retrieved record matches saved summary
                const vStart = Date.now();
                if (!getOk) {
                    const skipVerify: StepTelemetry = {
                        subtask: "4_verify_match",
                        agent: "planner",
                        toolName: "verify_knowledge_match",
                        status: "SKIPPED",
                        durationMs: 0,
                        resultSummary: "Skipped because retrieval failed",
                        failureReason: getStep.failureReason
                    };
                    steps.push(skipVerify);
                    logStep(requestId, skipVerify);
                } else {
                    retrievedRecord = parsedFacts.find((f: any) => f.key === factKey && f.category === factCategory && (!f.chat_id || String(f.chat_id) === chatId));
                    const matches = !!retrievedRecord && String(retrievedRecord.value || "").trim() === savedValue;
                    verifyMatches = matches;
                    const verifyStep: StepTelemetry = {
                        subtask: "4_verify_match",
                        agent: "planner",
                        toolName: "verify_knowledge_match",
                        status: matches ? "SUCCESS" : "FAILED",
                        durationMs: Date.now() - vStart,
                        resultSummary: matches
                            ? `Exact match verified for [${factCategory}] ${factKey} (${savedValue.length} chars)`
                            : retrievedRecord
                                ? "Retrieved value did not match saved summary"
                                : `Saved key '${factKey}' not found in retrieved records`,
                        failureReason: matches ? undefined : (retrievedRecord ? "Content mismatch" : "Record missing after save")
                    };
                    steps.push(verifyStep);
                    logStep(requestId, verifyStep);
                }
            }
        }

        const successCount = steps.filter(s => s.status === "SUCCESS").length;
        const overallStatus =
            successCount === steps.length ? "SUCCESS" :
            successCount > 0 ? "PARTIAL_SUCCESS" : "FAILED";
        const badge =
            overallStatus === "SUCCESS" ? `✅ **STATUS: SUCCESS (${successCount}/${steps.length} Steps Passed)**` :
            overallStatus === "PARTIAL_SUCCESS" ? `⚠️ **STATUS: PARTIAL_SUCCESS (${successCount}/${steps.length} Steps Passed)**` :
            `❌ **STATUS: FAILED (0/${steps.length} Steps Passed)**`;

        const statusLines = steps.map(s => {
            const icon = s.status === "SUCCESS" ? "✅" : s.status === "SKIPPED" ? "⏭️" : "❌";
            return `- ${icon} **${s.subtask}** (\`${s.toolName}\` via \`${s.agent}\`, ${s.durationMs}ms): **${s.status}** — ${s.resultSummary}${s.failureReason ? ` (Reason: ${s.failureReason})` : ""}`;
        }).join("\n");

        const report = [
            `📋 **OpenClaw Echo Multi-Step Execution Report**`,
            badge,
            ``,
            `### Step Execution Summary`,
            statusLines,
            researchOutput ? `\n### Research Summary\n${researchOutput}` : ``,
            retrievedRecord
                ? `\n### Memory Confirmation\n- **Chat Scope:** \`${chatId}\`\n- **Category / Key:** \`${factCategory}\` / \`${factKey}\`\n- **Verification:** ${verifyMatches ? "Exact match confirmed between saved and retrieved record." : "Verification FAILED — retrieved record does not match the saved summary."}`
                : ``
        ].filter(Boolean).join("\n");

        return {
            taskId: task.taskId,
            targetAgent: this.agentType,
            status: overallStatus === "FAILED" ? "FAILED" : "SUCCESS",
            toolName: "research_save_retrieve_workflow",
            toolOutput: { overallStatus, steps, factCategory, factKey, chatId },
            verified: overallStatus === "SUCCESS",
            verificationReason: `${successCount}/${steps.length} steps succeeded (${overallStatus})`,
            resultData: report,
            executionTimeMs: Date.now() - startTime
        };
    }

    public async execute(task: ACPTask): Promise<ACPResult> {
        const startTime = Date.now();
        console.log(`[PlannerSubAgent] Planning & executing multi-step task ${task.taskId}: "${task.taskDescription}"`);

        const wantsResearchAndMemory =
            task.contextPayload?.workflow === "research_save_retrieve" ||
            (/\b(search|research|find|latest)\b/i.test(task.taskDescription) &&
             /\b(save_knowledge|get_all_knowledge|save\s+(?:the\s+|this\s+)?summary|retrieve\s+(?:it|the|that))\b/i.test(task.taskDescription));

        if (wantsResearchAndMemory) {
            return await this.executeResearchSaveRetrieveWorkflow(task);
        }

        try {
            const toolNames = SkillRegistry.getTools().map((t: any) => t.name);
            const smartPlan = await generateSmartPlan(task.taskDescription, toolNames);
            const planString = smartPlan ? JSON.stringify(smartPlan) : undefined;

            // Decompose into DAG tasks
            const subTasks = decomposeIntoACPTasks(task.taskDescription, planString);
            const userChatId = task.contextPayload?.chatId ? String(task.contextPayload.chatId) : undefined;
            if (userChatId) {
                subTasks.forEach(st => {
                    st.contextPayload = st.contextPayload || {};
                    st.contextPayload.chatId = userChatId;
                });
            }
            DashboardLogger.log(`[PlannerSubAgent] Decomposed prompt into ${subTasks.length} sub-tasks: ${subTasks.map(t => `${t.targetAgent} (${t.taskId})`).join(", ")}`);

            // Execute sub-tasks with dependency resolution
            const manager = SubAgentManager.getInstance();
            const results = await manager.delegateTasksWithDependencies(subTasks);

            const totalStages = results.length;
            const successfulStages = results.filter(r => r.status === "SUCCESS").length;
            const isFullSuccess = successfulStages === totalStages;
            const isPartialSuccess = successfulStages > 0 && !isFullSuccess;

            let statusBadge = "";
            if (isFullSuccess) {
                statusBadge = `✅ **STATUS: SUCCESS (${successfulStages}/${totalStages} Stages Passed)**`;
            } else if (isPartialSuccess) {
                statusBadge = `⚠️ **STATUS: PARTIAL_SUCCESS (${successfulStages}/${totalStages} Stages Passed)**`;
            } else {
                statusBadge = `❌ **STATUS: FAILED (0/${totalStages} Stages Passed)**`;
            }

            const stageSections = results.map((res, idx) => {
                const agent = (res.targetAgent || "worker").toLowerCase();
                let title = `⚙️ **STAGE ${idx + 1}: ${agent.toUpperCase()}**`;
                if (agent === "research") title = `🔬 **STAGE ${idx + 1}: RESEARCH & INTELLIGENCE**`;
                if (agent === "browser") title = `🌐 **STAGE ${idx + 1}: DOCUMENTATION & LIVE BROWSING**`;
                if (agent === "coding") title = `💻 **STAGE ${idx + 1}: CODE GENERATION & VERIFICATION**`;
                if (agent === "memory") title = `🧠 **STAGE ${idx + 1}: MEMORY OPERATION**`;
                if (agent === "conversation") title = `💬 **STAGE ${idx + 1}: CONVERSATION CONTEXT**`;

                if (res.status === "SUCCESS") {
                    return `${title}\n${res.resultData}`;
                }
                return `${title}\n⚠️ [${agent.toUpperCase()} Task Failed]: ${res.error || "Incomplete"}\n${res.resultData || ""}`.trim();
            });

            const header = `📋 **OpenClaw Echo Multi-Agent Execution Plan**\n${statusBadge}\n\n`;
            const aggregatedReport = header + stageSections.join("\n\n═══════════════════════════════════════\n\n");

            return {
                taskId: task.taskId,
                targetAgent: this.agentType,
                status: isFullSuccess || isPartialSuccess ? "SUCCESS" : "FAILED",
                toolName: "multi_agent_orchestrator",
                toolOutput: { totalStages, successfulStages, plan: smartPlan },
                verified: isFullSuccess || isPartialSuccess,
                verificationReason: `${successfulStages}/${totalStages} stages executed and verified successfully`,
                resultData: aggregatedReport,
                executionTimeMs: Date.now() - startTime
            };

        } catch (error: any) {
            console.error(`[PlannerSubAgent] Planning execution failed:`, error);
            return {
                taskId: task.taskId,
                targetAgent: this.agentType,
                status: "FAILED",
                toolName: "multi_agent_orchestrator",
                error: error.message,
                resultData: `⚠️ [PlannerSubAgent Failed]: ${error.message}`,
                executionTimeMs: Date.now() - startTime
            };
        }
    }
}

