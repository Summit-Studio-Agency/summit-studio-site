import { NextResponse } from 'next/server';
import { Resend } from 'resend';
import { getClientIp, hashIp } from '@/lib/ip-hash';
import { checkRateLimit } from '@/lib/rate-limit';
import { SITE } from '@/data/site';

/**
 * POST /api/contact
 *
 * Receives lead submissions from the Contact page and emails them via
 * Resend. Ported from martinez-landscaping's /api/estimate — same
 * honeypot + timing-check + spam-keyword-filter + server-side validation
 * + rate-limiting layering, since that's genuinely good, already-proven
 * spam defense — but simplified for this form's actual shape:
 *
 *   - JSON body, not multipart. The estimate form supports photo
 *     attachments (a landscaping client's customers describing a job);
 *     this form has no use for file uploads, so there's no reason to carry
 *     multipart/FormData parsing, MIME/size validation, or Buffer-building
 *     that would never run.
 *   - New fields relevant to a web-design inquiry (businessName, website,
 *     packageInterest) in place of the estimate form's (service, address).
 *
 * Configure delivery with these env vars (see .env.example):
 *   RESEND_API_KEY, CONTACT_TO_EMAIL, CONTACT_FROM_EMAIL
 * If any are unset, the visitor gets an error (503): a visitor must never be
 * told a message arrived when nobody can receive it.
 *
 * Spam: a filled honeypot gets a silent `ok`; a too-fast submission gets a
 * visible "send again" error; both log why (no personal details). A keyword
 * match is delivered, marked "[Possible spam]", because real prospects use those words ("search engine").
 */

interface ContactPayload {
  name?: string;
  email?: string;
  phone?: string;
  businessName?: string;
  website?: string;
  packageInterest?: string;
  message?: string;
  hp_check?: string; // honeypot — deliberately a name browser autofill won't recognise
  formElapsedMs?: string; // time on the form, measured entirely by the visitor's browser
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_SHORT = 200;
const MAX_MESSAGE = 5000;
const MIN_PHONE_DIGITS = 10;
const MAX_PHONE_DIGITS = 15;
const MIN_SUBMIT_MS = 2000;

const SPAM_PATTERNS = [
  /\bseo\b/i,
  /\bbacklinks?\b/i,
  /link.?building/i,
  /guest.?post/i,
  /digital marketing/i,
  /increase.*traffic/i,
  /boost.*ranking/i,
  /search engine/i,
  /crypto/i,
  /\bnft\b/i,
];

function validate(body: ContactPayload): string | null {
  const name = body.name?.trim() ?? '';
  const email = body.email?.trim() ?? '';
  const phone = body.phone?.trim() ?? '';

  if (!name) return 'Please add your name.';
  if (name.length > MAX_SHORT) return 'Name is too long.';
  if (!email) return 'Please add an email address so we can reach you.';
  if (!EMAIL_RE.test(email)) return 'Please add a valid email address.';
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) {
      return 'Please add a valid phone number.';
    }
  }
  if (email.length > MAX_SHORT || phone.length > MAX_SHORT) return 'That entry is too long.';
  if ((body.businessName?.length ?? 0) > MAX_SHORT) return 'Business name is too long.';
  if ((body.website?.length ?? 0) > MAX_SHORT) return 'Website is too long.';
  if ((body.packageInterest?.length ?? 0) > MAX_SHORT) return 'That entry is too long.';
  if ((body.message?.length ?? 0) > MAX_MESSAGE) return 'Message is too long.';

  return null;
}

// Keyed by hashed IP, same privacy stance as the rest of this file (never
// store/compare the raw address) — guards the paid Resend send against a
// script hammering the endpoint, not real visitors submitting once.
const CONTACT_RATE_LIMIT = { maxRequests: 5, windowMs: 10 * 60 * 1000 }; // 5 per 10 minutes per IP

