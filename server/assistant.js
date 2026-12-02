/**
 * SIGHTLINE — the conversational assistant.
 *
 * Turns what the user said into a grounded answer about the form that is
 * actually on screen, plus an optional action for the dashboard to carry out.
 *
 * DESIGN NOTE — why this is rules and not a language model:
 * Every sentence Sightline speaks about a form must be traceable to something
 * really present in the page: a label, an input type, a maxlength, a required
 * flag, an option list. A language model would fluently invent why a website
 * wants your date of birth, and a blind user has no way to catch it. So the
 * answers here are composed from the harvested field data, and where the page
 * does not say something — above all WHY information is wanted — Sightline
 * says that it does not know rather than guessing.
 *
 * It never decides to fill anything. It can only propose, and ask.
 */

import { displayName } from './fields.js';

/* ------------------------------------------------------------------ *
 * Utterance matching
 * ------------------------------------------------------------------ */

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').replace(/\s+/g, ' ').trim();

const has = (t, ...words) => words.some((w) => new RegExp(`\\b${w}\\b`).test(t));

/* ------------------------------------------------------------------ *
 * Talking about fields, grounded in what was harvested
 * ------------------------------------------------------------------ */

const EXPECTED_FORMAT = {
  email: 'an address with an at sign in it, like name@example.com',
  tel: 'digits only, and you can include a country code',
  url: 'a web address, starting with https',
  number: 'digits only',
  date: 'a date — the box itself will offer a date picker',
};

/** What the page itself says about how this field should be filled in. */
function formatAdvice(f) {
  const bits = [];
  if (EXPECTED_FORMAT[f.type]) bits.push(`It expects ${EXPECTED_FORMAT[f.type]}.`);
  if (f.tag === 'select') bits.push(`It is a dropdown with ${f.optionCount} choices, so you pick one rather than typing.`);
  if (f.type === 'radio') bits.push('It is a set of choices, and you pick one.');
  if (f.type === 'checkbox') bits.push('It is a tick box.');
  return bits.join(' ');
}

function requiredWord(f) {
  return f.required
    ? 'The site marks this one as required.'
    : 'The site does not mark this one as required, so you can usually leave it blank.';
}

/** The whole explanation of one field, as a spoken paragraph. */
function describeField(f, { withValue = true } = {}) {
  const parts = [`${f.name}.`, f.explanation];
  const fmt = formatAdvice(f);
  if (fmt) parts.push(fmt);
  // fields.js already appends "This field is required." to the explanation of
  // a required field; saying it twice sounds like a stutter when heard.
  if (!/\brequired\b/i.test(f.explanation || '')) parts.push(requiredWord(f));

  if (withValue) {
    if (f.sensitive) {
      parts.push('Sightline will not fill this one, and has not read it.');
    } else if (f.status === 'filled') {
      parts.push('It is already filled in.');
    } else if (f.fillable && f.value) {
      parts.push(`From your profile, Sightline would enter: ${speakValue(f)}. Say approve to allow that.`);
    } else if (f.status === 'missing') {
      parts.push('Your profile has nothing saved for this, so you would need to type it yourself.');
    }
  }
  return parts.filter(Boolean).join(' ');
}

/** Read a value aloud in a way that makes sense when heard, not seen. */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

function speakValue(f) {
  const v = String(f.optionText || f.value || '');
  if (!v) return 'nothing';

  // "1998-04-17" heard as digits is meaningless; say it the way a person would.
  const iso = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const day = Number(iso[3]);
    const suffix = day % 10 === 1 && day !== 11 ? 'st' : day % 10 === 2 && day !== 12 ? 'nd'
      : day % 10 === 3 && day !== 13 ? 'rd' : 'th';
    return `the ${day}${suffix} of ${MONTHS[Number(iso[2]) - 1] || iso[2]}, ${iso[1]}`;
  }
  if (f.categoryId === 'email') return v.replace('@', ' at ').replace(/\./g, ' dot ');
  if (f.categoryId === 'phone') return v.replace(/\d/g, (d) => `${d} `).trim();
  if (v.length > 140) return `${v.slice(0, 140)}… and the rest of your saved summary`;
  return v;
}

const ordinal = (n) => ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'][n] || `number ${n + 1}`;

/* ------------------------------------------------------------------ *
 * Finding the field the user means
 * ------------------------------------------------------------------ */

