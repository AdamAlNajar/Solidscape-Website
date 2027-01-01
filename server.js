/*
  Solidscape Contracting LTD - Express server.
  Serves the static site and handles the contact form at POST /api/contact.
  Run with: npm start  (settings come from .env locally, or Config Vars on Heroku - see README)
*/
require('dotenv').config();

const express = require('express');
const path = require('path');
const nodemailer = require('nodemailer');

function createSmtpOptions({ host, port, user, pass }) {
  return {
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user, pass },
  };
}

// Uses SMTP settings from .env: EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_PASS (optional: EMAIL_FROM, EMAIL_TO)
function configureTransport(env = process.env) {
  const host = env.EMAIL_HOST;
  const port = parseInt(env.EMAIL_PORT || '587', 10);
  const user = env.EMAIL_USER;
  const pass = env.EMAIL_PASS;

  if (!host || !user || !pass) {
    console.warn('Email configuration incomplete. Set EMAIL_HOST, EMAIL_USER, EMAIL_PASS in .env');
    return undefined;
  }

  try {
    const transporter = nodemailer.createTransport(createSmtpOptions({ host, port, user, pass }));
    transporter.verify((error) => {
      if (error) {
        console.warn('SMTP connection warning:', error.message);
      } else {
        console.log('SMTP server ready to send mail');
      }
    });
    return transporter;
  } catch (err) {
    console.error('Failed to configure nodemailer:', err.message);
    return undefined;
  }
}

function createContactRateLimiter({ limit = 5, windowMs = 15 * 60 * 1000, maxClients = 10000 } = {}) {
  const clients = new Map();
  let lastCleanup = 0;

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastCleanup >= Math.min(windowMs, 60 * 1000)) {
      for (const [ip, entry] of clients) {
        if (now >= entry.resetAt) clients.delete(ip);
      }
      lastCleanup = now;
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = clients.get(ip);
    if (entry && now >= entry.resetAt) {
      clients.delete(ip);
      entry = undefined;
    }

    if (!entry) {
      if (clients.size >= maxClients) {
        return res.status(503).json({ error: 'Contact form is temporarily unavailable.' });
      }
      entry = { count: 0, resetAt: now + windowMs };
      clients.set(ip, entry);
    }

    entry.count += 1;
    if (entry.count > limit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Too many enquiries. Please try again later.' });
    }

    next();
  };
}

function createApp({ transporter, env = process.env, trustProxy } = {}) {
  const app = express();
  const mailTransport = transporter;
  const proxySetting = trustProxy === undefined ? (env.TRUST_PROXY === '1' ? 1 : false) : trustProxy;
  app.set('trust proxy', proxySetting);

  app.use(express.json({ limit: '20kb' }));
  // Serve only the public site files - never .env, server.js, package.json etc.
  const publicFiles = ['index.html', 'about.html', 'showcase.html', 'contactus.html', 'styles.css', 'script.js'];
  publicFiles.forEach(file => app.get(file === 'index.html' ? ['/', '/index.html'] : `/${file}`,
    (req, res) => res.sendFile(path.join(__dirname, file))));
  app.use('/assets', express.static(path.join(__dirname, 'assets')));

  /**
   * POST /api/contact
   * Receives the contact form as JSON, validates it again on the server
   * (never trust the browser alone), then emails it to the company.
   */
  app.post('/api/contact', createContactRateLimiter(), async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Please submit a valid enquiry.' });
    }

    const { name, email, subject, message } = body;
    const phone = body.phone == null ? '' : body.phone;
    const contactMethod = body.contactMethod === undefined ? 'Email' : body.contactMethod;
    const startDate = body.startDate === undefined ? '' : body.startDate;

    // Presence check: required fields must be non-empty strings
    if (![name, email, subject, message].every(v => typeof v === 'string' && v.trim())) {
      return res.status(400).json({ error: 'Please complete all required fields.' });
    }
    if (typeof phone !== 'string' || typeof contactMethod !== 'string' || typeof startDate !== 'string') {
      return res.status(400).json({ error: 'Optional fields must be text.' });
    }

    // Length checks - same limits as script.js
    if (name.length > 120 || email.length > 254 || phone.length > 40 ||
        subject.length > 120 || message.length > 4000 || startDate.length > 10) {
      return res.status(400).json({ error: 'One or more fields are too long.' });
    }
    if (message.trim().length < 10) {
      return res.status(400).json({ error: 'Message must be at least 10 characters.' });
    }

    // Format check for the email address
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    // Only accept the three reply options offered on the form
    if (!['Email', 'Phone call', 'WhatsApp'].includes(contactMethod)) {
      return res.status(400).json({ error: 'Invalid contact method.' });
    }

    // Validate a supplied phone number and require it for phone-based replies
    const phoneDigits = phone.replace(/\D/g, '').length;
    if (phone.trim() && (!/^[+\d\s()-]+$/.test(phone.trim()) || phoneDigits < 7 || phoneDigits > 15)) {
      return res.status(400).json({ error: 'Please enter a valid phone number (7 to 15 digits).' });
    }
    if (contactMethod !== 'Email' && !phone.trim()) {
      return res.status(400).json({ error: 'Please enter your phone number so we can reply.' });
    }

    // Check that email transport is configured
    if (!mailTransport) {
      console.error('Email transporter is not configured.');
      return res.status(503).json({ error: 'Contact form is not configured yet.' });
    }

    // Strip line breaks so a visitor cannot inject extra email headers via the subject line
    const oneLine = value => value.replace(/[\r\n]+/g, ' ').trim();

    const mailOptions = {
      // Send from our own account (sending "from" the visitor's address is rejected by most mail servers)
      from: `"Solidscape website" <${env.EMAIL_FROM || env.EMAIL_USER}>`,
      to: env.EMAIL_TO || 'contact@solidscape-uae.com',
      replyTo: oneLine(email),
      subject: `[Solidscape] ${oneLine(subject)} - ${oneLine(name)}`,
      // Plain text only - no HTML, so nothing the visitor typed can be rendered as markup
      text: `New Solidscape website enquiry

Name: ${oneLine(name)}
Email: ${oneLine(email)}
Phone: ${oneLine(phone) || 'Not provided'}
Preferred reply: ${oneLine(contactMethod)}
Preferred start date: ${oneLine(startDate) || 'Not specified'}
Project type: ${oneLine(subject)}

Message:
${message.trim()}
`,
    };

    try {
      const info = await mailTransport.sendMail(mailOptions);
      console.log('Email sent:', info.messageId);
      return res.json({ ok: true });
    } catch (error) {
      console.error('Email delivery failed:', error.message);
      return res.status(502).json({ error: 'Unable to deliver your enquiry.' });
    }
  });

  return app;
}

if (require.main === module) {
  const app = createApp({ transporter: configureTransport() });
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Solidscape website running at http://localhost:${PORT}`));
}

module.exports = { createApp, createContactRateLimiter, createSmtpOptions };