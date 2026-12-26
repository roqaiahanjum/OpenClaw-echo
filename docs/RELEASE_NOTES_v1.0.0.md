# OpenClaw Echo v1.0.0 — Verified Stable Release

**Release Tag:** `v1.0.0`  
**Release Date:** November 14, 2026  
**Status:** Verified Stable Release (Restricted Sandbox Execution by Default)  
**CI Workflow:** [![CI](https://github.com/roqaiahanjum/OpenClaw-echo/actions/workflows/ci.yml/badge.svg)](https://github.com/roqaiahanjum/OpenClaw-echo/actions)

---

## 🚀 Overview

OpenClaw Echo `v1.0.0` is an autonomous multi-agent AI assistant built with **TypeScript**, **Node.js**, **Express**, **SQLite/Turso-compatible persistent memory**, **Google Gemini**, and **Groq**. 

This release marks the transition from pre-release testing to a verified stable release, backed by an empirical 7-dimension benchmark suite, complete chat-scoped memory isolation across all layers (including graph-augmented retrieval), an honest security-gated coding sandbox, and 100% test pass rates across unit and regression suites.

---

## 🌟 Verified Features

### 1. Multi-Agent Task Planning & Orchestration (ACP Protocol)
- **Agent Communication Protocol (ACP):** Governs task delegation via `ACPTask` and `ACPResult` contracts.
- **Topological DAG Ordering:** `SubAgentManager` evaluates task dependencies and executes sub-tasks in topological order with cycle guards.
- **Specialized Sub-Agents:**
  - **Conversation Worker:** Direct natural language dialogue handling.
  - **Research Worker:** Multi-step web search synthesis and factual grounding.
  - **Coding Worker:** Safe TypeScript code synthesis, file creation, and static AST verification.
  - **Memory Worker:** Explicit fact persistence, entity linkage, and contextual extraction.
  - **Browser Worker:** Autonomous web navigation and DOM interaction.

### 2. Multi-Provider Waterfall Model Routing
- **Primary Fast Model:** Groq Fast (`openai/gpt-oss-20b`) for low-latency reasoning and extraction (measured mean latency: 536.3ms).
- **Waterfall Failover:** Google Gemini Flash (`gemini-3.5-flash-lite`) automatic cascade upon HTTP 429, timeouts, or connection drops (measured switchover latency: 520.8ms).
- **Circuit Breakers:** 5-minute exponential backoff cooldown per provider prevents retry storms.
- **Model Sanitization:** Outdated model references (e.g. Gemini 2.5 Flash, Groq Llama 3 8B) are stripped and mapped to active models.

### 3. 4-Layer Persistent Memory & Graph-Augmented Retrieval
- **Durable Turso Cloud Integration:** Native HTTP Pipeline REST protocol (`/v2/pipeline`) with idempotent write replays.
- **Layer 1 (Dialogue History):** Chat-scoped turn-by-turn history with 20-message window.
- **Layer 2 (Semantic Vectors):** 768-dimensional embeddings with pre-retrieval chat-id filters dropping untagged legacy vectors.
- **Layer 3 (Structured Facts):** Categorized entity-attribute facts with instant cache invalidation upon updates.
- **Layer 4 (Summaries):** Chat-scoped rolling dialogue summaries.
- **Graph-Augmented Retrieval:** Subject-predicate-object triples with bounded 2-hop BFS traversal strictly partitioned by `chat_id` (zero cross-chat leakage).

### 4. Security-Gated Coding Sandbox & Honest Reporting
- **Safe by Default:** `ENABLE_SANDBOX_EXECUTION=false` in production.
- **Honest Status Reporting:** Blocked execution requests transparently return `Execution Status: BLOCKED BY SECURITY POLICY` and `verified: false`.
- **Preserved Synthesis:** Code generation, static AST syntax analysis (`ts.createSourceFile`), and sandbox file writing remain fully functional.

### 5. Telegram Integration & Dual-Mode Telemetry
- **Dual-Mode Operation:** Supports both long polling (with 409 conflict backoff) and production Webhooks.
- **3.5s SLA Race:** Webhook endpoint delivers fast HTTP 200 acknowledgments to Telegram within 3.5 seconds to prevent webhook dropouts.
- **Safe Message Chunking:** `splitTelegramMessage` splits responses larger than 4,000 characters without breaking Markdown code fences.
- **Observability Probes:** Live HTTP endpoints `/healthz`, `/readyz`, `/api/status`, `/api/chat`, and `/api/webhook`.

---

## 📊 Empirical Verification & Benchmark Summary

All metrics are measured against live services and documented in [`docs/evaluation.md`](./docs/evaluation.md) and [`docs/evaluation_results.json`](./docs/evaluation_results.json):

| Dimension | Metric | SLA / Target | Measured Result | Status |
|---|---|---|---|---|
| **Task Completion Rate** | Multi-agent execution success | >= 90.0% | **100.0% (10/10)** | ✅ PASSED |
| **End-to-End Latency** | Mean LLM response latency | < 2,500ms | **536.3ms (P95: 591.4ms)** | ✅ PASSED |
| **Failover Success** | Groq-to-Gemini switchover | 100% | **100.0% (520.8ms)** | ✅ PASSED |
| **Memory Isolation & Retrieval** | Multi-layer fact accuracy | 100% | **100.0% (4/4 facts)** | ✅ PASSED |
| **Graph-Augmented Retrieval** | 2-Hop BFS graph recall | 100% | **100.0% (2/2 triples)** | ✅ PASSED |
| **Error Recovery** | Fault injection self-healing | >= 90.0% | **100.0% (3/3 faults)** | ✅ PASSED |
| **Telegram Latency** | Webhook intake duration | < 3,500ms | **172.5ms Mean** | ✅ PASSED |

- **Unit & Integration Suite:** 10/10 Jest tests passed (`npm test`).
- **Security & Chat Isolation Regression Suite:** 10/10 tests passed (`npx ts-node test_security_isolation_regression.ts`).

---

## ⚠️ Known Limitations

1. **Sandboxed Code Execution:** Untrusted runtime code execution is disabled by default (`ENABLE_SANDBOX_EXECUTION=false`). While code files are generated and syntactically validated, execution is gated.
2. **Graph-Augmented Retrieval Scope:** Implements deterministic subject-predicate-object triples with bounded 2-hop BFS traversal; does **NOT** implement Microsoft GraphRAG hierarchical community detection or Leiden clustering.
3. **Chat-Scoped vs. Enterprise Multi-Tenancy:** Isolation is partitioned per Telegram `chat_id` and web session ID. It does not include organization-, workspace-, or role-based access control (RBAC).
4. **Third-Party APM Monitoring:** Operates with native process uptime metrics and HTTP health probes (`/healthz`, `/readyz`); no third-party APM SDK (Datadog, New Relic) is bundled.

---

## 🛠️ Setup Instructions

### 1. Prerequisites
- **Node.js** >= 22.12.0
- **npm** >= 10.0.0
- **Telegram Bot Token** (from [@BotFather](https://t.me/botfather))
- **Google AI Studio API Key** (Gemini)
- **Groq API Key**
- **Turso Cloud Database** (Optional; falls back to local SQLite)

### 2. Installation
```bash
git clone https://github.com/roqaiahanjum/OpenClaw-echo.git
cd OpenClaw-echo
git checkout v1.0.0
npm install
```

### 3. Environment Configuration
Create a `.env` file from `.env.example`:
```bash
cp .env.example .env
```
Fill in the required variables:
```env
TELEGRAM_BOT_TOKEN="your_bot_token"
GEMINI_API_KEY="your_gemini_key"
GROQ_API_KEY="your_groq_key"
DATABASE_DRIVER="turso"
TURSO_DATABASE_URL="libsql://your-db.turso.io"
TURSO_AUTH_TOKEN="your_turso_token"
ENABLE_SANDBOX_EXECUTION="false"
NODE_ENV="production"
PORT=3000
```

---

## 🧪 Test Commands

```bash
# 1. Typecheck the codebase
npx tsc --noEmit

# 2. Run Jest Unit & Integration Tests
npm test

# 3. Run Security & Chat Isolation Regression Suite
npx ts-node test_security_isolation_regression.ts

# 4. Run Reproducible Empirical Benchmark Suite
npx ts-node scripts/run_reproducible_evaluation.ts
```

---

## 🚢 Deployment Instructions

### Render Deployment (Web Service)
1. Link your GitHub repository to Render.
2. Select **Web Service** using Node environment.
3. Configure build and start commands:
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm start`
4. Set Environment Variables in Render Dashboard (`TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `ENABLE_SANDBOX_EXECUTION=false`, `NODE_ENV=production`).
5. Configure Health Check Path: `/healthz`.

### Local / PM2 Deployment
```bash
npm run build
npm start
# Or using PM2:
npx pm2 start ecosystem.config.js
```

---

## 📚 Associated Documentation

- [Comprehensive Implementation Verification Report (`docs/v1.0.0-verification.md`)](./docs/v1.0.0-verification.md)
- [Reproducible Evaluation Report (`docs/evaluation.md`)](./docs/evaluation.md)
- [Raw Evaluation Benchmark Metrics (`docs/evaluation_results.json`)](./docs/evaluation_results.json)
- [Academic Claim-by-Claim Evidence Mapping (`docs/paper-claim-mapping.md`)](./docs/paper-claim-mapping.md)
