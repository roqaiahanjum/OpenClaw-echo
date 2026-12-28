import * as crypto from "crypto";
import * as nodemailer from "nodemailer";

export type SmtpOutcome =
    | "TOOL_NOT_INVOKED"
    | "CONNECTION_FAILED"
    | "AUTH_FAILED"
    | "SERVER_REJECTED"
    | "SERVER_ACCEPTED_DELIVERY_UNCONFIRMED"
    | "DELIVERY_CONFIRMED";

export interface PendingEmailDraft {
    chatId: string;
    to: string;
    subject: string;
    body: string;
    createdAt: number;
    expiresAt: number;
}

export const EMAIL_DRAFT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const pendingEmailDrafts = new Map<string, PendingEmailDraft>();

export function validateRecipientEmail(email: string): boolean {
    const target = String(email || "").trim();
    return EMAIL_FORMAT_REGEX.test(target);
}

export function formatSendEmailResult(recipient: string, emailSubject: string, res: SendReportResult): string {
    if (res.success && res.accepted.some(a => a.toLowerCase().includes(recipient.toLowerCase()) || recipient.toLowerCase().includes(a.toLowerCase()))) {
        return `Email sent successfully to ${recipient} with subject "${emailSubject}". MessageId: ${res.messageId || 'confirmed'}. [Outcome: ${res.outcome}].`;
    }
    if (res.outcome === "AUTH_FAILED") {
        return `Failed to send email to ${recipient}: ${res.error || "SMTP authentication failed. Verify SMTP_USER and a valid 16-character Gmail App Password in SMTP_PASS."} [Outcome: AUTH_FAILED].`;
    }
    if (res.outcome === "CONNECTION_FAILED") {
        return `Failed to send email to ${recipient}: ${res.error || "Unable to connect to SMTP host. Connection timed out or port blocked."} [Outcome: CONNECTION_FAILED].`;
    }
    if (res.error) {
        return `Failed to send email report to ${recipient}: ${sanitizeSmtpError(res.error)}. [Outcome: ${res.outcome}].`;
    }
    if (res.rejected.length > 0 || res.outcome === "SERVER_REJECTED") {
        return `Failed to send email: recipient ${recipient} was rejected by SMTP server. [Outcome: ${res.outcome}].`;
    }
    return `Email delivery unconfirmed: server did not accept recipient ${recipient}. Accepted: [${res.accepted.join(", ")}]. [Outcome: ${res.outcome}].`;
}

export function hashEmailScopeForLog(chatId: string): string {
    const scope = String(chatId || "").trim();
    if (!scope) return "none";
    return crypto.createHash("sha256").update(scope).digest("hex").slice(0, 8);
}

export function getPendingEmailDraftCount(): number {
    return pendingEmailDrafts.size;
}

export function getActiveEmailTransportForLog(): "brevo_https" | "smtp_fallback" {
    return stripWrappingQuotes(process.env.BREVO_API_KEY || "") ? "brevo_https" : "smtp_fallback";
}

