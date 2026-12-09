/**
 * BC atlaižu pārvaldnieks - Background Service Worker
 * Manifest V3
 */

// Initialize default storage on installation
chrome.runtime.onInstalled.addListener(() => {
  console.log("[BC atlaižu pārvaldnieks] Paplašinājums veiksmīgi uzstādīts!");
  
  chrome.storage.local.get(["bc_manager_settings", "bc_client_discounts"], (data) => {
    if (!data.bc_manager_settings) {
      chrome.storage.local.set({
        bc_manager_settings: {
          inputDelayMs: 180, // Kavēšanās starp rindu ievadi (ms)
          autoOverwriteExisting: true, // Pārrakstīt jau ievadītās atlaides
          warnOnOverwrite: true, // Brīdināt, ja pārraksta esošu atlaidi
          cacheExpiryHours: 24 // Kešatmiņas derīguma termiņš (stundās)
        }
      });
    }
    if (!data.bc_client_discounts) {
      chrome.storage.local.set({ bc_client_discounts: {} });
    }
  });

  // Pēc pārlādes pārbaudām, vai diska versija sakrīt ar darbojošos
  checkAppliedUpdate(true);
  reloadBcTabsIfPending();
});

function parseBcEnvFromUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    const pathParts = u.pathname.split("/").filter(Boolean);
    const instance = pathParts[0] || "BC";
    const company = u.searchParams.get("company") ? decodeURIComponent(u.searchParams.get("company")) : "";
    return {
      protocol: u.protocol || "https:",
      hostname: u.hostname,
      port: u.port || "8443",
      instance,
      company
    };
  } catch (e) {
    return null;
  }
}

async function resolveBcEnv(senderUrl, reqCompany) {
  const parsed = parseBcEnvFromUrl(senderUrl);
  const stored = await chrome.storage.local.get(["bc_env_config"]);
  const prev = stored.bc_env_config || {};
  const env = {
    protocol: (parsed && parsed.protocol) || prev.protocol || "https:",
    hostname: (parsed && parsed.hostname) || prev.hostname || "",
    port: (parsed && parsed.port) || prev.port || "8443",
    instance: (parsed && parsed.instance) || prev.instance || "BC",
    company: reqCompany || (parsed && parsed.company) || prev.company || ""
  };
  if (!env.company) {
    env.company = "AM Furnitūra EUR";
  }
  if (env.hostname && env.company) {
    await chrome.storage.local.set({ bc_env_config: env });
  }
  return env;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit || 4), items.length);
  const workers = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push((async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await fn(items[idx], idx);
      }
    })());
  }
  await Promise.all(workers);
  return results;
}

async function fetchODataAllPages(initialUrl, maxPages = 20) {
  const all = [];
  let nextUrl = initialUrl;
  let pages = 0;

  while (nextUrl && pages < maxPages) {
    pages++;
    const res = await fetch(nextUrl, {
      method: "GET",
      credentials: "include",
      headers: { "Accept": "application/json" }
    });

    if (!res.ok) {
      const errText = (await res.text().catch(() => "")) || ("HTTP " + res.status);
      return {
        ok: false,
        status: res.status,
        authRequired: res.status === 401 || res.status === 403,
        error: errText,
        value: []
      };
    }

    const data = await res.json();
    if (Array.isArray(data.value)) {
      for (const it of data.value) all.push(it);
    }
    nextUrl = data["@odata.nextLink"] || data["odata.nextLink"] || null;
  }

  return { ok: true, status: 200, authRequired: false, error: "", value: all };
}

const ITEM_ODATA_ENDPOINTS = [
  { set: "workflowItems", noField: "number", discField: "itemDiscGroup", catField: "itemCategoryCode" },
  { set: "ItemCard", noField: "No", discField: "Item_Disc_Group", catField: "Item_Category_Code" },
  { set: "AustraItem", noField: "number", discField: "itemDiscGroup", catField: "itemCategoryCode" }
];
const resolvedItemEndpointByEnv = new Map();

