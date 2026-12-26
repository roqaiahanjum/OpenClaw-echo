// @ts-nocheck
import sqlite3 from "sqlite3";
import * as dotenv from "dotenv";
import { SQLITE_DB_PATH } from "../core/storage";
import { DatabaseConnectionFactory, IDatabaseConnection } from "./dbAdapter";

dotenv.config();

export interface GraphEntity {
    id: string;
    chat_id: string;
    name: string;
    type: string;
    description?: string;
    created_at: string;
}

export interface GraphTriple {
    id: string;
    chat_id: string;
    subject_id: string;
    subject_name: string;
    predicate: string;
    object_id: string;
    object_name: string;
    confidence: number;
    created_at: string;
}

export interface SubGraphTraversal {
    seedEntities: string[];
    visitedEntities: GraphEntity[];
    triples: GraphTriple[];
}

/**
 * KnowledgeGraphManager
 *
 * Implements chat-isolated, graph-augmented retrieval over entity-relation-entity
 * triples stored in Turso Cloud SQLite / local SQLite with bounded 2-hop BFS traversal.
 *
 * NOTE ON METHODOLOGY:
 * This implementation provides deterministic, bounded 2-hop graph-augmented retrieval.
 * It deliberately does NOT use Microsoft GraphRAG hierarchical summarization or
 * Leiden community detection algorithms.
 */
export class KnowledgeGraphManager {
    private static instance: KnowledgeGraphManager;
    private isInitialized: boolean = false;

    private get db(): IDatabaseConnection {
        return DatabaseConnectionFactory.getConnection();
    }

    private constructor() {}

    public static getInstance(): KnowledgeGraphManager {
        if (!KnowledgeGraphManager.instance) {
            KnowledgeGraphManager.instance = new KnowledgeGraphManager();
        }
        return KnowledgeGraphManager.instance;
    }

    public static resetInstance(): void {
        (KnowledgeGraphManager as any).instance = undefined;
    }

    public async initialize(): Promise<void> {
        if (this.isInitialized) return;
        await this.initializeTables();
        this.isInitialized = true;
    }

    private normalizeSlug(text: string): string {
        return text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "entity";
    }