export function stagePendingEmailDraft(
    chatId: string,
    draft: { to: string; subject: string; body: string },
    now: number = Date.now()
): { ok: true; draft: PendingEmailDraft; preview: string } | { ok: false; error: string } {
    const scope = String(chatId || "").trim();
    const scopeHash = hashEmailScopeForLog(scope);
    if (!scope) {
        console.log(`[EmailGate:Stage] ok=false scopeHash=${scopeHash} reason=missing_scope mapSize=${pendingEmailDrafts.size}`);
        return { ok: false, error: "Email staging refused: no chat scope was provided by the server." };
    }
    const to = String(draft.to || "").trim();
    const subject = String(draft.subject || "").trim();
    const body = String(draft.body || "").trim();

    if (!validateRecipientEmail(to)) {
        console.log(`[EmailGate:Stage] ok=false scopeHash=${scopeHash} reason=invalid_recipient mapSize=${pendingEmailDrafts.size}`);
        return { ok: false, error: `Invalid recipient email address format: '${to}'` };
    }
    if (!subject) {
        console.log(`[EmailGate:Stage] ok=false scopeHash=${scopeHash} reason=missing_subject mapSize=${pendingEmailDrafts.size}`);
        return { ok: false, error: "Cannot stage email: missing required subject line." };
    }
    if (!body) {
        console.log(`[EmailGate:Stage] ok=false scopeHash=${scopeHash} reason=missing_body mapSize=${pendingEmailDrafts.size}`);
        return { ok: false, error: "Cannot stage email: missing required message body." };
    }

    const stored: PendingEmailDraft = {
        chatId: scope,
        to,
        subject,
        body,
        createdAt: now,
        expiresAt: now + EMAIL_DRAFT_TTL_MS
    };
    pendingEmailDrafts.set(scope, stored);
    console.log(`[EmailGate:Stage] ok=true scopeHash=${scopeHash} expiresAt=${new Date(stored.expiresAt).toISOString()} mapSize=${pendingEmailDrafts.size}`);

    const preview = [
        "Email confirmation required (NOT sent yet).",
        "",
        `To: ${stored.to}`,
        `Subject: ${stored.subject}`,
        "Message:",
        stored.body,
        "",
        "Reply YES or CONFIRM within 5 minutes to send, or reply CANCEL to discard."
    ].join("\n");

    return { ok: true, draft: stored, preview };
}

export function getPendingEmailDraft(chatId: string, now: number = Date.now()): PendingEmailDraft | null {
    const scope = String(chatId || "").trim();
    if (!scope) return null;
    const draft = pendingEmailDrafts.get(scope);
    if (!draft) return null;
    if (now >= draft.expiresAt) {
        pendingEmailDrafts.delete(scope);
        return null;
    }
    return draft;
}

export function hasStoredEmailDraft(chatId: string): boolean {
    const scope = String(chatId || "").trim();
    if (!scope) return false;
    return pendingEmailDrafts.has(scope);
}

export function cancelPendingEmailDraft(chatId: string): boolean {
    const scope = String(chatId || "").trim();
    if (!scope) return false;
    return pendingEmailDrafts.delete(scope);
}

export async function confirmAndSendPendingEmailDraft(
    chatId: string,
    now: number = Date.now()
): Promise<{ status: "NO_DRAFT" | "EXPIRED" | "SENT" | "FAILED"; message: string; result?: SendReportResult }> {
    const scope = String(chatId || "").trim();
    const scopeHash = hashEmailScopeForLog(scope);
    if (!scope) {
        console.log(`[EmailGate:Confirm] scopeHash=${scopeHash} status=NO_DRAFT reason=missing_scope transport=none`);
        return { status: "NO_DRAFT", message: "No chat scope provided for email confirmation." };
    }
    const draft = pendingEmailDrafts.get(scope);
    if (!draft) {
        console.log(`[EmailGate:Confirm] scopeHash=${scopeHash} status=NO_DRAFT reason=not_found transport=none`);
        return { status: "NO_DRAFT", message: "No pending email draft found for this chat." };
    }
    if (now >= draft.expiresAt) {
        pendingEmailDrafts.delete(scope);
        console.log(`[EmailGate:Confirm] scopeHash=${scopeHash} status=EXPIRED transport=none`);
        return {
            status: "EXPIRED",
            message: "Your pending email draft expired after 5 minutes and was not sent. Please ask again to create a new draft."
        };
    }

    // Consume the draft before sending so concurrent YES messages cannot double-send.
    pendingEmailDrafts.delete(scope);
    const transport = getActiveEmailTransportForLog();

    try {
        const res = await Diplomat.sendReport({
            to: draft.to,
            subject: draft.subject,
            body: draft.body
        });
        const status = res.success ? "SENT" : "FAILED";
        console.log(`[EmailGate:Confirm] scopeHash=${scopeHash} status=${status} outcome=${res.outcome} transport=${transport}`);
        const message = formatSendEmailResult(draft.to, draft.subject, res);
        return {
            status,
            message,
            result: res
        };
    } catch (err: any) {
        console.log(`[EmailGate:Confirm] scopeHash=${scopeHash} status=FAILED outcome=EXCEPTION transport=${transport}`);
        const safeMsg = sanitizeSmtpError(err?.message || String(err));
        return {
            status: "FAILED",
            message: `Failed to send email report to ${draft.to}: ${safeMsg}`
        };
    }
}