async function fetchItemGroupsMap(env, itemNumbers) {
  if (!itemNumbers || itemNumbers.length === 0) {
    return { ok: true, itemInfo: {}, endpoint: "", error: "" };
  }

  const envKey = `${env.protocol}//${env.hostname}:${env.instance}:${env.company}`;

  const candidates = [];
  const cachedEp = resolvedItemEndpointByEnv.get(envKey);
  if (cachedEp) candidates.push(cachedEp);
  for (const ep of ITEM_ODATA_ENDPOINTS) {
    if (!candidates.some(c => c.set === ep.set)) candidates.push(ep);
  }

  const itemBatches = [];
  for (let i = 0; i < itemNumbers.length; i += 25) {
    itemBatches.push(itemNumbers.slice(i, i + 25));
  }

  const fetchBatch = async (ep, batch) => {
    try {
      const orExpr = batch.map(n => `${ep.noField} eq '${String(n).replace(/'/g, "''")}'`).join(" or ");
      const select = `${ep.noField},${ep.discField},${ep.catField}`;
      const url = `${env.protocol}//${env.hostname}:7048/${env.instance}/ODataV4/Company('${encodeURIComponent(env.company)}')/${ep.set}?$filter=${encodeURIComponent(orExpr)}&$select=${select}`;
      return await fetchODataAllPages(url, 5);
    } catch (e) {
      return {
        ok: false,
        status: 0,
        authRequired: false,
        error: String(e && e.message ? e.message : e),
        value: []
      };
    }
  };

  const itemInfo = {};
  const normalizeItems = (items, ep) => {
    (items || []).forEach(it => {
      if (!it) return;
      const rawNo = it[ep.noField];
      const key = String(rawNo == null ? "" : rawNo).toUpperCase();
      if (!key) return;
      itemInfo[key] = {
        itemDiscGroup: it[ep.discField] || "",
        itemCategoryCode: it[ep.catField] || ""
      };
    });
  };

  let chosenEp = null;
  let firstBatchRes = null;
  let lastError = "";

  for (const ep of candidates) {
    const batchRes = await fetchBatch(ep, itemBatches[0]);
    if (batchRes.ok) {
      chosenEp = ep;
      firstBatchRes = batchRes;
      break;
    }
    lastError = batchRes.error || ("HTTP " + batchRes.status);
  }

  if (!chosenEp || !firstBatchRes) {
    resolvedItemEndpointByEnv.delete(envKey);
    appendDebugLog({
      timestamp: new Date().toISOString(),
      step: "ODATA_ITEM_ENRICHMENT_FAILED",
      error: lastError,
      itemCount: itemNumbers.length
    });
    return {
      ok: false,
      itemInfo: {},
      endpoint: "",
      error: lastError || "Neviens BC preču OData serviss nav pieejams"
    };
  }

  resolvedItemEndpointByEnv.set(envKey, chosenEp);
  normalizeItems(firstBatchRes.value, chosenEp);

  let partialError = "";
  if (itemBatches.length > 1) {
    const restBatches = itemBatches.slice(1);
    const batchResults = await mapWithConcurrency(restBatches, 4, (batch) => fetchBatch(chosenEp, batch));
    batchResults.forEach((r, idx) => {
      if (r && r.ok) {
        normalizeItems(r.value, chosenEp);
      } else {
        const err = (r && r.error) || ("HTTP " + (r ? r.status : "?"));
        partialError = err;
        appendDebugLog({
          timestamp: new Date().toISOString(),
          step: "ODATA_ITEM_ENRICHMENT_PARTIAL_FAILED",
          endpoint: chosenEp.set,
          batchIndex: idx + 1,
          error: err
        });
      }
    });
  }

  return {
    ok: !partialError || Object.keys(itemInfo).length > 0,
    itemInfo,
    endpoint: chosenEp.set,
    error: partialError
  };
}

let logWriteQueue = Promise.resolve();
function appendDebugLog(entry) {
  logWriteQueue = logWriteQueue.then(async () => {
    try {
      const res = await chrome.storage.local.get(["bcm_debug_log"]);
      const log = Array.isArray(res.bcm_debug_log) ? res.bcm_debug_log : [];
      log.push(entry);
      if (log.length > 200) log.splice(0, log.length - 200);
      await chrome.storage.local.set({ bcm_debug_log: log });
    } catch (e) {}
  });
}

