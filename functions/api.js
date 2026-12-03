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
        "CREATE TABLE IF NOT EXISTS pos_subscribers (email TEXT PRIMARY KEY, name TEXT DEFAULT '', created_at TEXT DEFAULT '', is_active INTEGER DEFAULT 1)"
      ),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS pos_shop_visits (day_key TEXT PRIMARY KEY, visit_count INTEGER DEFAULT 0)"
      )
    ]);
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

  function escapeHtmlEmail(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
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
    const subRows = await db
      .prepare("SELECT email, name, created_at FROM pos_subscribers WHERE is_active = 1 ORDER BY rowid DESC")
      .all();

    const subscribers = (subRows.results || []).map((s) => ({
      email: s.email || "",
      name: s.name || "",
      createdAt: s.created_at || ""
    }));

    return {
      todayVisits: todayRow && todayRow.visit_count ? Number(todayRow.visit_count) : 0,
      last7DaysVisits: weekRow && weekRow.cnt ? Number(weekRow.cnt) : 0,
      allTimeVisits: allRow && allRow.cnt ? Number(allRow.cnt) : 0,
      subscriberCount: subscribers.length,
      subscribers,
      brevoConfigured: Boolean(env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL)
    };
  }

  try {
    await ensureSchema();

    if (request.method === "GET") {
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
        .prepare("SELECT key, value FROM pos_settings WHERE key != '__last_updated'")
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

      // NOTE: Shop visit analytics and subscriber emails are NEVER returned in public GET responses!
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

      // PUBLIC SILENT SHOP VISIT PING (Increments daily counter without touching __last_updated or exposing stats)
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

      // PUBLIC BREEZEWAY POP-UP EMAIL SIGN-UP
      if (action === "subscribePopUp") {
        const rawEmail = String(body.email || "").trim().toLowerCase();
        const rawName = String(body.name || "").trim().slice(0, 80);
        if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
          return new Response(
            JSON.stringify({ ok: false, error: "Please enter a valid email address." }),
            { status: 400, headers: corsHeaders }
          );
        }
        const nowStamp = new Date().toISOString().slice(0, 16).replace("T", " ");
        await db
          .prepare(
            "INSERT INTO pos_subscribers (email, name, created_at, is_active) VALUES (?, ?, ?, 1) ON CONFLICT(email) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE pos_subscribers.name END, is_active = 1"
          )
          .bind(rawEmail, rawName, nowStamp)
          .run();
        return new Response(
          JSON.stringify({ ok: true }),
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

      // EMPLOYEE-ONLY SHOP ANALYTICS & SUBSCRIBER ROSTER
      if (action === "getShopAdminStats") {
        const stats = await queryShopAdminStats();
        return new Response(
          JSON.stringify(Object.assign({ ok: true }, stats)),
          { status: 200, headers: corsHeaders }
        );
      }

      // OPTIONAL ADMIN REMOVE SUBSCRIBER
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

      // AUTOMATED 1-TO-1 BREVO EMAIL BROADCAST TO ALL SUBSCRIBERS (MODE A)
      if (action === "broadcastPopUpAlert") {
        const heading = String(body.heading || "Upcoming Breezeway Pop-Up!").trim();
        const datesText = String(body.datesText || "").trim();
        const shopUrl = String(body.shopUrl || "https://tc-booster-club.github.io/pos/shop.html").trim();

        if (!datesText) {
          return new Response(
            JSON.stringify({ ok: false, error: "Please enter your Breezeway date/time details before sending an email alert." }),
            { status: 400, headers: corsHeaders }
          );
        }

        // Save the new Breezeway schedule to pos_settings at the same time!
        const stamp = String(body.updatedAt || new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" }));
        const scheduleObj = { heading, datesText, updatedAt: stamp };
        await db
          .prepare("INSERT OR REPLACE INTO pos_settings (key, value) VALUES ('breezewaySchedule', ?)")
          .bind(JSON.stringify(scheduleObj))
          .run();
        const lastUpdated = await touchUpdated();

        const stats = await queryShopAdminStats();
        if (stats.subscribers.length === 0) {
          return new Response(
            JSON.stringify({ ok: false, error: "Breezeway dates saved, but there are 0 active email subscribers yet.", lastUpdated }),
            { status: 400, headers: corsHeaders }
          );
        }

        const brevoKey = String(env.BREVO_API_KEY || "").trim();
        const senderEmail = String(env.BREVO_SENDER_EMAIL || "").trim();
        const senderName = String(env.BREVO_SENDER_NAME || "USTRANSCOM Booster Club").trim();

        if (!brevoKey || !senderEmail) {
          return new Response(
            JSON.stringify({
              ok: false,
              needsBrevoSetup: true,
              lastUpdated,
              error: "Dates saved! Automated Brevo API is not configured yet in Cloudflare Secrets (BREVO_API_KEY & BREVO_SENDER_EMAIL). Click 'Open Outlook BCC Draft' right next to this button to email all " + stats.subscribers.length + " subscribers immediately!"
            }),
            { status: 400, headers: corsHeaders }
          );
        }

        const htmlTemplate =
          '<div style="font-family:Segoe UI,Arial,sans-serif;max-width:580px;margin:0 auto;border:2px solid #0255a3;border-radius:12px;overflow:hidden;background:#ffffff;color:#0f172a;">' +
            '<div style="background:#0255a3;color:#fcfcf8;padding:18px 22px;border-bottom:4px solid #f8d163;">' +
              '<div style="font-size:12px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:#f8d163;">USTRANSCOM Booster Club Merchandise</div>' +
              '<h2 style="margin:6px 0 0;font-size:20px;">' + escapeHtmlEmail(heading) + '</h2>' +
            '</div>' +
            '<div style="padding:20px 22px;line-height:1.5;">' +
              '<p style="margin:0 0 12px;font-size:15px;">Hello Team,</p>' +
              '<p style="margin:0 0 14px;font-size:15px;">We are setting up our Booster Club merchandise pop-up table! Stop by to grab official Spinner Coins, Patches (<strong>2 for $15 Mix &amp; Match!</strong>), Lanyards, Stickers, and Badge Reels:</p>' +
              '<div style="background:#fffbeb;border:2px solid #d66429;border-radius:8px;padding:14px 16px;font-size:16px;font-weight:700;color:#78350f;margin-bottom:16px;">' +
                escapeHtmlEmail(datesText) +
              '</div>' +
              '<p style="margin:0 0 16px;font-size:14px;color:#334155;"><strong>Everyday Desk Pickup:</strong> Building 1900E, Room 290 (MSgt Jacob Dunn &mdash; In the back with the courier flags). Cash &amp; Zeffy Card/Apple Pay accepted!</p>' +
              '<p style="margin:0 0 18px;"><a href="' + escapeHtmlEmail(shopUrl) + '" style="display:inline-block;background:#0255a3;color:#ffffff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:6px;">Check Live Merchandise Stock &rarr;</a></p>' +
              '<hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;">' +
              '<p style="margin:0;font-size:11px;color:#64748b;">You received this alert because you signed up on the USTRANSCOM Booster Club Merch page. To unsubscribe anytime, visit <a href="' + escapeHtmlEmail(shopUrl) + '">' + escapeHtmlEmail(shopUrl) + '</a> and click Unsubscribe. Private Organization notice: Not a part of the Department of War or any of its components.</p>' +
            '</div>' +
          '</div>';

        // Send individual 1-to-1 messages via Brevo messageVersions (up to 99 per batch so zero emails are ever exposed to other recipients!)
        let sentCount = 0;
        for (let i = 0; i < stats.subscribers.length; i += 90) {
          const chunk = stats.subscribers.slice(i, i + 90);
          const versions = chunk.map((sub) => ({
            to: [{ email: sub.email, name: sub.name || "Booster Supporter" }]
          }));

          const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: {
              "Accept": "application/json",
              "Content-Type": "application/json",
              "api-key": brevoKey
            },
            body: JSON.stringify({
              sender: { name: senderName, email: senderEmail },
              subject: "USTRANSCOM Booster Club Pop-Up: " + heading,
              htmlContent: htmlTemplate,
              messageVersions: versions
            })
          });

          if (!brevoRes.ok) {
            const errTxt = await brevoRes.text();
            return new Response(
              JSON.stringify({ ok: false, lastUpdated, error: "Brevo API error (" + brevoRes.status + "): " + errTxt.slice(0, 180) }),
              { status: 502, headers: corsHeaders }
            );
          }
          sentCount += chunk.length;
        }

        return new Response(
          JSON.stringify({ ok: true, sentCount, lastUpdated }),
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
        const stmts = Object.keys(settingsObj).map((k) =>
          db
            .prepare("INSERT OR REPLACE INTO pos_settings (key, value) VALUES (?, ?)")
            .bind(String(k), JSON.stringify(settingsObj[k]))
        );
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
