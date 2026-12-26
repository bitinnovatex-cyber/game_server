const nodemailer = require('nodemailer');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let transporter = null;
let cachedCredentialsKey = '';

function getCredentials() {
  const user = (process.env.EMAIL || '').trim();
  const pass = (process.env.EMAIL_PWD || '').replace(/\s+/g, '');
  const webhookUrl = (process.env.EMAIL_WEBHOOK_URL || '').trim();
  const webhookSecret = (process.env.EMAIL_WEBHOOK_SECRET || '').trim();
  const brevoApiKey = (process.env.BREVO_API_KEY || '').trim();
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  return { user, pass, webhookUrl, webhookSecret, brevoApiKey, resendApiKey };
}

function getTransportMode() {
  if (process.env.NODE_ENV === 'test') return 'test';
  const { user, pass, webhookUrl, brevoApiKey, resendApiKey } = getCredentials();
  if (webhookUrl && webhookUrl.startsWith('http')) return 'webhook';
  if (brevoApiKey && user && EMAIL_REGEX.test(user)) return 'brevo';
  if (resendApiKey) return 'resend';
  if (user && pass && EMAIL_REGEX.test(user)) return 'smtp';
  return 'none';
}

function isConfigured() {
  return getTransportMode() !== 'none';
}

function getTransporter() {
  const { user, pass } = getCredentials();
  if (!user || !pass) {
    throw new Error('Email service is not configured. Set EMAIL and EMAIL_PWD in server environment.');
  }

  const key = `${user}:${pass.length}:${process.env.SMTP_HOST || ''}:${process.env.SMTP_PORT || ''}`;
  if (!transporter || cachedCredentialsKey !== key) {
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    const port = parseInt(process.env.SMTP_PORT || '465', 10);
    const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;

    transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      family: 4,
      pool: true,
      maxConnections: 3,
      maxMessages: 50,
      rateDelta: 1000,
      rateLimit: 5,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
      auth: { user, pass }
    });
    cachedCredentialsKey = key;
  }

  return transporter;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildBrandedHtml({ title, bodyHtml, footerNote }) {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 620px; margin: 0 auto; background: #130338; color: #ffffff; border-radius: 16px; overflow: hidden; border: 1px solid #3c1e7a;">
      <div style="background: linear-gradient(135deg, #46178f, #1368ce); padding: 24px 28px;">
        <div style="font-size: 20px; font-weight: 900; letter-spacing: -0.3px;">PS SkillSift</div>
        <h1 style="margin: 8px 0 0; font-size: 22px; font-weight: 800; color: #ffda6b;">${escapeHtml(title)}</h1>
      </div>
      <div style="padding: 24px 28px; line-height: 1.6; font-size: 15px; color: #ede8f7;">
        ${bodyHtml}
      </div>
      <div style="padding: 14px 28px; background: rgba(0,0,0,0.25); font-size: 12px; color: #b8aed0; border-top: 1px solid rgba(255,255,255,0.1);">
        ${escapeHtml(footerNote || 'Sent via PS SkillSift Admin Email Service')}
      </div>
    </div>
  `;
}

async function verifyConnection() {
  const mode = getTransportMode();
  const { user, webhookUrl, webhookSecret, brevoApiKey, resendApiKey } = getCredentials();
  if (mode === 'none') {
    return { ok: false, configured: false, mode, error: 'No email transport configured.' };
  }

  if (mode === 'webhook') {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', secret: webhookSecret }),
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) {
        return { ok: false, configured: true, mode, sender: user, error: `Webhook returned HTTP ${res.status}` };
      }
      return { ok: true, configured: true, mode, sender: user || 'Google Apps Script' };
    } catch (err) {
      return { ok: false, configured: true, mode, sender: user, error: err.message };
    }
  }

  if (mode === 'brevo') {
    try {
      const res = await fetch('https://api.brevo.com/v3/account', {
        headers: { 'api-key': brevoApiKey },
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) {
        return { ok: false, configured: true, mode, sender: user, error: `Brevo API returned HTTP ${res.status}` };
      }
      return { ok: true, configured: true, mode, sender: user };
    } catch (err) {
      return { ok: false, configured: true, mode, sender: user, error: err.message };
    }
  }

  if (mode === 'resend') {
    try {
      const res = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${resendApiKey}` },
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) {
        return { ok: false, configured: true, mode, sender: user, error: `Resend API returned HTTP ${res.status}` };
      }
      return { ok: true, configured: true, mode, sender: user || 'Resend' };
    } catch (err) {
      return { ok: false, configured: true, mode, sender: user, error: err.message };
    }
  }

  try {
    const t = getTransporter();
    await t.verify();
    return { ok: true, configured: true, mode: 'smtp', sender: user };
  } catch (err) {
    const isTimeout = /timeout|ETIMEDOUT|ECONNREFUSED|ENETUNREACH/i.test(err.message || '');
    const hint = isTimeout
      ? ' (Render free tier blocks outbound SMTP ports 25/465/587. Set EMAIL_WEBHOOK_URL or BREVO_API_KEY to send over HTTPS port 443.)'
      : '';
    return { ok: false, configured: true, mode: 'smtp', sender: user, error: `${err.message}${hint}` };
  }
}

