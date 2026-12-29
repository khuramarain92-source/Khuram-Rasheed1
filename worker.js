// Smart Learner Academy website worker.
//
// The site itself is plain static files, served by Cloudflare's asset handler.
// This script only runs for /api/* (see run_worker_first in wrangler.jsonc):
// the admission form posts to /api/lead, and the enquiry is forwarded to the
// academy's WhatsApp through CallMeBot (https://www.callmebot.com).
//
// Settings, as secrets in the Cloudflare dashboard (Worker > Settings >
// Variables and Secrets), so they never appear in this public repo:
//   CALLMEBOT_PHONE   the WhatsApp number that activated CallMeBot and receives
//                     the enquiries, with country code, e.g. +923001234567
//   CALLMEBOT_APIKEY  the key CallMeBot sent to that WhatsApp number
//   CALLMEBOT_URL     optional, only for local testing against a mock server

const COURSES = [
  'AI for Everyone', 'AI Video Creator', 'Graphic Design with AI',
  'YouTube and Social Media Growth', 'Freelancing with AI', 'Kids AI and Computer Club',
  'CIT and DIT', 'Mobile Videography with AI', 'Photography with AI Editing',
  'Creator Bundle', 'Career Bundle', 'School tuition', 'Matric crash course', 'Weekend workshops',
];
const SOON = ['Mobile Videography with AI', 'Photography with AI Editing'];
const WANTS = { ask: 'Course details and admission', demo: 'A free demo class' };
const SLOTS = ['Any time', 'Morning', 'Afternoon', 'Evening'];

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

// Trim, cap the length and drop control characters (keeping line breaks).
const clean = (value, max) => String(value ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
  .trim()
  .slice(0, max);

// Pakistani numbers may be typed as 0300 1234567, 300 1234567, +92 300 1234567
// or 0092 300 1234567; numbers from other countries need their country code.
// Returns digits with the country code (923001234567), or null if not a number.
export function normalizePhone(value) {
  const typed = String(value ?? '').trim();
  let digits = typed.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (!typed.startsWith('+') && /^03\d{9}$/.test(digits)) digits = '92' + digits.slice(1);
  else if (!typed.startsWith('+') && /^3\d{9}$/.test(digits)) digits = '92' + digits;
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : null;
}

const showPhone = d => d.startsWith('92') && d.length === 12
  ? `+92 ${d.slice(2, 5)} ${d.slice(5)}` : `+${d}`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/lead') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
      try {
        return await lead(request, env, url);
      } catch (err) {
        console.error('lead failed:', err && err.message);
        return json({ ok: false, error: 'server' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};

async function lead(request, env, url) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return json({ ok: false, error: 'origin' }, 403);

  const raw = await request.text();
  if (raw.length > 5000) return json({ ok: false, error: 'size' }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad_request' }, 400); }
  if (!data || typeof data !== 'object') return json({ ok: false, error: 'bad_request' }, 400);

  // Bots: the hidden "website" field is filled in, or the form was sent less than
  // three seconds after the page opened. Answer as if it worked and send nothing.
  if (clean(data.website, 200) || !(Number(data.ms) >= 3000)) return json({ ok: true });

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (env.LEAD_LIMIT) {
    const { success } = await env.LEAD_LIMIT.limit({ key: ip });
    if (!success) return json({ ok: false, error: 'too_many' }, 429);
  }

  const name = clean(data.name, 60);
  const phone = normalizePhone(clean(data.phone, 30));
  const want = clean(data.want, 10);
  const course = clean(data.course, 60);
  const slot = clean(data.slot, 20);
  const message = clean(data.msg, 500);
  if (!name) return json({ ok: false, error: 'name' }, 400);
  if (!phone) return json({ ok: false, error: 'phone' }, 400);
  if (!WANTS[want] || !COURSES.includes(course) || !SLOTS.includes(slot)) {
    return json({ ok: false, error: 'choice' }, 400);
  }

  if (!env.CALLMEBOT_APIKEY || !env.CALLMEBOT_PHONE) {
    console.error('CallMeBot is not set up: add the CALLMEBOT_PHONE and CALLMEBOT_APIKEY secrets');
    return json({ ok: false, error: 'not_configured' }, 503);
  }

  const text = [
    '🎓 *New enquiry from the website*',
    `*Name:* ${name}`,
    `*WhatsApp:* ${showPhone(phone)}`,
    `*Wants:* ${SOON.includes(course) ? 'Tell me when admission opens' : WANTS[want]}`,
    `*Course:* ${course}`,
    `*Best time:* ${slot}`,
    message ? `*Message:* ${message}` : '',
    `Reply: https://wa.me/${phone}`,
  ].filter(Boolean).join('\n');

  const api = new URL(env.CALLMEBOT_URL || 'https://api.callmebot.com/whatsapp.php');
  api.searchParams.set('phone', env.CALLMEBOT_PHONE);
  api.searchParams.set('text', text);
  api.searchParams.set('apikey', env.CALLMEBOT_APIKEY);

  let res;
  try {
    res = await fetch(api, { signal: AbortSignal.timeout(15000) });
  } catch (err) {
    console.error('CallMeBot unreachable:', err && err.message);
    return json({ ok: false, error: 'send' }, 502);
  }
  const reply = (await res.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  // CallMeBot answers in plain words; a bad key or a blocked number says so.
  if (!res.ok || /invalid|error|not allowed|blocked|wrong/i.test(reply)) {
    console.error('CallMeBot refused:', res.status, reply.slice(0, 200));
    return json({ ok: false, error: 'send' }, 502);
  }
  console.log('Enquiry sent to WhatsApp, CallMeBot status', res.status);
  return json({ ok: true });
}