export async function POST(request: Request) {
  const ipHash = hashIp(getClientIp(request) ?? 'unknown');
  const rateLimit = checkRateLimit(ipHash, CONTACT_RATE_LIMIT);
  if (!rateLimit.allowed) {
    console.warn(`[contact] Rate limit exceeded for ipHash=${ipHash}, retry after ${rateLimit.retryAfterMs}ms.`);
    return NextResponse.json(
      { ok: false, error: `Too many requests. Please wait a few minutes and try again, or email us at ${SITE.email}.` },
      { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } },
    );
  }

  let body: ContactPayload;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body.' }, { status: 400 });
  }
  // Every field the form sends is text. Other keys are ignored, so a tab opened
  // before a deploy (which sends a numeric timestamp) still gets through.
  const TEXT_FIELDS = ['name', 'email', 'phone', 'businessName', 'website', 'packageInterest', 'message', 'hp_check', 'formElapsedMs'] as const;
  if (!body || typeof body !== 'object' || Array.isArray(body) || TEXT_FIELDS.some((k) => body[k] != null && typeof body[k] !== 'string')) {
    return NextResponse.json({ ok: false, error: 'Invalid request body.' }, { status: 400 });
  }

  // Honeypot — silently accept and drop bot submissions.
  if (body.hp_check) {
    console.warn('[contact] Blocked — honeypot field was filled.');
    return NextResponse.json({ ok: true });
  }

  // Time check — reject submissions faster than a human could plausibly fill the form.
  // The browser measures the duration, so the visitor's clock doesn't matter.
  const elapsedMs = body.formElapsedMs ? Number(body.formElapsedMs) : NaN;
  if (Number.isFinite(elapsedMs) && elapsedMs < MIN_SUBMIT_MS) {
    console.warn('[contact] Blocked — submitted too soon after page load.');
    return NextResponse.json({ ok: false, error: 'That was sent very quickly. Please wait a moment, then press send again.' }, { status: 422 });
  }

  const validationError = validate(body);
  if (validationError) {
    return NextResponse.json({ ok: false, error: validationError }, { status: 422 });
  }

  const name = body.name!.trim();
  const email = body.email!.trim();
  const phone = body.phone?.trim() || undefined;
  const businessName = body.businessName?.trim() || undefined;
  const website = body.website?.trim() || undefined;
  const packageInterest = body.packageInterest?.trim() || undefined;

  // Keyword check — marks likely SEO/marketing pitches, never blocks.
  const spamText = `${body.name ?? ''} ${body.email ?? ''} ${body.message ?? ''}`;
  const possibleSpam = SPAM_PATTERNS.some((pattern) => pattern.test(spamText));
  if (possibleSpam) console.warn('[contact] Flagged — message matched spam keyword list; delivering.');

  const apiKey = process.env.RESEND_API_KEY;
  const toEmail = process.env.CONTACT_TO_EMAIL;
  const fromEmail = process.env.CONTACT_FROM_EMAIL;

  if (!apiKey || !toEmail || !fromEmail) {
    const missing = [
      !apiKey && 'RESEND_API_KEY',
      !toEmail && 'CONTACT_TO_EMAIL',
      !fromEmail && 'CONTACT_FROM_EMAIL',
    ].filter(Boolean);
    console.error(`[contact] Resend not configured (missing ${missing.join(', ')}) — message not sent.`);
    return NextResponse.json(
      { ok: false, error: `Your message was not sent. Please email us at ${SITE.email} instead.` },
      { status: 503 },
    );
  }

  const resend = new Resend(apiKey);

  try {
    const { error } = await resend.emails.send({
      from: fromEmail,
      to: toEmail,
      replyTo: email,
      subject: `${possibleSpam ? '[Possible spam] ' : ''}New website inquiry — ${businessName ?? name}`,
      text: [
        ...(possibleSpam ? ['Note: this matched the spam keyword list. It may still be a real prospect.', ''] : []),
        `Name: ${name}`,
        `Email: ${email}`,
        `Phone: ${phone ?? '—'}`,
        `Business: ${businessName ?? '—'}`,
        `Current website: ${website ?? '—'}`,
        `Package interest: ${packageInterest ?? '—'}`,
        '',
        body.message ?? '',
      ].join('\n'),
    });

    if (error) {
      console.error('[contact] Resend rejected the email:', error.message);
      return NextResponse.json(
        { ok: false, error: `Your message was not sent. Please email us at ${SITE.email} instead.` },
        { status: 502 },
      );
    }

    console.info('[contact] Email accepted by Resend.');
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[contact] Failed to reach Resend:', err);
    return NextResponse.json(
      { ok: false, error: `Your message was not sent. Please email us at ${SITE.email} instead.` },
      { status: 502 },
    );
  }
}
