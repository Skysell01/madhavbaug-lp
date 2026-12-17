const crypto = require('node:crypto');

const DEFAULT_API_BASE_URL = 'https://az-wellnessapi.dealyug.com/v1';
const SIGNED_PATH = '/api/partner/v1/leads';
const DEFAULT_SHEET_WEBHOOK_URL =
  'https://script.google.com/macros/s/AKfycby9dPyH5irXnyM3qJ14IGbe4rjVHjRZmH5-r1GCnu-AIJfkovilMQoTugFm1qurD5q0/exec';

const VALID_CONCERN_CODES = new Set([
  'AZ-JOINT',
  'AZ-RESP',
  'AZ-DIGEST',
  'AZ-SKINHAIR',
  'AZ-STRESS',
  'AZ-WEIGHT',
  'AZ-WELLNESS',
  'AZ-WOMEN',
  'AZC-GENERAL',
]);

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length > 10) {
    digits = digits.slice(-10);
  }
  return digits;
}

function cleanPlainText(raw, maxLen) {
  return String(raw || '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanCampaign(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
}

function cleanUtm(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9 ._-]/g, '')
    .trim()
    .slice(0, 40);
}

function generatePartnerLeadId() {
  const rand = crypto.randomBytes(3).toString('hex');
  return `MB-${Date.now()}-${rand}`;
}

function signLeadRequest(bodyBytes, ts, nonce, signingSecret) {
  const bodyHash = crypto.createHash('sha256').update(bodyBytes).digest('hex');
  const canonical = ['v2', 'POST', SIGNED_PATH, '', ts, nonce, bodyHash].join('\n');
  return crypto.createHmac('sha256', signingSecret).update(canonical, 'utf8').digest('hex');
}

async function getAccessToken(apiBaseUrl, apiKey, apiSecret) {
  const res = await fetch(`${apiBaseUrl}/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey, apiSecret }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.response?.accessToken) {
    const reqId = res.headers.get('x-request-id') || '';
    throw new Error(
      `CRM auth failed (${res.status})${reqId ? ` [${reqId}]` : ''}: ${data?.message || 'Unauthorized'}`
    );
  }
  return data.response.accessToken;
}

async function sendToGoogleSheet(sheetUrl, payload) {
  const res = await fetch(sheetUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Google Sheet returned unexpected response (${res.status})`);
  }
}

