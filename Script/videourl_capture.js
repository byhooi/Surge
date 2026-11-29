// Surge Script - 捕获跳绳记录接口的请求模板（供捷径/定时任务复用）
// 目标请求: https://a.yufanai.cn/cloudSports/recordsByPage
// 捕获结果写入 BoxJS 存储 videourl_request，不修改请求本身

const SCRIPT_NAME = 'VideoUrl 请求捕获';
const SCRIPT_VERSION = '1.0.0';
const CAPTURE_KEY = 'videourl_request';

(function () {
  if (typeof $request === 'undefined' || !$request) {
    console.log(`${SCRIPT_NAME} v${SCRIPT_VERSION}: 未取得请求上下文，跳过`);
    finish();
    return;
  }

  const headers = $request.headers || {};
  const body = typeof $request.body === 'string' ? $request.body : '';

  const captured = {
    version: SCRIPT_VERSION,
    capturedAt: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
    method: $request.method || 'GET',
    url: $request.url,
    headers,
    body
  };

  writeValue(CAPTURE_KEY, JSON.stringify(captured));

  // 只打印键名与长度，凭证值留在存储里
  const headerSummary = Object.keys(headers)
    .map((name) => `${name}=${String(headers[name] ?? '').length}字`)
    .join(', ');
  console.log(`${SCRIPT_NAME} v${SCRIPT_VERSION}: 已记录 ${captured.method} ${captured.url}`);
  console.log(`Header: ${headerSummary}`);
  if (body) {
    console.log(`Body(${body.length}字): ${body.slice(0, 200)}`);
  }

  finish();
})();

function writeValue(key, value) {
  try {
    if (typeof $persistentStore !== 'undefined' && typeof $persistentStore.write === 'function') {
      $persistentStore.write(value, key);
      return;
    }
    if (typeof $prefs !== 'undefined' && typeof $prefs.setValueForKey === 'function') {
      $prefs.setValueForKey(value, key);
      return;
    }
    console.log('持久化存储不可用，请求模板未保存');
  } catch (error) {
    console.log('保存请求模板失败: ' + error);
  }
}

function finish() {
  if (typeof $done === 'function') {
    $done({});
  }
}