// Message Listener for coordination between content scripts and popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "BCM_LOG" && request.entry) {
    appendDebugLog(request.entry);
    sendResponse({ success: true });
    return false;
  }

  if (request.action === "INJECT_STYLES") {
    if (sender.tab && sender.tab.id != null) {
      chrome.scripting.insertCSS({
        target: { tabId: sender.tab.id },
        files: ["styles.css"]
      }).then(() => sendResponse({ success: true }))
        .catch(() => sendResponse({ success: false }));
      return true;
    }
    sendResponse({ success: false });
    return false;
  }
  // Get active BC tabs
  if (request.action === "GET_ACTIVE_BC_TABS") {
    chrome.tabs.query({}, (tabs) => {
      const bcTabs = (tabs || []).filter(t => (t.url || "").includes(":8443") || (t.url || "").includes("page="));
      sendResponse({ success: true, tabs: bcTabs });
    });
    return true;
  }

  // Sākt automātisku klienta atlaižu sinhronizāciju no Page 7004
  if (request.action === "START_CUSTOMER_SYNC") {
    (async () => {
      const customerNo = String(request.customerNo || "").trim().toUpperCase();
      const originTabId = sender.tab ? sender.tab.id : null;

      if (!customerNo) {
        sendResponse({ success: false, error: "NO_CUSTOMER" });
        return;
      }

      const env = await resolveBcEnv(sender.tab?.url, request.company);
      const filterEncoded = encodeURIComponent(`'Sales Code' IS '${customerNo}'`);
      const targetUrl = `${env.protocol}//${env.hostname}:${env.port}/${env.instance}/?company=${encodeURIComponent(env.company)}&page=7004&filter=${filterEncoded}`;

      chrome.tabs.create({ url: targetUrl, active: false }, async (newTab) => {
        try {
          await chrome.storage.session.set({
            bcm_sync_session: {
              syncTabId: newTab.id,
              originTabId: originTabId,
              customerNo: customerNo,
              startedAt: Date.now()
            }
          });
        } catch (e) {
          console.warn("[BC atlaižu pārvaldnieks] Neizdevās saglabāt storage.session:", e);
        }
        sendResponse({ success: true, syncTabId: newTab.id });
      });
    })();
    return true;
  }

  // Pārbauda, vai konkrētā cilne ir automātiskā sinhronizācijas cilne
  if (request.action === "GET_SYNC_SESSION") {
    chrome.storage.session.get("bcm_sync_session").then(({ bcm_sync_session: s }) => {
      const isSyncTab = !!(s && sender.tab && s.syncTabId === sender.tab.id);
      sendResponse({
        isSyncTab: isSyncTab,
        customerNo: isSyncTab ? s.customerNo : null
      });
    }).catch(() => {
      sendResponse({ isSyncTab: false, customerNo: null });
    });
    return true;
  }

  // Pabeigt klienta atlaižu sinhronizāciju un aizvērt Page 7004 cilni
  if (request.action === "FINISH_CUSTOMER_SYNC") {
    chrome.storage.session.get("bcm_sync_session").then(async ({ bcm_sync_session: s }) => {
      const syncTabId = (sender.tab ? sender.tab.id : null) || (s ? s.syncTabId : null);
      const originTabId = (s ? s.originTabId : null) || request.originTabId;
      const customerNo = request.customerNo || (s ? s.customerNo : "");
      const count = request.count || 0;

      // 1. Aizveram sinhronizācijas cilni TIKAI tad, ja tā sakrīt ar reģistrēto sesiju
      if (syncTabId && s && syncTabId === s.syncTabId) {
        chrome.tabs.remove(syncTabId, () => {
          if (chrome.runtime.lastError) {}
        });
      }

      await chrome.storage.session.remove("bcm_sync_session").catch(() => {});

      // 2. Aktivizējam sākotnējo pasūtījuma cilni un sūtām ziņojumu TIKAI uz top frame (frameId: 0)
      if (originTabId) {
        chrome.tabs.update(originTabId, { active: true }, () => {
          chrome.tabs.sendMessage(originTabId, {
            action: "CUSTOMER_SYNC_COMPLETED",
            customerNo: customerNo,
            count: count
          }, { frameId: 0 }, () => {
            if (chrome.runtime.lastError) {}
          });
        });
      } else {
        chrome.tabs.query({}, (tabs) => {
          const bcTabs = (tabs || []).filter(t => (t.url || "").includes(":8443") || (t.url || "").includes("page="));
          if (bcTabs.length > 0) {
            const orderTab = bcTabs.find(t => (t.url || "").includes("page=42") || (t.title || "").toLowerCase().includes("pasūtījums")) || bcTabs[0];
            chrome.tabs.update(orderTab.id, { active: true }, () => {
              chrome.tabs.sendMessage(orderTab.id, {
                action: "CUSTOMER_SYNC_COMPLETED",
                customerNo: customerNo,
                count: count
              }, { frameId: 0 }, () => {
                if (chrome.runtime.lastError) {}
              });
            });
          }
        });
      }

      sendResponse({ success: true });
    }).catch(err => {
      sendResponse({ success: false, error: err.message });
    });
    return true;
  }

  // Open Page 7004 in a background or helper tab (manuāli)
  if (request.action === "OPEN_BC_DISCOUNTS_PAGE") {
    (async () => {
      const env = await resolveBcEnv(sender.tab?.url, request.company);
      const customerNo = request.customerNo ? String(request.customerNo).trim().toUpperCase() : "";
      const filterParam = customerNo ? `&filter=${encodeURIComponent(`'Sales Code' IS '${customerNo}'`)}` : "";
      const url = `${env.protocol}//${env.hostname}:${env.port}/${env.instance}/?company=${encodeURIComponent(env.company)}&page=7004${filterParam}`;

      chrome.tabs.create({ url: url, active: true }, (newTab) => {
        sendResponse({ success: true, tabId: newTab.id });
      });
    })();
    return true;
  }

  // Storage clearance helper
  if (request.action === "CLEAR_DISCOUNT_CACHE") {
    chrome.storage.local.set({ bc_client_discounts: {} }, () => {
      sendResponse({ success: true });
    });
    return true;
  }

  // Saglabāt OData akreditācijas datus
  if (request.action === "SAVE_ODATA_CREDENTIALS") {
    chrome.storage.local.set({
      bc_odata_credentials: {
        username: String(request.username || "").trim(),
        password: String(request.password || "")
      }
    }, () => {
      sendResponse({ success: true });
    });
    return true;
  }

  // Web Services (SOAP :7047): Klienta atlaižu tiešā nolasīšana bez Page 7004 cilnes
  if (request.action === "FETCH_CUSTOMER_DISCOUNTS_WS") {
    (async () => {
      try {
        const env = await resolveBcEnv(sender.tab?.url, request.company);
        const customerNo = String(request.customerNo || "").trim().toUpperCase();
        if (!customerNo) {
          sendResponse({ success: false, error: "NO_CUSTOMER" });
          return;
        }

        const soapUrl = `${env.protocol}//${env.hostname}:7047/${env.instance}/WS/${encodeURIComponent(env.company)}/Page/workflowSalesLineDiscounts`;
        const escXml = (s) => String(s)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&apos;");

        const soapBody =
          '<?xml version="1.0" encoding="utf-8"?>' +
          '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
            '<soap:Body>' +
              '<ReadMultiple xmlns="urn:microsoft-dynamics-schemas/page/workflowsaleslinediscounts">' +
                '<filter><Field>Sales_Type</Field><Criteria>Customer</Criteria></filter>' +
                '<filter><Field>Sales_Code</Field><Criteria>' + escXml(customerNo) + '</Criteria></filter>' +
                '<filter><Field>Type</Field><Criteria>0|1</Criteria></filter>' +
                '<setSize>5000</setSize>' +
              '</ReadMultiple>' +
            '</soap:Body>' +
          '</soap:Envelope>';

        const res = await fetch(soapUrl, {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "text/xml; charset=utf-8",
            "SOAPAction": "urn:microsoft-dynamics-schemas/page/workflowsaleslinediscounts:ReadMultiple"
          },
          body: soapBody
        });

        if (!res.ok) {
          let errText = "";
          try { errText = await res.text(); } catch (_) {}
          sendResponse({
            success: false,
            status: res.status,
            authRequired: res.status === 401 || res.status === 403,
            error: errText || `HTTP ${res.status}`
          });
          return;
        }

        const xml = await res.text();
        const decodeXml = (s) => String(s == null ? "" : s)
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, "&");

        const items = [];
        const itemRe = /<workflowSalesLineDiscounts>([\s\S]*?)<\/workflowSalesLineDiscounts>/g;
        let m;
        while ((m = itemRe.exec(xml)) !== null) {
          const block = m[1];
          const getTag = (tag) => {
            const re = new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">");
            const mm = block.match(re);
            return mm ? decodeXml(mm[1]) : "";
          };
          items.push({
            Sales_Type: getTag("Sales_Type"),
            Sales_Code: getTag("Sales_Code"),
            Type: getTag("Type"),
            Code: getTag("Code"),
            Unit_of_Measure_Code: getTag("Unit_of_Measure_Code"),
            Minimum_Quantity: getTag("Minimum_Quantity"),
            Line_Discount_Percent: getTag("Line_Discount_Percent"),
            Starting_Date: getTag("Starting_Date"),
            Ending_Date: getTag("Ending_Date")
          });
        }

        const rules = [];
        for (const it of items) {
          if (String(it.Sales_Code).trim().toUpperCase() !== customerNo) continue;
          const pct = parseFloat(it.Line_Discount_Percent);
          if (!(pct > 0)) continue;
          const typeStr = String(it.Type || "");
          rules.push({
            salesType: "Klients",
            salesCode: customerNo,
            type: (typeStr === "Item_Disc_Group" || /grup|group/i.test(typeStr))
              ? "Preces atlaides grupa"
              : "Prece",
            code: it.Code,
            uom: it.Unit_of_Measure_Code || "",
            minQty: parseFloat(it.Minimum_Quantity) || 0,
            discountPercent: pct || 0,
            startDate: (!it.Starting_Date || it.Starting_Date.startsWith("0001-")) ? "" : String(it.Starting_Date).split("T")[0],
            endDate: (!it.Ending_Date || it.Ending_Date.startsWith("0001-")) ? "" : String(it.Ending_Date).split("T")[0]
          });
        }

        const stored = await chrome.storage.local.get(["bc_client_discounts", "bc_client_discounts_meta"]);
        const discounts = stored.bc_client_discounts || {};
        const meta = stored.bc_client_discounts_meta || {};
        discounts[customerNo] = rules;
        meta[customerNo] = {
          syncedAt: Date.now(),
          count: rules.length,
          rowCount: items.length,
          source: "ws"
        };
        await chrome.storage.local.set({
          bc_client_discounts: discounts,
          bc_client_discounts_meta: meta
        });

        sendResponse({ success: true, count: rules.length, rowCount: items.length, rules });
      } catch (err) {
        sendResponse({ success: false, error: String(err && err.message ? err.message : err) });
      }
    })();
    return true;
  }

  // ODataV4: Pasūtījuma rindu nolasīšana
  if (request.action === "ODATA_GET_ORDER_LINES") {
    (async () => {
      try {
        const env = await resolveBcEnv(sender.tab?.url, request.company);
        const orderNo = String(request.orderNo || "").trim();
        if (!orderNo) {
          sendResponse({ success: false, error: "NO_ORDER_NO" });
          return;
        }
        const odataUrl = `${env.protocol}//${env.hostname}:7048/${env.instance}/ODataV4/Company('${encodeURIComponent(env.company)}')/salesDocumentLines?$filter=${encodeURIComponent("documentNumber eq '" + orderNo + "'")}`;
        const pageRes = await fetchODataAllPages(odataUrl, 20);
        if (pageRes.ok) {
          const lines = Array.isArray(pageRes.value) ? pageRes.value : [];

          const itemNumbers = Array.from(new Set(
            lines
              .filter(r => r.type === "Item" && r.number)
              .map(r => String(r.number))
          ));

          const enrich = await fetchItemGroupsMap(env, itemNumbers);

          lines.forEach(r => {
            const info = enrich.itemInfo[String(r.number || "").toUpperCase()];
            if (info) {
              r.itemDiscGroup = info.itemDiscGroup || "";
              r.itemCategoryCode = r.itemCategoryCode || info.itemCategoryCode || "";
            }
          });

          sendResponse({
            success: true,
            lines,
            itemEnrichmentOk: enrich.ok,
            itemEnrichmentError: enrich.error,
            itemEndpoint: enrich.endpoint
          });
        } else {
          sendResponse({
            success: false,
            status: pageRes.status,
            authRequired: pageRes.authRequired,
            error: pageRes.error
          });
        }
      } catch (err) {
        sendResponse({ success: false, error: String(err) });
      }
    })();
    return true;
  }

  // ODataV4: Atlaižu momentālā ierakstīšana (PATCH)
  if (request.action === "ODATA_APPLY_DISCOUNTS") {
    (async () => {
      try {
        const env = await resolveBcEnv(sender.tab?.url, request.company);
        const orderNo = String(request.orderNo || "").trim();
        const updates = Array.isArray(request.updates) ? request.updates : [];
        if (!orderNo) {
          sendResponse({ success: false, error: "NO_ORDER_NO" });
          return;
        }

        const baseUrl = `${env.protocol}//${env.hostname}:7048/${env.instance}/ODataV4/Company('${encodeURIComponent(env.company)}')/salesDocumentLines`;
        const getUrl = `${baseUrl}?$filter=${encodeURIComponent("documentNumber eq '" + orderNo + "'")}`;
        const getRes = await fetchODataAllPages(getUrl, 20);
        if (!getRes.ok) {
          sendResponse({
            success: false,
            status: getRes.status,
            authRequired: getRes.authRequired,
            error: getRes.error || ("HTTP " + getRes.status)
          });
          return;
        }
        const serverLines = Array.isArray(getRes.value) ? getRes.value : [];

        let updatedCount = 0;
        const failedIds = [];
        const usedLineNumbers = new Set();
        const patchTasks = [];

        for (const u of updates) {
          let targetRow = null;
          if (u.lineNumber) {
            targetRow = serverLines.find(r => r.lineNumber === u.lineNumber);
          }
          if (!targetRow && u.itemCode) {
            const code = String(u.itemCode || "").trim().toUpperCase();
            const matchedRows = serverLines
              .filter(r => r.type === "Item" && String(r.number || "").trim().toUpperCase() === code)
              .sort((a, b) => (Number(a.lineNumber) || 0) - (Number(b.lineNumber) || 0));
            const ordIdx = Number(u.ordinal) || 0;
            targetRow = matchedRows[ordIdx] || matchedRows.find(r => !usedLineNumbers.has(r.lineNumber)) || matchedRows[0] || null;
          }
          if (targetRow) usedLineNumbers.add(targetRow.lineNumber);

          if (!targetRow) {
            failedIds.push(u.id);
            continue;
          }

          if (Math.abs((Number(targetRow.lineDiscountPercent) || 0) - Number(u.newDiscount)) < 0.05) {
            updatedCount++;
            continue;
          }

          patchTasks.push({ u, targetRow });
        }

        await mapWithConcurrency(patchTasks, 4, async ({ u, targetRow }) => {
          const patchUrl = `${baseUrl}(documentType='${encodeURIComponent(targetRow.documentType)}',documentNumber='${encodeURIComponent(targetRow.documentNumber)}',lineNumber=${targetRow.lineNumber})`;
          const patchOptions = {
            method: "PATCH",
            credentials: "include",
            headers: {
              "Content-Type": "application/json",
              "Accept": "application/json",
              "If-Match": "*"
            },
            body: JSON.stringify({ lineDiscountPercent: Number(u.newDiscount) })
          };

          let patchRes = await fetch(patchUrl, patchOptions);
          if (!patchRes.ok && [409, 412, 500, 503].includes(patchRes.status)) {
            for (const waitMs of [80, 180, 350]) {
              if (patchRes.ok) break;
              await new Promise(r => setTimeout(r, waitMs));
              patchRes = await fetch(patchUrl, patchOptions);
            }
          }

          if (patchRes.ok) {
            updatedCount++;
          } else {
            failedIds.push(u.id);
          }
        });

        sendResponse({ success: true, updatedCount, failedIds });
      } catch (err) {
        sendResponse({ success: false, error: String(err) });
      }
    })();
    return true;
  }

  // Vai diskā jau ir ielādēta jaunāka versija (skat. atjauninasana/update.ps1)
  if (request.action === "CHECK_APPLIED_UPDATE") {
    checkAppliedUpdate(true).then(pending => {
      sendResponse({ success: true, pending: pending });
    }).catch(err => {
      sendResponse({ success: false, error: String(err) });
    });
    return true;
  }

  // Pielietot diskā ielādēto atjauninājumu: pārlādē BC cilnes un paplašinājumu
  if (request.action === "APPLY_PENDING_UPDATE") {
    applyPendingUpdate(request.reloadTabs !== false).then(result => {
      sendResponse(result);
    }).catch(err => {
      sendResponse({ success: false, error: String(err) });
    });
    return true;
  }

  // Versijas pārbaude (gan manuāla, gan automātiska)
  if (request.action === "CHECK_FOR_UPDATES") {
    checkVersionUpdate(!!request.force).then(info => {
      sendResponse({ success: true, updateInfo: info });
    }).catch(err => {
      sendResponse({ success: false, error: err.message });
    });
    return true;
  }
});

