const SCRIPT_NAME = "九号出行 签到";
const SCRIPT_VERSION = "1.0.3";
const LEGACY_STORE_KEY = "akino";
const LEGACY_DIRECT_KEYS = ["@akino.record.ninebot", "akino.record.ninebot"];
const ACCOUNTS_KEY = "Ninebot.Accounts";
const MIGRATION_FLAG_KEY = "Ninebot.LegacyMigrated";

function safeParse(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

function readLegacyAccounts() {
  const candidates = [];
  const namespace = safeParse($persistentStore.read(LEGACY_STORE_KEY));
  if (namespace && typeof namespace === "object") {
    const record = namespace.record;
    if (record && typeof record === "object") {
      if (record.ninebot !== undefined) candidates.push(record.ninebot);
      const keys = Object.keys(record);
      if (keys.length) console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] akino.record 字段: ${keys.join(",")}`);
    }
    if (namespace["record.ninebot"] !== undefined) {
      candidates.push(namespace["record.ninebot"]);
    }
  }
  for (const key of LEGACY_DIRECT_KEYS) {
    const parsed = safeParse($persistentStore.read(key));
    if (parsed !== null) candidates.push(parsed);
  }
  for (const candidate of candidates) {
    const list = normalizeLegacyList(candidate);
    if (list.length) return list;
  }
  return [];
}

function normalizeLegacyList(value) {
  if (typeof value === "string") {
    const parsed = safeParse(value);
    return parsed === null ? [] : normalizeLegacyList(parsed);
  }
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const key of ["ninebot", "accounts", "data"]) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

function getHeader(headers, name) {
  const target = String(name || "").toLowerCase();
  if (Array.isArray(headers)) {
    const found = headers.find((item) => {
      const key = item && (item.name || item.key);
      return String(key || "").toLowerCase() === target;
    });
    if (!found) return "";
    const value = found.value !== undefined ? found.value : found.val;
    return String(value == null ? "" : value).trim();
  }
  if (!headers || typeof headers !== "object") return "";
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    const value = headers[key];
    if (Array.isArray(value)) return String(value[0] || "").trim();
    return String(value == null ? "" : value).trim();
  }
  return "";
}

function extractLegacyAccounts(list) {
  const accounts = [];
  let skipped = 0;
  for (const item of list) {
    const headers = item && item.headers ? item.headers : {};
    const token = getHeader(headers, "authorization");
    if (!token) {
      skipped += 1;
      continue;
    }
    const uid = getHeader(headers, "uid") || "0";
    accounts.push({ uid, token });
  }
  return { accounts, skipped };
}

function parseAccounts(raw) {
  return String(raw || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf(":");
      if (index < 0) return { uid: "0", token: part };
      const uid = part.slice(0, index).trim() || "0";
      const token = part.slice(index + 1).trim();
      return token ? { uid, token } : null;
    })
    .filter(Boolean);
}

function formatAccounts(accounts) {
  return accounts.map((account) => `${account.uid || "0"}:${account.token}`).join(";");
}

function dedupeAccounts(accounts) {
  const result = [];
  for (const account of accounts) {
    const sameToken = result.findIndex((item) => item.token === account.token);
    if (sameToken >= 0) result.splice(sameToken, 1);
    const hasRealUid = account.uid && account.uid !== "0";
    if (hasRealUid) {
      for (let index = result.length - 1; index >= 0; index -= 1) {
        if (result[index].uid === account.uid) result.splice(index, 1);
      }
    }
    result.push(account);
  }
  return result;
}

function mergeAccounts(existing, legacy) {
  const merged = existing.slice();
  let added = 0;
  for (const account of legacy) {
    if (merged.some((item) => item.token === account.token)) continue;
    const hasRealUid = account.uid && account.uid !== "0";
    if (hasRealUid && merged.some((item) => item.uid === account.uid)) continue;
    merged.push(account);
    added += 1;
  }
  return { merged, added };
}

function notify(title, body) {
  if (typeof $notification !== "undefined" && typeof $notification.post === "function") {
    $notification.post(SCRIPT_NAME, title, body);
  } else if (typeof $notify !== "undefined") {
    $notify(SCRIPT_NAME, title, body);
  }
}

function migrate() {
  const previousFlag = $persistentStore.read(MIGRATION_FLAG_KEY);
  if (previousFlag === SCRIPT_VERSION) return;

  const targetRaw = $persistentStore.read(ACCOUNTS_KEY);
  const rawExisting = parseAccounts(targetRaw);
  if (targetRaw && !rawExisting.length) {
    console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 新存储格式无法解析，已中止迁移`);
    notify("账号迁移失败", `v${SCRIPT_VERSION}：新存储 Ninebot.Accounts 无法解析，为避免覆盖未写入。`);
    return;
  }
  const existing = dedupeAccounts(rawExisting);

  if (previousFlag) {
    const removed = rawExisting.length - existing.length;
    if (removed > 0) {
      if ($persistentStore.write(formatAccounts(existing), ACCOUNTS_KEY) === false) {
        console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 写入 Ninebot.Accounts 失败`);
        notify("账号清理失败", `v${SCRIPT_VERSION}：写入新存储失败，请查看 Surge 日志。`);
        return;
      }
      notify("账号清理完成", `v${SCRIPT_VERSION}：已去除 ${removed} 个重复账号，当前 ${existing.length} 个账号。`);
    } else {
      notify("账号检查完成", `v${SCRIPT_VERSION}：当前 ${existing.length} 个账号，无重复。`);
    }
    $persistentStore.write(SCRIPT_VERSION, MIGRATION_FLAG_KEY);
    return;
  }

  const legacyList = readLegacyAccounts();
  if (!legacyList.length) {
    $persistentStore.write(SCRIPT_VERSION, MIGRATION_FLAG_KEY);
    console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 未找到旧版 akino 账号记录，跳过迁移`);
    notify("未找到旧版账号记录", `v${SCRIPT_VERSION}：未读取到 @akino.record.ninebot，未执行迁移。`);
    return;
  }

  const { accounts: legacyAccounts, skipped } = extractLegacyAccounts(legacyList);
  if (!legacyAccounts.length) {
    $persistentStore.write(SCRIPT_VERSION, MIGRATION_FLAG_KEY);
    console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 旧版记录中没有可用的 Authorization，跳过迁移`);
    notify("账号迁移失败", `v${SCRIPT_VERSION}：旧版记录 ${legacyList.length} 条，均缺少 Authorization。`);
    return;
  }

  const { merged, added } = mergeAccounts(existing, dedupeAccounts(legacyAccounts));
  if (added > 0 || existing.length !== rawExisting.length) {
    if ($persistentStore.write(formatAccounts(merged), ACCOUNTS_KEY) === false) {
      console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 写入 Ninebot.Accounts 失败`);
      notify("账号迁移失败", `v${SCRIPT_VERSION}：写入新存储失败，请查看 Surge 日志。`);
      return;
    }
  }
  $persistentStore.write(SCRIPT_VERSION, MIGRATION_FLAG_KEY);

  const skippedText = skipped ? `，跳过 ${skipped} 条缺少凭证的记录` : "";
  console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 已迁移 ${added} 个账号，共 ${merged.length} 个账号${skippedText}`);
  if (added > 0) {
    notify("账号迁移完成", `v${SCRIPT_VERSION}：已迁移 ${added} 个账号，共 ${merged.length} 个账号可签到${skippedText}。`);
  }
}

try {
  migrate();
} catch (error) {
  console.log(`[${SCRIPT_NAME} v${SCRIPT_VERSION}] 迁移异常: ${String(error && error.message ? error.message : error)}`);
}

if (typeof $request !== "undefined") {
  $done({});
} else {
  $done();
}
