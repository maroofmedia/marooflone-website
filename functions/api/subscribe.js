const BREVO_CONTACTS_ENDPOINT = "https://api.brevo.com/v3/contacts";
const BREVO_DOI_ENDPOINT = "https://api.brevo.com/v3/contacts/doubleOptinConfirmation";
const TURNSTILE_SITEVERIFY_ENDPOINT = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_ACTION = "newsletter_subscribe";
const REDIRECTION_URL = "https://marooflone.com/newsletter/?confirmed=1";
const MAX_BODY_BYTES = 4096;

const ALLOWED_ORIGINS = new Set([
  "https://marooflone.com",
  "https://www.marooflone.com",
]);

const ALLOWED_TURNSTILE_HOSTNAMES = new Set([
  "marooflone.com",
  "www.marooflone.com",
]);

const EMAIL_REGEX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function isAllowedOrigin(request) {
  let requestUrl;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }

  const checkOrigin = (candidate) => {
    if (ALLOWED_ORIGINS.has(candidate)) {
      return true;
    }
    if (isLocalHost(requestUrl.hostname)) {
      try {
        const parsed = new URL(candidate);
        return parsed.protocol === "http:" && isLocalHost(parsed.hostname);
      } catch {
        return false;
      }
    }
    return false;
  };

  const origin = request.headers.get("Origin");
  if (origin) {
    return checkOrigin(origin);
  }

  const referer = request.headers.get("Referer");
  if (!referer) {
    return false;
  }

  try {
    return checkOrigin(new URL(referer).origin);
  } catch {
    return false;
  }
}

