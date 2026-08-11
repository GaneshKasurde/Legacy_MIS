import crypto from 'crypto';
import net from 'net';
import nodemailer from 'nodemailer';

export function hashSecret(value) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(value), salt, 64).toString('hex');
    return `scrypt$${salt}$${hash}`;
}

export function verifySecret(value, stored) {
    if (!stored || typeof stored !== 'string' || !stored.includes('$')) return false;
    const [scheme, salt, hash] = stored.split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const check = crypto.scryptSync(String(value), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    if (check.length !== expected.length) return false;
    return crypto.timingSafeEqual(check, expected);
}

export function sha256(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function newToken() {
    return crypto.randomBytes(32).toString('hex');
}

export function generateOtp() {
    return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

export function isCloudMode() {
    return process.env.DEPLOY_MODE === 'cloud';
}

export function clientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
}

export function parseDevice(req, body) {
    const ua = (req.headers['user-agent'] || 'unknown').slice(0, 300);
    const raw = (body && body.device) || {};
    let browser = 'Unknown Browser', os = 'Unknown OS';
    const isMobile = /Mobile|Android|iPhone|iPad|iPod/i.test(ua);
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/Chrome\//i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua)) browser = 'Safari';
    else if (/OPR\//i.test(ua)) browser = 'Opera';
    if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';
    const screen = raw.screen ? String(raw.screen) : '';
    const lang = raw.lang ? String(raw.lang) : '';
    const tz = raw.tz ? String(raw.tz) : '';
    let label = `${browser} on ${os}${isMobile ? ' (mobile)' : ''}`;
    if (screen) label += ` · ${screen}`;
    if (lang) label += ` · ${lang}`;
    if (tz) label += ` · ${tz}`;
    return { label: label.slice(0, 200), ua };
}

export function deviceFingerprint(device) {
    const raw = (device && device.fp) || '';
    return sha256(String(raw)).slice(0, 32);
}

let _gmailTransporter = null;
let _gmailTransporter587 = null;
function gmailTransporter(port) {
    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    if (!user || !pass) return null;
    if (port === 587) {
        if (!_gmailTransporter587) {
            _gmailTransporter587 = nodemailer.createTransport({
                host: 'smtp.gmail.com',
                port: 587,
                secure: false,
                auth: { user, pass },
                connectionTimeout: 15000,
                greetingTimeout: 15000,
                socketTimeout: 30000
            });
        }
        return _gmailTransporter587;
    }
    if (!_gmailTransporter) {
        _gmailTransporter = nodemailer.createTransport({
            host: 'smtp.gmail.com',
            port: 465,
            secure: true,
            auth: { user, pass },
            connectionTimeout: 15000,
            greetingTimeout: 15000,
            socketTimeout: 30000
        });
    }
    return _gmailTransporter;
}

export async function testGmailConnection() {
    const probes = [];
    const raw = (host, port) => new Promise((resolve) => {
        const s = net.connect({ host, port });
        const t = setTimeout(() => { s.destroy(); resolve({ host, port, ok: false, error: 'TCP timeout' }); }, 10000);
        s.on('connect', () => { clearTimeout(t); s.destroy(); resolve({ host, port, ok: true }); });
        s.on('error', (e) => { clearTimeout(t); resolve({ host, port, ok: false, error: e.code || e.message }); });
    });
    for (const [host, port] of [['smtp.gmail.com', 465], ['smtp.gmail.com', 587], ['smtp-relay.brevo.com', 587], ['smtp.office365.com', 587]]) {
        const r = await raw(host, port);
        probes.push(r);
        console.log('[Gmail] TCP probe ' + host + ':' + port + ' → ' + (r.ok ? 'OPEN' : (r.error || 'closed')));
    }
    const viaNodemailer = [];
    for (const port of [465, 587]) {
        const transporter = gmailTransporter(port);
        if (!transporter) {
            return { ok: false, error: 'not configured (GMAIL_USER=' + (process.env.GMAIL_USER ? 'set' : 'MISSING') + ', GMAIL_APP_PASSWORD=' + (process.env.GMAIL_APP_PASSWORD ? 'set' : 'MISSING') + ')' };
        }
        try {
            await transporter.verify();
            return { ok: true, port, probes };
        } catch (e) {
            console.log('[Gmail] port ' + port + ' verify failed: ' + e.message);
            viaNodemailer.push({ port, ok: false, error: e.message });
        }
    }
    return { ok: false, error: 'both smtp.gmail.com:465 and :587 unreachable', probes, viaNodemailer };
}

async function sendViaBrevo({ to, cc, name, subject, html, text }) {
    const apiKey = process.env.BREVO_API_KEY;
    if (!apiKey) {
        console.log('[Brevo] not configured (BREVO_API_KEY=MISSING)');
        return null;
    }
    const sender = process.env.BREVO_SENDER_EMAIL || process.env.GMAIL_USER;
    const payload = {
        sender: { name: process.env.BREVO_SENDER_NAME || 'Tally Dashboard', email: sender },
        to: [{ email: to, name: name || '' }],
        subject,
        htmlContent: html,
        textContent: text
    };
    if (cc) payload.cc = [{ email: cc }];
    try {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify(payload)
        });
        const body = await res.text();
        if (res.ok) {
            console.log('[Brevo] SENT to=' + to + ' cc=' + (cc || 'none') + ' subject="' + subject + '" (HTTP ' + res.status + ')');
            return { sent: true };
        }
        console.error('[Brevo] send failed (HTTP ' + res.status + '): ' + body.slice(0, 300));
        return { sent: false, status: res.status, error: body.slice(0, 300) };
    } catch (e) {
        console.error('[Brevo] send failed:', e.message);
        return { sent: false, error: e.message };
    }
}

async function sendViaGmail({ to, cc, subject, html, text }) {
    for (const port of [465, 587]) {
        const transporter = gmailTransporter(port);
        if (!transporter) {
            console.log('[Gmail] not configured (GMAIL_USER=' + (process.env.GMAIL_USER ? 'set' : 'MISSING') + ', GMAIL_APP_PASSWORD=' + (process.env.GMAIL_APP_PASSWORD ? 'set' : 'MISSING') + ')');
            return null;
        }
        const from = `Tally Dashboard <${process.env.GMAIL_USER}>`;
        try {
            const info = await transporter.sendMail({ from, to, cc: cc || undefined, subject, html, text });
            console.log('[Gmail] SENT via port ' + port + ' to=' + to + ' cc=' + (cc || 'none') + ' subject="' + subject + '" messageId=' + (info.messageId || '?'));
            return { sent: true, port };
        } catch (e) {
            console.error('[Gmail] port ' + port + ' send failed: ' + e.message);
        }
    }
    return { sent: false, error: 'smtp.gmail.com:465 and :587 both failed' };
}

export async function sendOtpEmail(to, name, otp) {
    const subject = 'Your login code';
    const html = `<div style="font-family:Arial,sans-serif;padding:24px;max-width:480px;margin:0 auto;background:#f7f7f8;border-radius:12px;text-align:center">
        <h2 style="color:#1f2937;margin:0 0 8px">Login code</h2>
        <p style="color:#4b5563;font-size:14px">Hi ${name || 'there'}, use this code to sign in. It expires in 5 minutes.</p>
        <div style="font-size:36px;font-weight:700;letter-spacing:8px;color:#111827;background:#ffffff;padding:16px;border-radius:8px;margin:16px auto;max-width:260px">${otp}</div>
        <p style="color:#9ca3af;font-size:12px">If you didn't request this, you can ignore this email.</p>
    </div>`;
    const text = `Your login code is ${otp}. It expires in 5 minutes.`;

    const viaBrevo = await sendViaBrevo({ to, cc: process.env.GMAIL_CC, name, subject, html, text });
    if (viaBrevo) return viaBrevo;

    const viaGmail = await sendViaGmail({ to, cc: process.env.GMAIL_CC, subject, html, text });
    if (viaGmail) return viaGmail;

    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.EMAIL_FROM || 'Tally Dashboard <onboarding@resend.dev>';
    if (!apiKey) return { sent: false, error: 'no email provider configured (set BREVO_API_KEY, GMAIL_USER/GMAIL_APP_PASSWORD or RESEND_API_KEY)' };
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, html, text })
    });
    const body = await res.text();
    return { sent: res.ok, status: res.status, body: body.slice(0, 300) };
}

