// Surge Script - 在 BoxJS 中查看跳绳最新统计记录
// 由 BoxJS「跳绳」应用的「查看最新统计记录」按钮手动触发

const SCRIPT_NAME = '跳绳记录查看';
const SCRIPT_VERSION = '1.0.0';
const LOGS_KEY = 'videourl_logs';

(function () {
  const logs = readValue(LOGS_KEY);

  if (!logs || !String(logs).trim()) {
    notify('暂无记录', '先打开一次钉钉跳绳记录页，再点此按钮');
    $done({});
    return;
  }

  notify('最新统计记录', String(logs));
  $done({});
})();

function notify(subtitle, body) {
  if (typeof $notification !== 'undefined' && typeof $notification.post === 'function') {
    $notification.post(`${SCRIPT_NAME} v${SCRIPT_VERSION}`, subtitle, body);
    return;
  }
  console.log(`${SCRIPT_NAME} v${SCRIPT_VERSION} ${subtitle}\n${body}`);
}

function readValue(key) {
  try {
    if (typeof $persistentStore !== 'undefined' && typeof $persistentStore.read === 'function') {
      return $persistentStore.read(key);
    }
    if (typeof $prefs !== 'undefined' && typeof $prefs.valueForKey === 'function') {
      return $prefs.valueForKey(key);
    }
  } catch (error) {
    console.log('读取日志失败: ' + error);
  }
  return null;
}
