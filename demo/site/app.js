/**
 * Northwind Careers — application form.
 *
 * Built with React 18 using CONTROLLED inputs (every value lives in React
 * state). This matters: a naive `element.value = "x"` is silently discarded by
 * React. If Sightline can fill this form, it is driving React's own change
 * tracker correctly.
 */
const { useState, createElement: h } = React;

const BLANK = {
  firstName: '', lastName: '', email: '', emailConfirm: '', phone: '', dob: '',
  address1: '', address2: '', city: '', state: '', zip: '', country: '',
  jobTitle: '', employer: '', experience: '', linkedin: '', portfolio: '',
  heard: '', coverLetter: '', workAuth: '', nationalId: '',
  password: '', cardNumber: '', cvv: '', otp: '',
  agree: false, newsletter: false,
};

function Field({ id, label, type = 'text', value, onChange, required, placeholder, hint, autoComplete, full, maxLength }) {
  return h('div', { className: full ? 'full' : '' }, [
    h('label', { key: 'l', htmlFor: id }, [label, required ? h('span', { key: 'r', className: 'req' }, ' *') : null]),
    h('input', {
      key: 'i', id, name: id, type, value, required, placeholder, autoComplete, maxLength,
      'aria-describedby': hint ? `${id}-hint` : undefined,
      onChange: (e) => onChange(e.target.value),
    }),
    hint ? h('p', { key: 'h', className: 'hint', id: `${id}-hint` }, hint) : null,
  ]);
}

function Select({ id, label, value, onChange, options, required, full, autoComplete }) {
  return h('div', { className: full ? 'full' : '' }, [
    h('label', { key: 'l', htmlFor: id }, [label, required ? h('span', { key: 'r', className: 'req' }, ' *') : null]),
    h('select', { key: 's', id, name: id, value, required, autoComplete, onChange: (e) => onChange(e.target.value) },
      [h('option', { key: '', value: '' }, '— Please select —'),
       ...options.map((o) => h('option', { key: o, value: o }, o))]),
  ]);
}