export async function sendNewDeviceEmail(to, name, deviceLabel, ip) {
    const subject = 'New device signed in';
    const html = `<div style="font-family:Arial,sans-serif;padding:24px;max-width:480px;margin:0 auto;background:#f7f7f8;border-radius:12px">
        <h2 style="color:#1f2937;margin:0 0 8px">New sign-in detected</h2>
        <p style="color:#4b5563;font-size:14px">Hi ${name || 'there'}, a new device just signed in to your dashboard.</p>
        <table style="background:#ffffff;border-radius:8px;padding:16px;margin:16px 0;font-size:14px;color:#374151">
            <tr><td style="padding:4px 12px;color:#9ca3af">Device</td><td style="padding:4px 12px;font-weight:600">${deviceLabel || 'Unknown'}</td></tr>
            <tr><td style="padding:4px 12px;color:#9ca3af">IP</td><td style="padding:4px 12px;font-weight:600">${ip || 'Unknown'}</td></tr>
            <tr><td style="padding:4px 12px;color:#9ca3af">Time</td><td style="padding:4px 12px;font-weight:600">${new Date().toLocaleString()}</td></tr>
        </table>
        <p style="color:#9ca3af;font-size:12px">If this wasn't you, sign out that device from the Security page and change your access.</p>
    </div>`;
    const text = `A new device signed in: ${deviceLabel} (${ip}) at ${new Date().toLocaleString()}`;

    const viaBrevo = await sendViaBrevo({ to, cc: process.env.GMAIL_CC, name, subject, html, text });
    if (viaBrevo) return viaBrevo;

    const viaGmail = await sendViaGmail({ to, cc: process.env.GMAIL_CC, subject, html, text });
    if (viaGmail) return viaGmail;

    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.EMAIL_FROM || 'Tally Dashboard <onboarding@resend.dev>';
    if (!apiKey) return { sent: false };
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, html, text })
    });
    return { sent: res.ok };
}