async function sendMail({ to, bcc, subject, text, html, replyTo }) {
  const mode = getTransportMode();
  const { user, webhookUrl, webhookSecret, brevoApiKey, resendApiKey } = getCredentials();

  if (mode === 'test') {
    return { messageId: `test-${Date.now()}`, to, subject };
  }

  if (mode === 'webhook') {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: webhookSecret,
        to,
        bcc,
        replyTo: replyTo || user,
        subject,
        text,
        html
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(data.error || `Email webhook failed with HTTP ${res.status}`);
    }
    return { messageId: data.messageId || `webhook-${Date.now()}` };
  }

  if (mode === 'brevo') {
    const payload = {
      sender: { name: 'PS SkillSift', email: user },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text
    };
    if (Array.isArray(bcc) && bcc.length > 0) {
      payload.bcc = bcc.map(email => ({ email }));
    }
    if (replyTo) {
      payload.replyTo = { email: replyTo };
    }
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': brevoApiKey
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || `Brevo API failed with HTTP ${res.status}`);
    }
    return { messageId: data.messageId || `brevo-${Date.now()}` };
  }

  if (mode === 'resend') {
    const fromEmail = process.env.RESEND_FROM || user || 'onboarding@resend.dev';
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`
      },
      body: JSON.stringify({
        from: `PS SkillSift <${fromEmail}>`,
        to: [to],
        bcc,
        reply_to: replyTo || user,
        subject,
        html,
        text
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || `Resend API failed with HTTP ${res.status}`);
    }
    return { messageId: data.id || `resend-${Date.now()}` };
  }

  const t = getTransporter();
  try {
    return await t.sendMail({
      from: `"PS SkillSift" <${user}>`,
      to,
      bcc,
      replyTo: replyTo || user,
      subject,
      text,
      html
    });
  } catch (err) {
    if (/timeout|ETIMEDOUT|ECONNREFUSED|ENETUNREACH/i.test(err.message || '')) {
      throw new Error(`${err.message}. Render free tier blocks SMTP ports 465/587 — set EMAIL_WEBHOOK_URL (Google Apps Script) or BREVO_API_KEY in Render env vars.`);
    }
    throw err;
  }
}

function parseRecipients(input) {
  const rawList = Array.isArray(input)
    ? input
    : String(input || '').split(/[,;\n]+/);

  const valid = [];
  const invalid = [];
  const seen = new Set();

  for (const item of rawList) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    if (!EMAIL_REGEX.test(clean)) {
      invalid.push(clean);
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      valid.push(clean);
    }
  }

  return { valid, invalid };
}

async function sendAdminEmail({ recipients, subject, message, quizPin, joinUrl, replyTo }) {
  const { valid, invalid } = parseRecipients(recipients);
  if (valid.length === 0) {
    throw new Error('Please provide at least one valid recipient email address.');
  }
  if (valid.length > 50) {
    throw new Error('Free-plan protection: maximum 50 recipients per email send.');
  }

  const cleanSubject = String(subject || '').trim();
  const cleanMessage = String(message || '').trim();
  if (!cleanSubject) throw new Error('Email subject is required.');
  if (!cleanMessage) throw new Error('Email message is required.');

  const { user } = getCredentials();
  const escapedMsgHtml = escapeHtml(cleanMessage).replace(/\n/g, '<br/>');

  let extraHtml = '';
  let extraText = '';
  if (quizPin || joinUrl) {
    extraHtml = `
      <div style="margin-top: 20px; padding: 16px; background: rgba(255,255,255,0.08); border-radius: 10px; border: 1px solid rgba(255,218,107,0.35);">
        ${quizPin ? `<div style="font-size: 13px; color: #d0c7e2;">GAME PIN</div><div style="font-size: 28px; font-weight: 900; color: #ffda6b; letter-spacing: 3px;">${escapeHtml(quizPin)}</div>` : ''}
        ${joinUrl ? `<div style="margin-top: 10px;"><a href="${escapeHtml(joinUrl)}" style="display: inline-block; background: #26890c; color: #fff; padding: 10px 18px; border-radius: 8px; text-decoration: none; font-weight: 700;">Join Live Quiz</a></div>` : ''}
      </div>
    `;
    extraText = `\n${quizPin ? `Game PIN: ${quizPin}\n` : ''}${joinUrl ? `Join Link: ${joinUrl}\n` : ''}`;
  }

  const html = buildBrandedHtml({
    title: cleanSubject,
    bodyHtml: `<p style="margin: 0;">${escapedMsgHtml}</p>${extraHtml}`
  });

  const info = await sendMail({
    to: valid.length === 1 ? valid[0] : user,
    bcc: valid.length > 1 ? valid : undefined,
    subject: cleanSubject,
    text: `${cleanMessage}${extraText}`,
    html,
    replyTo
  });

  return {
    messageId: info.messageId,
    sentCount: valid.length,
    recipients: valid,
    ignoredInvalid: invalid
  };
}

async function sendSignupOtpEmail(applicantEmail, otp) {
  if (!isConfigured()) {
    throw new Error('Email service is not configured on the server.');
  }

  const otpHtml = buildBrandedHtml({
    title: 'Verify Your Email Address',
    bodyHtml: `
      <p style="margin: 0 0 12px;">Use the verification code below to verify your email (<strong>${escapeHtml(applicantEmail)}</strong>) and request account access on <strong>PS SkillSift</strong>:</p>
      <div style="margin: 18px 0; padding: 18px; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,218,107,0.45); border-radius: 12px; text-align: center;">
        <div style="font-size: 12px; letter-spacing: 1.5px; color: #d0c7e2; margin-bottom: 6px;">VERIFICATION OTP</div>
        <div style="font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #ffda6b;">${escapeHtml(otp)}</div>
      </div>
      <p style="margin: 0 0 8px; font-size: 14px; color: #d0c7e2;">This OTP expires in <strong>10 minutes</strong>.</p>
      <p style="margin: 0; font-size: 13px; color: #b8aed0;">If you did not request this code, you can safely ignore this email.</p>
    `
  });

  return sendMail({
    to: applicantEmail,
    subject: 'PS SkillSift — Email Verification OTP',
    text: `Your PS SkillSift verification OTP is: ${otp}\n\nThis code expires in 10 minutes.`,
    html: otpHtml
  });
}

async function sendAdminAccessRequestEmail(applicantEmail) {
  if (!isConfigured()) return;
  const { user: senderEmail } = getCredentials();
  const adminRecipient = (process.env.ADMIN_NOTIFY_EMAIL || process.env.ADMIN_EMAIL || senderEmail || '').trim();
  const clientUrl = (process.env.CLIENT_URL || 'https://game-client-eight.vercel.app').replace(/\/+$/, '');

  // Notify applicant that their verified request is pending admin approval
  const applicantHtml = buildBrandedHtml({
    title: 'Access Request Submitted',
    bodyHtml: `
      <p style="margin: 0 0 12px;">Your email <strong>${escapeHtml(applicantEmail)}</strong> has been verified and your account access request has been submitted.</p>
      <p style="margin: 0;">The Admin has been notified and will review your request shortly. You will be able to sign in once your account is approved.</p>
    `
  });

  await sendMail({
    to: applicantEmail,
    subject: 'PS SkillSift — Access Request Submitted',
    text: `Your email (${applicantEmail}) is verified and your PS SkillSift account access request is pending Admin approval.`,
    html: applicantHtml
  }).catch(err => console.warn('[Email] Applicant access request confirmation failed:', err.message));

  // Notify Admin that someone requested account access
  if (adminRecipient && EMAIL_REGEX.test(adminRecipient)) {
    const adminHtml = buildBrandedHtml({
      title: 'New Account Access Request',
      bodyHtml: `
        <p style="margin: 0 0 12px;">Someone has verified their email via OTP and requested account access on <strong>PS SkillSift</strong>:</p>
        <div style="margin: 14px 0 18px; padding: 14px 16px; background: rgba(255,255,255,0.08); border-radius: 10px; border: 1px solid rgba(255,218,107,0.35);">
          <div style="font-size: 12px; color: #d0c7e2; text-transform: uppercase;">Applicant Email</div>
          <div style="font-size: 18px; font-weight: 800; color: #ffda6b; margin-top: 4px;">${escapeHtml(applicantEmail)}</div>
        </div>
        <p style="margin: 0 0 16px;">Log in to the Admin Dashboard to approve or reject this access request.</p>
        <a href="${escapeHtml(clientUrl)}/#/login" style="display: inline-block; background: #26890c; color: #ffffff; padding: 10px 20px; border-radius: 8px; text-decoration: none; font-weight: 700;">Review in Admin Dashboard</a>
      `
    });

    await sendMail({
      to: adminRecipient,
      subject: `PS SkillSift — New Access Request: ${applicantEmail}`,
      text: `${applicantEmail} verified their email and requested account access on PS SkillSift.\n\nReview in Admin Dashboard: ${clientUrl}/#/login`,
      html: adminHtml
    }).catch(err => console.warn('[Email] Admin access request notification failed:', err.message));
  }
}

