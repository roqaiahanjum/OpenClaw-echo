import { SkillRegistry } from "../skills/registry";
import { isSimpleConversation } from "./conversationGuard";

export interface ToolSelectionResult {
    tools: any[];
    category: string;
    tokenEstimate: number;
    reason: string;
}

/**
 * Domain-specific tool mappings.
 * Categorizes registered tools into targeted functional domains to prevent
 * schema bloat and preserve LLM token limits (especially Groq 8,000 TPM).
 */
const TOOL_DOMAINS: Record<string, { toolNames: string[]; keywords: RegExp }> = {
    code_execution: {
        toolNames: ["write_sandbox_file", "run_sandbox_code"],
        keywords: /\b(run|execute|exec|eval|javascript|js|typescript|ts|python|py|script|code|sandbox|console\.log)\b/i
    },
    goals: {
        toolNames: ["manage_project_goals"],
        keywords: /\b(goals?|milestones?|objectives?|project goals?)\b/i
    },
    calculation: {
        toolNames: ["run_sandbox_code"],
        keywords: /\b(calc|calculate|calculation|calculator|math|compute|eval|solve|equation|formula|multiply|divide|subtract|\+|\-|\*|\/|\^|%|sqrt|fibonacci|prime|factorial)\b/i
    },
    web_research: {
        toolNames: ["web_search", "scrape_website"],
        keywords: /\b(search|web|google|news|weather|online|browse|scrape|url|http|https|website|article|latest|who is|current events)\b/i
    },
    file_system: {
        toolNames: ["local_file_system", "write_sandbox_file"],
        keywords: /\b(file|files|folder|directory|sandbox|read file|write file|save file|list files|inspect|create file|delete file|path)\b/i
    },
    git: {
        toolNames: ["manage_git_repository"],
        keywords: /\b(git|commits?|branch(?:es)?|repos?|repository|git\s+status|git\s+diff|git\s+log|staging|checkout)\b/i
    },
    memory: {
        toolNames: [
            "save_knowledge",
            "get_all_knowledge",
            "search_memory",
            "get_conversation_history",
            "get_memory_stats",
            "update_user_profile",
            "ingest_to_memory",
            "ingest_to_long_term_memory"
        ],
        keywords: /\b(memory|remember|recall|fact|facts|saved facts?|store fact|user profile|preference|preferences|my name is|forget|what do you know|knowledge|last questions?|last messages?|conversation history|ingest|index|embed|vector|rag|document)\b/i
    },
    clockwork: {
        toolNames: ["manage_scheduled_tasks"],
        keywords: /\b(schedule|schedules|scheduled|clockwork|cron|timer|periodic|recurring|every minute|every hour|interval)\b/i
    },
    architecture: {
        toolNames: ["visualize_architecture"],
        keywords: /\b(visualize|visualise|draw|show|generate|create|render|display)\b.*\b(architecture|mermaid|diagram)\b|\b(architecture diagram|mermaid diagram|system architecture|project architecture|openclaw echo architecture)\b/i
    },
    system_audit: {
        toolNames: ["run_system_audit", "visualize_architecture", "generate_data_chart", "generate_project_manual"],
        keywords: /\b(audit|health|diagnose|architecture|diagram|mermaid|chart|plot|graph|manual|system state)\b/i
    },
    delegation: {
        toolNames: ["delegate_task", "synthesize_skill", "manage_project_goals"],
        keywords: /\b(delegate|subagent|sub-agent|worker|milestone|project goal|synthesize skill|new skill)\b/i
    },
    email: {
        toolNames: ["send_email_report"],
        keywords: /\b(?:email|mail|send email|smtp|email report|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/i
    },
    time: {
        toolNames: ["get_current_time"],
        keywords: /\b(what'?s?\s+(?:the\s+)?time|what time|current time|what is the time|tell me the time|time is it|time now|current ist|time in (?:india|kolkata|ist|utc|gmt|[a-z]+\/[a-z_]+)|what'?s?\s+today'?s date|today'?s date|date today|current date|what is the date|date and time|date,\s*time|time and date|timezone|time zone|utc offset|what day is it|clock)\b/i
    },
    conversation: {
        toolNames: ["get_conversation_context"],
        keywords: /\b(hi|hello|hey|greetings|who are you|what is openclaw|how are you|thanks|thank you)\b/i
    }
};

/**
 * Compact core toolkit used when an action query does not strictly match a single domain.
 */
const DEFAULT_CORE_TOOLS = ["web_search", "local_file_system", "run_sandbox_code", "manage_project_goals"];
const MEMORY_QUESTION = /\b(remember|recall|what did i|what was my|what is my|my name|my project|saved|earlier|previously|last time|did i (say|tell|mention))\b/i;

export class ToolSelector {
    /**
     * Determines required capabilities from the user prompt and returns only relevant tool schemas.
     */
    static selectTools(prompt: string, contextTurns?: Array<{ user: string; bot?: string } | string>): ToolSelectionResult {
        const trimmed = prompt.trim();

        // Dedicated email isolation: for explicit direct email requests, offer ONLY send_email_report
        // so stale dialogue history (e.g. "save to file in the sandbox") or body text ("HTTPS API")
        // cannot pull in write_sandbox_file / web_search and divert the model away from staging the draft.
        const isDirectEmailRequest =
            (/\b(send\s+(?:an?\s+|the\s+|me\s+an?\s+)?(?:email|mail)|email\s+to|mail\s+to|send_email|email\s+report|send\s+(?:it\s+)?to\s+[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/i.test(trimmed) ||
                (trimmed.includes("@") && /\bsend\b/i.test(trimmed))) &&
            !/\b(?:research|search\s+(?:the\s+)?web|google|scrape|browse|write\s+(?:a\s+|the\s+)?(?:file|script|code)|save\s+(?:it\s+|this\s+|the\s+email\s+)?to\s+(?:a\s+)?file|run\s+(?:the\s+)?(?:code|script))\b/i.test(trimmed);

        if (isDirectEmailRequest) {
            const emailTool = SkillRegistry.getToolByName("send_email_report");
            if (emailTool) {
                return {
                    tools: [emailTool],
                    category: "email",
                    tokenEstimate: 360,
                    reason: "Direct email request: isolated strictly to send_email_report (ignoring stale history tools)."
                };
            }
        }

        let contextCombined = trimmed;
        if (contextTurns && Array.isArray(contextTurns) && contextTurns.length > 0) {
            const historyStr = contextTurns.map(t => typeof t === "string" ? t : `${t.user || ""} ${t.bot || ""}`).join(" ");
            contextCombined = `${trimmed} ${historyStr}`.trim();
        }

        // 1. Identify all matching domains first
        const matchedToolNames = new Set<string>();
        const matchedDomains: string[] = [];

        for (const [domain, config] of Object.entries(TOOL_DOMAINS)) {
            if (config.keywords.test(trimmed) || config.keywords.test(contextCombined)) {
                matchedDomains.push(domain);
                config.toolNames.forEach(name => matchedToolNames.add(name));
            }
        }

        // 2. If specific domains matched, load only those tools
        if (matchedToolNames.size > 0) {
            const selectedTools = Array.from(matchedToolNames)
                .map(name => SkillRegistry.getToolByName(name))
                .filter(Boolean);

            const tokenEstimate = selectedTools.length * 360;

            return {
                tools: selectedTools,
                category: matchedDomains.join("+"),
                tokenEstimate,
                reason: `Matched domain(s): ${matchedDomains.join(", ")} (${selectedTools.length} tools loaded).`
            };
        }

        // 3. Conversational Pipeline: No tool schemas needed
        if (isSimpleConversation(trimmed)) {
            return {
                tools: [],
                category: "conversation",
                tokenEstimate: 0,
                reason: "Conversational query: no tool schemas sent."
            };
        }

        // 4. Fallback for unclassified queries: Load compact core set
        const extraTools = MEMORY_QUESTION.test(trimmed) ? ["search_memory"] : [];
        const coreTools = [...DEFAULT_CORE_TOOLS, ...extraTools]
            .map(name => SkillRegistry.getToolByName(name))
            .filter(Boolean);

        return {
            tools: coreTools,
            category: extraTools.length > 0 ? "core_default+memory" : "core_default",
            tokenEstimate: coreTools.length * 360,
            reason: `Unclassified query: loaded compact core toolkit (${coreTools.length} tools).`
        };
    }
}
