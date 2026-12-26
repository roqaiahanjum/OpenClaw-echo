import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { GoalManager } from "../goals";

describe("GoalManager storage initialization with missing parent directory", () => {
    let tmpRoot: string;

    beforeEach(async () => {
        tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-goals-test-"));
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    it("creates missing nested parent directory during initStorage without ENOENT or console error", async () => {
        const errSpy = jest.spyOn(console, "error");
        const missingDirPath = path.join(tmpRoot, "nested", "sandbox", "goals.json");

        const manager = new GoalManager(missingDirPath);
        await manager.initStorage();

        const raw = await fs.readFile(missingDirPath, "utf-8");
        expect(JSON.parse(raw)).toEqual([]);
        expect(errSpy).not.toHaveBeenCalled();
    });

    it("creates missing parent directory when reading and writing goals directly", async () => {
        const errSpy = jest.spyOn(console, "error");
        const missingDirPath = path.join(tmpRoot, "fresh", "sandbox", "goals.json");

        const manager = new GoalManager(missingDirPath);
        const empty = await manager.getAllGoals();
        expect(empty).toEqual([]);

        const created = await manager.createGoal("CI Fix", "Ensure sandbox dir exists", ["Add mkdir"]);
        expect(created.title).toBe("CI Fix");

        const stored = await manager.getAllGoals();
        expect(stored).toHaveLength(1);
        expect(stored[0].title).toBe("CI Fix");
        expect(errSpy).not.toHaveBeenCalled();
    });

    it("does not trigger unawaited filesystem writes or console errors on module construction", async () => {
        const errSpy = jest.spyOn(console, "error");
        const nonexistentPath = path.join(tmpRoot, "never-created", "goals.json");

        // Constructing alone must not start background writes that fail after tests finish
        new GoalManager(nonexistentPath);
        await new Promise(resolve => setTimeout(resolve, 50));

        await expect(fs.access(nonexistentPath)).rejects.toThrow();
        expect(errSpy).not.toHaveBeenCalled();
    });
});