async function sendSignupEmails(applicantEmail) {
  return sendAdminAccessRequestEmail(applicantEmail);
}

async function sendAccountStatusEmail(userEmail, status) {
  if (!isConfigured()) return;
  const clientUrl = (process.env.CLIENT_URL || 'https://game-client-eight.vercel.app').replace(/\/+$/, '');
  const isApproved = status === 'approved';

  const subject = isApproved
    ? 'PS SkillSift — Your Admin Account is Approved!'
    : `PS SkillSift — Account Status Updated (${status})`;

  const bodyHtml = isApproved
    ? `
      <p style="margin: 0 0 12px;">Great news! Your admin account (<strong>${escapeHtml(userEmail)}</strong>) has been <strong>approved</strong> by the Super Admin.</p>
      <p style="margin: 0 0 18px;">You can now log in, create quizzes, and host live sessions.</p>
      <a href="${escapeHtml(clientUrl)}/#/login" style="display: inline-block; background: #26890c; color: #ffffff; padding: 10px 20px; border-radius: 8px; text-decoration: none; font-weight: 700;">Sign In to Admin Hub</a>
    `
    : `
      <p style="margin: 0;">Your admin account (<strong>${escapeHtml(userEmail)}</strong>) status was updated to <strong>${escapeHtml(status)}</strong>.</p>
    `;

  const text = isApproved
    ? `Your PS SkillSift admin account (${userEmail}) is approved! Sign in at ${clientUrl}/#/login`
    : `Your PS SkillSift admin account (${userEmail}) status was updated to: ${status}.`;

  await sendMail({
    to: userEmail,
    subject,
    text,
    html: buildBrandedHtml({
      title: isApproved ? 'Account Approved' : 'Account Status Update',
      bodyHtml
    })
  }).catch(err => console.warn('[Email] Status notification failed:', err.message));
}

