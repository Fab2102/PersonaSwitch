/* mvp.js
 * Plug-And-Play Dynamic Website Personalization (MVP + Gemini direct demo)
 *
 * How it works
 * - Collects lightweight visitor signals (query, UTM, referrer type, path).
 * - Builds a "base decision" from your finite variant registry (rule-based).
 * - Optionally calls Gemini (direct) to pick:
 *   - template
 *   - hero_image (asset key)
 *   - ctaType: "Buy" | "Compare" | "Explore"
 * - Validates AI output against strict allowlists (finite inventory).
 * - If AI fails (key missing, CORS, timeout, bad JSON), falls back to rules.
 *
 * Debugging
 * - window.PAP_CONFIG.debug   -> console logs
 * - window.PAP_CONFIG.debugUI -> on-page decision panel
 * - ?pap_debug=1              -> forces debug + debugUI for that page load
 *
 * NOTE
 * - "direct" mode exposes your key in the browser. Use only for local demos.
 */

(function () {
  "use strict";

  // ============================================================
  // 0) PUT YOUR GEMINI API KEY HERE
  // ============================================================
  // This is the only place you need to change for the key.
  // Example: const GEMINI_API_KEY = "AIzaSy...";
  const GEMINI_API_KEY = "secret";

  // ============================================================
  // 1) Default config
  // ============================================================
  const DEFAULT_CONFIG = {
    debug: false,
    debugUI: false,

    previewParam: "pap_preview",
    debugParam: "pap_debug",
    defaultIntent: "DEFAULT",

    dom: {
      heroImage: "#pap-hero-image",
      heroHeadline: "#pap-hero-headline",
      heroSubheadline: "#pap-hero-subheadline",
      heroCta: "#pap-hero-cta",
      sectionsContainer: "#pap-sections",
    },

    assets: {
      img_default: "",
    },

    templates: {
      Hero_A: { id: "Hero_A" },
      Hero_B: { id: "Hero_B" },
      Hero_C: { id: "Hero_C" },
    },

    variants: {
      DEFAULT: {
        intent: "DEFAULT",
        template: "Hero_A",
        hero_image: "img_default",
        headline: "Welcome.",
        subheadline: "Default hero.",
        cta_text: "Shop now",
        cta_link: "/",
        sectionOrder: [],
      },
    },

    rules: [],

    ai: {
      enabled: true,

      // "direct" uses Gemini REST from the browser (demo only)
      // "proxy" is left in but not implemented here (you asked for only mvp.js)
      mode: "direct", // "direct" | "proxy"
      endpoint: "",

      // Keep this a bit higher than 1200ms to avoid constant fallbacks
      timeoutMs: 2500,

      // Cache decisions per visitor signal set (sessionStorage)
      cacheTtlMs: 10 * 60 * 1000,

      ctaTypes: ["Buy", "Compare", "Explore"],

      ctaLabels: {
        Buy: "View Deals",
        Compare: "Compare Models",
        Explore: "Shop Premium Monitors",
      },

      ctaLinks: {
        Buy: "#",
        Compare: "#",
        Explore: "#",
      },

      gemini: {
        // apiKey can also be set via config, but file-level key takes priority:
        apiKey: "",
        model: "gemini-2.0-flash",
      },
    },
  };

  // ============================================================
  // 2) Utilities
  // ============================================================
  function deepMerge(base, override) {
    const out = { ...base };
    for (const k in override) {
      const v = override[k];
      if (v && typeof v === "object" && !Array.isArray(v)) {
        out[k] = deepMerge(base[k] || {}, v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function safeQuerySelector(sel) {
    try {
      return document.querySelector(sel);
    } catch {
      return null;
    }
  }

  function normalizeString(s) {
    return (s || "").toString().trim().toLowerCase();
  }

  function getSearchParams() {
    const params = new URLSearchParams(window.location.search || "");
    const obj = {};
    params.forEach((v, k) => (obj[k] = v));
    return { params, obj };
  }

  function getReferrerType(referrer) {
    const r = normalizeString(referrer);
    if (!r) return "direct";

    const isSearch =
      r.includes("google.") || r.includes("bing.") || r.includes("duckduckgo.");
    if (isSearch) return "google";

    const isSocial =
      r.includes("facebook.") ||
      r.includes("instagram.") ||
      r.includes("tiktok.") ||
      r.includes("twitter.") ||
      r.includes("x.com") ||
      r.includes("linkedin.") ||
      r.includes("reddit.");
    if (isSocial) return "social";

    const isEmail =
      r.includes("mail.") ||
      r.includes("gmail.") ||
      r.includes("outlook.") ||
      r.includes("newsletter");
    if (isEmail) return "email";

    return "other";
  }

  function collectContext(config) {
    const { params, obj } = getSearchParams();
    const referrer = document.referrer || "";
    const referrerType = getReferrerType(referrer);

    const q =
      normalizeString(obj.q) ||
      normalizeString(obj.query) ||
      normalizeString(obj.s) ||
      normalizeString(obj.search) ||
      "";

    const utm_source = normalizeString(obj.utm_source);
    const utm_medium = normalizeString(obj.utm_medium);
    const utm_campaign = normalizeString(obj.utm_campaign);

    const preview = normalizeString(params.get(config.previewParam));
    const debugFlag = params.get(config.debugParam) === "1";

    const haystack = [
      q,
      window.location.pathname,
      window.location.href,
      utm_source,
      utm_medium,
      utm_campaign,
    ]
      .filter(Boolean)
      .join(" ");

    return {
      query: q,
      haystack,
      utm: { utm_source, utm_medium, utm_campaign },
      referrer,
      referrerType,
      previewIntent: preview || null,
      debugFlag,
    };
  }

  function listHas(list, value) {
    return (
      typeof value === "string" && Array.isArray(list) && list.includes(value)
    );
  }

  function withTimeout(ms, promiseFactory) {
    if (!ms || ms <= 0) return promiseFactory(null);

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    return promiseFactory(ctrl.signal).finally(() => clearTimeout(t));
  }

  function buildAiCacheKey(context) {
    // stable key, short-ish, session-scoped
    return (
      "pap_ai_" +
      btoa(
        JSON.stringify({
          q: context.query,
          r: context.referrerType,
          u: context.utm,
          p: window.location.pathname,
        }),
      )
    );
  }

  function readAiCache(ttlMs, key) {
    if (!ttlMs || ttlMs <= 0) return null;
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj.ts !== "number") return null;
      if (Date.now() - obj.ts > ttlMs) return null;
      return obj.value || null;
    } catch {
      return null;
    }
  }

  function writeAiCache(ttlMs, key, value) {
    if (!ttlMs || ttlMs <= 0) return;
    try {
      sessionStorage.setItem(key, JSON.stringify({ ts: Date.now(), value }));
    } catch {
      // ignore
    }
  }

  // ============================================================
  // 3) Rules engine (fallback)
  // ============================================================
  function ruleMatches(ruleWhen, context) {
    const haystack = context.haystack;

    if (Array.isArray(ruleWhen.queryAny) && ruleWhen.queryAny.length > 0) {
      const hit = ruleWhen.queryAny.some((kw) =>
        haystack.includes(normalizeString(kw)),
      );
      if (!hit) return false;
    }

    if (
      Array.isArray(ruleWhen.referrerTypeAny) &&
      ruleWhen.referrerTypeAny.length > 0
    ) {
      const hit = ruleWhen.referrerTypeAny.some(
        (t) => normalizeString(t) === context.referrerType,
      );
      if (!hit) return false;
    }

    return true;
  }

  function decideIntent(config, context) {
    if (context.previewIntent) {
      const forced = context.previewIntent.toUpperCase();
      return {
        intent: forced,
        reason: `Preview forced via ?${config.previewParam}=${context.previewIntent}`,
        signals: { preview: true },
      };
    }

    let best = null;
    const matches = [];

    for (const rule of config.rules || []) {
      if (!rule || !rule.when || !rule.thenIntent) continue;

      if (ruleMatches(rule.when, context)) {
        const weight = Number(rule.weight || 0);
        const thenIntent = String(rule.thenIntent).toUpperCase();

        matches.push({
          id: rule.id || "rule",
          thenIntent,
          weight,
          reason: rule.reason || "Matched rule.",
        });

        if (!best || weight > best.weight) {
          best = { thenIntent, weight, reason: rule.reason, id: rule.id };
        }
      }
    }

    if (best) {
      return {
        intent: best.thenIntent,
        reason: best.reason || `Rule matched (${best.id})`,
        signals: {
          preview: false,
          referrerType: context.referrerType,
          query: context.query,
          matchedRules: matches,
        },
      };
    }

    return {
      intent: String(config.defaultIntent || "DEFAULT").toUpperCase(),
      reason: "No rules matched. Fallback to default.",
      signals: {
        preview: false,
        referrerType: context.referrerType,
        query: context.query,
        matchedRules: [],
      },
    };
  }

  function buildDecisionFromVariant(config, context, intentResult) {
    const intent = intentResult.intent;

    const variant =
      config.variants[intent] ||
      config.variants[config.defaultIntent] ||
      config.variants.DEFAULT;

    const usedVariant = variant || config.variants.DEFAULT;

    return {
      intent,
      template: usedVariant.template,
      hero_image: usedVariant.hero_image,
      headline: usedVariant.headline,
      subheadline: usedVariant.subheadline,
      cta: usedVariant.cta_text,
      cta_link: usedVariant.cta_link,
      sectionOrder: Array.isArray(usedVariant.sectionOrder)
        ? usedVariant.sectionOrder
        : [],
      reason: intentResult.reason,
      signals: intentResult.signals,
      meta: {
        referrerType: context.referrerType,
        utm: context.utm,
      },
    };
  }

  // ============================================================
  // 4) AI: allowlists + validation + Gemini call (not working)
  // ============================================================
  function buildAllowed(config) {
    const intents = Object.keys(config.variants || {}).map((k) =>
      k.toUpperCase(),
    );
    const templates = Object.keys(config.templates || {});
    const hero_images = Object.keys(config.assets || {});
    const ctaTypes =
      config.ai &&
      Array.isArray(config.ai.ctaTypes) &&
      config.ai.ctaTypes.length
        ? config.ai.ctaTypes
        : ["Buy", "Compare", "Explore"];

    return { intents, templates, hero_images, ctaTypes };
  }

  function normalizeCtaType(v) {
    const s = (v || "").toString().trim().toLowerCase();
    if (s === "buy") return "Buy";
    if (s === "compare") return "Compare";
    if (s === "explore") return "Explore";
    return "";
  }

  function validateAiResult(allowed, raw) {
    if (!raw || typeof raw !== "object") return null;

    const out = {
      intent: raw.intent ? String(raw.intent).toUpperCase() : "",
      template: raw.template,
      hero_image: raw.hero_image,
      ctaType: normalizeCtaType(raw.ctaType || raw.cta || raw.cta_type),
      reason: raw.reason,
    };

    // minimum required
    if (!listHas(allowed.templates, out.template)) return null;
    if (!listHas(allowed.hero_images, out.hero_image)) return null;
    if (!listHas(allowed.ctaTypes, out.ctaType)) return null;
    if (typeof out.reason !== "string" || out.reason.trim().length < 3)
      return null;

    // intent optional
    if (out.intent && !listHas(allowed.intents, out.intent)) out.intent = "";

    return out;
  }

  function extractGeminiTextResponse(rawResponse) {
    // Gemini REST responses can vary; this is the common candidate shape.
    const text =
      rawResponse &&
      rawResponse.candidates &&
      rawResponse.candidates[0] &&
      rawResponse.candidates[0].content &&
      rawResponse.candidates[0].content.parts &&
      rawResponse.candidates[0].content.parts[0] &&
      rawResponse.candidates[0].content.parts[0].text;

    return typeof text === "string" ? text : "";
  }

  async function decideWithAI(config, context, allowed) {
    if (!config.ai || !config.ai.enabled) return null;

    const ttl = Number(config.ai.cacheTtlMs || 0);
    const cacheKey = buildAiCacheKey(context);
    const cached = readAiCache(ttl, cacheKey);
    if (cached) return cached;

    const payload = {
      context: {
        query: context.query,
        referrerType: context.referrerType,
        utm: context.utm,
        path: window.location.pathname,
      },
      allowed,
    };

    // Only DIRECT is implemented here (you wanted no backend file).
    if (String(config.ai.mode || "").toLowerCase() !== "direct") return null;

    // Key selection priority:
    // 1) window.PAP_CONFIG.ai.gemini.apiKey (if you ever set it)
    // 2) GEMINI_API_KEY from this file (recommended for your request)
    const apiKey =
      (config.ai.gemini && config.ai.gemini.apiKey) || GEMINI_API_KEY;

    const model =
      (config.ai.gemini && config.ai.gemini.model) || "gemini-2.5-flash";

    if (!apiKey || apiKey === "PASTE_YOUR_GEMINI_KEY_HERE") {
      if (config.debug) {
        console.warn(
          "[PAP] AI skipped: missing Gemini API key. Set GEMINI_API_KEY in mvp.js.",
        );
      }
      return null;
    }

    // Strict schema. Even if the model respects it, we still validate.
    const responseSchema = {
      type: "object",
      properties: {
        intent: { type: "string", enum: allowed.intents },
        template: { type: "string", enum: allowed.templates },
        hero_image: { type: "string", enum: allowed.hero_images },
        ctaType: { type: "string", enum: allowed.ctaTypes },
        reason: { type: "string" },
      },
      required: ["template", "hero_image", "ctaType", "reason"],
    };

    const prompt = [
      "You are a website personalization decision engine for an e-commerce monitor shop.",
      "Pick the best hero experience for THIS visitor based on signals.",
      "",
      "Hard rules:",
      "- Choose ONLY from the provided enums.",
      "- Do not invent new IDs.",
      "- Keep reason to one short sentence referencing the signals (query/referrer/utm/path).",
      "",
      "Signals:",
      JSON.stringify(payload.context),
      "",
      "Allowed enums:",
      JSON.stringify(payload.allowed),
      "",
      "Return JSON only.",
    ].join("\n");

    const body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema,
        // keep it deterministic-ish
        temperature: 0.2,
      },
    };

    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(model) +
      ":generateContent";

    try {
      const rawResponse = await withTimeout(
        Number(config.ai.timeoutMs || 0),
        (signal) =>
          fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-goog-api-key": apiKey,
            },
            body: JSON.stringify(body),
            signal: signal || undefined,
          }).then(async (r) => {
            if (!r.ok) {
              const txt = await r.text().catch(() => "");
              return { __httpError: true, status: r.status, body: txt };
            }
            return r.json();
          }),
      );

      if (rawResponse && rawResponse.__httpError) {
        if (config.debug) {
          console.warn("[PAP] Gemini HTTP error", {
            status: rawResponse.status,
            body: (rawResponse.body || "").slice(0, 300),
          });
        }
        return null;
      }

      const text = extractGeminiTextResponse(rawResponse);
      if (!text) {
        if (config.debug) console.warn("[PAP] Gemini returned no text.");
        return null;
      }

      let obj = null;
      try {
        obj = JSON.parse(text);
      } catch (e) {
        if (config.debug) {
          console.warn(
            "[PAP] Gemini returned non-JSON text (first 300 chars)",
            {
              text: text.slice(0, 300),
            },
          );
        }
        return null;
      }

      const valid = validateAiResult(allowed, obj);
      if (!valid) {
        if (config.debug) {
          console.warn("[PAP] Gemini JSON failed validation", obj);
        }
        return null;
      }

      writeAiCache(ttl, cacheKey, valid);
      return valid;
    } catch (e) {
      if (config.debug) {
        console.warn("[PAP] Gemini request failed (likely CORS/timeout)", e);
      }
      return null;
    }
  }

  // ============================================================
  // 5) Decision composition (AI overrides minimum + stays finite)
  // ============================================================
  function pickVariantByIntent(config, intentUpper) {
    if (!intentUpper) return null;
    return config.variants[intentUpper] || null;
  }

  function findClosestVariant(config, aiPick) {
    // If AI gives no intent, choose a finite variant for copy/sections.
    const entries = Object.entries(config.variants || {});
    for (const [k, v] of entries) {
      if (!v) continue;
      if (
        v.template === aiPick.template &&
        v.hero_image === aiPick.hero_image
      ) {
        return { key: k.toUpperCase(), variant: v };
      }
    }
    return null;
  }

  function applyAiPickToDecision(config, baseDecision, aiPick) {
    const out = { ...baseDecision };

    // minimum AI choices
    out.template = aiPick.template;
    out.hero_image = aiPick.hero_image;

    // CTA type -> finite label + link
    const labelMap = (config.ai && config.ai.ctaLabels) || {};
    const linkMap = (config.ai && config.ai.ctaLinks) || {};

    if (labelMap[aiPick.ctaType]) out.cta = labelMap[aiPick.ctaType];
    if (linkMap[aiPick.ctaType]) out.cta_link = linkMap[aiPick.ctaType];

    // AI reason
    out.reason = aiPick.reason;

    out.signals = {
      ...(out.signals || {}),
      ai: true,
      aiCtaType: aiPick.ctaType,
    };

    // If AI gives a valid intent, use that variant for safe copy + section order.
    const forced = pickVariantByIntent(config, aiPick.intent);
    if (forced) {
      out.intent = aiPick.intent;
      out.headline = forced.headline;
      out.subheadline = forced.subheadline;
      out.sectionOrder = Array.isArray(forced.sectionOrder)
        ? forced.sectionOrder
        : out.sectionOrder;
      return out;
    }

    // Otherwise pick closest
    const closest = findClosestVariant(config, aiPick);
    if (closest && closest.variant) {
      out.intent = closest.key;
      out.headline = closest.variant.headline;
      out.subheadline = closest.variant.subheadline;
      out.sectionOrder = Array.isArray(closest.variant.sectionOrder)
        ? closest.variant.sectionOrder
        : out.sectionOrder;
    }

    return out;
  }

  // ============================================================
  // 6) DOM injection + tracking + output
  // ============================================================
  function applyDecision(config, decision) {
    const imgEl = safeQuerySelector(config.dom.heroImage);
    const hEl = safeQuerySelector(config.dom.heroHeadline);
    const sEl = safeQuerySelector(config.dom.heroSubheadline);
    const ctaEl = safeQuerySelector(config.dom.heroCta);

    const assetUrl = config.assets[decision.hero_image] || "";

    if (imgEl) {
      const tag = imgEl.tagName ? imgEl.tagName.toLowerCase() : "";
      if (tag === "img") {
        if (assetUrl) imgEl.src = assetUrl;
        if (decision.headline) imgEl.alt = decision.headline;
      } else {
        if (assetUrl) imgEl.style.backgroundImage = `url("${assetUrl}")`;
      }
    }

    if (hEl && typeof decision.headline === "string")
      hEl.textContent = decision.headline;
    if (sEl && typeof decision.subheadline === "string")
      sEl.textContent = decision.subheadline;

    if (ctaEl) {
      if (typeof decision.cta === "string") ctaEl.textContent = decision.cta;

      const tag = ctaEl.tagName ? ctaEl.tagName.toLowerCase() : "";
      if (tag === "a" && decision.cta_link) {
        ctaEl.setAttribute("href", decision.cta_link);
      } else if (decision.cta_link) {
        ctaEl.setAttribute("data-pap-link", decision.cta_link);
      }
    }

    if (config.dom.sectionsContainer && decision.sectionOrder.length > 0) {
      const container = safeQuerySelector(config.dom.sectionsContainer);
      if (!container) return;

      const map = new Map();
      Array.from(container.children).forEach((el) => {
        const key = normalizeString(el.getAttribute("data-section") || "");
        if (key) map.set(key, el);
      });

      for (const keyRaw of decision.sectionOrder) {
        const key = normalizeString(keyRaw);
        const el = map.get(key);
        if (el) container.appendChild(el);
      }
    }
  }

  function attachTracking(config, decision) {
    const ctaEl = safeQuerySelector(config.dom.heroCta);
    if (!ctaEl) return;

    ctaEl.addEventListener(
      "click",
      function () {
        if (!config.debug) return;
        console.log("[PAP] CTA click", {
          intent: decision.intent,
          template: decision.template,
          cta: decision.cta,
          cta_link: decision.cta_link,
          ai: decision.signals && decision.signals.ai,
        });
      },
      { passive: true },
    );
  }

  function toStructuredDecision(decision) {
    return {
      intent: decision.intent,
      template: decision.template,
      hero_image: decision.hero_image,
      cta: decision.cta,
      reason: decision.reason,
    };
  }

  function outputStructuredDecision(config, structured) {
    if (!config.debug) return;

    console.log("[PAP] structured decision");
    console.log(JSON.stringify(structured, null, 2));

    if (!config.debugUI) return;

    const existing = document.getElementById("pap-structured-decision");
    if (existing) existing.remove();

    const pre = document.createElement("pre");
    pre.id = "pap-structured-decision";

    pre.style.position = "fixed";
    pre.style.left = "16px";
    pre.style.bottom = "16px";
    pre.style.zIndex = "999999";
    pre.style.maxWidth = "360px";
    pre.style.padding = "12px 14px";
    pre.style.borderRadius = "10px";
    pre.style.background = "rgba(17, 17, 17, 0.92)";
    pre.style.color = "#e5e5e5";
    pre.style.fontFamily =
      "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
    pre.style.fontSize = "12px";
    pre.style.lineHeight = "1.35";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.boxShadow = "0 10px 30px rgba(0,0,0,0.25)";

    pre.textContent = JSON.stringify(structured, null, 2);
    document.body.appendChild(pre);
  }

  // ============================================================
  // 7) Boot (async because AI)
  // ============================================================
  async function boot() {
    const userConfig = window.PAP_CONFIG || {};
    const config = deepMerge(DEFAULT_CONFIG, userConfig);

    const context = collectContext(config);

    // Debug toggles
    const debugOn = Boolean(config.debug || context.debugFlag);
    config.debug = debugOn;
    config.debugUI = Boolean(config.debugUI || context.debugFlag);

    // Base decision (rules)
    const intentResult = decideIntent(config, context);
    let decision = buildDecisionFromVariant(config, context, intentResult);
    decision.signals = { ...(decision.signals || {}), ai: false };

    // AI attempt
    const allowed = buildAllowed(config);
    const aiPick = await decideWithAI(config, context, allowed);

    if (aiPick) {
      decision = applyAiPickToDecision(config, decision, aiPick);
    }

    applyDecision(config, decision);
    attachTracking(config, decision);

    window.PAP_LAST_DECISION = decision;

    const structured = toStructuredDecision(decision);
    window.PAP_STRUCTURED_DECISION = structured;

    outputStructuredDecision(config, structured);

    if (config.debug) {
      console.log("[PAP] context", context);
      console.log("[PAP] decision (full)", decision);
      console.log("[PAP] ai enabled", !!(config.ai && config.ai.enabled));
      console.log("[PAP] ai mode", config.ai && config.ai.mode);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      boot();
    });
  } else {
    boot();
  }
})();