// --------------------------------------------------------------------------
// Versijas pārbaudes dzinējs (GitHub Releases API)
// --------------------------------------------------------------------------
const GITHUB_REPO_API = "https://api.github.com/repos/kaspars1985/BC-atlaizu-helperis/releases/latest";
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 stunda

function parseSemVer(v) {
  if (!v) return [0, 0, 0];
  const clean = String(v).replace(/^v/i, "").trim();
  return clean.split(".").map(n => parseInt(n, 10) || 0);
}

function isNewerVersion(latest, current) {
  const l = parseSemVer(latest);
  const c = parseSemVer(current);
  for (let i = 0; i < 3; i++) {
    const lPart = l[i] || 0;
    const cPart = c[i] || 0;
    if (lPart > cPart) return true;
    if (lPart < cPart) return false;
  }
  return false;
}

async function checkVersionUpdate(force = false) {
  try {
    const currentVersion = chrome.runtime.getManifest().version;
    const stored = await chrome.storage.local.get(["bcm_update_info"]);
    const now = Date.now();

    if (!force && stored.bcm_update_info && (now - (stored.bcm_update_info.lastChecked || 0) < UPDATE_CHECK_INTERVAL_MS)) {
      refreshActionBadge();
      return stored.bcm_update_info;
    }

    const response = await fetch(GITHUB_REPO_API, {
      headers: {
        "Accept": "application/vnd.github.v3+json"
      }
    });

    if (!response.ok) {
      return stored.bcm_update_info || { currentVersion, hasUpdate: false, lastChecked: now };
    }

    const data = await response.json();
    const latestTag = data.tag_name || "";
    const hasUpdate = isNewerVersion(latestTag, currentVersion);
    const asset = Array.isArray(data.assets) ? data.assets.find(a => a.name.endsWith(".zip")) : null;

    const updateInfo = {
      hasUpdate,
      latestVersion: latestTag.replace(/^v/i, ""),
      latestTag: latestTag,
      currentVersion,
      releaseName: data.name || latestTag,
      releaseUrl: data.html_url || "https://github.com/kaspars1985/BC-atlaizu-helperis/releases",
      downloadUrl: asset ? asset.browser_download_url : "https://github.com/kaspars1985/BC-atlaizu-helperis/releases/latest",
      body: data.body || "",
      lastChecked: now
    };

    await chrome.storage.local.set({ bcm_update_info: updateInfo });

    refreshActionBadge();

    return updateInfo;
  } catch (e) {
    console.warn("[BC atlaižu pārvaldnieks] Neizdevās pārbaudīt versiju:", e);
    const stored = await chrome.storage.local.get(["bcm_update_info"]);
    return stored.bcm_update_info || { currentVersion: chrome.runtime.getManifest().version, hasUpdate: false, error: e.message };
  }
}

