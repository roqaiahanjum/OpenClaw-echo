import { classifyUserIntent } from "../intentClassifier";
import { normalizeToolResult, validateResponseHonesty } from "../toolHonestyGuard";

describe("Email routing, staging status, and honesty guard", () => {
    it("prioritizes explicit email requests before follow-up classification", () => {
        const history = [
            { user: "Research Node.js LTS", bot: "### Sources\nhttps://nodejs.org" }
        ];
        const result = classifyUserIntent(
            "More details, and send an email to alice@outlook.com with subject Update and message Hello",
            history
        );
        expect(result.intent).toBe("GENERAL_TOOL");
        expect(result.reason).toMatch(/send_email_report/i);
    });

    it("routes email retry follow-ups to GENERAL_TOOL instead of CONVERSATION", () => {
        const history = [
            {
                user: "Send an email to roqaiahanjum9@gmail.com with subject Brevo Test and message Hello",
                bot: "The email couldn't be sent because of an old error. You can retry the send_email_report call."
            }
        ];
        const result = classifyUserIntent("Try again", history);
        expect(result.intent).toBe("GENERAL_TOOL");
        expect(result.reason).toMatch(/send_email_report/i);
    });

    it("does not misroute unrelated follow-ups to email", () => {
        const history = [{ user: "Explain Docker", bot: "Docker packages apps in containers." }];
        const result = classifyUserIntent("Tell me more", history);
        expect(result.intent).toBe("CONVERSATION");
    });

    it("treats staged email confirmation previews as success (staged: true)", () => {
        const preview = [
            "Email confirmation required (NOT sent yet).",
            "",
            "To: recipient@outlook.com",
            "Subject: Project Update",
            "Message:",
            "Testing Brevo",
            "",
            "Reply YES or CONFIRM within 5 minutes to send, or reply CANCEL to discard."
        ].join("\n");

        const contract = normalizeToolResult("send_email_report", preview, { to: "recipient@outlook.com" });
        expect(contract.status).toBe("success");
        expect(contract.data).toEqual({ staged: true });
    });

    it("still treats real email failures as failure", () => {
        const contract = normalizeToolResult(
            "send_email_report",
            "Failed to send email to recipient@outlook.com: Brevo HTTPS email authentication failed. [Outcome: AUTH_FAILED].",
            { to: "recipient@outlook.com" }
        );
        expect(contract.status).toBe("failure");
    });

    it("blocks LLM-claimed SMTP AUTH_FAILED refusal when send_email_report was never executed", () => {
        const check = validateResponseHonesty({
            userInput: "Send an email to roqaiahanjum9@gmail.com with subject Brevo Live Test and message Hello",
            executedToolCalls: [],
            llmResponse: "The email couldn’t be sent because the SMTP credentials in the current configuration are invalid (SMTP AUTH_FAILED). Once the credentials are fixed, you can retry the send_email_report call."
        });

        expect(check.honest).toBe(false);
        expect(check.sanitizedResponse).toMatch(/Action Unverified/i);
        expect(check.sanitizedResponse).toMatch(/send_email_report/i);
        expect(check.reason).toMatch(/claimed failure for email without calling send_email_report/i);
    });

    it("allows reporting failure when send_email_report was actually executed and failed", () => {
        const check = validateResponseHonesty({
            userInput: "Send an email to roqaiahanjum9@gmail.com with subject Test and message Hello",
            executedToolCalls: [
                {
                    name: "send_email_report",
                    args: { to: "roqaiahanjum9@gmail.com" },
                    output: "Failed to prepare email to roqaiahanjum9@gmail.com: Invalid recipient email address format"
                }
            ],
            llmResponse: "The email couldn't be sent because the recipient email address was invalid."
        });

        expect(check.honest).toBe(true);
    });
});