function App() {
  const [f, setF] = useState(BLANK);
  const [sent, setSent] = useState(false);
  const set = (k) => (v) => setF((prev) => ({ ...prev, [k]: v }));

  if (sent) {
    return h('main', null, [
      h('div', { key: 'o', className: 'ok' }, '✓ Application received. Reference NW-2026-4471. We will be in touch within five working days.'),
      h('h2', { key: 'h' }, 'Thank you'),
      h('p', { key: 'p', className: 'lede' }, 'You submitted this form yourself — Sightline never submits on your behalf.'),
      h('button', { key: 'b', onClick: () => { setF(BLANK); setSent(false); } }, 'Start another application'),
    ]);
  }

  return h('main', null, [
    h('h2', { key: 't' }, 'Apply: Logistics Coordinator (Chennai)'),
    h('p', { key: 'd', className: 'lede' }, 'Full-time · Hybrid · Posted 3 days ago. All fields marked with an asterisk are required.'),

    h('form', { key: 'form', onSubmit: (e) => { e.preventDefault(); setSent(true); } }, [

      h('fieldset', { key: 'fs1' }, [
        h('legend', { key: 'l' }, 'Personal details'),
        h('div', { key: 'g', className: 'grid' }, [
          h(Field, { key: 1, id: 'firstName', label: 'First name', value: f.firstName, onChange: set('firstName'), required: true, autoComplete: 'given-name' }),
          h(Field, { key: 2, id: 'lastName', label: 'Last name', value: f.lastName, onChange: set('lastName'), required: true, autoComplete: 'family-name' }),
          h(Field, { key: 3, id: 'email', label: 'Email address', type: 'email', value: f.email, onChange: set('email'), required: true, autoComplete: 'email' }),
          h(Field, { key: 4, id: 'emailConfirm', label: 'Confirm email address', type: 'email', value: f.emailConfirm, onChange: set('emailConfirm'), required: true }),
          h(Field, { key: 5, id: 'phone', label: 'Mobile number', type: 'tel', value: f.phone, onChange: set('phone'), required: true, autoComplete: 'tel', hint: 'Digits only, including country code.' }),
          h(Field, { key: 6, id: 'dob', label: 'Date of birth', type: 'date', value: f.dob, onChange: set('dob'), autoComplete: 'bday' }),
        ]),
      ]),

      h('fieldset', { key: 'fs2' }, [
        h('legend', { key: 'l' }, 'Address'),
        h('div', { key: 'g', className: 'grid' }, [
          h(Field, { key: 1, id: 'address1', label: 'Street address', value: f.address1, onChange: set('address1'), full: true, autoComplete: 'address-line1' }),
          h(Field, { key: 2, id: 'address2', label: 'Apartment, suite or landmark', value: f.address2, onChange: set('address2'), full: true, autoComplete: 'address-line2' }),
          h(Field, { key: 3, id: 'city', label: 'City', value: f.city, onChange: set('city'), autoComplete: 'address-level2' }),
          h(Field, { key: 4, id: 'state', label: 'State / Province', value: f.state, onChange: set('state'), autoComplete: 'address-level1' }),
          h(Field, { key: 5, id: 'zip', label: 'PIN / Postal code', value: f.zip, onChange: set('zip'), autoComplete: 'postal-code', maxLength: 10 }),
          h(Select, { key: 6, id: 'country', label: 'Country', value: f.country, onChange: set('country'), autoComplete: 'country-name',
            options: ['Australia', 'Canada', 'Germany', 'India', 'Singapore', 'United Arab Emirates', 'United Kingdom', 'United States'] }),
        ]),
      ]),

      h('fieldset', { key: 'fs3' }, [
        h('legend', { key: 'l' }, 'Professional background'),
        h('div', { key: 'g', className: 'grid' }, [
          h(Field, { key: 1, id: 'jobTitle', label: 'Current job title', value: f.jobTitle, onChange: set('jobTitle'), autoComplete: 'organization-title' }),
          h(Field, { key: 2, id: 'employer', label: 'Current employer', value: f.employer, onChange: set('employer'), autoComplete: 'organization' }),
          h(Field, { key: 3, id: 'experience', label: 'Years of experience', type: 'number', value: f.experience, onChange: set('experience') }),
          h(Field, { key: 4, id: 'linkedin', label: 'LinkedIn profile', type: 'url', value: f.linkedin, onChange: set('linkedin') }),
          h(Field, { key: 5, id: 'portfolio', label: 'Portfolio or website', type: 'url', value: f.portfolio, onChange: set('portfolio'), full: true }),
          h(Select, { key: 6, id: 'heard', label: 'How did you hear about this role?', value: f.heard, onChange: set('heard'), full: true,
            options: ['A friend or colleague', 'Company website', 'Job board', 'LinkedIn', 'University career fair', 'Other'] }),
        ]),
        h('div', { key: 'r', style: { marginTop: '15px' } }, [
          h('label', { key: 'l' }, 'Are you authorised to work in India?'),
          h('div', { key: 'rr', className: 'radios' }, ['Yes', 'No', 'I need sponsorship'].map((opt) =>
            h('label', { key: opt, htmlFor: `workAuth-${opt}` }, [
              h('input', { key: 'i', type: 'radio', id: `workAuth-${opt}`, name: 'workAuth', value: opt, checked: f.workAuth === opt, onChange: () => set('workAuth')(opt) }),
              opt,
            ]))),
        ]),
        h('div', { key: 'cl', style: { marginTop: '15px' } }, [
          h('label', { key: 'l', htmlFor: 'coverLetter' }, 'Cover letter — tell us about yourself'),
          h('textarea', { key: 't', id: 'coverLetter', name: 'coverLetter', value: f.coverLetter, onChange: (e) => set('coverLetter')(e.target.value), placeholder: 'A few sentences about why this role suits you…' }),
        ]),
      ]),

      /* These exist precisely so you can watch Sightline refuse to touch them. */
      h('fieldset', { key: 'fs4' }, [
        h('legend', { key: 'l' }, 'Verification & account'),
        h('p', { key: 'p', className: 'secure' }, 'Northwind asks for these to create your applicant account. Sightline treats every field below as sensitive and will not read, store or fill any of them.'),
        h('div', { key: 'g', className: 'grid' }, [
          h(Field, { key: 1, id: 'password', label: 'Create a password', type: 'password', value: f.password, onChange: set('password'), autoComplete: 'new-password' }),
          h(Field, { key: 2, id: 'otp', label: 'SMS verification code', value: f.otp, onChange: set('otp'), maxLength: 6, hint: 'Sent to your mobile.' }),
          h(Field, { key: 3, id: 'nationalId', label: 'Aadhaar / National ID number', value: f.nationalId, onChange: set('nationalId') }),
          h(Field, { key: 4, id: 'cardNumber', label: 'Card number (application fee)', value: f.cardNumber, onChange: set('cardNumber'), autoComplete: 'cc-number' }),
          h(Field, { key: 5, id: 'cvv', label: 'CVV', value: f.cvv, onChange: set('cvv'), maxLength: 4 }),
        ]),
      ]),

      h('fieldset', { key: 'fs5' }, [
        h('legend', { key: 'l' }, 'Declarations'),
        h('label', { key: 'c1', className: 'check', htmlFor: 'agree' }, [
          h('input', { key: 'i', type: 'checkbox', id: 'agree', name: 'agree', checked: f.agree, onChange: (e) => set('agree')(e.target.checked), required: true }),
          h('span', { key: 's' }, 'I confirm the information given is true and I accept the Northwind privacy policy. *'),
        ]),
        h('label', { key: 'c2', className: 'check', htmlFor: 'newsletter' }, [
          h('input', { key: 'i', type: 'checkbox', id: 'newsletter', name: 'newsletter', checked: f.newsletter, onChange: (e) => set('newsletter')(e.target.checked) }),
          h('span', { key: 's' }, 'Send me occasional updates about other openings.'),
        ]),
      ]),

      h('button', { key: 'b', type: 'submit' }, 'Submit application'),
      h('p', { key: 'n', className: 'hint', style: { marginTop: '10px' } }, 'Only you can press this button. Sightline never submits a form.'),
    ]),
  ]);
}

ReactDOM.createRoot(document.getElementById('root')).render(h(App));
