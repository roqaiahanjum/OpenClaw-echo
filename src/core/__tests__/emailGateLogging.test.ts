import * as nodemailer from "nodemailer";
import {
    stagePendingEmailDraft,
    confirmAndSendPendingEmailDraft,
    clearAllPendingEmailDraftsForTests,
    hashEmailScopeForLog
} from "../diplomat";

describe("EmailGate secret-free diagnostic logging", () => {
    const origEnv = { ...process.env };
    const origFetch = global.fetch;

    beforeEach(() => {
        clearAllPendingEmailDraftsForTests();
        process.env.SMTP_HOST = "smtp.gmail.com";
        process.env.SMTP_PORT = "587";
        process.env.SMTP_USER = "sender.private@example.com";
        process.env.SMTP_FROM = "sender.private@example.com";
        process.env.SMTP_PASS = "super-secret-smtp-pass";
        delete process.env.BREVO_API_KEY;
    });

    afterEach(() => {
        clearAllPendingEmailDraftsForTests();
        process.env = { ...origEnv };
        global.fetch = origFetch;
        jest.restoreAllMocks();
    });

    it("hashes chat scope deterministically without exposing raw or partial chatId", () => {
        const rawChatId = "9876543210123";
        const hash = hashEmailScopeForLog(rawChatId);
        expect(hash).toMatch(/^[a-f0-9]{8}$/);
        expect(hash).not.toContain("9876");
        expect(hash).not.toContain("0123");
        expect(hashEmailScopeForLog("")).toBe("none");
    });

    it("logs stage success and Brevo confirmation outcome without PII or secrets", async () => {
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const fakeKey = "xkeysib-never-log-this-key";
        process.env.BREVO_API_KEY = fakeKey;
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 201,
            json: async () => ({ messageId: "<msg-log-1@example.com>" })
        }) as any;

        const staged = stagePendingEmailDraft("9876543210123", {
            to: "alice.private@outlook.com",
            subject: "Confidential Subject",
            body: "Secret body content"
        });
        expect(staged.ok).toBe(true);

        const outcome = await confirmAndSendPendingEmailDraft("9876543210123");
        expect(outcome.status).toBe("SENT");

        const gateLogs = logSpy.mock.calls
            .map(c => c.join(" "))
            .filter(line => line.startsWith("[EmailGate:"))
            .join("\n");
        expect(gateLogs).toContain("[EmailGate:Stage] ok=true");
        expect(gateLogs).toContain("[EmailGate:Confirm]");
        expect(gateLogs).toContain("status=SENT");
        expect(gateLogs).toContain("transport=brevo_https");

        // Strict secret & PII check on all new [EmailGate:*] logs
        for (const forbidden of [
            fakeKey,
            "super-secret-smtp-pass",
            "alice.private@outlook.com",
            "sender.private@example.com",
            "Confidential Subject",
            "Secret body content",
            "9876543210123",
            "0123"
        ]) {
            expect(gateLogs).not.toContain(forbidden);
        }
    });

    it("logs stage failure reason without echoing invalid email and logs smtp_fallback when BREVO_API_KEY is unset", async () => {
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({
            sendMail: jest.fn().mockResolvedValue({
                accepted: ["bob@college.edu"],
                rejected: [],
                messageId: "<smtp-log-1@example.com>"
            })
        } as any);

        const bad = stagePendingEmailDraft("555512349999", {
            to: "not-valid-secret-address",
            subject: "Subj",
            body: "Body"
        });
        expect(bad.ok).toBe(false);

        stagePendingEmailDraft("555512349999", {
            to: "bob@college.edu",
            subject: "Subj",
            body: "Body"
        });
        const outcome = await confirmAndSendPendingEmailDraft("555512349999");
        expect(outcome.status).toBe("SENT");

        const gateLogs = logSpy.mock.calls
            .map(c => c.join(" "))
            .filter(line => line.startsWith("[EmailGate:"))
            .join("\n");
        expect(gateLogs).toContain("[EmailGate:Stage] ok=false");
        expect(gateLogs).toContain("reason=invalid_recipient");
        expect(gateLogs).not.toContain("not-valid-secret-address");
        expect(gateLogs).toContain("transport=smtp_fallback");
        expect(gateLogs).not.toContain("555512349999");
        expect(gateLogs).not.toContain("9999");
    });
});
