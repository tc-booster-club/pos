export async function onRequest(context) {
  const { request, env } = context;

  const corsHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (!env.DB) {
    return new Response(
      JSON.stringify({ ok: false, error: "D1 database binding 'DB' not found." }),
      { status: 500, headers: corsHeaders }
    );
  }

  const db = env.DB;

  async function ensureSchema() {
    await db.batch([
      db.prepare(
        "CREATE TABLE IF NOT EXISTS pos_inventory (id TEXT PRIMARY KEY, sort_order INTEGER DEFAULT 0, name TEXT NOT NULL, price REAL DEFAULT 0, stock INTEGER DEFAULT 0, is_patch_deal INTEGER DEFAULT 0, img TEXT DEFAULT '')"
      ),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS pos_sales (uid TEXT PRIMARY KEY, order_id TEXT, timestamp TEXT, item_name TEXT, qty INTEGER DEFAULT 1, total REAL DEFAULT 0, payment_method TEXT DEFAULT '', seller TEXT DEFAULT '', buyer TEXT DEFAULT '', raw_json TEXT DEFAULT '{}', is_voided INTEGER DEFAULT 0)"
      ),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS pos_settings (key TEXT PRIMARY KEY, value TEXT DEFAULT '')"
      ),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS pos_subscribers (email TEXT PRIMARY KEY, name TEXT DEFAULT '', created_at TEXT DEFAULT '', is_active INTEGER DEFAULT 1, last_notified_event_id TEXT DEFAULT '', last_notified_at TEXT DEFAULT '')"
      ),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS pos_shop_visits (day_key TEXT PRIMARY KEY, visit_count INTEGER DEFAULT 0)"
      )
    ]);

    // Safe non-destructive migration for existing pos_subscribers tables
    try {
      await db.prepare("ALTER TABLE pos_subscribers ADD COLUMN last_notified_event_id TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE pos_subscribers ADD COLUMN last_notified_at TEXT DEFAULT ''").run();
    } catch (_) {}
  }

  async function touchUpdated() {
    const now = String(Date.now());
    await db
      .prepare("INSERT OR REPLACE INTO pos_settings (key, value) VALUES ('__last_updated', ?)")
      .bind(now)
      .run();
    return now;
  }

  function isPinValid(providedPin) {
    const expected = String(env.ADMIN_PIN || "").trim();
    if (!expected) return false;
    const given = String(providedPin || "").trim();
    if (given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
      diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
    }
    return diff === 0;
  }

  function getCentralDayKey(offsetDays) {
    const offsetMs = (offsetDays || 0) * 86400000;
    const centralShiftMs = -6 * 3600000; // CST baseline for consistent daily buckets
    const d = new Date(Date.now() + centralShiftMs + offsetMs);
    return d.toISOString().slice(0, 10);
  }

  function getCentralTimestampLabel() {
    const centralShiftMs = -6 * 3600000;
    const d = new Date(Date.now() + centralShiftMs);
    return d.toISOString().slice(0, 16).replace("T", " ") + " CT";
  }

  function isMilEmail(email) {
    return /\.mil$/i.test(String(email || "").trim());
  }

  function escapeHtmlEmail(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatMerchDisplayName(rawName) {
    const s = String(rawName || "").trim();
    if (/^laynyard\s*-\s*purple$/i.test(s)) return "Lanyard - Purple";
    return s;
  }

  function shouldHideNonMerch(itemName, itemId) {
    const n = String(itemName || "").trim();
    if (!n || n.indexOf("__BOOSTER_SETTINGS__") === 0 || String(itemId) === "999999") return true;
    if (/^\[(Donation|Fundraiser|Auction|Event)\]/i.test(n)) return true;
    if (/\b(ticket|tickets|holiday party|donation|auction|raffle|fundraiser|voucher)\b/i.test(n)) return true;
    return false;
  }

  async function getLiveInStockMerchSummary() {
    const invRes = await db
      .prepare("SELECT id, name, price, stock, is_patch_deal FROM pos_inventory ORDER BY sort_order ASC, rowid ASC")
      .all();
    const rows = invRes.results || [];
    const available = [];
    for (const r of rows) {
      if (shouldHideNonMerch(r.name, r.id)) continue;
      const st = Number(r.stock) || 0;
      if (st <= 0) continue;
      const nm = formatMerchDisplayName(r.name);
      const pr = (Number(r.price) || 0).toFixed(2);
      available.push(nm + " ($" + pr + ")");
    }
    if (available.length === 0) {
      return "Official Coins, Patches (2 for $15 Mix & Match!), Lanyards, Stickers & Badge Reels";
    }
    return available.join("  |  ");
  }

  // Safeguard #1: Auto-Expire Stale Pop-Up Banners automatically!
  function isScheduleExpired(scheduleObj) {
    if (!scheduleObj || typeof scheduleObj !== "object") return false;
    const expMs = Number(scheduleObj.expiresAtEpochMs) || 0;
    if (expMs > 0 && Date.now() >= expMs) {
      return true;
    }
    return false;
  }

  function normalizeActiveSchedule(rawBw) {
    if (!rawBw || typeof rawBw !== "object") {
      return { heading: "", datesText: "", updatedAt: "", eventId: "", expiresAtEpochMs: 0, expiresAtIso: "", isExpired: false };
    }
    if (isScheduleExpired(rawBw)) {
      return {
        heading: "",
        datesText: "",
        updatedAt: rawBw.updatedAt || "",
        eventId: "",
        expiresAtEpochMs: 0,
        expiresAtIso: "",
        isExpired: true,
        expiredEventId: rawBw.eventId || ""
      };
    }
    const cleanDates = String(rawBw.datesText || "").trim();
    if (!cleanDates) {
      return { heading: "", datesText: "", updatedAt: rawBw.updatedAt || "", eventId: "", expiresAtEpochMs: 0, expiresAtIso: "", isExpired: false };
    }
    return {
      heading: String(rawBw.heading || "").trim(),
      datesText: cleanDates,
      updatedAt: String(rawBw.updatedAt || "").trim(),
      eventId: String(rawBw.eventId || "evt_legacy").trim(),
      expiresAtEpochMs: Number(rawBw.expiresAtEpochMs) || 0,
      expiresAtIso: String(rawBw.expiresAtIso || "").trim(),
      isExpired: false
    };
  }

  async function getStoredSettingObj(keyName) {
    const row = await db
      .prepare("SELECT value FROM pos_settings WHERE key = ?")
      .bind(keyName)
      .first();
    if (!row || !row.value) return null;
    try {
      return JSON.parse(row.value);
    } catch (_) {
      return null;
    }
  }

  async function saveStoredSettingObj(keyName, objVal) {
    await db
      .prepare("INSERT OR REPLACE INTO pos_settings (key, value) VALUES (?, ?)")
      .bind(keyName, JSON.stringify(objVal))
      .run();
  }

  // Safeguard #3: Persistent Pop-Up Event ID (stays stable during typo fixes; resets only on new event or clear)
  async function saveOrUpdateBreezewaySchedule(inputObj, forceNewEventId) {
    const existingRaw = await getStoredSettingObj("breezewaySchedule");
    const existingNorm = normalizeActiveSchedule(existingRaw);

    const datesText = String(inputObj.datesText || "").trim();
    const heading = String(inputObj.heading || "").trim();
    const stamp = String(inputObj.updatedAt || new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" })).trim();
    const expiresAtEpochMs = Number(inputObj.expiresAtEpochMs) || 0;
    const expiresAtIso = String(inputObj.expiresAtIso || "").trim();

    if (!datesText) {
      const cleared = {
        heading: "",
        datesText: "",
        updatedAt: stamp,
        eventId: "",
        expiresAtEpochMs: 0,
        expiresAtIso: ""
      };
      await saveStoredSettingObj("breezewaySchedule", cleared);
      return cleared;
    }

    let eventId = "";
    if (!forceNewEventId && inputObj.eventId) {
      eventId = String(inputObj.eventId).trim();
    } else if (!forceNewEventId && existingNorm.datesText && existingNorm.eventId) {
      eventId = existingNorm.eventId;
    } else {
      eventId = "evt_" + Date.now();
    }

    const saved = {
      heading,
      datesText,
      updatedAt: stamp,
      eventId,
      expiresAtEpochMs,
      expiresAtIso
    };
    await saveStoredSettingObj("breezewaySchedule", saved);
    return saved;
  }

  function getBrevoCredentials() {
    const brevoKey = String(env.BREVO_API_KEY || "").trim();
    const senderEmail = String(env.BREVO_SENDER_EMAIL || env.ALERT_FROM_EMAIL || "").trim();
    const senderName = String(env.BREVO_SENDER_NAME || "USTRANSCOM Booster Club").trim();
    return {
      configured: Boolean(brevoKey && senderEmail),
      brevoKey,
      senderEmail,
      senderName
    };
  }

  // Safeguard #4 + Multi-part textContent + Reply-To alignment
  function buildPopUpEmailPayloads(heading, datesText, shopUrl, inStockSummary, noticePrefix) {
    const cleanHeading = heading || "Upcoming Breezeway Pop-Up!";
    const fullSubject = (noticePrefix ? noticePrefix + " " : "") + "USTRANSCOM Booster Club Pop-Up: " + cleanHeading;

    const textContent = [
      "USTRANSCOM BOOSTER CLUB MERCHANDISE",
      cleanHeading,
      "",
      "Hello Team,",
      "",
      "We are setting up our Booster Club merchandise pop-up table in the Breezeway:",
      datesText,
      "",
      "Currently In Stock:",
      inStockSummary,
      "(Mix & Match Patch Deal: 2+ Patches for $7.50 each / $15 per pair!)",
      "",
      "Everyday Desk Pickup:",
      "Building 1900E, Room 290 (MSgt Jacob Dunn - In the back with the courier flags).",
      "Cash & Zeffy Card / Apple Pay / Google Pay accepted!",
      "",
      "Browse Live Merchandise Stock & Photos:",
      shopUrl,
      "",
      "---",
      "You received this alert because you subscribed on the USTRANSCOM Booster Club Merch page.",
      "To unsubscribe anytime, visit " + shopUrl + " and click Unsubscribe.",
      "Private Organization notice: Not a part of the Department of War or any of its components."
    ].join("\r\n");

    const htmlContent =
      '<div style="font-family:Segoe UI,Arial,sans-serif;max-width:580px;margin:0 auto;border:2px solid #0255a3;border-radius:12px;overflow:hidden;background:#ffffff;color:#0f172a;">' +
        '<div style="background:#0255a3;color:#fcfcf8;padding:18px 22px;border-bottom:4px solid #f8d163;">' +
          '<div style="font-size:12px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:#f8d163;">USTRANSCOM Booster Club Merchandise</div>' +
          '<h2 style="margin:6px 0 0;font-size:20px;">' + escapeHtmlEmail((noticePrefix ? noticePrefix + " " : "") + cleanHeading) + '</h2>' +
        '</div>' +
        '<div style="padding:20px 22px;line-height:1.55;">' +
          '<p style="margin:0 0 12px;font-size:15px;">Hello Team,</p>' +
          '<p style="margin:0 0 12px;font-size:15px;">We are setting up our Booster Club merchandise pop-up table! Stop by to grab official merchandise:</p>' +
          '<div style="background:#fffbeb;border:2px solid #d66429;border-radius:8px;padding:14px 16px;font-size:16px;font-weight:700;color:#78350f;margin-bottom:14px;">' +
            escapeHtmlEmail(datesText) +
          '</div>' +
          '<div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:11px 14px;font-size:13.5px;color:#1e293b;margin-bottom:14px;">' +
            '<strong style="color:#0255a3;">Currently In Stock:</strong> ' + escapeHtmlEmail(inStockSummary) +
            '<div style="margin-top:4px;font-weight:700;color:#065f46;">&#9733; Mix &amp; Match Patch Deal: 2+ Patches for $7.50 each ($15 / pair)!</div>' +
          '</div>' +
          '<p style="margin:0 0 16px;font-size:14px;color:#334155;"><strong>Everyday Desk Pickup:</strong> Building 1900E, Room 290 (MSgt Jacob Dunn &mdash; In the back with the courier flags). Cash &amp; Zeffy Card / Apple Pay / Google Pay accepted!</p>' +
          '<p style="margin:0 0 18px;"><a href="' + escapeHtmlEmail(shopUrl) + '" style="display:inline-block;background:#0255a3;color:#ffffff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:6px;">Check Live Merchandise Stock &rarr;</a></p>' +
          '<hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;">' +
          '<p style="margin:0;font-size:11px;color:#64748b;">You received this alert because you signed up on the USTRANSCOM Booster Club Merch page. To unsubscribe anytime, visit <a href="' + escapeHtmlEmail(shopUrl) + '">' + escapeHtmlEmail(shopUrl) + '</a> and click Unsubscribe. Private Organization notice: Not a part of the Department of War or any of its components.</p>' +
        '</div>' +
      '</div>';

    return { subject: fullSubject, textContent, htmlContent };
  }

  async function sendBrevoOneToOneBatch(recipients, emailPayloads, creds) {
    let sentCount = 0;
    for (let i = 0; i < recipients.length; i += 90) {
      const chunk = recipients.slice(i, i + 90);
      const versions = chunk.map((sub) => ({
        to: [{ email: sub.email, name: sub.name || "Booster Supporter" }]
      }));

      const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "api-key": creds.brevoKey
        },
        body: JSON.stringify({
          sender: { name: creds.senderName, email: creds.senderEmail },
          replyTo: { name: creds.senderName, email: creds.senderEmail },
          subject: emailPayloads.subject,
          textContent: emailPayloads.textContent,
          htmlContent: emailPayloads.htmlContent,
          messageVersions: versions
        })
      });

      if (!brevoRes.ok) {
        const errTxt = await brevoRes.text();
        throw new Error("Brevo API error (" + brevoRes.status + "): " + errTxt.slice(0, 180));
      }
      sentCount += chunk.length;
    }
    return sentCount;
  }

  async function stampSubscribersNotified(emailList, eventId) {
    if (!Array.isArray(emailList) || emailList.length === 0) return;
    const nowLabel = getCentralTimestampLabel();
    const stmts = emailList.map((em) =>
      db
        .prepare("UPDATE pos_subscribers SET last_notified_event_id = ?, last_notified_at = ? WHERE LOWER(email) = LOWER(?)")
        .bind(String(eventId || ""), nowLabel, String(em || "").trim().toLowerCase())
    );
    for (let i = 0; i < stmts.length; i += 50) {
      await db.batch(stmts.slice(i, i + 50));
    }
  }

  async function recordBroadcastAudit(summaryText, modeUsed, eventId) {
    const logObj = {
      summary: summaryText,
      mode: modeUsed,
      eventId: eventId || "",
      timestamp: getCentralTimestampLabel()
    };
    await saveStoredSettingObj("lastPopUpBroadcastLog", logObj);
    return logObj;
  }

  async function queryShopAdminStats() {
    const todayKey = getCentralDayKey(0);
    const sevenDaysAgoKey = getCentralDayKey(-6);

    const todayRow = await db
      .prepare("SELECT visit_count FROM pos_shop_visits WHERE day_key = ?")
      .bind(todayKey)
      .first();

    const weekRow = await db
      .prepare("SELECT COALESCE(SUM(visit_count), 0) AS cnt FROM pos_shop_visits WHERE day_key >= ?")
      .bind(sevenDaysAgoKey)
      .first();

    const allRow = await db
      .prepare("SELECT COALESCE(SUM(visit_count), 0) AS cnt FROM pos_shop_visits")
      .first();

    const rawBw = await getStoredSettingObj("breezewaySchedule");
    const activeSchedule = normalizeActiveSchedule(rawBw);
    if (activeSchedule.isExpired) {
      // Persist auto-expiration cleanup
      await saveStoredSettingObj("breezewaySchedule", {
        heading: "",
        datesText: "",
        updatedAt: activeSchedule.updatedAt || "",
        eventId: "",
        expiresAtEpochMs: 0,
        expiresAtIso: ""
      });
      await touchUpdated();
    }

    const activeEventId = activeSchedule.eventId || "";
    const lastBroadcastLog = await getStoredSettingObj("lastPopUpBroadcastLog");

    const subRows = await db
      .prepare("SELECT email, name, created_at, last_notified_event_id, last_notified_at FROM pos_subscribers WHERE is_active = 1 ORDER BY rowid DESC")
      .all();

    const subscribers = (subRows.results || []).map((s) => {
      const em = s.email || "";
      const mil = isMilEmail(em);
      const lastEvt = s.last_notified_event_id || "";
      const isNotifiedForCurrent = Boolean(activeEventId && lastEvt === activeEventId);
      return {
        email: em,
        name: s.name || "",
        createdAt: s.created_at || "",
        isMil: mil,
        lastNotifiedEventId: lastEvt,
        lastNotifiedAt: s.last_notified_at || "",
        notifiedForCurrent: isNotifiedForCurrent
      };
    });

    const unnotifiedSubscribers = subscribers.filter((s) => !s.notifiedForCurrent);
    const unnotifiedMilCount = unnotifiedSubscribers.filter((s) => s.isMil).length;
    const unnotifiedPersonalCount = unnotifiedSubscribers.filter((s) => !s.isMil).length;
    const creds = getBrevoCredentials();

    return {
      todayVisits: todayRow && todayRow.visit_count ? Number(todayRow.visit_count) : 0,
      last7DaysVisits: weekRow && weekRow.cnt ? Number(weekRow.cnt) : 0,
      allTimeVisits: allRow && allRow.cnt ? Number(allRow.cnt) : 0,
      subscriberCount: subscribers.length,
      unnotifiedCount: unnotifiedSubscribers.length,
      unnotifiedMilCount,
      unnotifiedPersonalCount,
      activeEventId,
      activeSchedule,
      lastBroadcastLog: lastBroadcastLog || null,
      subscribers,
      brevoConfigured: creds.configured
    };
  }

  try {
    await ensureSchema();

    if (request.method === "GET") {
      // Auto-expire check before checking __last_updated so expired banners clear promptly for public shoppers!
      const rawBwCheck = await getStoredSettingObj("breezewaySchedule");
      if (isScheduleExpired(rawBwCheck)) {
        await saveStoredSettingObj("breezewaySchedule", {
          heading: "",
          datesText: "",
          updatedAt: (rawBwCheck && rawBwCheck.updatedAt) || "",
          eventId: "",
          expiresAtEpochMs: 0,
          expiresAtIso: ""
        });
        await touchUpdated();
      }

      const url = new URL(request.url);
      const since = url.searchParams.get("since") || "";

      const metaRow = await db
        .prepare("SELECT value FROM pos_settings WHERE key = '__last_updated'")
        .first();
      const lastUpdated = metaRow && metaRow.value ? String(metaRow.value) : "0";

      if (since && since === lastUpdated) {
        return new Response(
          JSON.stringify({ ok: true, unchanged: true, lastUpdated }),
          { status: 200, headers: corsHeaders }
        );
      }

      const invRes = await db
        .prepare("SELECT * FROM pos_inventory ORDER BY sort_order ASC, rowid ASC")
        .all();
      const salesRes = await db
        .prepare("SELECT * FROM pos_sales ORDER BY rowid ASC")
        .all();
      const setRes = await db
        .prepare("SELECT key, value FROM pos_settings WHERE key NOT IN ('__last_updated', 'lastPopUpBroadcastLog')")
        .all();

      const inventory = (invRes.results || []).map((r) => ({
        id: r.id,
        name: r.name,
        price: Number(r.price) || 0,
        stock: Number(r.stock) || 0,
        isPatchDeal: Boolean(r.is_patch_deal),
        img: r.img || ""
      }));

      const sales = [];
      const voidedOrderIds = [];
      const seenVoided = new Set();

      for (const r of salesRes.results || []) {
        let parsed = {};
        try {
          parsed = r.raw_json ? JSON.parse(r.raw_json) : {};
        } catch (_) {}

        const entry = Object.assign({}, parsed, {
          uid: r.uid,
          orderId: r.order_id || parsed.orderId || "",
          timestamp: r.timestamp || parsed.timestamp || "",
          item: r.item_name || parsed.item || "",
          qty: Number(r.qty) || 0,
          total: Number(r.total) || 0,
          paymentMethod: r.payment_method || parsed.paymentMethod || parsed.payment || "",
          seller: r.seller || parsed.seller || "",
          buyer: r.buyer || parsed.buyer || "",
          isVoided: Boolean(r.is_voided)
        });

        if (r.is_voided) {
          if (entry.orderId && !seenVoided.has(entry.orderId)) {
            seenVoided.add(entry.orderId);
            voidedOrderIds.push(entry.orderId);
          }
        } else {
          sales.push(entry);
        }
      }

      const settings = {};
      for (const s of setRes.results || []) {
        try {
          settings[s.key] = JSON.parse(s.value);
        } catch (_) {
          settings[s.key] = s.value;
        }
      }

      return new Response(
        JSON.stringify({
          ok: true,
          status: "D1 Connected",
          pinConfigured: Boolean(env.ADMIN_PIN),
          lastUpdated,
          inventory,
          sales,
          voidedOrderIds,
          settings
        }),
        { status: 200, headers: corsHeaders }
      );
    }

    if (request.method === "POST") {
      const body = await request.json();
      const action = String(body.action || "");
      const headerPin = request.headers.get("X-Admin-Pin") || body.adminPin || "";

      if (action === "verifyPin") {
        return new Response(
          JSON.stringify({ ok: true, valid: isPinValid(headerPin) }),
          { status: 200, headers: corsHeaders }
        );
      }

      // PUBLIC SILENT SHOP VISIT PING
      if (action === "recordShopVisit") {
        const dayKey = String(body.dayKey || "").match(/^\d{4}-\d{2}-\d{2}$/)
          ? String(body.dayKey)
          : getCentralDayKey(0);

        await db
          .prepare(
            "INSERT INTO pos_shop_visits (day_key, visit_count) VALUES (?, 1) ON CONFLICT(day_key) DO UPDATE SET visit_count = visit_count + 1"
          )
          .bind(dayKey)
          .run();

        return new Response(
          JSON.stringify({ ok: true }),
          { status: 200, headers: corsHeaders }
        );
      }

      // PUBLIC BREEZEWAY POP-UP EMAIL SIGN-UP (+ Safeguard #7: Instant Auto-Email for non-.mil during active pop-up, queued for .mil!)
      if (action === "subscribePopUp") {
        const rawEmail = String(body.email || "").trim().toLowerCase();
        const rawName = String(body.name || "").trim().slice(0, 80);

        if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
          return new Response(
            JSON.stringify({ ok: false, error: "Please enter a valid email address." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const nowStamp = getCentralTimestampLabel().slice(0, 16);
        const existingSub = await db
          .prepare("SELECT email, is_active, last_notified_event_id FROM pos_subscribers WHERE LOWER(email) = LOWER(?)")
          .bind(rawEmail)
          .first();

        await db
          .prepare(
            "INSERT INTO pos_subscribers (email, name, created_at, is_active) VALUES (?, ?, ?, 1) ON CONFLICT(email) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE pos_subscribers.name END, is_active = 1"
          )
          .bind(rawEmail, rawName, nowStamp)
          .run();

        const milAddress = isMilEmail(rawEmail);
        const rawBw = await getStoredSettingObj("breezewaySchedule");
        const activeBw = normalizeActiveSchedule(rawBw);
        const creds = getBrevoCredentials();
        let instantEmailSent = false;

        // If an active non-expired pop-up is currently posted:
        // - Non-.mil subscribers get an instant Brevo catch-up email (unless already notified for this eventId) and get stamped Notified!
        // - .mil subscribers stay Unnotified so Booster Admin queues them under "Outlook BCC: New Only (N)"!
        if (activeBw.datesText && activeBw.eventId && !milAddress && creds.configured) {
          const alreadyGotThisEvent = existingSub && existingSub.last_notified_event_id === activeBw.eventId;
          if (!alreadyGotThisEvent) {
            try {
              const inStockSummary = await getLiveInStockMerchSummary();
              const shopUrl = String(body.shopUrl || "https://tc-booster-club.github.io/pos/shop.html").trim();
              const payloads = buildPopUpEmailPayloads(activeBw.heading, activeBw.datesText, shopUrl, inStockSummary, "");
              await sendBrevoOneToOneBatch([{ email: rawEmail, name: rawName }], payloads, creds);
              await stampSubscribersNotified([rawEmail], activeBw.eventId);
              instantEmailSent = true;
            } catch (_) {
              // Keep subscriber unnotified if instant send fails so Admin can catch them on next blast
            }
          }
        }

        return new Response(
          JSON.stringify({
            ok: true,
            isMil: milAddress,
            activePopUpPosted: Boolean(activeBw.datesText),
            instantEmailSent
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      // PUBLIC 1-CLICK UNSUBSCRIBE
      if (action === "unsubscribePopUp") {
        const rawEmail = String(body.email || "").trim().toLowerCase();
        if (!rawEmail) {
          return new Response(
            JSON.stringify({ ok: false, error: "Please enter the email address to unsubscribe." }),
            { status: 400, headers: corsHeaders }
          );
        }
        await db
          .prepare("UPDATE pos_subscribers SET is_active = 0 WHERE LOWER(email) = LOWER(?)")
          .bind(rawEmail)
          .run();

        return new Response(
          JSON.stringify({ ok: true }),
          { status: 200, headers: corsHeaders }
        );
      }

      if (action === "recordSale") {
        const entries = Array.isArray(body.entries) ? body.entries : [];
        const stockAdjustments = Array.isArray(body.stockAdjustments) ? body.stockAdjustments : [];
        const stmts = [];

        for (const adj of stockAdjustments) {
          const delta = Number(adj.delta) || 0;
          if (delta !== 0) {
            stmts.push(
              db
                .prepare(
                  "UPDATE pos_inventory SET stock = MAX(0, stock + ?) WHERE id = ? OR LOWER(name) = LOWER(?)"
                )
                .bind(delta, String(adj.id || ""), String(adj.name || ""))
            );
          }
        }

        for (const e of entries) {
          const uid = String(
            e.uid || `${e.orderId || "ord"}_${e.item || "item"}_${e.timestamp || Date.now()}_${Math.random().toString(36).slice(2, 7)}`
          );
          stmts.push(
            db
              .prepare(
                "INSERT OR IGNORE INTO pos_sales (uid, order_id, timestamp, item_name, qty, total, payment_method, seller, buyer, raw_json, is_voided) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)"
              )
              .bind(
                uid,
                String(e.orderId || ""),
                String(e.timestamp || ""),
                String(e.item || ""),
                Number(e.qty) || 1,
                Number(e.total) || 0,
                String(e.paymentMethod || e.payment || ""),
                String(e.seller || ""),
                String(e.buyer || ""),
                JSON.stringify(e)
              )
          );
        }

        for (let i = 0; i < stmts.length; i += 50) {
          await db.batch(stmts.slice(i, i + 50));
        }

        const lastUpdated = await touchUpdated();
        return new Response(
          JSON.stringify({ ok: true, lastUpdated }),
          { status: 200, headers: corsHeaders }
        );
      }

      // ALL ACTIONS BELOW STRICTLY REQUIRE ADMIN_PIN!
      if (!isPinValid(headerPin)) {
        return new Response(
          JSON.stringify({ ok: false, error: "Invalid or missing Admin PIN." }),
          { status: 401, headers: corsHeaders }
        );
      }

      // EMPLOYEE-ONLY SHOP ANALYTICS, ACTIVE EVENT ID & SUBSCRIBER NOTIFICATION STATUS
      if (action === "getShopAdminStats") {
        const stats = await queryShopAdminStats();
        const inStockSummary = await getLiveInStockMerchSummary();
        return new Response(
          JSON.stringify(Object.assign({ ok: true, inStockSummary }, stats)),
          { status: 200, headers: corsHeaders }
        );
      }

      // ADMIN REMOVE SUBSCRIBER
      if (action === "removeSubscriber") {
        const targetEmail = String(body.email || "").trim().toLowerCase();
        if (targetEmail) {
          await db
            .prepare("UPDATE pos_subscribers SET is_active = 0 WHERE LOWER(email) = LOWER(?)")
            .bind(targetEmail)
            .run();
        }
        const stats = await queryShopAdminStats();
        return new Response(
          JSON.stringify(Object.assign({ ok: true }, stats)),
          { status: 200, headers: corsHeaders }
        );
      }

      // ADMIN SAVE BREEZEWAY SCHEDULE (Supports persistent Event ID, Auto-Expire, or starting a brand-new Pop-Up Event)
      if (action === "saveBreezewaySchedule") {
        const forceNewEvent = Boolean(body.startNewEvent);
        const savedSchedule = await saveOrUpdateBreezewaySchedule(body.schedule || {}, forceNewEvent);
        const lastUpdated = await touchUpdated();
        const stats = await queryShopAdminStats();
        const inStockSummary = await getLiveInStockMerchSummary();
        return new Response(
          JSON.stringify(Object.assign({ ok: true, schedule: savedSchedule, lastUpdated, inStockSummary }, stats)),
          { status: 200, headers: corsHeaders }
        );
      }

      // Safeguard #5 & #6: MARK / UNMARK SUBSCRIBERS NOTIFIED (Used after confirming Outlook BCC send, individual toggle, or full reset)
      if (action === "markSubscribersNotified") {
        const emails = Array.isArray(body.emails) ? body.emails : [];
        const markAsNotified = body.notified !== false; // true = stamp with activeEventId, false = clear to ''
        const rawBw = await getStoredSettingObj("breezewaySchedule");
        const activeBw = normalizeActiveSchedule(rawBw);
        const targetEventId = markAsNotified ? String(body.eventId || activeBw.eventId || ("evt_" + Date.now())) : "";

        if (body.resetAll === true) {
          await db.prepare("UPDATE pos_subscribers SET last_notified_event_id = '', last_notified_at = '' WHERE is_active = 1").run();
          await recordBroadcastAudit("Reset all subscribers to Unnotified", "Admin Reset", targetEventId);
        } else if (emails.length > 0) {
          await stampSubscribersNotified(emails, targetEventId);
          if (markAsNotified) {
            await recordBroadcastAudit(
              "Marked " + emails.length + " subscriber(s) notified via Outlook BCC",
              "Outlook BCC",
              targetEventId
            );
          }
        }

        const stats = await queryShopAdminStats();
        return new Response(
          JSON.stringify(Object.assign({ ok: true }, stats)),
          { status: 200, headers: corsHeaders }
        );
      }

      // SINGLE-ADDRESS TEST EMAIL (Safely tests Brevo without touching live banner or real subscriber roster!)
      if (action === "sendTestPopUpEmail") {
        const testEmail = String(body.testEmail || "").trim().toLowerCase();
        if (!testEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testEmail)) {
          return new Response(
            JSON.stringify({ ok: false, error: "Enter a valid personal email address for the test." }),
            { status: 400, headers: corsHeaders }
          );
        }
        const creds = getBrevoCredentials();
        if (!creds.configured) {
          return new Response(
            JSON.stringify({ ok: false, needsBrevoSetup: true, error: "Brevo secrets (BREVO_API_KEY & BREVO_SENDER_EMAIL) are not configured in Cloudflare." }),
            { status: 400, headers: corsHeaders }
          );
        }
        const heading = String(body.heading || "Test Pop-Up Preview").trim();
        const datesText = String(body.datesText || "Thursday from 1100 - 1300 in the Main Breezeway! (TEST PREVIEW)").trim();
        const shopUrl = String(body.shopUrl || "https://tc-booster-club.github.io/pos/shop.html").trim();
        const inStockSummary = await getLiveInStockMerchSummary();
        const payloads = buildPopUpEmailPayloads(heading, datesText, shopUrl, inStockSummary, "[TEST]");

        await sendBrevoOneToOneBatch([{ email: testEmail, name: "Booster Admin Test" }], payloads, creds);
        return new Response(
          JSON.stringify({
            ok: true,
            sentTo: testEmail,
            isMilWarning: isMilEmail(testEmail)
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      // SMART HYBRID BREVO EMAIL BROADCAST (Supports All vs New-Only, [UPDATED]/[CANCELED] prefix, and skips .mil so .mil stays queued for Outlook BCC!)
      if (action === "broadcastPopUpAlert") {
        const heading = String(body.heading || "Upcoming Breezeway Pop-Up!").trim();
        const datesText = String(body.datesText || "").trim();
        const shopUrl = String(body.shopUrl || "https://tc-booster-club.github.io/pos/shop.html").trim();
        const onlyUnnotified = Boolean(body.onlyUnnotified);
        const noticePrefix = String(body.noticePrefix || "").trim(); // e.g., "[UPDATED]" or "[CANCELED]"
        const forceNewEvent = Boolean(body.startNewEvent);

        if (!datesText) {
          return new Response(
            JSON.stringify({ ok: false, error: "Please enter your Breezeway date/time details before sending an email alert." }),
            { status: 400, headers: corsHeaders }
          );
        }

        // Save schedule while preserving persistent eventId (unless starting a new event)
        const savedSchedule = await saveOrUpdateBreezewaySchedule(
          {
            heading,
            datesText,
            updatedAt: body.updatedAt,
            expiresAtEpochMs: body.expiresAtEpochMs,
            expiresAtIso: body.expiresAtIso
          },
          forceNewEvent
        );
        const lastUpdated = await touchUpdated();
        const statsAfterSave = await queryShopAdminStats();

        if (statsAfterSave.subscribers.length === 0) {
          return new Response(
            JSON.stringify({ ok: false, error: "Breezeway dates saved, but there are 0 active email subscribers yet.", lastUpdated }),
            { status: 400, headers: corsHeaders }
          );
        }

        const creds = getBrevoCredentials();
        if (!creds.configured) {
          return new Response(
            JSON.stringify({
              ok: false,
              needsBrevoSetup: true,
              lastUpdated,
              error: "Dates saved! Brevo API secrets (BREVO_API_KEY & BREVO_SENDER_EMAIL) are not configured yet. Use Mode B (Outlook BCC) to email subscribers!"
            }),
            { status: 400, headers: corsHeaders }
          );
        }

        // Option 1 Smart Hybrid Routing:
        // Send cloud emails ONLY to non-.mil addresses (since DoW perimeter drops @brevosend.com)
        // Leave .mil subscribers untouched as Unnotified so Admin can 1-click "Outlook BCC: New Only"!
        const candidatePool = onlyUnnotified
          ? statsAfterSave.subscribers.filter((s) => !s.notifiedForCurrent)
          : statsAfterSave.subscribers;

        const personalTargets = candidatePool.filter((s) => !s.isMil);
        const milRemainingCount = statsAfterSave.subscribers.filter((s) => s.isMil && !s.notifiedForCurrent).length;

        let sentCount = 0;
        if (personalTargets.length > 0) {
          const inStockSummary = await getLiveInStockMerchSummary();
          const payloads = buildPopUpEmailPayloads(heading, datesText, shopUrl, inStockSummary, noticePrefix);
          sentCount = await sendBrevoOneToOneBatch(personalTargets, payloads, creds);
          await stampSubscribersNotified(
            personalTargets.map((s) => s.email),
            savedSchedule.eventId
          );
        }

        await recordBroadcastAudit(
          "Brevo auto-emailed " + sentCount + " personal subscriber(s)" +
            (milRemainingCount > 0 ? (" (" + milRemainingCount + " .mil queued for Outlook BCC)") : ""),
          onlyUnnotified ? "Brevo (New Only)" : "Brevo (All Personal)",
          savedSchedule.eventId
        );

        const updatedStats = await queryShopAdminStats();
        const inStockSummary = await getLiveInStockMerchSummary();

        return new Response(
          JSON.stringify(
            Object.assign(
              {
                ok: true,
                sentCount,
                milSkippedForOutlookCount: milRemainingCount,
                lastUpdated,
                inStockSummary
              },
              updatedStats
            )
          ),
          { status: 200, headers: corsHeaders }
        );
      }

      if (action === "saveInventory") {
        const items = Array.isArray(body.inventory) ? body.inventory : [];
        await db.prepare("DELETE FROM pos_inventory").run();

        const stmts = items.map((item, idx) =>
          db
            .prepare(
              "INSERT INTO pos_inventory (id, sort_order, name, price, stock, is_patch_deal, img) VALUES (?, ?, ?, ?, ?, ?, ?)"
            )
            .bind(
              String(item.id || `item_${idx}_${Date.now()}`),
              idx,
              String(item.name || "Unnamed Item"),
              Number(item.price) || 0,
              Number(item.stock) || 0,
              item.isPatchDeal ? 1 : 0,
              String(item.img || "")
            )
        );

        for (let i = 0; i < stmts.length; i += 50) {
          await db.batch(stmts.slice(i, i + 50));
        }

        const lastUpdated = await touchUpdated();
        return new Response(
          JSON.stringify({ ok: true, lastUpdated }),
          { status: 200, headers: corsHeaders }
        );
      }

      if (action === "saveSettings") {
        const settingsObj = body.settings && typeof body.settings === "object" ? body.settings : {};
        const stmts = [];
        for (const k of Object.keys(settingsObj)) {
          if (k === "breezewaySchedule" && settingsObj[k] && typeof settingsObj[k] === "object") {
            await saveOrUpdateBreezewaySchedule(settingsObj[k], false);
          } else {
            stmts.push(
              db
                .prepare("INSERT OR REPLACE INTO pos_settings (key, value) VALUES (?, ?)")
                .bind(String(k), JSON.stringify(settingsObj[k]))
            );
          }
        }
        if (stmts.length > 0) {
          await db.batch(stmts);
        }
        const lastUpdated = await touchUpdated();
        return new Response(
          JSON.stringify({ ok: true, lastUpdated }),
          { status: 200, headers: corsHeaders }
        );
      }

      if (action === "voidOrder" || action === "editOrder") {
        const orderId = String(body.orderId || "");
        const restock = Array.isArray(body.restock) ? body.restock : [];
        const newEntries = Array.isArray(body.newEntries) ? body.newEntries : [];

        const stmts = [
          db.prepare("UPDATE pos_sales SET is_voided = 1 WHERE order_id = ?").bind(orderId)
        ];

        for (const r of restock) {
          stmts.push(
            db
              .prepare(
                "UPDATE pos_inventory SET stock = MAX(0, stock + ?) WHERE id = ? OR LOWER(name) = LOWER(?)"
              )
              .bind(Number(r.qty) || 0, String(r.id || ""), String(r.name || ""))
          );
        }

        for (const e of newEntries) {
          const uid = String(
            e.uid || `${e.orderId || "ord"}_${e.item || "item"}_${e.timestamp || Date.now()}_${Math.random().toString(36).slice(2, 7)}`
          );
          stmts.push(
            db
              .prepare(
                "INSERT OR IGNORE INTO pos_sales (uid, order_id, timestamp, item_name, qty, total, payment_method, seller, buyer, raw_json, is_voided) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)"
              )
              .bind(
                uid,
                String(e.orderId || ""),
                String(e.timestamp || ""),
                String(e.item || ""),
                Number(e.qty) || 1,
                Number(e.total) || 0,
                String(e.paymentMethod || e.payment || ""),
                String(e.seller || ""),
                String(e.buyer || ""),
                JSON.stringify(e)
              )
          );
        }

        for (let i = 0; i < stmts.length; i += 50) {
          await db.batch(stmts.slice(i, i + 50));
        }

        const lastUpdated = await touchUpdated();
        return new Response(
          JSON.stringify({ ok: true, lastUpdated }),
          { status: 200, headers: corsHeaders }
        );
      }

      if (action === "migrateFromLegacy") {
        const items = Array.isArray(body.inventory) ? body.inventory : [];
        const sales = Array.isArray(body.sales) ? body.sales : [];
        const voidedSet = new Set(Array.isArray(body.voidedOrderIds) ? body.voidedOrderIds : []);
        const settingsObj = body.settings && typeof body.settings === "object" ? body.settings : {};

        if (items.length > 0) {
          await db.prepare("DELETE FROM pos_inventory").run();
          const invStmts = items.map((item, idx) =>
            db
              .prepare(
                "INSERT INTO pos_inventory (id, sort_order, name, price, stock, is_patch_deal, img) VALUES (?, ?, ?, ?, ?, ?, ?)"
              )
              .bind(
                String(item.id || `item_${idx}`),
                idx,
                String(item.name || "Item"),
                Number(item.price) || 0,
                Number(item.stock) || 0,
                item.isPatchDeal ? 1 : 0,
                String(item.img || "")
              )
          );
          for (let i = 0; i < invStmts.length; i += 50) {
            await db.batch(invStmts.slice(i, i + 50));
          }
        }

        const saleStmts = sales.map((e, idx) => {
          const ordId = String(e.orderId || "");
          const uid = String(
            e.uid || `mig_${ordId}_${e.item || "item"}_${e.timestamp || idx}_${idx}`
          );
          const isVoid = voidedSet.has(ordId) || e.isVoided ? 1 : 0;
          return db
            .prepare(
              "INSERT OR REPLACE INTO pos_sales (uid, order_id, timestamp, item_name, qty, total, payment_method, seller, buyer, raw_json, is_voided) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            )
            .bind(
              uid,
              ordId,
              String(e.timestamp || ""),
              String(e.item || ""),
              Number(e.qty) || 1,
              Number(e.total) || 0,
              String(e.paymentMethod || e.payment || ""),
              String(e.seller || ""),
              String(e.buyer || ""),
              JSON.stringify(e),
              isVoid
            );
        });
        for (let i = 0; i < saleStmts.length; i += 50) {
          await db.batch(saleStmts.slice(i, i + 50));
        }

        const setStmts = Object.keys(settingsObj).map((k) =>
          db
            .prepare("INSERT OR REPLACE INTO pos_settings (key, value) VALUES (?, ?)")
            .bind(String(k), JSON.stringify(settingsObj[k]))
        );
        if (setStmts.length > 0) {
          await db.batch(setStmts);
        }

        const lastUpdated = await touchUpdated();
        return new Response(
          JSON.stringify({
            ok: true,
            migratedInventory: items.length,
            migratedSales: sales.length,
            lastUpdated
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      return new Response(
        JSON.stringify({ ok: false, error: `Unknown action: ${action}` }),
        { status: 400, headers: corsHeaders }
      );
    }

    return new Response(
      JSON.stringify({ ok: false, error: "Method not allowed" }),
      { status: 405, headers: corsHeaders }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }),
      { status: 500, headers: corsHeaders }
    );
  }
}