function fieldBySid(session, sid) {
  return (session?.fields || []).find((f) => f.sid === sid) || null;
}

/**
 * Words that appear in ordinary questions and must never, on their own, decide
 * which field is meant. Without this, "what is THIS field asking me?" matches
 * a field whose label happens to contain "this" — and Sightline then
 * confidently explains the wrong box to someone who cannot see the mistake.
 */
const STOPWORDS = new Set([
  'this', 'that', 'these', 'those', 'what', 'which', 'field', 'fields', 'box', 'boxes',
  'about', 'asking', 'asks', 'mean', 'means', 'here', 'there', 'they', 'them', 'your',
  'with', 'from', 'have', 'does', 'should', 'would', 'could', 'will', 'need', 'needs',
  'tell', 'explain', 'please', 'sightline', 'form', 'page', 'site', 'website', 'enter',
  'type', 'into', 'value', 'values', 'thing', 'just', 'like', 'want', 'know', 'next',
  'role', 'one', 'me', 'my', 'it', 'is', 'the', 'and', 'for', 'you',
]);

/** Does the user mean "the one I am in", rather than naming a field? */
function isDeictic(t) {
  return /\b(this|that|it|here)\b/.test(t) && !/\b(field|box)\s+(called|named)\b/.test(t);
}

/** Match words in the utterance against field names and categories. */
function fieldByWords(session, text) {
  const t = norm(text);
  let best = null;
  for (const f of session?.fields || []) {
    const name = norm(f.name);
    const cat = norm(f.categoryLabel || '');
    let score = 0;
    // A full label or category present verbatim is a strong, safe signal.
    if (name && name.length > 3 && t.includes(name)) score = name.length + 10;
    else if (cat && cat.length > 3 && t.includes(cat)) score = cat.length + 8;
    else {
      // Otherwise only DISTINCTIVE words count. One is enough — "the password
      // field" must find it — but a stopword like "this" never is, which is
      // what made Sightline describe the wrong box.
      const words = name.split(' ').filter((w) => w.length > 3 && !STOPWORDS.has(w));
      const hits = words.filter((w) => new RegExp(`\\b${w}\\b`).test(t)).length;
      if (hits) score = hits * 4 + (hits === words.length ? 2 : 0);
    }
    if (score && (!best || score > best.score)) best = { f, score };
  }
  return best?.f || null;
}

/**
 * The field the user is most likely talking about right now.
 *
 * If they said "this" or "that", the field they are actually in wins — a
 * pronoun refers to where the cursor is, not to whichever label happens to
 * share a word with the question.
 */
function focusField(session, currentSid, text) {
  const here = fieldBySid(session, currentSid);
  if (here && isDeictic(norm(text))) return here;
  return fieldByWords(session, text) || here || null;
}

/** The next thing worth the user's attention. */
function nextActionable(session) {
  const fields = session?.fields || [];
  return fields.find((f) => f.required && f.status === 'proposed')
    || fields.find((f) => f.status === 'proposed')
    || fields.find((f) => f.required && f.status === 'missing')
    || fields.find((f) => f.status === 'missing')
    || null;
}

const noPage = 'No page is connected yet. Open a website with a form in Chrome, click the Sightline icon, and press "Use my open dashboard session". Then I can read the form for you.';

/* ------------------------------------------------------------------ *
 * Intents
 *
 * Each has a `match` over the normalised utterance and a `respond` that
 * builds the answer from the live session. Order matters: the first match
 * with the highest priority wins.
 * ------------------------------------------------------------------ */