export function clearAllPendingEmailDraftsForTests(): void {
    pendingEmailDrafts.clear();
}

export interface SendReportResult {
    success: boolean;
    outcome: SmtpOutcome;
    accepted: string[];
    rejected: string[];
    messageId?: string;
    details?: string;
    error?: string;
}

function stripWrappingQuotes(value: string): string {
    return value.trim().replace(/^['"]|['"]$/g, "").trim();
}

export function sanitizeSmtpError(rawMsg: string): string {
    let safe = String(rawMsg || "Unknown SMTP error");
    const rawPass = process.env.SMTP_PASS || "";
    const cleanPass = stripWrappingQuotes(rawPass).replace(/\s+/g, "");
    const rawUser = process.env.SMTP_USER || "";
    const cleanUser = stripWrappingQuotes(rawUser);
    const rawBrevoKey = process.env.BREVO_API_KEY || "";
    const cleanBrevoKey = stripWrappingQuotes(rawBrevoKey);

    for (const secret of [rawPass, cleanPass, rawUser, cleanUser, rawBrevoKey, cleanBrevoKey]) {
        if (secret && secret.length > 0) {
            safe = safe.split(secret).join("[REDACTED]");
        }
    }
    return safe;
}

/**
 * Diplomat: Autonomous Email Communication Engine
 * Sends rich HTML email reports to external stakeholders.
 */
export class Diplomat {
    public static buildTransportOptions() {
        const host = stripWrappingQuotes(process.env.SMTP_HOST || "smtp.gmail.com") || "smtp.gmail.com";
        const rawPort = stripWrappingQuotes(process.env.SMTP_PORT || "587");
        const port = /^\d+$/.test(rawPort) ? parseInt(rawPort, 10) : NaN;
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`Invalid SMTP_PORT configuration: expected a port number between 1 and 65535 (use 587 for STARTTLS or 465 for SSL).`);
        }

        const user = stripWrappingQuotes(process.env.SMTP_USER || "");
        const rawPass = process.env.SMTP_PASS || "";
        // Google App Passwords are 16 characters often formatted with spaces: 'xxxx xxxx xxxx xxxx'.
        // Strip wrapping quotes and any whitespace before authenticating.
        const cleanPass = stripWrappingQuotes(rawPass).replace(/\s+/g, "");

        if (!user || !cleanPass) {
            throw new Error("SMTP credentials not configured. Set SMTP_USER and SMTP_PASS in .env or Render environment variables.");
        }

        const smtpSecureEnv = stripWrappingQuotes(process.env.SMTP_SECURE || "").toLowerCase();
        const secure = smtpSecureEnv === "true"
            ? true
            : smtpSecureEnv === "false"
                ? false
                : port === 465;

        const isStartTls = !secure && port === 587;

        return {
            host,
            port,
            secure,
            requireTLS: isStartTls,
            auth: { user, pass: cleanPass },
            connectionTimeout: 10000, // 10s timeout to fail fast on blocked outbound ports
            greetingTimeout: 10000,
            socketTimeout: 15000,
            tls: {
                rejectUnauthorized: true
            }
        } as nodemailer.TransportOptions;
    }

    public static createTransporter() {
        return nodemailer.createTransport(this.buildTransportOptions() as any);
    }

    /**
     * Sends email via Brevo HTTPS REST API (port 443).
     * Required on Render Free Tier where outbound SMTP ports 25, 465, and 587 are blocked.
     */
    private static async sendViaBrevoApi(options: {
        to: string;
        subject: string;
        htmlBody: string;
        textBody: string;
        from: string;
        agentName: string;
    }): Promise<SendReportResult> {
        const apiKey = stripWrappingQuotes(process.env.BREVO_API_KEY || "");
        if (!apiKey) {
            return {
                success: false,
                outcome: "AUTH_FAILED",
                accepted: [],
                rejected: [options.to],
                error: "BREVO_API_KEY is not configured."
            };
        }
        if (!validateRecipientEmail(options.from)) {
            return {
                success: false,
                outcome: "SERVER_REJECTED",
                accepted: [],
                rejected: [options.to],
                error: "Sender email (SMTP_FROM or SMTP_USER) is missing or invalid. Set a verified Brevo sender email in SMTP_FROM."
            };
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
            const response = await fetch("https://api.brevo.com/v3/smtp/email", {
                method: "POST",
                headers: {
                    "accept": "application/json",
                    "content-type": "application/json",
                    "api-key": apiKey
                },
                body: JSON.stringify({
                    sender: { name: options.agentName, email: options.from },
                    to: [{ email: options.to }],
                    subject: options.subject,
                    htmlContent: options.htmlBody,
                    textContent: options.textBody
                }),
                signal: controller.signal
            });

            if (response.ok) {
                const data: any = await response.json().catch(() => ({}));
                const messageId = data?.messageId || "brevo-accepted";
                console.log(`[Diplomat] Brevo HTTPS email accepted for: ${options.to} (Message-ID: ${messageId})`);
                return {
                    success: true,
                    outcome: "SERVER_ACCEPTED_DELIVERY_UNCONFIRMED",
                    accepted: [options.to],
                    rejected: [],
                    messageId: String(messageId),
                    details: `Brevo HTTPS API accepted message for onward relay to ${options.to} (Message-ID: ${messageId}). Note: inbox delivery is unconfirmed.`
                };
            }

            const errText = sanitizeSmtpError(await response.text().catch(() => ""));
            if (response.status === 401 || response.status === 403) {
                return {
                    success: false,
                    outcome: "AUTH_FAILED",
                    accepted: [],
                    rejected: [options.to],
                    error: "Brevo HTTPS email authentication failed. Verify BREVO_API_KEY and confirm your sender email is verified in Brevo."
                };
            }

            return {
                success: false,
                outcome: "SERVER_REJECTED",
                accepted: [],
                rejected: [options.to],
                error: `Brevo HTTPS API returned HTTP ${response.status}${errText ? `: ${errText.slice(0, 180)}` : ""}`
            };
        } catch (err: any) {
            const rawMsg = String(err?.message || err);
            const safeMsg = sanitizeSmtpError(rawMsg);
            const isTimeout = err?.name === "AbortError" || /timeout|aborted|enotfound|econnrefused/i.test(rawMsg);
            return {
                success: false,
                outcome: isTimeout ? "CONNECTION_FAILED" : "SERVER_REJECTED",
                accepted: [],
                rejected: [options.to],
                error: isTimeout
                    ? `Unable to reach Brevo HTTPS API (${safeMsg}).`
                    : `Brevo HTTPS API error: ${safeMsg}`
            };
        } finally {
            clearTimeout(timer);
        }
    }

    static async sendReport(options: {
        to: string;
        subject: string;
        body: string;
        agentName?: string;
    }): Promise<SendReportResult> {
        const target = (options.to || "").trim();
        // RFC 5322 standard recipient email format validation
        if (!validateRecipientEmail(target)) {
            return {
                success: false,
                outcome: "SERVER_REJECTED",
                accepted: [],
                rejected: [target],
                error: `Invalid recipient email address format: '${target}'`
            };
        }

        const from = stripWrappingQuotes(process.env.SMTP_FROM || process.env.SMTP_USER || "");
        const agentName = options.agentName || "OpenClaw Echo";

        const htmlBody = `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8"/>
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 0; }
        .container { max-width: 640px; margin: 32px auto; background: #1e293b; border-radius: 16px; overflow: hidden; border: 1px solid rgba(255,255,255,0.08); }
        .header { background: linear-gradient(135deg, #0ea5e9, #818cf8); padding: 32px; text-align: center; }
        .header h1 { margin: 0; font-size: 22px; color: white; letter-spacing: 2px; }
        .header p { margin: 8px 0 0; color: rgba(255,255,255,0.8); font-size: 13px; }
        .body { padding: 32px; }
        .body pre { background: rgba(0,0,0,0.3); padding: 16px; border-radius: 8px; font-size: 13px; white-space: pre-wrap; word-break: break-word; color: #94a3b8; }
        .footer { padding: 16px 32px; text-align: center; font-size: 11px; color: #475569; border-top: 1px solid rgba(255,255,255,0.05); }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${agentName.toUpperCase()}</h1>
            <p>Autonomous Intelligence Report</p>
        </div>
        <div class="body">
            <pre>${options.body.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>
        </div>
        <div class="footer">
            Generated autonomously by ${agentName} · ${new Date().toLocaleString()}
        </div>
    </div>
</body>
</html>`;

        // Prefer Brevo HTTPS API (port 443) when configured so Render Free Tier works reliably
        if (stripWrappingQuotes(process.env.BREVO_API_KEY || "")) {
            return this.sendViaBrevoApi({
                to: target,
                subject: options.subject,
                htmlBody,
                textBody: options.body,
                from,
                agentName
            });
        }

        const transporter = this.createTransporter();

        try {
            const info = await transporter.sendMail({
                from: `"${agentName}" <${from}>`,
                to: target,
                subject: options.subject,
                html: htmlBody,
                text: options.body
            });

            const accepted = Array.isArray(info?.accepted) ? info.accepted.map(String) : [];
            const rejected = Array.isArray(info?.rejected) ? info.rejected.map(String) : [];
            const isAccepted = accepted.some(addr => addr.toLowerCase().includes(target.toLowerCase()) || target.toLowerCase().includes(addr.toLowerCase()));

            console.log(`[Diplomat] Email report send attempt to: ${target}. Accepted: ${accepted.join(",")}, Rejected: ${rejected.join(",")}`);

            if (isAccepted) {
                return {
                    success: true,
                    outcome: "SERVER_ACCEPTED_DELIVERY_UNCONFIRMED",
                    accepted,
                    rejected,
                    messageId: info?.messageId,
                    details: `SMTP server accepted message for onward relay to ${target} (Message-ID: ${info?.messageId || "generated"}). Note: SMTP protocol confirms relay acceptance; inbox delivery is unconfirmed.`
                };
            }

            return {
                success: false,
                outcome: "SERVER_REJECTED",
                accepted,
                rejected: rejected.length > 0 ? rejected : [target],
                details: `Recipient ${target} was not accepted by SMTP relay server.`
            };
        } catch (sendErr: any) {
            const code = String(sendErr?.code || "").toUpperCase();
            const responseCode = Number(sendErr?.responseCode || 0);
            const rawMsg = String(sendErr?.message || sendErr);
            const safeMsg = sanitizeSmtpError(rawMsg);

            const isAuthFailure =
                code === "EAUTH" ||
                responseCode === 535 ||
                responseCode === 534 ||
                /username and password not accepted|badcredentials|invalid login|application-specific password required|authentication failed/i.test(rawMsg);

            const isConnectionFailure =
                code === "ECONNREFUSED" ||
                code === "ETIMEDOUT" ||
                code === "ENOTFOUND" ||
                code === "ESOCKET" ||
                /timeout|timed out/i.test(rawMsg);

            let outcome: SmtpOutcome = "SERVER_REJECTED";
            let errorMessage = safeMsg;

            if (isAuthFailure) {
                outcome = "AUTH_FAILED";
                errorMessage =
                    "Gmail/SMTP authentication failed (credentials rejected). " +
                    "Verify that SMTP_USER is the exact Google account, SMTP_PASS is a current 16-character Gmail App Password " +
                    "(2-Step Verification must be enabled — regular passwords are not accepted), and SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/SMTP_FROM " +
                    "are updated in Render environment variables if running in production.";
            } else if (isConnectionFailure) {
                outcome = "CONNECTION_FAILED";
                errorMessage = `Unable to connect to SMTP server (${safeMsg}). Verify SMTP_HOST and SMTP_PORT (use 587 STARTTLS or 465 SSL).`;
            }

            return {
                success: false,
                outcome,
                accepted: [],
                rejected: [target],
                error: errorMessage
            };
        }
    }
}
