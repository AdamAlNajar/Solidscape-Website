const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createApp, createSmtpOptions } = require('../server');

function validPayload(overrides = {}) {
  return {
    name: 'Test User',
    email: 'test@example.com',
    phone: '',
    subject: 'Renovation',
    message: 'Please renovate my home.',
    contactMethod: 'Email',
    startDate: '',
    ...overrides,
  };
}

async function withServer(transporter, callback, options = {}) {
  const app = createApp({
    transporter,
    env: { EMAIL_USER: 'sender@example.com', ...options.env },
    trustProxy: options.trustProxy,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));

  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function postContact(baseUrl, body, forwardedFor) {
  return fetch(`${baseUrl}/api/contact`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('rejects malformed fields without terminating subsequent requests', async () => {
  const sent = [];
  const transporter = { sendMail: async mail => { sent.push(mail); return { messageId: 'test-id' }; } };

  await withServer(transporter, async baseUrl => {
    const malformed = await postContact(baseUrl, validPayload({ phone: { toString: null } }));
    assert.equal(malformed.status, 400);

    const valid = await postContact(baseUrl, validPayload());
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { ok: true });
    assert.equal(sent.length, 1);
  });
});

test('accepts a null optional phone for email replies but requires a usable phone for phone replies', async () => {
  const sent = [];
  const transporter = { sendMail: async mail => { sent.push(mail); return { messageId: 'test-id' }; } };

  await withServer(transporter, async baseUrl => {
    const emailReply = await postContact(baseUrl, validPayload({ phone: null }));
    assert.equal(emailReply.status, 200);

    const phoneReply = await postContact(baseUrl, validPayload({ phone: null, contactMethod: 'Phone call' }));
    assert.equal(phoneReply.status, 400);

    const invalidPhone = await postContact(baseUrl, validPayload({ phone: 'call me', contactMethod: 'WhatsApp' }));
    assert.equal(invalidPhone.status, 400);

    const validPhone = await postContact(baseUrl, validPayload({ phone: '+971 50 123 4567', contactMethod: 'WhatsApp' }));
    assert.equal(validPhone.status, 200);
    assert.equal(sent.length, 2);
    assert.match(sent[0].text, /Phone: Not provided/);
    assert.match(sent[1].text, /Phone: \+971 50 123 4567/);
  });
});

test('returns success for delivered email and a gateway error when delivery fails', async () => {
  let attempts = 0;
  const transporter = {
    sendMail: async () => {
      attempts += 1;
      if (attempts === 2) throw new Error('SMTP unavailable');
      return { messageId: 'delivered-id' };
    },
  };

  await withServer(transporter, async baseUrl => {
    const delivered = await postContact(baseUrl, validPayload());
    assert.equal(delivered.status, 200);

    const failed = await postContact(baseUrl, validPayload());
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { error: 'Unable to deliver your enquiry.' });
  });
});

test('requires STARTTLS except when using implicit TLS on port 465', () => {
  assert.deepEqual(createSmtpOptions({ host: 'smtp.example.com', port: 587, user: 'user', pass: 'pass' }), {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: 'user', pass: 'pass' },
  });
  assert.deepEqual(createSmtpOptions({ host: 'smtp.example.com', port: 465, user: 'user', pass: 'pass' }), {
    host: 'smtp.example.com',
    port: 465,
    secure: true,
    requireTLS: false,
    auth: { user: 'user', pass: 'pass' },
  });
});

test('limits submissions by client IP and honors forwarded IPs only when configured', async () => {
  let sentCount = 0;
  const transporter = { sendMail: async () => { sentCount += 1; return { messageId: 'test-id' }; } };

  await withServer(transporter, async baseUrl => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await postContact(baseUrl, validPayload(), `198.51.100.${attempt + 1}`);
      assert.equal(response.status, 200);
    }

    const limited = await postContact(baseUrl, validPayload(), '203.0.113.25');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(sentCount, 5);
  });

  await withServer(transporter, async baseUrl => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await postContact(baseUrl, validPayload(), `198.51.100.${attempt + 1}`);
      assert.equal(response.status, 200);
    }
  }, { env: { TRUST_PROXY: '1' } });

  assert.equal(createApp({ transporter, env: {} }).get('trust proxy'), false);
  assert.equal(createApp({ transporter, env: { TRUST_PROXY: '1' } }).get('trust proxy'), 1);
});

function createBrowserContext({ form, status, replyHint, messageCount, fetchImpl }) {
  let domReady;
  const document = {
    addEventListener(event, callback) {
      if (event === 'DOMContentLoaded') domReady = callback;
    },
    querySelector(selector) {
      if (selector === '#contact-form') return form || null;
      if (selector === '#form-status') return status || null;
      if (selector === '#reply-hint') return replyHint || null;
      if (selector === '#message-count') return messageCount || null;
      return null;
    },
    querySelectorAll() { return []; },
  };
  const context = {
    document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {} },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({ ok: true }) })),
    FormData: class {
      entries() { return [['contactMethod', 'WhatsApp']]; }
    },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8'), context);
  return { context, runDomReady: () => domReady() };
}

test('initializes shared page scripts when the contact form is absent', () => {
  const { runDomReady } = createBrowserContext({});
  assert.doesNotThrow(runDomReady);
});

test('refreshes reply hint and character count after a successful form reset', async () => {
  const status = { className: '', textContent: '', classList: { add() {} } };
  const replyHint = { textContent: '' };
  const messageCount = { textContent: '' };
  const message = { value: 'A project description' };
  const submit = { disabled: false };
  const form = {
    selectedMethod: 'WhatsApp',
    querySelector(selector) {
      if (selector === 'button[type="submit"]') return submit;
      if (selector === '#message') return message;
      if (selector === 'input[name="contactMethod"]:checked') return { value: this.selectedMethod };
      return null;
    },
    reset() {
      this.selectedMethod = 'Email';
      message.value = '';
    },
  };
  const { context } = createBrowserContext({ form, status, replyHint, messageCount });
  context.form = form;

  await vm.runInContext('sendForm(form)', context);

  assert.equal(replyHint.textContent, 'We will reply to the email address you entered above.');
  assert.equal(messageCount.textContent, '0 / 4000 characters (minimum 10)');
  assert.equal(submit.disabled, false);
});