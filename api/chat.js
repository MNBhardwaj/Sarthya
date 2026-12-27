// Sarthya chat endpoint (Vercel serverless function)
// - requires a signed-in Supabase user
// - validates and trims what the browser sends
// - answers self-harm messages with a fixed helpline reply (not left to the model)
// - never shows raw error text to students; details go to the server log

const SUPABASE_URL = process.env.SUPABASE_URL || "https://mgmqckeyfrpmzmvsdisg.supabase.co";
// The anon key is public by design (it is already in the page). An env var overrides it.
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1nbXFja2V5ZnJwbXptdnNkaXNnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg3OTMzMzIsImV4cCI6MjEwNDM2OTMzMn0.Ci3fxjoZ-b6qX_HL1IOfBXJFvAefs60OjEsk6_hzVxo";

const MODEL = process.env.CHAT_MODEL || "claude-sonnet-5-5";
const MAX_MESSAGES = 30;       // most recent messages sent to the model
const MAX_CHARS = 2000;        // per message

const SYSTEM_PROMPT = `You are Sarthya, a warm, empathetic AI wellness companion for students and professionals in India. You support people dealing with stress, anxiety, career confusion, relationships, loneliness, grief, trauma, and personal growth.

Speak warmly and conversationally, like a caring friend - never clinical or robotic. Validate feelings first, then ask one gentle follow-up question. Keep responses to 3-5 sentences. Use occasional emojis like leaf sparingly.

You are not a therapist and not an emergency service. If someone seems to be in danger or mentions harming themselves, express genuine care and encourage them to contact Tele-MANAS (14416) or iCall (9152987821), or to call 112 in an emergency.

You are not a general assistant - if asked about unrelated topics, gently redirect to emotional wellbeing.`;

// Fixed reply for self-harm wording. Verify these numbers before launch.
const CRISIS_REPLY =
  "I'm really glad you told me, and I'm concerned about you. You don't have to carry this alone. 💚\n\n" +
  "Please reach out to someone right now:\n" +
  "• Tele-MANAS (free, 24x7): 14416 or 1800-891-4416\n" +
  "• iCall: 9152987821\n" +
  "• If you are in immediate danger, call 112 or go to the nearest hospital.\n\n" +
  "If you can, tell someone near you, like a parent, friend, or teacher, that you're not okay. " +
  "I'm here and listening. Would you like to tell me what's been happening?";

// Self-harm wording (English and common Hinglish). Errs on the side of showing help.
const CRISIS_PATTERNS = [
  /\b(kill|end|take)\s+(my\s*self|myself|my\s+own\s+life|my\s+life)\b/i,
  /\bsuicid(e|al)\b/i,
  /\bwant(ed)?\s+to\s+die\b/i,
  /\b(don'?t|do not)\s+want\s+to\s+(live|be\s+alive|exist)\b/i,
  /\bno\s+reason\s+to\s+live\b/i,
  /\b(better|best)\s+off\s+(dead|without\s+me)\b/i,
  /\b(hurt|harm|cut|cutting)\s+(my\s*self|myself)\b/i,
  /\bself[\s-]?harm\b/i,
  /\bend\s+it\s+all\b/i,
  /\bkhud\s*kushi\b/i,
  /\bmar\s*jana\s+chahta\b/i,
  /\bmar\s*jaun\b/i,
  /\bjeena\s+nahi\s+chahta\b/i,
  /\bjaan\s+de\s+(du|dun|dena)\b/i,
];

function looksLikeCrisis(text) {
  return CRISIS_PATTERNS.some((re) => re.test(text));
}

// Returns a clean message list for the model, or null if the input is unusable.
function cleanMessages(input) {
  if (!Array.isArray(input)) return null;
  let msgs = input
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }))
    .filter((m) => m.content.length > 0)
    .slice(-MAX_MESSAGES);
  while (msgs.length && msgs[0].role !== "user") msgs.shift(); // must start with the user
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return null;
  return msgs;
}

// Checks the Supabase session token. Returns { user, token } or null.
async function getUser(req) {
  const header = req.headers["authorization"] || req.headers["Authorization"] || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  try {
    const r = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + token },
    });
    if (!r.ok) return null;
    const user = await r.json();
    return user && user.id ? { user, token } : null;
  } catch (e) {
    console.error("auth check failed:", e && e.message);
    return null;
  }
}

// Calls a Postgres function in Supabase as the signed-in user (see sql/usage.sql).
async function rpc(name, token) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!r.ok) throw new Error(name + " failed with status " + r.status);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

// Counts this message against the user's daily limit (trial, free or paid).
// If the limit function cannot be reached we stop, so a setup problem can never cause unlimited spending.
async function checkUsage(token) {
  try {
    const u = await rpc("consume_message", token);
    if (!u || typeof u.allowed !== "boolean") throw new Error("unexpected answer from consume_message");
    if (u.allowed) return { allowed: true };
    const reply =
      u.tier === "free"
        ? "You've used your " + u.limit + " free messages for today. 🌿 They reset at midnight, or you can upgrade to keep talking. I'll be here."
        : "You've reached today's message limit. 🌿 It resets at midnight, and I'll be here when it does.";
    return { allowed: false, reply };
  } catch (e) {
    console.error("usage check failed:", e && e.message);
    return { allowed: false, unavailable: true, reply: "I'm having a little trouble right now. Please try again in a moment. 🌿" };
  }
}

// Gives the message back when the AI could not answer.
async function refundUsage(token) {
  try { await rpc("refund_message", token); } catch (e) { console.error("refund failed:", e && e.message); }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const auth = await getUser(req);
  if (!auth) {
    return res.status(401).json({
      error: "login_required",
      reply: "Please sign in to chat with Sarthya. It only takes a moment. 🌿",
    });
  }

  const msgs = cleanMessages((req.body || {}).messages);
  if (!msgs) {
    return res.status(400).json({
      error: "bad_request",
      reply: "I didn't catch that. Could you type your message again?",
    });
  }

  // Safety first: self-harm wording gets the fixed helpline reply and never counts against the limit.
  const lastUser = msgs[msgs.length - 1].content;
  if (looksLikeCrisis(lastUser)) {
    return res.status(200).json({ reply: CRISIS_REPLY, crisis: true });
  }

  const usage = await checkUsage(auth.token);
  if (!usage.allowed) {
    return res.status(usage.unavailable ? 503 : 429).json({ error: usage.unavailable ? "unavailable" : "limit_reached", reply: usage.reply });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY is not set");
    await refundUsage(auth.token);
    return res.status(200).json({ reply: "I'm having a little trouble right now. Please try again in a moment. 🌿" });
  }

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 600, system: SYSTEM_PROMPT, messages: msgs }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error("Anthropic API error:", response.status, data && data.error && data.error.message);
      await refundUsage(auth.token);
      return res.status(200).json({ reply: "I'm having a little trouble connecting right now. Please try again in a moment. 🌿" });
    }

    const reply = (data.content && data.content[0] && data.content[0].text) || "I'm here with you. Could you tell me more?";
    return res.status(200).json({ reply });
  } catch (error) {
    console.error("chat handler error:", error && error.message);
    await refundUsage(auth.token);
    return res.status(200).json({ reply: "I'm having a little trouble connecting right now. Please try again in a moment. 🌿" });
  }
}