const INTENTS = [
  {
    id: 'stop', priority: 100,
    match: (t) => has(t, 'stop', 'quiet', 'shut up', 'be quiet', 'silence') && !has(t, 'stop filling'),
    respond: () => ({ say: '', caption: 'Stopped.', action: { type: 'stop' } }),
  },
  {
    id: 'repeat', priority: 95,
    match: (t) => has(t, 'repeat', 'again', 'say that again', 'pardon', 'what did you say'),
    respond: () => ({ say: '', caption: 'Repeating that.', action: { type: 'repeat' } }),
  },
  {
    id: 'slower', priority: 95,
    match: (t) => has(t, 'slower', 'slow down') || /speak.*slow/.test(t),
    respond: () => ({ say: 'I will speak more slowly.', action: { type: 'rate', value: -0.15 } }),
  },
  {
    id: 'faster', priority: 95,
    match: (t) => has(t, 'faster', 'speed up', 'quicker') || /speak.*fast/.test(t),
    respond: () => ({ say: 'I will speak a little faster.', action: { type: 'rate', value: 0.15 } }),
  },

  {
    id: 'greeting', priority: 80,
    match: (t) => /^(hello|hi|hey|good (morning|afternoon|evening))\b/.test(t) || /^(hello|hi|hey) sightline/.test(t),
    respond: (s) => ({
      say: s?.extensionConnected && s?.summary
        ? `Hello. I can see a form on ${s.host}, with ${s.summary.total} fields. Ask me to explain the page, or any field on it.`
        : 'Hello. I am Sightline. Ask me what I can do, or connect a page and I will read the form for you.',
    }),
  },
  {
    id: 'capabilities', priority: 78,
    match: (t) => /what can you do|who are you|what are you|how (do|can) you help|what do you do/.test(t),
    respond: () => ({
      say: 'I read the form on the page you are visiting and explain each field in plain language. '
        + 'I can tell you which fields are required, what format they expect, and what I would enter from your profile. '
        + 'I never type anything until you approve it, I never submit a form, and I never touch passwords, one-time codes or payment details. '
        + 'You can ask me to explain this page, explain a field, say what is next, or approve a value.',
    }),
  },
  {
    id: 'safety', priority: 78,
    // A question ABOUT safety — not an instruction that happens to contain the
    // word "password". "Approve the password field" must reach approve_field.
    match: (t) => /\b(safe|safety|privacy|secure|private|my data)\b/.test(t)
      && !/\b(field|box|approve|fill|enter|explain|what is|skip|undo)\b/.test(t),
    respond: () => ({
      say: 'Your profile stays on this machine for this session only and is never written to Sightline\'s database. '
        + 'I will never fill a password, a one-time code, a card number, a security code or a government identity number — '
        + 'those are blocked in the code, not just hidden. I never submit a form. You press submit yourself when you are ready.',
    }),
  },

  {
    id: 'describe_page', priority: 70,
    match: (t) => /(explain|describe|what is|what'?s|tell me about|read|summar).*(this )?(page|form|website|site|screen)/.test(t)
      || /what.*(on|is) (this|the) (page|form)/.test(t),
    respond: (s) => {
      if (!s?.summary) return { say: noPage };
      const m = s.summary;
      const req = (s.fields || []).filter((f) => f.required).length;
      const bits = [
        `This is ${s.pageTitle ? `“${s.pageTitle}”` : 'a form'} on ${s.host}.`,
        `It has ${m.total} fields${req ? `, ${req} of them required` : ''}.`,
      ];
      if (m.proposed) bits.push(`${m.proposed} of them I can fill from your profile, once you approve.`);
      const yours = m.missing + m.unmatched;
      if (yours) bits.push(yours === 1 ? 'One you would need to fill yourself.' : `${yours} you would need to fill yourself.`);
      if (m.blocked) {
        bits.push(m.blocked === 1
          ? 'One is protected — a password, a code or an agreement — and I will not touch it.'
          : `${m.blocked} are protected — passwords, codes or agreements — and I will not touch them.`);
      }
      bits.push('Ask me to explain any field, or say what is next.');
      return { say: bits.join(' ') };
    },
  },
  {
    id: 'list_fields', priority: 68,
    match: (t) => /(list|name|what are|read out|go through).*(the )?(fields|boxes|questions)/.test(t),
    respond: (s) => {
      if (!s?.fields?.length) return { say: noPage };
      const names = s.fields.slice(0, 12).map((f, i) => `${ordinal(i)}, ${f.name}${f.required ? ', required' : ''}`);
      const more = s.fields.length > 12 ? ` And ${s.fields.length - 12} more.` : '';
      return { say: `The form has these fields. ${names.join('. ')}.${more} Ask me about any one of them.` };
    },
  },
  {
    id: 'next_field', priority: 66,
    match: (t) => /(what|which).*(next|now)|what should i (enter|fill|do) next|move on|next field/.test(t),
    respond: (s) => {
      if (!s?.fields?.length) return { say: noPage };
      const f = nextActionable(s);
      if (!f) return { say: 'There is nothing left for me to suggest. Every field I could help with is done.' };
      return { say: `The next one is ${describeField(f)}`, action: { type: 'focusField', sid: f.sid } };
    },
  },

  {
    id: 'why_field', priority: 64,
    match: (t) => /\bwhy\b/.test(t) && /(need|want|ask|asking|require|collect)/.test(t),
    respond: (s, ctx) => {
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      if (!f) return { say: 'I am not sure which field you mean. Say its name, or click into it and ask again.' };
      // Deliberately refuses to invent a motive. This is the honest answer.
      return {
        say: `${f.name}. The page does not say why it wants this, and I will not guess. `
          + `What I can tell you is what it is asking for: ${f.explanation} `
          + `${requiredWord(f)} `
          + 'If you want the real reason, the site\'s own privacy notice is the place it has to be written down.',
      };
    },
  },
  {
    id: 'format_field', priority: 62,
    match: (t) => /(format|how should i|how do i (write|enter|type)|what should it look like|example)/.test(t),
    respond: (s, ctx) => {
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      if (!f) return { say: 'Which field do you mean? Say its name, or click into it and ask again.' };
      const fmt = formatAdvice(f);
      const len = f.tag === 'select' ? '' : '';
      return {
        say: fmt
          ? `${f.name}. ${fmt} ${len}`.trim()
          : `${f.name} is an ordinary text box. The page does not state a required format, so write it the way you normally would.`,
      };
    },
  },
  {
    id: 'required_check', priority: 62,
    match: (t) => /(required|optional|do i have to|must i|mandatory|can i skip|necessary)/.test(t),
    respond: (s, ctx) => {
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      if (f) return { say: `${f.name}. ${requiredWord(f)}` };
      if (!s?.fields?.length) return { say: noPage };
      const req = s.fields.filter((x) => x.required);
      return {
        say: req.length
          ? `${req.length} fields are required on this form: ${req.slice(0, 8).map((x) => x.name).join(', ')}.`
          : 'The page does not mark any field as required.',
      };
    },
  },
  {
    id: 'proposed_value', priority: 60,
    match: (t) => /(what (would|will) you (enter|put|fill|type)|what value|your suggestion|what are you going to)/.test(t),
    respond: (s, ctx) => {
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      if (!f) return { say: 'Which field do you mean? Say its name, or click into it and ask again.' };
      if (f.sensitive) return { say: `${f.name} is protected. I will not enter anything there, and I have not read it.` };
      if (!f.value) return { say: `I have nothing to suggest for ${f.name}. Your profile does not have it saved.` };
      return {
        say: `For ${f.name} I would enter: ${speakValue(f)}. Say approve to allow that, or say skip to leave it.`,
        action: { type: 'focusField', sid: f.sid },
      };
    },
  },
  {
    id: 'explain_field', priority: 55,
    match: (t) => /(what|explain|tell me|mean|asking|about).*(this |that |the )?(field|box|question|input|one)/.test(t)
      || /^(what is|what'?s) (this|that)\b/.test(t)
      || /explain .+/.test(t),
    respond: (s, ctx) => {
      if (!s?.fields?.length) return { say: noPage };
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      if (!f) {
        return {
          say: 'I am not sure which field you mean. You can say its name — for example, explain the email field — '
            + 'or click into a box on the page and ask again.',
        };
      }
      return { say: describeField(f), action: { type: 'focusField', sid: f.sid } };
    },
  },

  /* ---- actions that change something: proposed here, carried out by the UI ---- */
  {
    id: 'approve_all', priority: 52,
    match: (t) => /(approve|accept|yes).*(all|everything)|fill (them |it )?all|approve everything/.test(t),
    respond: (s) => {
      const n = (s?.fields || []).filter((f) => f.fillable && !f.sensitive).length;
      if (!n) return { say: 'There is nothing safe for me to fill on this page yet.' };
      return {
        say: `That is ${n} fields. I will mark them approved. Say fill to enter them, and nothing will be submitted.`,
        action: { type: 'approveAll' },
      };
    },
  },
  {
    id: 'approve_field', priority: 50,
    match: (t) => /^(approve|accept|ok|okay|yes|go ahead|do it|sounds good)\b/.test(t) || /\bapprove\b/.test(t),
    respond: (s, ctx) => {
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      if (!f) return { say: 'Which field should I approve? Say its name, or ask me what is next.' };
      if (f.sensitive) return { say: `I cannot approve ${f.name}. It is protected, and that cannot be overridden.` };
      if (!f.value) return { say: `I have no value to approve for ${f.name}.` };
      return {
        say: `Approved ${f.name}, with: ${speakValue(f)}. Say fill when you want it entered.`,
        action: { type: 'approve', sid: f.sid },
      };
    },
  },
  {
    id: 'fill', priority: 50,
    match: (t) => /^(fill|enter|type)\b/.test(t) || /fill (it|them|the form|in)/.test(t),
    respond: (s) => {
      const n = (s?.fields || []).filter((f) => f.approved).length;
      if (!n) return { say: 'Nothing is approved yet. Approve a value first, and I will enter it.' };
      return { say: `Filling ${n} approved ${n === 1 ? 'field' : 'fields'} now. I will not submit the form.`, action: { type: 'fill' } };
    },
  },
  {
    id: 'undo', priority: 50,
    match: (t) => /\b(undo|revert|take it back|put it back|clear that)\b/.test(t),
    respond: (s) => (s?.canUndo
      ? { say: 'Undoing. The page will go back to how it was.', action: { type: 'undo' } }
      : { say: 'There is nothing to undo yet.' }),
  },
  {
    id: 'skip', priority: 48,
    match: (t) => /^(skip|no|leave it|not that|cancel)\b/.test(t),
    respond: (s, ctx) => {
      const f = focusField(s, ctx.currentFieldSid, ctx.text);
      return {
        say: f ? `Leaving ${f.name} alone.` : 'All right.',
        action: f ? { type: 'unapprove', sid: f.sid } : null,
      };
    },
  },

  {
    id: 'profile', priority: 45,
    match: (t) => /(my profile|my details|what do you know about me|my information)/.test(t),
    respond: (s) => (s?.profileFieldCount
      ? {
        say: `Your profile has ${s.profileFieldCount} details saved for this session only. `
          + 'They are held in this browser and in the server\'s memory, never written to disk, and discarded when you press stop.',
      }
      : { say: 'You have not entered a profile yet. Fill one in on the first step, and I can suggest values from it.' }),
  },
  {
    id: 'help', priority: 40,
    match: (t) => /\b(help|what can i say|commands|options)\b/.test(t),
    respond: () => ({
      say: 'You can say: explain this page. Explain this field. What is next. Why do they need this. '
        + 'What would you enter. Approve. Fill. Undo. Repeat that. Speak slower. Or stop.',
    }),
  },
];

/* ------------------------------------------------------------------ *
 * The entry point
 * ------------------------------------------------------------------ */

/**
 * @param {string} text          what the user said or typed
 * @param {object} session       the live session (fields, summary, host…)
 * @param {object} opts          { currentFieldSid }
 * @returns {{intent, say, caption, action, fieldSid}}
 */
export function respond(text, session, opts = {}) {
  const raw = String(text || '').trim();
  const t = norm(raw);

  if (!t) {
    return { intent: 'empty', say: 'I did not catch that. Try again, or type it instead.', action: null };
  }

  const ctx = { text: raw, currentFieldSid: opts.currentFieldSid || session?.currentFieldSid || null };

  const hit = INTENTS
    .filter((i) => { try { return i.match(t); } catch { return false; } })
    .sort((a, b) => b.priority - a.priority)[0];

  if (!hit) {
    // Last resort: if they named a field, explain it. Otherwise say so plainly.
    const f = fieldByWords(session, raw);
    if (f) return { intent: 'explain_field', say: describeField(f), action: { type: 'focusField', sid: f.sid } };
    return {
      intent: 'unknown',
      say: 'I did not understand that. I can explain this page, explain a field, tell you what is next, '
        + 'or approve and fill a value. Say help to hear the full list.',
      action: null,
    };
  }

  const out = hit.respond(session, ctx) || {};
  return {
    intent: hit.id,
    say: out.say ?? '',
    caption: out.caption ?? out.say ?? '',
    action: out.action ?? null,
  };
}

/** Everything the user could say, for the on-screen help. */
export const EXAMPLES = [
  'Explain this page',
  'What is this field asking me?',
  'Why do they need this?',
  'What should I enter next?',
  'What would you put there?',
  'Is it required?',
  'Approve',
  'Fill it in',
  'Undo that',
  'Speak slower',
];
