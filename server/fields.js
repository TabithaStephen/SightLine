/**
 * SIGHTLINE — Field Intelligence Engine
 *
 * Takes raw DOM field descriptors harvested from an untrusted external page and
 * produces, for each field:
 *   - a category (what this field is actually asking for)
 *   - a confidence score
 *   - a plain-language explanation written for screen-reader narration
 *   - a proposed value drawn from the user's local profile
 *   - a safety verdict (sensitive fields are hard-blocked, never fillable)
 *
 * Everything here is deterministic and runs offline. No page content is ever
 * trusted as an instruction — it is only ever matched as data.
 */

/* ------------------------------------------------------------------ *
 * 1. SAFETY — fields Sightline must never fill, under any condition.
 * ------------------------------------------------------------------ */

const SENSITIVE_RULES = [
  { re: /\b(password|passwd|pwd|passphrase)\b/i, reason: 'a password' },
  { re: /\b(otp|one[\s_-]?time|verification[\s_-]?code|auth[\s_-]?code|2fa|mfa|sms[\s_-]?code)\b/i, reason: 'a one-time security code' },
  { re: /\b(cvv|cvc|csc|card[\s_-]?(code|security)|security[\s_-]?code)\b/i, reason: 'a card security code' },
  { re: /\b(card[\s_-]?number|cardnum|ccnum|credit[\s_-]?card|debit[\s_-]?card|pan)\b/i, reason: 'a payment card number' },
  { re: /\b(expir|exp[\s_-]?(date|month|year)|valid[\s_-]?thru)\b/i, reason: 'a card expiry date' },
  { re: /\b(iban|swift|routing|account[\s_-]?number|sort[\s_-]?code|upi|vpa)\b/i, reason: 'bank account details' },
  { re: /\b(aadhaar|aadhar|uidai)\b/i, reason: 'an Aadhaar number' },
  { re: /\b(passport|visa[\s_-]?number)\b/i, reason: 'a passport number' },
  { re: /\b(ssn|social[\s_-]?security|national[\s_-]?id|nid|pan[\s_-]?card|tax[\s_-]?id|tin)\b/i, reason: 'a government identity number' },
  // "PIN code" in India means the postal code, so exempt postal wording.
  { re: /\b(pin|mpin|atm)\b/i,
    unless: /\b(zip|zipcode|postal|postcode|post[\s_-]?code|pin[\s_-]?code|area)\b/i,
    reason: 'a PIN' },
  { re: /\b(secret|token|api[\s_-]?key|private[\s_-]?key|seed[\s_-]?phrase|mnemonic)\b/i, reason: 'a secret credential' },
  { re: /\b(security[\s_-]?question|mother'?s?[\s_-]?maiden)\b/i, reason: 'a security question' },
  { re: /\b(licen[cs]e[\s_-]?(number|no)|driver'?s?[\s_-]?licen[cs]e)\b/i, reason: 'a licence number' },
];

const SENSITIVE_INPUT_TYPES = new Set(['password']);
const SENSITIVE_AUTOCOMPLETE = /^(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)$/i;

/* ------------------------------------------------------------------ *
 * 2. CATEGORIES — what a field can be, and how we recognise it.
 *
 * `kw` entries are matched against the field's searchable text (label,
 * name, id, placeholder, aria-label, autocomplete). `weight` lets strong,
 * unambiguous signals outrank generic ones.
 * ------------------------------------------------------------------ */

const CATEGORIES = [
  {
    id: 'fullName', label: 'Full name', profileKey: 'fullName',
    autocomplete: ['name'],
    kw: [[/\b(full[\s_-]?name|your[\s_-]?name|legal[\s_-]?name|name[\s_-]?in[\s_-]?full|applicant[\s_-]?name|candidate[\s_-]?name)\b/i, 9], [/^name$/i, 6], [/\bname\b/i, 2]],
    explain: 'Your full name, as you would write it on an official document.',
  },
  {
    id: 'firstName', label: 'First name', profileKey: 'firstName',
    autocomplete: ['given-name'],
    kw: [[/\b(first[\s_-]?name|given[\s_-]?name|fname|forename|christian[\s_-]?name)\b/i, 10], [/^(first|given)$/i, 7]],
    explain: 'Your first name only — the name your friends would call you.',
  },
  {
    id: 'middleName', label: 'Middle name', profileKey: 'middleName',
    autocomplete: ['additional-name'],
    kw: [[/\b(middle[\s_-]?(name|initial)|mname)\b/i, 10]],
    explain: 'Your middle name, if you have one. It is usually optional.',
  },
  {
    id: 'lastName', label: 'Last name', profileKey: 'lastName',
    autocomplete: ['family-name'],
    kw: [[/\b(last[\s_-]?name|family[\s_-]?name|surname|lname|sur[\s_-]?name)\b/i, 10], [/^(last|family)$/i, 7]],
    explain: 'Your last name, also called your surname or family name.',
  },
  {
    id: 'email', label: 'Email address', profileKey: 'email',
    autocomplete: ['email'], inputTypes: ['email'],
    kw: [[/\b(e[\s_-]?mail|email[\s_-]?address|mail[\s_-]?id)\b/i, 10]],
    explain: 'Your email address. The site will use this to contact you.',
    validate: (v) => /^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(v) || 'that does not look like a complete email address',
  },
  {
    id: 'emailConfirm', label: 'Confirm email', profileKey: 'email',
    inputTypes: ['email'],
    kw: [[/\b(confirm|repeat|re[\s_-]?enter|verify)\b.*\b(e[\s_-]?mail)\b/i, 16], [/\b(e[\s_-]?mail)\b.*\b(confirm|again|verification)\b/i, 16]],
    explain: 'The same email address again, to check it was typed correctly.',
  },
  {
    id: 'phone', label: 'Phone number', profileKey: 'phone',
    autocomplete: ['tel', 'tel-national'], inputTypes: ['tel'],
    kw: [[/\b(phone|mobile|telephone|tel|contact[\s_-]?number|cell|whatsapp)\b/i, 10], [/\bnumber\b/i, 1]],
    explain: 'A phone number where the site can reach you.',
  },
  {
    id: 'address1', label: 'Street address', profileKey: 'addressLine1',
    autocomplete: ['street-address', 'address-line1'],
    kw: [[/\b(address[\s_-]?(line)?[\s_-]?1|street[\s_-]?address|street|address1|addr1|house[\s_-]?(no|number)|flat|building)\b/i, 10], [/^address$/i, 7], [/\baddress\b/i, 3]],
    explain: 'The first line of your address — house or flat number and street.',
  },
  {
    id: 'address2', label: 'Address line 2', profileKey: 'addressLine2',
    autocomplete: ['address-line2'],
    kw: [[/\b(address[\s_-]?(line)?[\s_-]?2|address2|addr2|apartment|apt|suite|unit|landmark|locality|area)\b/i, 10]],
    explain: 'A second address line for an apartment, suite or nearby landmark. Usually optional.',
  },
  {
    id: 'city', label: 'City', profileKey: 'city',
    autocomplete: ['address-level2'],
    kw: [[/\b(city|town|district|village)\b/i, 10]],
    explain: 'The city or town you live in.',
  },
  {
    id: 'state', label: 'State or region', profileKey: 'state',
    autocomplete: ['address-level1'],
    kw: [[/\b(state|province|region|county|territory)\b/i, 10]],
    explain: 'The state, province or region of your address.',
  },
  {
    id: 'postalCode', label: 'Postal code', profileKey: 'postalCode',
    autocomplete: ['postal-code'],
    kw: [[/\b(zip|postal[\s_-]?code|post[\s_-]?code|pin[\s_-]?code|postcode|zipcode)\b/i, 10]],
    explain: 'Your postal code — the short code that identifies your delivery area.',
  },
  {
    id: 'country', label: 'Country', profileKey: 'country',
    autocomplete: ['country', 'country-name'],
    kw: [[/\b(country|nation|nationality)\b/i, 10]],
    explain: 'The country of your address.',
  },
  {
    id: 'dob', label: 'Date of birth', profileKey: 'dateOfBirth',
    autocomplete: ['bday'], inputTypes: ['date'],
    kw: [[/\b(date[\s_-]?of[\s_-]?birth|birth[\s_-]?date|dob|birthday|bday|born)\b/i, 10]],
    explain: 'The day, month and year you were born.',
  },
  {
    id: 'age', label: 'Age', profileKey: 'age',
    kw: [[/\bage\b/i, 9]],
    explain: 'How old you are, in years.',
  },
  {
    id: 'gender', label: 'Gender', profileKey: 'gender',
    autocomplete: ['sex'],
    kw: [[/\b(gender|sex)\b/i, 10]],
    explain: 'How you describe your gender. You can usually choose not to say.',
  },
  {
    id: 'pronouns', label: 'Pronouns', profileKey: 'pronouns',
    kw: [[/\bpronoun/i, 10]],
    explain: 'The pronouns you would like people to use for you.',
  },
  {
    id: 'company', label: 'Company or organisation', profileKey: 'company',
    autocomplete: ['organization'],
    kw: [[/\b(company|organi[sz]ation|employer|firm|business[\s_-]?name|current[\s_-]?company)\b/i, 10]],
    explain: 'The company or organisation you work for.',
  },
  {
    id: 'jobTitle', label: 'Job title', profileKey: 'jobTitle',
    autocomplete: ['organization-title'],
    kw: [[/\b(job[\s_-]?title|designation|occupation|profession|current[\s_-]?title)\b/i, 11],
         [/\b(position|role)\b/i, 5]],
    explain: 'The title of the job you do, such as Software Engineer.',
  },
  {
    id: 'experience', label: 'Years of experience', profileKey: 'yearsExperience',
    kw: [[/\b(years?[\s_-]?of[\s_-]?experience|experience[\s_-]?(in[\s_-]?)?years?|total[\s_-]?experience|yoe|exp)\b/i, 10]],
    explain: 'How many years you have worked in this kind of role.',
  },
  {
    id: 'website', label: 'Website', profileKey: 'website',
    autocomplete: ['url'], inputTypes: ['url'],
    kw: [[/\b(website|web[\s_-]?site|portfolio|personal[\s_-]?site|homepage|blog|url)\b/i, 9]],
    explain: 'A link to your own website or portfolio.',
  },
  {
    id: 'linkedin', label: 'LinkedIn profile', profileKey: 'linkedin',
    kw: [[/\blinked[\s_-]?in\b/i, 12]],
    explain: 'A link to your LinkedIn profile page.',
  },
  {
    id: 'github', label: 'GitHub profile', profileKey: 'github',
    kw: [[/\b(git[\s_-]?hub|gitlab)\b/i, 12]],
    explain: 'A link to your GitHub profile, where your code lives.',
  },
  {
    id: 'coverLetter', label: 'Cover letter or message', profileKey: 'summary',
    kw: [[/\b(cover[\s_-]?letter|personal[\s_-]?statement)\b/i, 15],
         [/\b(about[\s_-]?(you|yourself)|tell[\s_-]?us[\s_-]?about|introduce[\s_-]?yourself)\b/i, 12],
         [/\b(message|summary|bio|why[\s_-]?(do[\s_-]?you|should)|additional[\s_-]?(info|comments)|comments?|notes?|describe)\b/i, 9]],
    explain: 'A longer written answer about yourself. Sightline will offer your saved summary, which you can edit before it is used.',
    longText: true,
  },
  {
    id: 'howHeard', label: 'How you heard about this', profileKey: 'howHeard',
    kw: [[/\b(how[\s_-]?did[\s_-]?you[\s_-]?(hear|find)|how[\s_-]?you[\s_-]?heard)\b/i, 15],
         [/\b(referral|where[\s_-]?did[\s_-]?you)\b/i, 10]],
    explain: 'Where you first heard about this organisation or opening.',
  },
  {
    id: 'consent', label: 'Agreement or consent', profileKey: null,
    inputTypes: ['checkbox'],
    kw: [[/\b(agree|accept|consent|terms|privacy[\s_-]?policy|t&c|subscribe|newsletter|opt[\s_-]?in|confirm[\s_-]?that)\b/i, 10]],
    explain: 'A box asking you to agree to something. Sightline will never tick this for you — read it and decide yourself.',
    neverFill: true,
    neverFillReason: 'an agreement you should read and decide on yourself',
  },
];

const CATEGORY_BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

/* ------------------------------------------------------------------ *
 * 3. CLASSIFICATION
 * ------------------------------------------------------------------ */

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** All the text clues a field gives us, as one searchable haystack. */
function searchText(f) {
  return [f.label, f.ariaLabel, f.name, f.id, f.placeholder, f.autocomplete, f.title, f.describedBy]
    .map(clean).filter(Boolean).join(' | ');
}

/** The best human-readable name we can give this field when speaking to the user. */
export function displayName(f) {
  const n = clean(f.label) || clean(f.ariaLabel) || clean(f.placeholder) || clean(f.title);
  if (n) return n.replace(/\s*[:*]\s*$/, '').slice(0, 120);
  const fromName = clean(f.name) || clean(f.id);
  if (fromName) {
    return fromName
      .replace(/[_\-.]+/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\b\w/g, (m) => m.toUpperCase())
      .slice(0, 120);
  }
  return `Unlabelled ${f.tag === 'select' ? 'dropdown' : 'field'}`;
}

function sensitivityCheck(f) {
  if (SENSITIVE_INPUT_TYPES.has(String(f.type || '').toLowerCase())) {
    return { sensitive: true, reason: 'a password' };
  }
  if (f.autocomplete && SENSITIVE_AUTOCOMPLETE.test(clean(f.autocomplete))) {
    return { sensitive: true, reason: 'a payment or security credential' };
  }
  const hay = searchText(f);
  for (const rule of SENSITIVE_RULES) {
    if (!rule.re.test(hay)) continue;
    if (rule.unless && rule.unless.test(hay)) continue; // a benign look-alike
    return { sensitive: true, reason: rule.reason };
  }
  return { sensitive: false };
}

function classify(f) {
  const hay = searchText(f);
  const type = String(f.type || '').toLowerCase();
  const ac = clean(f.autocomplete).toLowerCase();

  let best = null;
  for (const cat of CATEGORIES) {
    let score = 0;
    const hits = [];

    if (ac && cat.autocomplete?.some((a) => ac === a || ac.endsWith(` ${a}`) || ac === `shipping ${a}` || ac === `billing ${a}`)) {
      score += 14; hits.push('autocomplete attribute');
    }
    for (const [re, w] of cat.kw) {
      if (re.test(hay)) { score += w; hits.push('wording'); break; }
    }
    if (cat.inputTypes?.includes(type)) { score += 5; hits.push('input type'); }

    if (score > 0 && (!best || score > best.score)) best = { cat, score, hits };
  }

  // Textareas with no other signal are almost always free-text messages.
  if ((!best || best.score < 6) && f.tag === 'textarea') {
    best = { cat: CATEGORY_BY_ID.get('coverLetter'), score: 6, hits: ['it is a large text box'] };
  }
  if (!best) return { category: null, confidence: 0 };

  const confidence = Math.max(0.2, Math.min(0.99, best.score / 21));
  return { category: best.cat, confidence: Number(confidence.toFixed(2)), signals: [...new Set(best.hits)] };
}

/* ------------------------------------------------------------------ *
 * 4. VALUE DERIVATION from the user's profile
 * ------------------------------------------------------------------ */

function splitName(full) {
  const parts = clean(full).split(' ').filter(Boolean);
  if (!parts.length) return {};
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts[parts.length - 1], middleName: parts.slice(1, -1).join(' ') };
}

/** Expand a profile so derived values (first/last from full name, etc.) are available. */
export function normaliseProfile(profile = {}) {
  const p = {};
  for (const [k, v] of Object.entries(profile)) {
    const s = clean(v);
    if (s) p[k] = s;
  }
  if (p.fullName && (!p.firstName || !p.lastName)) {
    const { firstName, middleName, lastName } = splitName(p.fullName);
    p.firstName ||= firstName || '';
    p.middleName ||= middleName || '';
    p.lastName ||= lastName || '';
  }
  if (!p.fullName && (p.firstName || p.lastName)) {
    p.fullName = [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ');
  }
  if (p.dateOfBirth && !p.age) {
    const d = new Date(p.dateOfBirth);
    if (!Number.isNaN(d.getTime())) {
      const years = Math.floor((Date.now() - d.getTime()) / 31557600000);
      if (years > 0 && years < 130) p.age = String(years);
    }
  }
  for (const k of Object.keys(p)) if (!p[k]) delete p[k];
  return p;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reformat a value so the specific control will actually accept it. */
function coerce(value, field, category) {
  let v = clean(value);
  if (!v) return v;
  const type = String(field.type || '').toLowerCase();

  if (category?.id === 'dob' || type === 'date') {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return v;
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');

    // A native date input always wants ISO, whatever the page shows the user.
    if (type === 'date') return `${yyyy}-${mm}-${dd}`;

    // A plain text box usually advertises the format it wants, in its
    // placeholder or beside it. Give it exactly that, rather than ISO.
    const hint = `${field.placeholder || ''} ${field.title || ''} ${field.describedBy || ''} ${field.label || ''}`;
    const sep = (hint.match(/[dmy]\s*([/\-.])\s*[dmy]/i) || [])[1] || '/';
    if (/d{1,2}\s*[/\-.]\s*m{1,2}\s*[/\-.]\s*y{2,4}/i.test(hint)) return [dd, mm, yyyy].join(sep);
    if (/m{1,2}\s*[/\-.]\s*d{1,2}\s*[/\-.]\s*y{2,4}/i.test(hint)) return [mm, dd, yyyy].join(sep);
    if (/y{4}\s*[/\-.]\s*m{1,2}\s*[/\-.]\s*d{1,2}/i.test(hint)) return [yyyy, mm, dd].join(sep);
    return `${yyyy}-${mm}-${dd}`;
  }
  if (type === 'tel' || category?.id === 'phone') {
    const digits = v.replace(/[^\d+]/g, '');
    if (field.maxLength > 0 && digits.length > field.maxLength) return digits.replace(/^\+/, '').slice(-field.maxLength);
    return digits;
  }
  if (type === 'url' || ['website', 'linkedin', 'github'].includes(category?.id)) {
    if (!/^https?:\/\//i.test(v)) v = `https://${v.replace(/^\/+/, '')}`;
  }
  if (type === 'number') {
    const n = v.match(/-?\d+(\.\d+)?/);
    return n ? n[0] : '';
  }
  if (field.maxLength > 0 && v.length > field.maxLength) v = v.slice(0, field.maxLength);
  return v;
}

/** For <select> and radio groups, find the option that best matches our value. */
function matchOption(value, options) {
  if (!Array.isArray(options) || !options.length) return null;
  const want = clean(value).toLowerCase();
  if (!want) return null;
  const usable = options.filter((o) => clean(o.value) !== '' || clean(o.text) !== '');

  const norm = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const wantN = norm(want);

  // exact, then normalised-exact, then prefix, then contains
  for (const pass of [
    (o) => clean(o.value).toLowerCase() === want || clean(o.text).toLowerCase() === want,
    (o) => norm(o.value) === wantN || norm(o.text) === wantN,
    (o) => wantN.length > 2 && (norm(o.text).startsWith(wantN) || norm(o.value).startsWith(wantN)),
    (o) => wantN.length > 3 && (norm(o.text).includes(wantN) || wantN.includes(norm(o.text)) && norm(o.text).length > 3),
  ]) {
    const hit = usable.find(pass);
    if (hit) return hit;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 5. THE PUBLIC ENTRY POINT
 * ------------------------------------------------------------------ */

/**
 * @param {Array} rawFields  field descriptors from the content script (untrusted)
 * @param {Object} profile   the user's profile (session-local, never persisted)
 * @returns {{fields: Array, summary: Object}}
 */
export function analyseFields(rawFields = [], profile = {}) {
  const p = normaliseProfile(profile);
  const fields = [];

  for (const raw of rawFields) {
    const f = {
      sid: String(raw.sid || '').slice(0, 64),
      tag: String(raw.tag || 'input').toLowerCase(),
      type: String(raw.type || 'text').toLowerCase(),
      name: clean(raw.name), id: clean(raw.id),
      label: clean(raw.label), ariaLabel: clean(raw.ariaLabel),
      placeholder: clean(raw.placeholder), autocomplete: clean(raw.autocomplete),
      title: clean(raw.title), describedBy: clean(raw.describedBy),
      required: !!raw.required,
      maxLength: Number.isInteger(raw.maxLength) && raw.maxLength > 0 ? raw.maxLength : 0,
      options: Array.isArray(raw.options) ? raw.options.slice(0, 400).map((o) => ({ value: clean(o.value), text: clean(o.text).slice(0, 140) })) : [],
      currentValue: clean(raw.currentValue).slice(0, 400),
      groupName: clean(raw.groupName),
    };
    if (!f.sid) continue;

    const name = displayName(f);
    const safety = sensitivityCheck(f);
    const { category, confidence, signals = [] } = safety.sensitive ? { category: null, confidence: 0 } : classify(f);

    const out = {
      sid: f.sid,
      name,
      tag: f.tag,
      type: f.type,
      required: f.required,
      currentValue: f.currentValue,
      hasExistingValue: !!f.currentValue,
      optionCount: f.options.length,
      categoryId: category?.id ?? null,
      categoryLabel: category?.label ?? null,
      confidence,
      signals,
      status: 'unmatched',
      value: '',
      optionText: null,
      explanation: '',
      note: '',
      fillable: false,
      approved: false,
      sensitive: false,
    };

    /* --- hard safety stop --- */
    if (safety.sensitive) {
      out.status = 'blocked';
      out.sensitive = true;
      out.explanation = `This field asks for ${safety.reason}. Sightline never reads, stores or fills this kind of information — please type it yourself if you want to continue.`;
      out.note = 'Protected';
      fields.push(out);
      continue;
    }

    /* --- consent boxes: explained, never ticked --- */
    if (category?.neverFill) {
      out.status = 'blocked';
      out.explanation = `${category.explain} ${name ? `The wording on the page is: “${name}”.` : ''}`.trim();
      out.note = 'Your decision';
      fields.push(out);
      continue;
    }

    /* --- unrecognised --- */
    if (!category) {
      const kind = f.tag === 'select' ? `a dropdown with ${f.options.length} choices`
        : f.tag === 'textarea' ? 'a large text box'
        : f.type === 'checkbox' ? 'a tick box'
        : f.type === 'radio' ? 'a set of choices'
        : `a ${f.type} box`;
      out.explanation = `“${name}” is ${kind}. Sightline could not work out what it is asking for, so it will leave this one for you.`;
      out.note = 'Not recognised';
      fields.push(out);
      continue;
    }

    /* --- recognised: explain it --- */
    const bits = [category.explain];
    if (f.required) bits.push('This field is required.');
    if (f.tag === 'select' && f.options.length) bits.push(`It is a dropdown with ${f.options.length} choices.`);
    if (f.maxLength) bits.push(`Up to ${f.maxLength} characters.`);
    if (f.currentValue) bits.push(`It already contains “${f.currentValue.slice(0, 60)}”.`);
    out.explanation = bits.join(' ');

    /* --- match a value --- */
    const source = category.profileKey ? p[category.profileKey] : '';
    if (!source) {
      out.status = 'missing';
      out.note = 'Not in your profile';
      out.explanation += ` Your profile has nothing saved for ${category.label.toLowerCase()}, so Sightline has no value to offer.`;
      fields.push(out);
      continue;
    }

    if (f.tag === 'select' || f.type === 'radio') {
      const opt = matchOption(source, f.options);
      if (!opt) {
        out.status = 'missing';
        out.note = 'No matching choice';
        out.explanation += ` None of the available choices match “${source}”, so Sightline will not guess.`;
        fields.push(out);
        continue;
      }
      out.value = opt.value || opt.text;
      out.optionText = opt.text || opt.value;
    } else {
      out.value = coerce(source, f, category);
      if (!out.value) {
        out.status = 'missing';
        out.note = 'Could not be formatted for this field';
        fields.push(out);
        continue;
      }
      if (category.validate) {
        const ok = category.validate(out.value);
        if (ok !== true) out.note = `Heads up: ${ok}.`;
      }
    }

    out.status = 'proposed';
    out.fillable = true;
    out.approved = false;
    fields.push(out);
  }

  const summary = {
    total: fields.length,
    proposed: fields.filter((f) => f.status === 'proposed').length,
    missing: fields.filter((f) => f.status === 'missing').length,
    blocked: fields.filter((f) => f.status === 'blocked').length,
    unmatched: fields.filter((f) => f.status === 'unmatched').length,
    sensitive: fields.filter((f) => f.sensitive).length,
  };
  return { fields, summary };
}

/** A short narration a screen reader can read aloud to orient the user. */
export function spokenSummary(summary, host) {
  const parts = [`Sightline found ${summary.total} field${summary.total === 1 ? '' : 's'} on ${host || 'this page'}.`];
  if (summary.proposed) parts.push(`${summary.proposed} can be filled from your profile.`);
  if (summary.missing) parts.push(`${summary.missing} need${summary.missing === 1 ? 's' : ''} information you have not saved.`);
  if (summary.sensitive) parts.push(`${summary.sensitive} ask${summary.sensitive === 1 ? 's' : ''} for sensitive details and ${summary.sensitive === 1 ? 'is' : 'are'} protected — Sightline will not touch ${summary.sensitive === 1 ? 'it' : 'them'}.`);
  if (summary.unmatched) parts.push(`${summary.unmatched} could not be identified.`);
  parts.push('Nothing will be filled until you approve it.');
  return parts.join(' ');
}

export const SAFETY_INFO = {
  neverFills: ['Passwords', 'One-time codes and OTPs', 'Card numbers, expiry dates and CVV', 'Bank and UPI details', 'Aadhaar, passport, SSN and other government IDs', 'PINs and security questions', 'Consent and agreement boxes'],
  neverDoes: ['Submits a form', 'Makes a payment', 'Stores your personal details on the server', 'Lets a webpage instruct it'],
};