async function sendSessionReportEmail({ recipients, session, players = [] }) {
  const { valid } = parseRecipients(recipients);
  if (valid.length === 0) {
    throw new Error('Please provide at least one valid recipient email address.');
  }
  if (valid.length > 25) {
    throw new Error('Free-plan protection: maximum 25 recipients for report emails.');
  }

  const topPlayers = players.slice(0, 20);
  const rowsHtml = topPlayers.length === 0
    ? '<tr><td colspan="4" style="padding: 10px; color: #d0c7e2;">No participants recorded.</td></tr>'
    : topPlayers.map((p, idx) => `
      <tr>
        <td style="padding: 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.1);">#${idx + 1}</td>
        <td style="padding: 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.1); font-weight: 700;">${escapeHtml(p.nickname)}</td>
        <td style="padding: 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.1); color: #ffda6b; font-weight: 800;">${p.score || 0}</td>
        <td style="padding: 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.1);">${p.streak || 0}</td>
      </tr>
    `).join('');

  const bodyHtml = `
    <p style="margin: 0 0 12px;">Quiz: <strong>${escapeHtml(session.quiz_title)}</strong> (PIN: <strong>${escapeHtml(session.pin)}</strong>)</p>
    <p style="margin: 0 0 16px;">Total Participants: <strong>${players.length}</strong></p>
    <table style="width: 100%; border-collapse: collapse; font-size: 14px; background: rgba(255,255,255,0.05); border-radius: 8px; overflow: hidden;">
      <thead>
        <tr style="background: rgba(255,255,255,0.12); text-align: left;">
          <th style="padding: 8px 10px;">Rank</th>
          <th style="padding: 8px 10px;">Player</th>
          <th style="padding: 8px 10px;">Score</th>
          <th style="padding: 8px 10px;">Streak</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;

  const textLines = [
    `PS SkillSift Session Report: ${session.quiz_title} (PIN: ${session.pin})`,
    `Total Participants: ${players.length}`,
    '',
    ...topPlayers.map((p, idx) => `#${idx + 1} ${p.nickname} - ${p.score || 0} pts (streak ${p.streak || 0})`)
  ];

  const { user } = getCredentials();
  const info = await sendMail({
    to: valid.length === 1 ? valid[0] : user,
    bcc: valid.length > 1 ? valid : undefined,
    subject: `PS SkillSift Report: ${session.quiz_title} (PIN ${session.pin})`,
    text: textLines.join('\n'),
    html: buildBrandedHtml({
      title: `Session Report: ${session.quiz_title}`,
      bodyHtml
    })
  });

  return { messageId: info.messageId, sentCount: valid.length, recipients: valid };
}

module.exports = {
  isConfigured,
  getTransportMode,
  verifyConnection,
  sendMail,
  sendAdminEmail,
  sendSignupOtpEmail,
  sendAdminAccessRequestEmail,
  sendSignupEmails,
  sendAccountStatusEmail,
  sendSessionReportEmail,
  parseRecipients
};