function normalizeAndValidateEmail(rawEmail) {
  if (typeof rawEmail !== "string") {
    return null;
  }

  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || normalized.includes("..")) {
    return null;
  }

  if (!EMAIL_REGEX.test(normalized)) {
    return null;
  }

  return normalized;
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method !== "POST") {
    return jsonResponse(
      405,
      { success: false, message: "Method not allowed." },
      { Allow: "POST" }
    );
  }

  if (!isAllowedOrigin(request)) {
    return jsonResponse(403, {
      success: false,
      message: "Forbidden.",
    });
  }

  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return jsonResponse(415, {
      success: false,
      message: "Unsupported media type.",
    });
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return jsonResponse(413, {
        success: false,
        message: "Request payload too large.",
      });
    }
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return jsonResponse(400, {
      success: false,
      message: "Invalid request body.",
    });
  }

  if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
    return jsonResponse(413, {
      success: false,
      message: "Request payload too large.",
    });
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, {
      success: false,
      message: "Invalid JSON payload.",
    });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, {
      success: false,
      message: "Invalid request payload.",
    });
  }

  // Honeypot check
  if (body.website !== undefined) {
    if (typeof body.website !== "string" || body.website.trim().length > 0) {
      return jsonResponse(400, {
        success: false,
        message: "Unable to process request.",
      });
    }
  }

  const turnstileToken =
    typeof body["cf-turnstile-response"] === "string"
      ? body["cf-turnstile-response"].trim()
      : "";

  const email = normalizeAndValidateEmail(body.email);
  if (!email) {
    return jsonResponse(400, {
      success: false,
      message: "Please enter a valid email address.",
    });
  }

  if (!turnstileToken) {
    return jsonResponse(400, {
      success: false,
      message: "Please complete the verification check.",
    });
  }

  const turnstileSecret = env.TURNSTILE_SECRET || env.TURNSTILE_SECRET_KEY;
  const apiKey = env.NEWSLETTER_API_KEY;
  const listId = Number.parseInt(env.NEWSLETTER_LIST_ID, 10);
  const templateId = Number.parseInt(env.NEWSLETTER_DOI_TEMPLATE_ID, 10);

  if (
    typeof turnstileSecret !== "string" ||
    !turnstileSecret.trim() ||
    typeof apiKey !== "string" ||
    !apiKey.trim() ||
    !Number.isInteger(listId) ||
    listId <= 0 ||
    !Number.isInteger(templateId) ||
    templateId <= 0
  ) {
    console.error("Newsletter function misconfigured: missing required environment variables.");
    return jsonResponse(500, {
      success: false,
      message: "We couldn't process your request right now. Please try again later.",
    });
  }

  // Verify Turnstile token server-side via Siteverify
  const svForm = new URLSearchParams();
  svForm.set("secret", turnstileSecret.trim());
  svForm.set("response", turnstileToken);
  const remoteIp = request.headers.get("CF-Connecting-IP");
  if (remoteIp) {
    svForm.set("remoteip", remoteIp);
  }

  let siteverifyRes;
  try {
    siteverifyRes = await fetch(TURNSTILE_SITEVERIFY_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: svForm.toString(),
    });
  } catch {
    console.error("Turnstile siteverify failed due to a network error.");
    return jsonResponse(502, {
      success: false,
      message: "We couldn't process your request right now. Please try again later.",
    });
  }

  let svData = null;
  try {
    svData = await siteverifyRes.json();
  } catch {
    svData = null;
  }

  let requestHostname = "";
  try {
    requestHostname = new URL(request.url).hostname;
  } catch {}

  const svHostname = typeof svData?.hostname === "string" ? svData.hostname.toLowerCase() : "";
  const hostnameAllowed =
    ALLOWED_TURNSTILE_HOSTNAMES.has(svHostname) ||
    (isLocalHost(requestHostname) && isLocalHost(svHostname));
  const actionAllowed = !svData?.action || svData.action === TURNSTILE_ACTION;

  if (!siteverifyRes.ok || svData?.success !== true || !hostnameAllowed || !actionAllowed) {
    return jsonResponse(403, {
      success: false,
      message: "Verification failed. Please try again.",
    });
  }

  const trimmedKey = apiKey.trim();

  // Check if contact is already confirmed in the target newsletter list
  let contactCheckResponse;
  try {
    contactCheckResponse = await fetch(`${BREVO_CONTACTS_ENDPOINT}/${encodeURIComponent(email)}`, {
      method: "GET",
      headers: {
        accept: "application/json",
        "api-key": trimmedKey,
      },
    });
  } catch {
    console.error("Newsletter contact lookup failed due to a network error.");
    return jsonResponse(502, {
      success: false,
      message: "We couldn't process your request right now. Please try again later.",
    });
  }

  if (contactCheckResponse.ok) {
    let existingContact = null;
    try {
      existingContact = await contactCheckResponse.json();
    } catch {
      existingContact = null;
    }

    if (Array.isArray(existingContact?.listIds) && existingContact.listIds.includes(listId)) {
      return jsonResponse(409, {
        success: false,
        message: "This email is already subscribed.",
      });
    }
  } else if (contactCheckResponse.status !== 404) {
    console.error(`Newsletter contact lookup error: status ${contactCheckResponse.status}`);
    return jsonResponse(503, {
      success: false,
      message: "We couldn't process your request right now. Please try again later.",
    });
  }

  let brevoResponse;
  try {
    brevoResponse = await fetch(BREVO_DOI_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "api-key": trimmedKey,
      },
      body: JSON.stringify({
        email,
        includeListIds: [listId],
        templateId,
        redirectionUrl: REDIRECTION_URL,
      }),
    });
  } catch {
    console.error("Newsletter upstream request failed due to a network error.");
    return jsonResponse(502, {
      success: false,
      message: "We couldn't process your request right now. Please try again later.",
    });
  }

  if (brevoResponse.ok) {
    return jsonResponse(200, {
      success: true,
      message: "Please check your inbox and confirm your subscription.",
    });
  }

  let brevoError = null;
  try {
    brevoError = await brevoResponse.json();
  } catch {
    brevoError = null;
  }

  const brevoCode = typeof brevoError?.code === "string" ? brevoError.code : "";
  const brevoMsg = typeof brevoError?.message === "string" ? brevoError.message.toLowerCase() : "";

  if (
    brevoResponse.status === 409 ||
    brevoCode === "duplicate_parameter" ||
    brevoMsg.includes("already exist") ||
    brevoMsg.includes("already subscribed")
  ) {
    return jsonResponse(409, {
      success: false,
      message: "This email is already subscribed or pending confirmation.",
    });
  }

  if (brevoResponse.status === 400 && brevoCode === "invalid_parameter") {
    return jsonResponse(400, {
      success: false,
      message: "Please enter a valid email address.",
    });
  }

  console.error(`Newsletter upstream error: status ${brevoResponse.status}`);
  return jsonResponse(503, {
    success: false,
    message: "We couldn't process your request right now. Please try again later.",
  });
}