// --------------------------------------------------------------------------
// Lokāli ielādēta atjauninājuma noteikšana un pielietošana
// (atjauninasana/update.ps1 aizvieto failus uz diska; pārlūks tos neredz,
//  kamēr paplašinājums netiek pārlādēts - tāpēc lasām savu manifest.json)
// --------------------------------------------------------------------------
const DISK_VERSION_CHECK_INTERVAL_MS = 60 * 1000;
let diskVersionCheckedAt = 0;

async function readDiskManifestVersion() {
  const base = chrome.runtime.getURL("manifest.json");
  const candidates = [base + "?ts=" + Date.now(), base];
  for (const url of candidates) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) continue;
      // res.json() nokrīt, ja failā ir UTF-8 BOM - tāpēc lasām kā tekstu
      const raw = await res.text();
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, "").trim());
      if (parsed && parsed.version) return String(parsed.version);
    } catch (e) {
      // mēģinām nākamo variantu
    }
  }
  return null;
}

async function checkAppliedUpdate(force = false) {
  const now = Date.now();
  if (!force && now - diskVersionCheckedAt < DISK_VERSION_CHECK_INTERVAL_MS) return null;
  diskVersionCheckedAt = now;

  try {
    const runningVersion = chrome.runtime.getManifest().version;
    const diskVersion = await readDiskManifestVersion();
    if (!diskVersion) return null;

    if (isNewerVersion(diskVersion, runningVersion)) {
      const pending = { diskVersion, runningVersion, detectedAt: now };
      await chrome.storage.local.set({ bcm_pending_update: pending });
      await refreshActionBadge();
      return pending;
    }

    const stored = await chrome.storage.local.get(["bcm_pending_update"]);
    if (stored.bcm_pending_update) {
      await chrome.storage.local.remove("bcm_pending_update");
      await refreshActionBadge();
    }
    return null;
  } catch (e) {
    console.warn("[BC atlaižu pārvaldnieks] Neizdevās pārbaudīt diska versiju:", e);
    return null;
  }
}

