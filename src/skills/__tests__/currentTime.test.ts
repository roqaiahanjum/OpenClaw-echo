import { formatSystemTime, currentTimeTool, conversationContextTool } from "../tools";
import { classifyUserIntent } from "../../core/intentClassifier";
import { ToolSelector } from "../../core/toolSelector";
import { MemoryManager } from "../../memory/manager";

describe("get_current_time UTC-to-IST Conversion, Date Boundaries & Timezone Formatting", () => {
    const origDefaultTz = process.env.DEFAULT_TIMEZONE;

    afterEach(() => {
        if (origDefaultTz === undefined) {
            delete process.env.DEFAULT_TIMEZONE;
        } else {
            process.env.DEFAULT_TIMEZONE = origDefaultTz;
        }
    });

    it("converts 06:30 UTC on Dec 26, 2026 to 12:00 PM IST (never reports UTC as local time)", () => {
        const result = formatSystemTime(new Date("2026-12-26T06:30:00.000Z"), "Asia/Kolkata");
        expect(result).toContain("Current Date: Saturday, 26 December 2026");
        expect(result).toContain("Current Time: 12:00:00 PM");
        expect(result).toContain("Timezone: Asia/Kolkata (IST)");
        expect(result).toContain("UTC Offset: UTC+05:30");
        expect(result).toContain("ISO Timestamp: 2026-12-26T06:30:00.000Z");
    });

    it("handles UTC-to-IST midnight date boundary rollover (Dec 25 18:30 UTC -> Dec 26 12:00 AM IST)", () => {
        const result = formatSystemTime(new Date("2026-12-25T18:30:00.000Z"), "Asia/Kolkata");
        expect(result).toContain("Current Date: Saturday, 26 December 2026");
        expect(result).toContain("Current Time: 12:00:00 AM");
        expect(result).toContain("Timezone: Asia/Kolkata (IST)");
        expect(result).toContain("UTC Offset: UTC+05:30");
    });

    it("handles UTC-to-IST year boundary rollover (Dec 31 2026 20:00 UTC -> Jan 1 2027 01:30 AM IST)", () => {
        const result = formatSystemTime(new Date("2026-12-31T20:00:00.000Z"), "Asia/Kolkata");
        expect(result).toContain("Current Date: Friday, 1 January 2027");
        expect(result).toContain("Current Time: 01:30:00 AM");
        expect(result).toContain("Timezone: Asia/Kolkata (IST)");
        expect(result).toContain("UTC Offset: UTC+05:30");
    });

    it("preserves support for other valid IANA timezones including UTC and DST zones", () => {
        const utc = formatSystemTime(new Date("2026-12-26T06:30:00.000Z"), "UTC");
        expect(utc).toContain("Current Date: Saturday, 26 December 2026");
        expect(utc).toContain("Current Time: 06:30:00 AM");
        expect(utc).toContain("Timezone: UTC");
        expect(utc).toContain("UTC Offset: UTC+00:00");

        const tokyo = formatSystemTime(new Date("2026-12-26T06:30:00.000Z"), "Asia/Tokyo");
        expect(tokyo).toContain("Current Time: 03:30:00 PM");
        expect(tokyo).toContain("Timezone: Asia/Tokyo");
        expect(tokyo).toContain("UTC Offset: UTC+09:00");

        const nyWinter = formatSystemTime(new Date("2026-12-26T06:30:00.000Z"), "America/New_York");
        expect(nyWinter).toContain("Current Time: 01:30:00 AM");
        expect(nyWinter).toContain("UTC Offset: UTC-05:00");

        const nySummer = formatSystemTime(new Date("2026-07-15T12:00:00.000Z"), "America/New_York");
        expect(nySummer).toContain("Current Time: 08:00:00 AM");
        expect(nySummer).toContain("UTC Offset: UTC-04:00");
    });

    it("uses the dynamic system clock and rejects invalid timezone names safely", async () => {
        const before = Date.now();
        const out = String(await currentTimeTool.invoke({}));
        const after = Date.now();

        expect(out).toContain("Timezone: Asia/Kolkata (IST)");
        expect(out).toContain("UTC Offset: UTC+05:30");

        const isoMatch = out.match(/ISO Timestamp:\s*(\S+)/);
        expect(isoMatch).toBeTruthy();
        const reportedMs = new Date(isoMatch![1]).getTime();
        expect(reportedMs).toBeGreaterThanOrEqual(before - 1000);
        expect(reportedMs).toBeLessThanOrEqual(after + 1000);

        const explicitUtc = String(await currentTimeTool.invoke({ timeZone: "UTC" }));
        expect(explicitUtc).toContain("Timezone: UTC");
        expect(explicitUtc).toContain("UTC Offset: UTC+00:00");

        const badTz = String(await currentTimeTool.invoke({ timeZone: "Mars/Olympus_Mons" }));
        expect(badTz).toMatch(/Invalid timezone/i);
    });

    it("routes natural time phrases to get_current_time and preserves explicit timezone meta", () => {
        const istPhrases = [
            "What's the time?",
            "Tell me the time",
            "time now",
            "What's today's date?",
            "Tell me the current date, time and timezone."
        ];
        for (const p of istPhrases) {
            const intent = classifyUserIntent(p);
            expect(intent.intent).toBe("GENERAL_TOOL");
            expect(intent.meta?.localTool).toBe("get_current_time");
            const names = ToolSelector.selectTools(p).tools.map((t: any) => t.name);
            expect(names).toContain("get_current_time");
        }

        const utcIntent = classifyUserIntent("What time is it in UTC?");
        expect(utcIntent.meta?.localTool).toBe("get_current_time");
        expect(utcIntent.meta?.timeZone).toBe("UTC");

        const ianaIntent = classifyUserIntent("What time is it in America/New_York?");
        expect(ianaIntent.meta?.localTool).toBe("get_current_time");
        expect(ianaIntent.meta?.timeZone).toBe("America/New_York");

        const pmIntent = classifyUserIntent("Who is the current Prime Minister of India?");
        expect(pmIntent.intent).toBe("RESEARCH_ONLY");
    });

    it("exposes IST localTime inside get_conversation_context alongside UTC timestamp", async () => {
        jest.spyOn(MemoryManager, "getInstance").mockReturnValue({
            getAllFacts: jest.fn().mockResolvedValue([]),
            getRecentTurns: jest.fn().mockResolvedValue([]),
            getRecentQuestions: jest.fn().mockResolvedValue([])
        } as any);
        try {
            const raw = String(await conversationContextTool.invoke({ query: "hello" }));
            const parsed = JSON.parse(raw);
            expect(parsed.status).toBe("SUCCESS");
            expect(parsed.localTime).toContain("Timezone: Asia/Kolkata (IST)");
            expect(parsed.localTime).toContain("UTC Offset: UTC+05:30");
            expect(parsed.timestamp).toMatch(/Z$/);
        } finally {
            jest.restoreAllMocks();
        }
    });

    it("falls back safely to Asia/Kolkata without crashing when DEFAULT_TIMEZONE is invalid", async () => {
        jest.spyOn(MemoryManager, "getInstance").mockReturnValue({
            getAllFacts: jest.fn().mockResolvedValue([]),
            getRecentTurns: jest.fn().mockResolvedValue([]),
            getRecentQuestions: jest.fn().mockResolvedValue([])
        } as any);
        try {
            process.env.DEFAULT_TIMEZONE = "Invalid/Zone_XYZ";
            const raw = String(await conversationContextTool.invoke({ query: "hello" }));
            const parsed = JSON.parse(raw);
            expect(parsed.status).toBe("SUCCESS");
            expect(parsed.timezone).toBe("Asia/Kolkata (IST)");
            expect(parsed.localTime).toContain("Timezone: Asia/Kolkata (IST)");
            expect(parsed.localTime).toContain("UTC Offset: UTC+05:30");
            expect(parsed.timezoneWarning).toMatch(/Invalid DEFAULT_TIMEZONE/i);

            // Also verify a valid non-IST DEFAULT_TIMEZONE is respected
            process.env.DEFAULT_TIMEZONE = "America/New_York";
            const nyRaw = String(await conversationContextTool.invoke({ query: "hello" }));
            const nyParsed = JSON.parse(nyRaw);
            expect(nyParsed.status).toBe("SUCCESS");
            expect(nyParsed.timezone).toBe("America/New_York");
            expect(nyParsed.localTime).toContain("Timezone: America/New_York");
            expect(nyParsed.timezoneWarning).toBeUndefined();
        } finally {
            jest.restoreAllMocks();
        }
    });
});