    private async initializeTables(): Promise<void> {
        try {
            await this.db.run(`
                CREATE TABLE IF NOT EXISTS graph_entities (
                    id TEXT PRIMARY KEY,
                    chat_id TEXT NOT NULL DEFAULT 'default',
                    name TEXT NOT NULL,
                    type TEXT DEFAULT 'CONCEPT',
                    description TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            await this.db.run(`
                CREATE TABLE IF NOT EXISTS graph_triples (
                    id TEXT PRIMARY KEY,
                    chat_id TEXT NOT NULL DEFAULT 'default',
                    subject_id TEXT NOT NULL,
                    subject_name TEXT NOT NULL,
                    predicate TEXT NOT NULL,
                    object_id TEXT NOT NULL,
                    object_name TEXT NOT NULL,
                    confidence REAL DEFAULT 1.0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            // Migration: Add chat_id column if it doesn't exist on older schema
            await this.db.run(`ALTER TABLE graph_entities ADD COLUMN chat_id TEXT NOT NULL DEFAULT 'default'`).catch(() => {});
            await this.db.run(`ALTER TABLE graph_triples ADD COLUMN chat_id TEXT NOT NULL DEFAULT 'default'`).catch(() => {});

            await this.db.run(`CREATE INDEX IF NOT EXISTS idx_triple_chat_sub ON graph_triples(chat_id, subject_id)`).catch(() => {});
            await this.db.run(`CREATE INDEX IF NOT EXISTS idx_triple_chat_obj ON graph_triples(chat_id, object_id)`).catch(() => {});
            await this.db.run(`CREATE INDEX IF NOT EXISTS idx_triple_chat_pred ON graph_triples(chat_id, predicate)`).catch(() => {});
            await this.db.run(`CREATE INDEX IF NOT EXISTS idx_entity_chat ON graph_entities(chat_id)`).catch(() => {});
        } catch (err: any) {
            console.warn("[KnowledgeGraphManager] Table initialization notice:", err?.message);
        }
    }

    public async upsertEntity(name: string, type: string = "CONCEPT", description: string = "", chatId: string = "default"): Promise<GraphEntity> {
        await this.initialize().catch(() => {});
        const targetChatId = String(chatId || "default").trim();
        const baseSlug = this.normalizeSlug(name);
        const id = `${targetChatId}#${baseSlug}`;

        return new Promise((resolve, reject) => {
            this.db.run(
                `INSERT INTO graph_entities (id, chat_id, name, type, description, created_at)
                 VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                 ON CONFLICT(id) DO UPDATE SET
                   type = excluded.type,
                   chat_id = excluded.chat_id,
                   description = CASE WHEN excluded.description != '' THEN excluded.description ELSE graph_entities.description END`,
                [id, targetChatId, name.trim(), type.toUpperCase(), description],
                (err) => {
                    if (err) {
                        console.error("[Graph] Upsert Entity Error:", err.message);
                        reject(err);
                    } else {
                        resolve({
                            id,
                            chat_id: targetChatId,
                            name: name.trim(),
                            type: type.toUpperCase(),
                            description,
                            created_at: new Date().toISOString()
                        });
                    }
                }
            );
        });
    }

    public async addTriple(
        subjectName: string,
        predicate: string,
        objectName: string,
        options?: { subjectType?: string; objectType?: string; confidence?: number; chatId?: string }
    ): Promise<boolean> {
        await this.initialize().catch(() => {});
        const targetChatId = String(options?.chatId || "default").trim();

        const subEntity = await this.upsertEntity(subjectName, options?.subjectType || "CONCEPT", "", targetChatId);
        const objEntity = await this.upsertEntity(objectName, options?.objectType || "CONCEPT", "", targetChatId);
        const normPred = predicate.trim().toUpperCase().replace(/\s+/g, "_");
        const tripleId = `rel_${targetChatId}_${this.normalizeSlug(subjectName)}_${normPred}_${this.normalizeSlug(objectName)}`;
        const confidence = options?.confidence || 1.0;

        return new Promise((resolve) => {
            this.db.run(
                `INSERT INTO graph_triples (id, chat_id, subject_id, subject_name, predicate, object_id, object_name, confidence, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                 ON CONFLICT(id) DO UPDATE SET
                   confidence = excluded.confidence,
                   chat_id = excluded.chat_id,
                   created_at = CURRENT_TIMESTAMP`,
                [tripleId, targetChatId, subEntity.id, subEntity.name, normPred, objEntity.id, objEntity.name, confidence],
                (err) => {
                    if (err) {
                        console.error("[Graph] Add Triple Error:", err.message);
                        resolve(false);
                    } else {
                        console.log(`[Graph] Triple Stored [Chat:${targetChatId}] -> (${subEntity.name}) -[${normPred}]-> (${objEntity.name})`);
                        resolve(true);
                    }
                }
            );
        });
    }

    /**
     * Bounded Two-Hop Traversal with Strict Chat Isolation
     *
     * Queries only triples and entities where chat_id matches targetChatId.
     * Prevents cross-chat relational leakage.
     */
    public async traverseSubGraph(seedNames: string[], maxDepth: number = 2, chatId: string = "default"): Promise<SubGraphTraversal> {
        await this.initialize().catch(() => {});
        const targetChatId = String(chatId || "default").trim();

        const seedSlugs = seedNames.map(n => `${targetChatId}#${this.normalizeSlug(n)}`);
        const visitedEntityIds = new Set<string>(seedSlugs);
        const visitedTripleIds = new Set<string>();
        const resultTriples: GraphTriple[] = [];
        const resultEntities: GraphEntity[] = [];

        let currentQueue = [...seedSlugs];

        for (let depth = 0; depth < maxDepth; depth++) {
            if (currentQueue.length === 0) break;
            const nextQueue: string[] = [];

            for (const entityId of currentQueue) {
                const triples: GraphTriple[] = await new Promise((resolve) => {
                    this.db.all<GraphTriple>(
                        `SELECT * FROM graph_triples WHERE chat_id = ? AND (subject_id = ? OR object_id = ?)`,
                        [targetChatId, entityId, entityId],
                        (err, rows) => resolve(rows || [])
                    );
                });

                for (const t of triples) {
                    if (!visitedTripleIds.has(t.id)) {
                        visitedTripleIds.add(t.id);
                        resultTriples.push(t);

                        const neighborId = t.subject_id === entityId ? t.object_id : t.subject_id;
                        if (!visitedEntityIds.has(neighborId)) {
                            visitedEntityIds.add(neighborId);
                            nextQueue.push(neighborId);
                        }
                    }
                }
            }

            currentQueue = nextQueue;
        }

        if (visitedEntityIds.size > 0) {
            const placeholders = Array.from(visitedEntityIds).map(() => "?").join(",");
            const entities: GraphEntity[] = await new Promise((resolve) => {
                this.db.all<GraphEntity>(
                    `SELECT * FROM graph_entities WHERE chat_id = ? AND id IN (${placeholders})`,
                    [targetChatId, ...Array.from(visitedEntityIds)],
                    (err, rows) => resolve(rows || [])
                );
            });
            resultEntities.push(...entities);
        }

        return {
            seedEntities: seedNames,
            visitedEntities: resultEntities,
            triples: resultTriples
        };
    }

    public formatGraphContextForLLM(traversal: SubGraphTraversal): string {
        if (!traversal || traversal.triples.length === 0) return "";

        const tripleStrings = traversal.triples.map(
            t => `(${t.subject_name}) --[${t.predicate}]--> (${t.object_name})`
        );

        return `[GRAPH-AUGMENTED RELATIONS (Bounded 2-Hop Traversal)]\n` + tripleStrings.join("\n");
    }

    public async getGraphStats(chatId?: string): Promise<{ entities: number; triples: number }> {
        await this.initialize().catch(() => {});
        if (chatId) {
            const targetChatId = String(chatId).trim();
            const entities: number = await new Promise(res => this.db.get<{ c: number }>(`SELECT COUNT(*) as c FROM graph_entities WHERE chat_id = ?`, [targetChatId], (e, r) => res(r ? r.c : 0)));
            const triples: number = await new Promise(res => this.db.get<{ c: number }>(`SELECT COUNT(*) as c FROM graph_triples WHERE chat_id = ?`, [targetChatId], (e, r) => res(r ? r.c : 0)));
            return { entities, triples };
        }
        const entities: number = await new Promise(res => this.db.get<{ c: number }>(`SELECT COUNT(*) as c FROM graph_entities`, [], (e, r) => res(r ? r.c : 0)));
        const triples: number = await new Promise(res => this.db.get<{ c: number }>(`SELECT COUNT(*) as c FROM graph_triples`, [], (e, r) => res(r ? r.c : 0)));
        return { entities, triples };
    }
}

export const knowledgeGraph = KnowledgeGraphManager.getInstance();
