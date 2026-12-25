<div align="center">

# 🤖 OpenClaw Echo `v1.0.0`

**A Resilient, Chat-Scoped Autonomous AI Agent Framework with Multi-Provider Routing, 4-Layer Turso Persistent Memory, Graph-Augmented Retrieval, and Sandbox Isolation.**

[![Release](https://img.shields.io/badge/Release-v1.0.0--Restricted--Go-blue?style=for-the-badge)](https://github.com/roqaiahanjum/OpenClaw-echo)
[![CI](https://github.com/roqaiahanjum/OpenClaw-echo/actions/workflows/ci.yml/badge.svg)](https://github.com/roqaiahanjum/OpenClaw-echo/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-007ACC?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22.12+-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Turso](https://img.shields.io/badge/Turso-Cloud_SQLite-4FF8D2?style=for-the-badge&logo=sqlite&logoColor=black)](https://turso.tech/)
[![Google Gemini](https://img.shields.io/badge/Google_Gemini-gemini--3.5--flash--lite-8E75B2?style=for-the-badge&logo=googlebard&logoColor=white)](https://aistudio.google.com/)
[![Groq](https://img.shields.io/badge/Groq-openai%2Fgpt--oss--20b-F55036?style=for-the-badge&logo=groq&logoColor=white)](https://groq.com/)
[![Telegram](https://img.shields.io/badge/Telegram-Telegraf-2CA5E0?style=for-the-badge&logo=telegram&logoColor=white)](https://telegram.org/)
[![Tests](https://img.shields.io/badge/Tests-100%25_Passing-brightgreen?style=for-the-badge)](https://github.com/roqaiahanjum/OpenClaw-echo)

</div>

---

## 📖 Overview

**OpenClaw Echo v1.0.0** is an autonomous AI agent framework built in TypeScript and Node.js. Designed for high availability, multi-step task delegation, resilient cloud persistence, and strict chat-scoped memory isolation, OpenClaw Echo operates through a **Telegram Bot interface** and an Express web telemetry backend.

OpenClaw Echo features a multi-provider model routing waterfall (Groq Fast primary + Google Gemini Flash fallback), durable chat-scoped memory backed by **Turso Cloud SQLite**, an Agent Communication Protocol (ACP) multi-agent worker swarm, relational graph-augmented retrieval, and an honest, security-gated coding sandbox.

---

## 🔑 Key Architectural Capabilities

### 1. Multi-Provider Waterfall Router (Hybrid Cloud + Local Ollama Fallback)
- **Primary Fast Engine:** Routes requests through **Groq Fast (`openai/gpt-oss-20b`)** for sub-second classification, extraction, and code generation.
- **Failover Cascade:** Automatically cascades to **Google Gemini Flash (`gemini-3.5-flash-lite`)** upon rate limits (`HTTP 429`), network timeouts, or provider connection drops, then to **Groq Backup (`openai/gpt-oss-120b`)**, and finally to **Ollama Local (`OLLAMA_MODEL`, default `llama3:latest` at `OLLAMA_BASE_URL`)** when cloud providers are unavailable or offline.
- **Health Check & Timeouts:** `ModelRouter.checkHealth()` probes `${OLLAMA_BASE_URL}/api/tags` (2s timeout) and reports `"connected"`, `"error"` (model missing), or `"offline"`. Ollama inference uses `${OLLAMA_BASE_URL}/api/chat` with `OLLAMA_TIMEOUT_MS` (default `120000` ms).
- **Offline Scope:** Local Ollama enables offline AI inference via `ModelRouter` and the local dashboard (`POST /api/chat`). Telegram messaging (`api.telegram.org`) still requires an active internet connection.
- **Circuit Breakers:** Features independent 5-minute cooldown timers per provider with exponential backoff and jitter. `isInFallbackMode()` only triggers once all providers (including `ollama-local`) are in cooldown.

### 2. 4-Layer Chat-Scoped Memory Isolation + Graph-Augmented Retrieval
Durable, isolated persistent storage powered by **Turso Cloud SQLite** (native HTTP Pipeline REST protocol) with local SQLite fallback:
1. **Layer 1 (Short-Term Dialogue):** Turn-by-turn conversation history partitioned strictly by Telegram `chat_id` (`interactions` table).
2. **Layer 2 (Semantic Vector Retrieval):** Paginated semantic vector store (`semantic_vectors` table, with `semantic_core.json` local fallback). Enforces `chat_id` filtering (`docChat === targetChatId`); reference documents marked `isDoc=true` are the only intended cross-chat exception.
3. **Layer 3 (Structured Knowledge Facts):** Key-value facts scoped per chat session (`[chat_id][category] key: value`) in the `knowledge` table (`UNIQUE(chat_id, key)`). Updating a fact immediately filters stale vectors from memory, deletes them from Turso, and purges the embedding cache.
4. **Layer 4 (Summaries):** Periodic conversation summaries in the `summaries` table partitioned by `chat_id`.
5. **Graph-Augmented Retrieval (Relational Entity Triples):**
   - **Methodology & Grounding:** Implements bounded 2-hop breadth-first search (BFS) over entity-relation-entity triples with strict chat-level partitioning (`chat_id`). It deliberately does not claim or use Microsoft GraphRAG hierarchical summarization or Leiden community clustering.
   - **Schema:** Managed in [`src/memory/KnowledgeGraphManager.ts`](file:///c:/Users/Roqaiah%20Anjum%20E/OneDrive/Attachments/Desktop/my%20project/open%20claw%20project/src/memory/KnowledgeGraphManager.ts):
     - `graph_entities`: `id TEXT PRIMARY KEY, chat_id TEXT, name TEXT, type TEXT, description TEXT, created_at DATETIME`
     - `graph_triples`: `id TEXT PRIMARY KEY, chat_id TEXT, subject_id TEXT, subject_name TEXT, predicate TEXT, object_id TEXT, object_name TEXT, confidence REAL, created_at DATETIME`
   - **Storage:** `addTriple(subject, predicate, object, { chatId })` normalizes slugs and upserts entities and directed triples with chat scoping and conflict resolution.
   - **Retrieval:** `traverseSubGraph(seedNames, maxDepth = 2, chatId)` performs a bounded 2-hop BFS over incoming and outgoing edges filtered strictly by `chat_id`. Zero cross-chat relational leakage is enforced.
   - **Context Formatting:** Formatted via `formatGraphContextForLLM()` as `[GRAPH-AUGMENTED RELATIONS (Bounded 2-Hop Traversal)]` and injected into `MemoryManager.getContext()` with a 6-second timeout safety guard.

### 3. Agent Communication Protocol (ACP) Worker Swarm
The **Agent Communication Protocol (ACP)** defines the contract and lifecycle for structured task delegation between the planner and specialized worker sub-agents.

#### Protocol Interfaces
Defined in [`src/agents/types.ts`](file:///c:/Users/Roqaiah%20Anjum%20E/OneDrive/Attachments/Desktop/my%20project/open%20claw%20project/src/agents/types.ts):
- **`ACPTask`**:
  - `taskId`: Unique string identifier for the sub-task.
  - `parentId`: Root correlation ID linking sub-tasks to the parent user request.
  - `targetAgent`: Target worker (`'conversation' | 'research' | 'coding' | 'memory' | 'browser' | 'planner'`).
  - `taskDescription`: Actionable instructions for the worker agent.
  - `contextPayload`: Optional dictionary containing user prompt, file names, prior turn history, or prerequisite findings.
  - `maxDepth`: Maximum recursion depth for task delegation.
  - `dependsOn`: Array of prerequisite `taskId` strings that must complete before this task can execute.
- **`ACPResult`**:
  - `taskId`: Matches the originating task ID.
  - `targetAgent`: Worker agent that executed the task.
  - `status`: `'SUCCESS' | 'FAILED' | 'DELEGATED'`.
  - `resultData`: Main synthesized response or markdown output.
  - `toolName`: Name of the primary tool invoked (e.g. `write_sandbox_file`, `tavily_search`).
  - `toolOutput`: Structured tool metadata and status flags.
  - `verified`: Boolean indicating whether local/AST/execution verification passed.
  - `verificationReason`: Detailed summary of verification outcome.
  - `error`: Error message string if execution failed.
  - `executionTimeMs`: Wall-clock execution time in milliseconds.

#### Example ACP Task & Result
*Example Request (`ACPTask`):*
```json
{
  "taskId": "task_code_1794576339023",
  "parentId": "root_1794576339000",
  "targetAgent": "coding",
  "taskDescription": "Write a python function to compute factorial and verify syntax",
  "contextPayload": {
    "originalPrompt": "Write a python function for factorial",
    "fileName": "factorial.py"
  },
  "maxDepth": 1,
  "dependsOn": []
}
```

*Example Response (`ACPResult`):*
```json
{
  "taskId": "task_code_1794576339023",
  "targetAgent": "coding",
  "status": "SUCCESS",
  "resultData": "### 1. Generated Code (Python)\n```python\ndef factorial(n: int) -> int:\n    return 1 if n <= 1 else n * factorial(n - 1)\n```\n*Python Syntax Verified ✅*\n\n### 2. Saved File Status\n📁 **Sandbox File**: `src/sandbox/factorial.py` (215 bytes on disk) ✅\n\n### 3. Execution Status\n⚙️ **Execution Status**: BLOCKED BY SECURITY POLICY\n```\nSecurity Notice: Untrusted code execution is disabled in public production v1.0.0.\n```",
  "toolName": "run_sandbox_code",
  "toolOutput": { "executed": false, "blockedByPolicy": true },
  "verified": false,
  "verificationReason": "Python code verified and saved to sandbox; execution blocked by security policy",
  "executionTimeMs": 2428
}
```

#### Dependency Resolution & Topological Ordering
In [`src/agents/SubAgentManager.ts`](file:///c:/Users/Roqaiah%20Anjum%20E/OneDrive/Attachments/Desktop/my%20project/open%20claw%20project/src/agents/SubAgentManager.ts#L86-L125), `delegateTasksWithDependencies(tasks)` handles complex workflows using iterative topological sorting:
1. Maintains a map of `completedResults` and a list of `pendingTasks`.
2. Identifies "ready" tasks whose prerequisite task IDs in `dependsOn` have all completed successfully.
3. Injects findings from completed prerequisite tasks into the ready tasks' `contextPayload.prerequisiteFindings`.
4. Dispatches ready tasks in parallel via `Promise.all()`.
5. Iterates until all tasks complete. If an unresolvable cycle is detected, it runs remaining tasks with diagnostic warnings.

### 4. Sandbox Security & RESTRICTED GO Release Policy
To prevent host resource compromise and remote code execution vulnerabilities in public multi-user environments:
- **Default Policy (`ENABLE_SANDBOX_EXECUTION=false`):** Untrusted child-process execution is disabled by default in production.
- **Fully Available Capabilities:** High-fidelity code generation, static AST syntax validation (`ts.createSourceFile`), safe disk file persistence (`src/sandbox/`), and verified file reporting remain 100% operational.
- **Honest Execution Reporting:** Transparently outputs:
  ```markdown
  ⚙️ **Execution Status**: BLOCKED BY SECURITY POLICY
  ```
  ```text
  Security Notice: Untrusted code execution is disabled in public production v1.0.0. Code generation, static syntax analysis, and safe file creation remain fully available.
  ```
- **Strict Verification Guarantee:** Never falsely claims code was executed unless child-process execution genuinely succeeded (`verified: false`).

---

## 🏗️ System Architecture Flow

```
   [User Request] (Telegram / Web API)
          │
          ▼
   [Telegram Webhook & Route Handler]
          │
          ├──────────► Simple Educational / Conversational ──► [Direct Synthesis]
          │
          ▼
   [MemoryManager.getContext(chatId)]
   ├── Layer 1: Chat-Scoped Dialogue Turns (interactions table)
   ├── Layer 2: Vector Search (text-embedding-004 + Tenant Pre-filter)
   ├── Layer 3: Chat-Scoped Structured Facts ([chat_id][cat] key: val)
   ├── Layer 4: Chat-Scoped Summaries
   └── Graph-Augmented Retrieval: Chat-Isolated Bounded 2-Hop Traversal
          │
          ▼
   [Intent Classifier & Planner]
          │
          ▼
   [SubAgentManager Worker Dispatch (ACP Protocol)]
   ├── ConversationSubAgent
   ├── ResearchSubAgent (Tavily Grounding)
   ├── CodingSubAgent (AST Verification + Policy Gate)
   ├── MemorySubAgent
   ├── BrowserSubAgent (HTTP + Cheerio Parsing)
   └── PlannerSubAgent (Topological DAG Execution)
          │
          ▼
   [ModelRouter (Groq Fast: openai/gpt-oss-20b ──► Gemini Flash: gemini-3.5-flash-lite Fallback)]
          │
          ▼
   [Verification Layer & Tool Honesty Guard]
          │
          ▼
   [Turso Cloud Persistence & Telegram Delivery]
```

---

## 🛠️ Technology Stack

| Component | Technologies Used |
| :--- | :--- |
| **Language & Runtime** | Node.js (v22.12+), TypeScript (v5.6) |
| **Web Server & Routing** | Express.js, Telegraf 4.x (Telegram Bot API) |
| **AI Providers** | Groq SDK (primary: `openai/gpt-oss-20b`, backup: `openai/gpt-oss-120b`), Google Gemini (failover: `gemini-3.5-flash-lite`), Ollama REST API (local fallback: `llama3:latest`) |
| **Database & Persistence** | Turso Cloud SQLite (`@libsql/client` / HTTP Pipeline), SQLite3 local fallback |
| **Search & Grounding** | Tavily Search API, Cheerio web scraping |
| **Dashboard & UI** | React 19, Vite, TailwindCSS, Server-Sent Events (SSE) |
| **Testing & CI** | Jest, TypeScript AST parser (`ts.createSourceFile`), Security & Chat Isolation Regression Suite |
| **Deployment** | Render Web Service (`https://openclaw-echo.onrender.com`), Docker, PM2 |

---

## 📂 Directory Structure

```text
OpenClaw Echo
├── .env.example              # Environment variables template
├── .gitignore                # Strict ignore patterns (secrets & DBs protected)
├── render.yaml               # Render Cloud deployment blueprint
├── package.json              # Project scripts and dependencies
├── tsconfig.json             # TypeScript compiler configuration
├── test_security_isolation_regression.ts # 10-point security regression suite
├── docs/                     # Technical verification, evaluations, and claim mapping
│   ├── v1.0.0-verification.md # Exhaustive claim verification report
│   ├── evaluation.md         # Reproducible empirical evaluation benchmarks
│   ├── evaluation_results.json # Raw benchmark metric output dataset
│   └── paper-claim-mapping.md# Line-by-line academic paper claim alignment
├── src/
│   ├── index.ts              # Server bootstrap and startup validation
│   ├── agents/               # Sub-agent ACP orchestrator and workers
│   │   ├── SubAgentManager.ts
│   │   ├── types.ts          # ACPTask and ACPResult interfaces
│   │   └── workers/          # Conversation, Coding, Research, Memory, Planner workers
│   ├── core/                 # Router, planner, verifiers, recovery, auth, storage
│   │   ├── router.ts         # Multi-provider waterfall router
│   │   ├── auth.ts           # HMAC token authentication & access control
│   │   ├── storage.ts        # Storage directories and database paths
│   │   └── startupValidator.ts # Pre-flight diagnostic reporter
│   ├── integrations/         # Telegram bot and Express HTTP endpoints
│   │   └── telegram.ts       # Bot update handling, chunking, and health probes
│   ├── memory/               # 4-Layer memory engine and Turso database adapter
│   │   ├── manager.ts        # MemoryManager orchestration
│   │   ├── dbAdapter.ts      # Turso Cloud HTTP Pipeline database adapter
│   │   └── KnowledgeGraphManager.ts # Graph-augmented retrieval 2-hop BFS & triples
│   ├── sandbox/              # Isolated directory for code generation and verification
│   └── skills/               # Tool registry (registry.ts) and 25 tools (tools.ts)
```

---

## 🚀 Getting Started

### 1. Prerequisites
- **Node.js** >= 22.12.0
- **Telegram Bot Token** (via [@BotFather](https://t.me/botfather))
- **Google AI Studio API Key** (Gemini & Embeddings)
- **Groq API Key** (openai/gpt-oss-20b default)
- **Turso Database URL & Auth Token** (Optional for cloud memory; defaults to local SQLite)

### 2. Installation
```bash
git clone https://github.com/roqaiahanjum/OpenClaw-echo.git
cd OpenClaw-echo
npm install
```

### 3. Environment Configuration
Copy the sample environment file:
```bash
cp .env.example .env
```
Configure your keys in `.env` (this file is excluded from Git tracking):
```env
# Required AI Model Keys
GOOGLE_API_KEY=your_gemini_api_key_here
GROQ_API_KEY=your_groq_api_key_here

# Local Ollama Fallback (Used when cloud providers fail or are offline)
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3:latest
# OLLAMA_TIMEOUT_MS=120000

# Telegram Configuration
TELEGRAM_TOKEN=your_telegram_bot_token_here
TELEGRAM_MODE=polling # or webhook

# Persistent Memory (Turso Cloud)
DATABASE_DRIVER=turso
TURSO_DATABASE_URL=https://your-database-name.turso.io
TURSO_AUTH_TOKEN=your_turso_auth_token_here

# Sandbox Security Policy
ENABLE_SANDBOX_EXECUTION=false # set to true only in isolated containerized environments

# Research & Scraping (Optional)
TAVILY_API_KEY=your_tavily_api_key_here
```

### 4. Build and Run
```bash
# Build Dashboard and Server
npm run build

# Run in Development Mode
npm run dev

# Run Production Server
npm start
```

---

## 🧪 Testing & Verification

OpenClaw Echo maintains a strict zero-regression release gate:

```bash
# 1. Typecheck
npx tsc --noEmit

# 2. Run Jest Core Test Suites
npm test

# 3. Run Security & Chat Isolation Regression Suite
npx ts-node test_security_isolation_regression.ts
```

### Verified Test Suite Results:
- **TypeScript Check (`npx tsc --noEmit`):** Passed (exit code `0`).
- **Jest Unit & Integration (`npm test -- --runInBand`):** **5/5 suites and 29/29 tests passed** (`routerOllama.test.ts`, `telegram.test.ts`, `auth.test.ts`, `dbAdapterTransaction.test.ts`, `memoryHealthAndVectors.test.ts`, including Ollama `/api/tags` health checks, cloud-failure fallback, and simulated Turso page-2 timeout fallback).
- **System-Wide Evaluation (`eval_run.log` & `eval_results.json`):** **58 of 60 evaluated tests passed (96.67%)**, **2 failed** (`C1-T8` topic switch contamination, `C3-T6` hallucinated fictitious Nobel laureate), and **4 skipped** by the sandbox safety policy (64 total scenarios).
- **Security & Chat Isolation Regression Suite (`test_security_isolation_regression.ts`):** 10/10 checks covering chat-scoped isolation, stale vector invalidation, tool normalization, coding policy reporting, and graph isolation.

---

## 📡 Production Endpoints

| Endpoint | Method | Purpose | Response |
| :--- | :--- | :--- | :--- |
| `/readyz` | `GET` | Health readiness check (Database, Router, Auth) | `HTTP 200 {"status":"ready",...}` |
| `/healthz` | `GET` | Liveness probe | `HTTP 200 {"status":"alive"}` |
| `/api/status` | `GET` | Diagnostic status report (Skills, Memory, Fallback mode) | `HTTP 200 JSON` |
| `/api/chat` | `POST` | Web interface message processing | `HTTP 200 {"response": "..."}` |
| `/api/webhook` | `POST` | Telegram bot webhook intake | `HTTP 200 "OK"` |

---

## 🔒 Security & Privacy

- **Zero Secrets in Repository:** Strict `.gitignore` rules prevent staging or committing `.env`, `*.env`, database binaries, or private logs.
- **Chat-Scoped Isolation:** Enforced at query and storage boundaries across dialogue turns, vectors, facts, and summaries.
- **Sandboxed Execution:** Untrusted code execution is disabled by default in public instances. Code generation and syntax analysis remain safe and deterministic.

---

## 📋 Evaluation & Verification Notice

Every listed capability is supported by source-code inspection and an associated test, live endpoint check, or configuration validation. Deployment stability, long-term uptime, security hardening, and reproducible performance evaluation require continued monitoring and external verification.

---

<div align="center">
  <b>OpenClaw Echo v1.0.0</b> • <i>Autonomous • Resilient • Secure</i>
</div>