function isBcTabUrl(url) {
  const u = String(url || "");
  if (!/^https?:/i.test(u)) return false;
  return u.includes(":8443") || u.includes(":7048") || u.includes(":7047") || u.includes("page=") || /businesscentral/i.test(u);
}

let reloadPendingChecked = false;
async function reloadBcTabsIfPending() {
  if (reloadPendingChecked) return;
  reloadPendingChecked = true;
  try {
    const stored = await chrome.storage.local.get(["bcm_reload_bc_tabs_after_update"]);
    if (!stored.bcm_reload_bc_tabs_after_update) return;
    await chrome.storage.local.remove("bcm_reload_bc_tabs_after_update").catch(() => {});
    const tabs = await chrome.tabs.query({});
    for (const t of (tabs || [])) {
      if (t && t.id != null && isBcTabUrl(t.url)) {
        try { chrome.tabs.reload(t.id); } catch (e) {}
      }
    }
  } catch (e) {}
}

async function applyPendingUpdate(reloadBcTabs = true) {
  await chrome.storage.local.remove("bcm_pending_update").catch(() => {});

  if (reloadBcTabs) {
    await chrome.storage.local.set({ bcm_reload_bc_tabs_after_update: true }).catch(() => {});
  }

  // Pārlādējam paplašinājumu; BC cilnes tiks pārlādētas pēc jaunā service worker starta (reloadBcTabsIfPending)
  setTimeout(() => {
    try { chrome.runtime.reload(); } catch (e) {}
  }, 150);

  return { success: true, reloadedTabs: 0, deferredReload: !!reloadBcTabs };
}

