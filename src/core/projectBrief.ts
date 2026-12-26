export const PROJECT_BRIEF = `OpenClaw Echo is an autonomous multi-agent AI assistant, built in Node.js and TypeScript, used through Telegram, with a React dashboard.
LLM routing: Groq (openai/gpt-oss-20b) is primary, Gemini (gemini-3.5-flash-lite) is the first failover, then a second Groq model.
It has 25 registered tools and six sub-agents: conversation, research, coding, memory, browser, planner.
Memory has four layers (recent history, vector search, knowledge facts, summaries) plus a bounded 2-hop knowledge-graph lookup, all scoped by chat ID.
Storage is SQLite locally and Turso in production.`;
