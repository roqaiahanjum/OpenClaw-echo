import * as nodemailer from "nodemailer";
import {
    Diplomat,
    EMAIL_DRAFT_TTL_MS,
    sanitizeSmtpError,
    stagePendingEmailDraft,
    getPendingEmailDraft,
    cancelPendingEmailDraft,
    confirmAndSendPendingEmailDraft,
    clearAllPendingEmailDraftsForTests
} from "../diplomat";
import { SkillRegistry } from "../../skills/registry";

describe("Diplomat Gmail SMTP authentication & error handling", () => {
    const origEnv = { ...process.env };

    beforeEach(() => {
        clearAllPendingEmailDraftsForTests();
        process.env.SMTP_HOST = "smtp.gmail.com";
        process.env.SMTP_PORT = "587";
        process.env.SMTP_USER = "demo.sender@example.com";
        process.env.SMTP_PASS = "abcd efgh ijkl mnop";
        process.env.SMTP_FROM = "demo.sender@example.com";
        delete process.env.SMTP_SECURE;
        delete process.env.BREVO_API_KEY;
    });

    afterEach(() => {
        clearAllPendingEmailDraftsForTests();
        process.env = { ...origEnv };
        jest.restoreAllMocks();
    });

    it("strips wrapping quotes and spaces from SMTP_HOST, SMTP_USER, and Gmail App Password on port 587", () => {
        process.env.SMTP_HOST = ' "smtp.gmail.com" ';
        process.env.SMTP_PORT = "587";
        process.env.SMTP_USER = ' "demo.sender@example.com" ';
        process.env.SMTP_PASS = ' "abcd efgh ijkl mnop" ';

        const opts: any = Diplomat.buildTransportOptions();
        expect(opts.host).toBe("smtp.gmail.com");
        expect(opts.port).toBe(587);
        expect(opts.secure).toBe(false);
        expect(opts.requireTLS).toBe(true);
        expect(opts.auth.user).toBe("demo.sender@example.com");
        expect(opts.auth.pass).toBe("abcdefghijklmnop");
        expect(opts.tls.rejectUnauthorized).toBe(true);
    });

    it("configures explicit SSL with strict TLS verification on port 465", () => {
        process.env.SMTP_PORT = "465";
        const opts: any = Diplomat.buildTransportOptions();
        expect(opts.host).toBe("smtp.gmail.com");
        expect(opts.port).toBe(465);
        expect(opts.secure).toBe(true);
        expect(opts.requireTLS).toBe(false);
        expect(opts.tls.rejectUnauthorized).toBe(true);
    });

    it("rejects invalid SMTP_PORT safely without leaking credentials", () => {
        process.env.SMTP_PORT = "not-a-port";
        expect(() => Diplomat.buildTransportOptions()).toThrow(/Invalid SMTP_PORT/i);
        process.env.SMTP_PORT = "99999";
        expect(() => Diplomat.buildTransportOptions()).toThrow(/Invalid SMTP_PORT/i);
    });

    it("classifies Gmail 535 / Username and Password not accepted as AUTH_FAILED with safe App Password guidance and zero secret leakage", async () => {
        const fakeSecret = "abcd efgh ijkl mnop";
        const fakeCompact = "abcdefghijklmnop";
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({
            sendMail: jest.fn().mockRejectedValue(
                Object.assign(
                    new Error(`535-5.7.8 Username and Password not accepted for demo.sender@example.com with ${fakeSecret}`),
                    { code: "EAUTH", responseCode: 535 }
                )
            )
        } as any);

        const res = await Diplomat.sendReport({
            to: "recipient@example.com",
            subject: "Project Update",
            body: "Test body"
        });

        expect(res.success).toBe(false);
        expect(res.outcome).toBe("AUTH_FAILED");
        expect(res.error).toMatch(/App Password/i);
        expect(res.error).toMatch(/2-Step Verification/i);
        expect(res.error).toMatch(/Render/i);
        expect(res.error).not.toContain(fakeSecret);
        expect(res.error).not.toContain(fakeCompact);
        expect(res.error).not.toContain("demo.sender@example.com");
    });

    it("classifies text-only BadCredentials errors as AUTH_FAILED even without EAUTH code", async () => {
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({
            sendMail: jest.fn().mockRejectedValue(new Error("Invalid login: 534-5.7.9 Application-specific password required"))
        } as any);

        const res = await Diplomat.sendReport({
            to: "recipient@example.com",
            subject: "Project Update",
            body: "Test body"
        });

        expect(res.success).toBe(false);
        expect(res.outcome).toBe("AUTH_FAILED");
        expect(res.error).toMatch(/App Password/i);
    });

    it("classifies network timeout as CONNECTION_FAILED and redacts credentials", async () => {
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({
            sendMail: jest.fn().mockRejectedValue(
                Object.assign(new Error("Connection timeout for demo.sender@example.com using abcdefghijklmnop"), { code: "ETIMEDOUT" })
            )
        } as any);

        const res = await Diplomat.sendReport({
            to: "recipient@example.com",
            subject: "Project Update",
            body: "Test body"
        });

        expect(res.success).toBe(false);
        expect(res.outcome).toBe("CONNECTION_FAILED");
        expect(res.error).toMatch(/587 STARTTLS or 465 SSL/i);
        expect(res.error).not.toContain("abcdefghijklmnop");
        expect(res.error).not.toContain("demo.sender@example.com");
    });

    it("sanitizeSmtpError redacts raw password, compact password, and username", () => {
        const sanitized = sanitizeSmtpError("Auth failed for demo.sender@example.com with 'abcd efgh ijkl mnop' (abcdefghijklmnop)");
        expect(sanitized).not.toContain("demo.sender@example.com");
        expect(sanitized).not.toContain("abcd efgh ijkl mnop");
        expect(sanitized).not.toContain("abcdefghijklmnop");
        expect(sanitized).toContain("[REDACTED]");
    });

    it("send_email_report stages draft without sending and surfaces AUTH_FAILED only after explicit confirmation", async () => {
        const sendMailMock = jest.fn().mockRejectedValue(
            Object.assign(new Error("535-5.7.8 Username and Password not accepted"), { code: "EAUTH", responseCode: 535 })
        );
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: sendMailMock } as any);

        const emailTool = SkillRegistry.getToolByName("send_email_report");
        const preview = await emailTool.invoke({
            to: "recipient@outlook.com",
            subject: "Project Update",
            body: "Full status update message.",
            chatId: "chat_101"
        });

        expect(preview).toContain("Email confirmation required (NOT sent yet).");
        expect(preview).toContain("To: recipient@outlook.com");
        expect(preview).toContain("Subject: Project Update");
        expect(preview).toContain("Full status update message.");
        expect(sendMailMock).not.toHaveBeenCalled();

        const outcome = await confirmAndSendPendingEmailDraft("chat_101");
        expect(sendMailMock).toHaveBeenCalledTimes(1);
        expect(outcome.status).toBe("FAILED");
        expect(outcome.message).toContain("[Outcome: AUTH_FAILED]");
        expect(outcome.message).toMatch(/App Password/i);
        expect(outcome.message).not.toContain("abcdefghijklmnop");
        expect(outcome.message).not.toContain("abcd efgh ijkl mnop");
    });

    it("supports dynamic recipients across providers and sends only once on confirmation", async () => {
        const sendMailMock = jest.fn().mockResolvedValue({
            accepted: ["student@college.edu"],
            rejected: [],
            messageId: "<msg-1@example.com>"
        });
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: sendMailMock } as any);

        const staged = stagePendingEmailDraft("chat_a", {
            to: "student@college.edu",
            subject: "Viva Schedule",
            body: "Presentation is on 29 December 2026 at 10:00 AM."
        });
        expect(staged.ok).toBe(true);
        expect(sendMailMock).not.toHaveBeenCalled();

        const first = await confirmAndSendPendingEmailDraft("chat_a");
        expect(first.status).toBe("SENT");
        expect(first.message).toContain("student@college.edu");
        expect(sendMailMock).toHaveBeenCalledTimes(1);

        // Second confirm cannot double-send
        const second = await confirmAndSendPendingEmailDraft("chat_a");
        expect(second.status).toBe("NO_DRAFT");
        expect(sendMailMock).toHaveBeenCalledTimes(1);
    });

    it("discards draft on CANCEL and never sends", async () => {
        const sendMailMock = jest.fn();
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: sendMailMock } as any);

        stagePendingEmailDraft("chat_cancel", {
            to: "someone@yahoo.com",
            subject: "Hello",
            body: "Please do not send."
        });
        expect(cancelPendingEmailDraft("chat_cancel")).toBe(true);
        expect(getPendingEmailDraft("chat_cancel")).toBeNull();

        const outcome = await confirmAndSendPendingEmailDraft("chat_cancel");
        expect(outcome.status).toBe("NO_DRAFT");
        expect(sendMailMock).not.toHaveBeenCalled();
    });

    it("expires drafts after 5 minutes and refuses to send expired drafts", async () => {
        const sendMailMock = jest.fn();
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: sendMailMock } as any);
        const t0 = 1_700_000_000_000;

        stagePendingEmailDraft("chat_exp", {
            to: "user@gmail.com",
            subject: "Timed",
            body: "Should expire."
        }, t0);

        expect(getPendingEmailDraft("chat_exp", t0 + EMAIL_DRAFT_TTL_MS - 1000)).not.toBeNull();

        const expired = await confirmAndSendPendingEmailDraft("chat_exp", t0 + EMAIL_DRAFT_TTL_MS);
        expect(expired.status).toBe("EXPIRED");
        expect(expired.message).toMatch(/expired after 5 minutes/i);
        expect(sendMailMock).not.toHaveBeenCalled();
        expect(getPendingEmailDraft("chat_exp", t0 + EMAIL_DRAFT_TTL_MS)).toBeNull();
    });

    it("isolates pending email drafts strictly by chatId and rejects missing chatId or invalid recipient", async () => {
        const sendMailMock = jest.fn();
        jest.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: sendMailMock } as any);

        const emailTool = SkillRegistry.getToolByName("send_email_report");
        const noScope = await emailTool.invoke({ to: "a@gmail.com", subject: "S", body: "B" });
        expect(noScope).toMatch(/no chat scope/i);

        const badEmail = await emailTool.invoke({ to: "not-an-email", subject: "S", body: "B", chatId: "chat_1" });
        expect(badEmail).toMatch(/Invalid recipient/i);

        stagePendingEmailDraft("chat_1", { to: "alice@gmail.com", subject: "Private", body: "Alice message" });
        expect(getPendingEmailDraft("chat_2")).toBeNull();
        expect(cancelPendingEmailDraft("chat_2")).toBe(false);

        const crossConfirm = await confirmAndSendPendingEmailDraft("chat_2");
        expect(crossConfirm.status).toBe("NO_DRAFT");
        expect(sendMailMock).not.toHaveBeenCalled();

        // chat_1's draft must still be intact
        expect(getPendingEmailDraft("chat_1")?.to).toBe("alice@gmail.com");
    });

    it("sends via Brevo HTTPS API (port 443) when BREVO_API_KEY is set", async () => {
        const origFetch = global.fetch;
        process.env.BREVO_API_KEY = "xkeysib-fake-test-key";
        const createTransportSpy = jest.spyOn(nodemailer, "createTransport");
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true,
            status: 201,
            json: async () => ({ messageId: "<brevo-123@example.com>" })
        });
        global.fetch = fetchMock as any;

        try {
            stagePendingEmailDraft("chat_brevo", {
                to: "recipient@outlook.com",
                subject: "Project Update",
                body: "Sent via HTTPS port 443."
            });
            const outcome = await confirmAndSendPendingEmailDraft("chat_brevo");
            expect(outcome.status).toBe("SENT");
            expect(outcome.message).toContain("recipient@outlook.com");
            expect(outcome.message).toContain("<brevo-123@example.com>");
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(createTransportSpy).not.toHaveBeenCalled();
            expect(fetchMock.mock.calls[0][0]).toBe("https://api.brevo.com/v3/smtp/email");
            const reqHeaders = fetchMock.mock.calls[0][1].headers;
            expect(reqHeaders["api-key"]).toBe("xkeysib-fake-test-key");
            const reqBody = JSON.parse(fetchMock.mock.calls[0][1].body);
            expect(reqBody.sender.email).toBe("demo.sender@example.com");
            expect(reqBody.to).toEqual([{ email: "recipient@outlook.com" }]);
        } finally {
            global.fetch = origFetch;
            delete process.env.BREVO_API_KEY;
        }
    });

    it("redacts BREVO_API_KEY on Brevo 401 auth failure and does not fall back to SMTP", async () => {
        const origFetch = global.fetch;
        process.env.BREVO_API_KEY = "xkeysib-secret-never-leak";
        const createTransportSpy = jest.spyOn(nodemailer, "createTransport");
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 401,
            text: async () => "Invalid api-key xkeysib-secret-never-leak"
        }) as any;

        try {
            const res = await Diplomat.sendReport({
                to: "recipient@gmail.com",
                subject: "Project Update",
                body: "Test"
            });
            expect(res.success).toBe(false);
            expect(res.outcome).toBe("AUTH_FAILED");
            expect(createTransportSpy).not.toHaveBeenCalled();
            expect(res.error).toMatch(/BREVO_API_KEY/i);
            expect(res.error).not.toContain("xkeysib-secret-never-leak");
            expect(sanitizeSmtpError("leak xkeysib-secret-never-leak")).not.toContain("xkeysib-secret-never-leak");
        } finally {
            global.fetch = origFetch;
            delete process.env.BREVO_API_KEY;
        }
    });
});