async function refreshActionBadge() {
  try {
    const stored = await chrome.storage.local.get(["bcm_pending_update", "bcm_update_info"]);
    if (stored.bcm_pending_update && stored.bcm_pending_update.diskVersion) {
      chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
      chrome.action.setBadgeText({ text: "↻" });
      return;
    }
    if (stored.bcm_update_info && stored.bcm_update_info.hasUpdate) {
      chrome.action.setBadgeBackgroundColor({ color: "#ff5501" });
      chrome.action.setBadgeText({ text: "NEW" });
      return;
    }
    chrome.action.setBadgeText({ text: "" });
  } catch (e) {}
}

// Automātiskā pārbaude pie pārlūka palaišanas
chrome.runtime.onStartup.addListener(() => {
  checkVersionUpdate(false);
  checkAppliedUpdate(true);
});

// Service worker startā (ikreiz, kad pamostas) pārbaudām diska versiju un atlikto cilņu pārlādi
checkAppliedUpdate(false);
reloadBcTabsIfPending();

// Atver modālo logu aktīvajā cilnē uzklikšķinot uz rīkjoslas ikonas vai nospiežot Alt+D
function triggerOpenModal(tab) {
  if (!tab || tab.id == null) return;

  const sendOpen = (allowRetry) => {
    chrome.tabs.sendMessage(tab.id, { action: "OPEN_DISCOUNT_MODAL" }, { frameId: 0 }, () => {
      const err = chrome.runtime.lastError;
      if (!err) return;
      if (!allowRetry) return;
      if (!tab.url || !/^https?:\/\//i.test(tab.url)) return;

      const manifest = chrome.runtime.getManifest();
      const jsFiles = (manifest.content_scripts && manifest.content_scripts[0] && manifest.content_scripts[0].js) || [];
      if (!jsFiles.length || !chrome.scripting) return;

      Promise.all([
        chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["styles.css"] }).catch(() => {}),
        chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: jsFiles })
      ]).then(() => {
        chrome.tabs.sendMessage(tab.id, { action: "OPEN_DISCOUNT_MODAL" }, { frameId: 0 }, () => {
          if (chrome.runtime.lastError) {
            setTimeout(() => {
              chrome.tabs.sendMessage(tab.id, { action: "OPEN_DISCOUNT_MODAL" }, { frameId: 0 }, () => {
                void chrome.runtime.lastError;
              });
            }, 150);
          }
        });
      }).catch(() => {});
    });
  };

  sendOpen(true);

  // Pārbaudām atjauninājumus fonā pie katras modāļa atvēršanas
  checkVersionUpdate(false);
  checkAppliedUpdate(false);
}

chrome.action.onClicked.addListener(triggerOpenModal);

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === "open_discount_modal") {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0]) triggerOpenModal(tabs[0]);
      });
    }
  });
}

const triedODataAuthReqs = new Set();

if (chrome.webRequest && chrome.webRequest.onAuthRequired) {
  chrome.webRequest.onAuthRequired.addListener(
    (details, callback) => {
      if (!details.url || (!details.url.includes(":7048/") && !details.url.includes(":7047/"))) {
        callback({});
        return;
      }
      if (triedODataAuthReqs.has(details.requestId)) {
        triedODataAuthReqs.delete(details.requestId);
        callback({ cancel: true });
        return;
      }
      chrome.storage.local.get(["bc_odata_credentials"], (res) => {
        const creds = res && res.bc_odata_credentials;
        if (creds && creds.username && creds.password) {
          triedODataAuthReqs.add(details.requestId);
          setTimeout(() => triedODataAuthReqs.delete(details.requestId), 15000);
          callback({
            authCredentials: {
              username: creds.username,
              password: creds.password
            }
          });
        } else {
          callback({ cancel: true });
        }
      });
    },
    { urls: ["https://*/*"] },
    ["asyncBlocking"]
  );
}