async function sendToCrmWithRetry(leadPayload, partnerLeadId) {
  const apiBaseUrl = (process.env.API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const apiKey = process.env.API_KEY;
  const apiSecret = process.env.API_SECRET;
  const signingSecret = process.env.SIGNING_SECRET;

  if (!apiKey || !apiSecret || !signingSecret) {
    const missing = ['API_KEY', 'API_SECRET', 'SIGNING_SECRET'].filter((k) => !process.env[k]);
    const err = new Error(`Missing CRM server environment variable(s): ${missing.join(', ')}`);
    err.statusCode = 500;
    throw err;
  }

  // Serialise once and hash/send the exact UTF-8 bytes (Section 5 requirement)
  const bodyBytes = Buffer.from(JSON.stringify(leadPayload), 'utf8');
  const retryDelaysMs = [800, 1600];

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    const token = await getAccessToken(apiBaseUrl, apiKey, apiSecret);
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const signature = signLeadRequest(bodyBytes, ts, nonce, signingSecret);

    let res;
    try {
      res = await fetch(`${apiBaseUrl}/leads`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': apiKey,
          Authorization: `Bearer ${token}`,
          'X-Timestamp': ts,
          'X-Nonce': nonce,
          'X-Signature-Version': '2',
          'X-Signature': signature,
        },
        body: bodyBytes,
      });
    } catch (netErr) {
      if (attempt < retryDelaysMs.length) {
        await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
        continue;
      }
      throw netErr;
    }

    const reqId = res.headers.get('x-request-id') || '';
    const data = await res.json().catch(() => ({}));

    if (res.status === 201 || res.status === 200) {
      return {
        leadReference: data?.response?.leadReference || '',
        duplicate: Boolean(data?.response?.duplicate || data?.response?.code === 'DUPLICATE'),
        requestId: reqId,
      };
    }

    const retryable = res.status === 409 || res.status === 429 || res.status >= 500;
    if (retryable && attempt < retryDelaysMs.length) {
      console.error(
        `CRM retryable failure status=${res.status} partnerLeadId=${partnerLeadId} requestId=${reqId}`
      );
      await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
      continue;
    }

    console.error(
      `CRM lead rejected status=${res.status} partnerLeadId=${partnerLeadId} requestId=${reqId} body=${JSON.stringify(data)}`
    );
    const err = new Error(data?.message || `CRM request failed (${res.status})`);
    err.statusCode = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw err;
  }
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', message: 'Method not allowed' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ status: 'error', message: 'Invalid JSON payload' });
    }
  }
  body = body || {};

  const name = cleanPlainText(body.name, 80);
  const mobileNo = normalizePhone(body.mobileNo || body.phone);
  const city = cleanPlainText(body.city, 60);
  const pincode = String(body.pincode || '').replace(/\D/g, '').slice(0, 6);
  const concernCode = String(body.concernCode || 'AZC-GENERAL').trim().toUpperCase();
  const mode = cleanPlainText(body.mode, 60);
  const consent = body.consent === true;

  if (name.length < 2) {
    return res.status(400).json({ status: 'error', message: 'Please enter your full name.' });
  }
  if (!/^[6-9]\d{9}$/.test(mobileNo)) {
    return res
      .status(400)
      .json({ status: 'error', message: 'Please enter a valid 10-digit mobile number.' });
  }
  if (city.length < 2) {
    return res.status(400).json({ status: 'error', message: 'Please enter your city.' });
  }
  if (!/^[1-9]\d{5}$/.test(pincode)) {
    return res
      .status(400)
      .json({ status: 'error', message: 'Please enter a valid 6-digit pincode.' });
  }
  if (!VALID_CONCERN_CODES.has(concernCode)) {
    return res.status(400).json({ status: 'error', message: 'Please select a valid health concern.' });
  }
  if (!consent) {
    return res
      .status(400)
      .json({ status: 'error', message: 'Please accept consent to be contacted.' });
  }

  const partnerLeadId = generatePartnerLeadId();
  const sheetUrl = process.env.GOOGLE_SHEET_WEBHOOK_URL || DEFAULT_SHEET_WEBHOOK_URL;

  // 1. Check 24h duplicate & save to Google Sheet
  let sheetResult;
  try {
    sheetResult = await sendToGoogleSheet(sheetUrl, {
      name,
      phone: mobileNo,
      city,
      pincode,
      concernCode,
      partnerLeadId,
      mode,
      source: String(body.source || '').trim(),
      medium: String(body.medium || '').trim(),
      campaign: String(body.campaign || '').trim(),
      page: String(body.page || '').trim(),
    });
  } catch (sheetErr) {
    console.error('Google Sheet error:', sheetErr);
    return res.status(502).json({
      status: 'error',
      message: 'Could not process your request right now. Please try again.',
    });
  }

  if (sheetResult?.status === 'duplicate') {
    return res.status(200).json({
      status: 'duplicate',
      message: sheetResult.message || 'You already submitted. Please wait for 24 hours.',
    });
  }

  if (sheetResult?.status === 'error') {
    return res.status(400).json({
      status: 'error',
      message: sheetResult.message || 'Validation failed.',
    });
  }

  // 2. Push to Ayurvedic Zone CRM
  const crmPayload = {
    partnerLeadId,
    name,
    mobileNo,
    pincode,
    concernCode,
    consent: true,
  };

  if (city) crmPayload.city = city;
  if (mode) crmPayload.message = cleanPlainText(`Consultation Mode: ${mode}`, 500);

  const campaign = cleanCampaign(body.campaign);
  if (campaign) crmPayload.campaign = campaign;

  const utmSource = cleanUtm(body.source);
  if (utmSource) crmPayload.utmSource = utmSource;

  const utmMedium = cleanUtm(body.medium);
  if (utmMedium) crmPayload.utmMedium = utmMedium;

  try {
    const crmResult = await sendToCrmWithRetry(crmPayload, partnerLeadId);
    console.log(
      `Lead synced partnerLeadId=${partnerLeadId} leadReference=${crmResult.leadReference} duplicate=${crmResult.duplicate}`
    );
    return res.status(200).json({
      status: 'success',
      message: 'Consultation request saved.',
      leadReference: crmResult.leadReference,
    });
  } catch (crmErr) {
    console.error('CRM sync failed after Sheet save:', crmErr);
    return res.status(crmErr.statusCode || 502).json({
      status: 'error',
      message: crmErr.message || 'CRM sync failed. Please call +91 88799 47994.',
    });
  }
};

module.exports._internals = { signLeadRequest, normalizePhone };
