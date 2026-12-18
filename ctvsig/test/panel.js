'use strict';
/**
 * Admin config panel checks without a browser.
 *
 * The panel is a single `web/index.html` + `web/app.js` + `web/style.css`, so
 * there is no bundler to catch a typo: this test loads the three files and
 * proves the wiring the page relies on
 *   - every `$('#id')` in app.js exists in index.html (or is created by JS),
 *   - every class the JS adds has a rule in style.css,
 *   - each `fetch` path the JS uses is served by server.js,
 *   - the HTML is valid UTF-8 with no mojibake replacement characters.
 * It is intentionally dumb: it catches the mistakes a browser would show as a
 * silent no-op, not behaviour.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('web/index.html');
const js = read('web/app.js');
const css = read('web/style.css');
const server = read('server.js');

const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err.message]);
  }
};

const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
// ids the page builds itself (template strings / el() calls) are not in the HTML
const dynamic = new Set();
for (const m of js.matchAll(/\$\$?\('([#.][^']+)'\)/g)) {
  if (m[1].startsWith('#') && !htmlIds.has(m[1].slice(1))) dynamic.add(m[1].slice(1));
}
const usedIds = new Set([...js.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));

check('页面引用的每个 #id 都存在', () => {
  const missing = [...usedIds].filter((id) => !htmlIds.has(id) && !html.match(new RegExp(`data-id="${id}"`)));
  assert.deepStrictEqual(missing, [], `index.html 缺 id：${missing.join(', ')}`);
});

check('两个页面文件都是干净的 UTF-8', () => {
  for (const [name, text] of [['index.html', html], ['app.js', js], ['style.css', css]]) {
    assert.ok(!text.includes('\uFFFD'), `${name} 含替换字符`);
    assert.ok(text.endsWith('\n'), `${name} 末尾缺换行`);
  }
});

check('JS 用到的 CSS 类都有样式', () => {
  const used = new Set();
  for (const m of js.matchAll(/el\('[a-z0-9]+',\s*'([^']+)'/g)) for (const c of m[1].split(/\s+/)) if (c) used.add(c);
  for (const m of js.matchAll(/classList\.(?:add|toggle)\('([^']+)'/g)) used.add(m[1]);
  const missing = [...used].filter((c) => !new RegExp(`\\.${c.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}(?![\\w-])`).test(css));
  assert.deepStrictEqual(missing, [], `style.css 缺类：${missing.join(', ')}`);
});

check('页面调用的接口都在 server.js 里有路由', () => {
  const paths = new Set();
  for (const m of js.matchAll(/api\(`?([^`,]+)/g)) paths.add(m[1].replace(/\$\{[^}]+\}/g, ':id'));
  // a template-literal path carries its query separately; only the head matters
  const heads = [...paths].map((p) => p.split('?')[0]).filter((p) => p.startsWith('/api/'));
  const missing = [];
  for (const head of heads) {
    const literal = head.split('/').filter(Boolean).slice(0, 2).join('/');
    if (!server.includes(`'${head}'`) && !server.includes(`\`${head}\``) && !server.includes(literal)) missing.push(head);
  }
  assert.deepStrictEqual(missing, [], `server.js 缺路由：${missing.join(', ')}`);
});

check('应用模板三臂、剧集池、PID 池的界面元素齐全', () => {
  for (const id of ['app-list', 'app-arms', 'app-pool', 'app-pool-add', 'app-pool-even', 'app-pids', 'app-pid-add', 'app-pid-even', 'app-pool-total', 'app-pid-total', 'app-save', 'app-preview', 'app-preview-out']) {
    assert.ok(htmlIds.has(id), `缺 ${id}`);
  }
  for (const cls of ['app-probe']) {
    assert.ok(html.includes(cls), `三臂试发按钮缺 ${cls}`);
  }
  for (const id of ['run-mix', 'run-mix-arms', 'run-mix-pool', 'run-mix-pid', 'run-mix-hint',
    'run-mix-arm-total', 'run-mix-promo-total', 'run-mix-pid-total',
    'mix-even', 'mix-all', 'mix-arm-even', 'mix-pid-even', 'mix-pid-all']) {
    assert.ok(htmlIds.has(id), `任务页缺 ${id}`);
  }
  assert.ok(js.includes('/mix'), 'app.js 未使用 /mix 精确配额接口');
  assert.ok(js.includes('armWeights') && js.includes('promotionMix') && js.includes('pidMix'), 'app.js 未提交三种混合参数');
  // the detail view must be able to show the pid table the server aggregates
  assert.ok(htmlIds.has('dt-pid'), '任务详情缺按 PID 表');
  assert.ok(js.includes('byPid'), 'app.js 未渲染按 PID 汇总');
});

check('三种比例都以百分比输入并 clamp', () => {
  // every mix input is a 0–100 number with step 0.1 and a visible % sign
  assert.ok(/inp\.max = '100'/.test(js), '信号臂比例输入缺 max=100');
  assert.ok(js.includes("w.max = '100'"), '剧集/PID 比例输入缺 max=100');
  assert.ok(js.includes("inp.step = '0.1'") && js.includes("w.step = '0.1'"), '比例输入缺 0.1 步长');
  assert.ok(js.includes('clampPct'), 'app.js 缺 clampPct 归一');
  assert.ok(/合计/.test(js), '缺比例合计提示');
  for (const label of ['信号比例（%）', '剧集比例（%）', 'PID 比例（%）']) {
    assert.ok(html.includes(label), `缺分区标题 ${label}`);
  }
});

check('比例联动：改一行，其余行按现值吸收差额并保持合计 100%', () => {
  // the shared math must be loaded before app.js, and app.js must use it for
  // every edit path (arm mix, drama mix, pid mix, both app pools)
  assert.ok(/<script src="\.\/mixmath\.js"><\/script>\s*<script src="\.\/app\.js">/.test(html), 'index.html 未按顺序加载 mixmath.js');
  const math = require(path.join(root, 'web/mixmath.js'));
  assert.deepStrictEqual(math.rebalanceWeights([33.33, 33.33, 33.34], 0, 0), [0, 49.99, 50.01], '调成 0 后其余按现值重分');
  assert.deepStrictEqual(math.rebalanceWeights([50, 50], 0, 100), [100, 0], '单行调到 100 其余归零');
  assert.deepStrictEqual(math.rebalanceWeights([33.33, 33.33, 33.34], 1, 20), [39.99, 20, 40.01], '其余两行按现值吸收（余数给小数部分最大者）');
  const norm = math.normalizeWeights([1, 1, 1, 1, 1, 1, 1]);
  assert.strictEqual(Math.round(norm.reduce((a, b) => a + b, 0) * 100) / 100, 100, '归一后合计恰为 100');
  const parts = math.splitPct(100, [1, 2, 3]);
  assert.deepStrictEqual(parts, [16.67, 33.33, 50], '按比例拆分');
  assert.deepStrictEqual(math.rebalanceWeights([100], 0, 0), [100], '唯一一行永远是 100%');
  assert.deepStrictEqual(math.rebalanceWeights([25, 25, 50], 2, 0), [50, 50, 0], '调成 0 的项不再占份额');
  assert.deepStrictEqual(math.rebalanceWeights([20, 20, 60], 0, 150), [100, 0, 0], '超过 100 先 clamp，其余归零');
  assert.ok(js.includes('linkedEdit(mixState.arms') && js.includes('linkedEdit(mixState[key]'), 'app.js 未在三种比例里调用联动');
  assert.ok(js.includes('syncGroupInputs'), 'app.js 未同步联动后的其它输入框');
  assert.ok(/MixMath\.rebalanceWeights\(rows\.map/.test(js), '模板页剧集/PID 池未联动');
});

check('系统监控：侧栏摘要与独立监控页接线完整', () => {
  for (const id of ['sidebar-health', 'sys-conc', 'sys-rps', 'sys-load', 'sys-cpu', 'sys-mem', 'sys-disk',
    'view-monitor', 'sys-state', 'sys-updated', 'sys-refresh', 'sys-rps-input', 'sys-rps-save',
    'sys-k-conc', 'sys-k-rps', 'sys-k-load', 'sys-k-cpu', 'sys-k-mem', 'sys-k-disk', 'sys-k-proc',
    'sys-meters', 'sys-alerts', 'sys-tasks', 'sys-disk-meta', 'sys-host-meta']) {
    assert.ok(htmlIds.has(id), `缺 ${id}`);
  }
  assert.ok(js.includes("api('/api/system')"), 'app.js 未拉取 /api/system');
  assert.ok(js.includes("api('/api/system/rps'"), 'app.js 未调用 /api/system/rps');
  assert.ok(server.includes("'/api/system'"), 'server.js 未注册 /api/system');
  assert.ok(server.includes("'/api/system/rps'"), 'server.js 未注册 /api/system/rps');
  for (const label of ['当前并发', '全局速率', '服务器负载', 'CPU', '内存', '磁盘']) {
    assert.ok(html.includes(label) || js.includes(label), `缺监控指标文案 ${label}`);
  }
  assert.ok(js.includes('renderSystem') && js.includes('loadSystem'), 'app.js 未渲染系统监控');
  assert.ok(js.includes('每 4 秒') || html.includes('每 4 秒'), '监控刷新周期未说明');
});

check('独立五视图与侧边栏导航完整', () => {
  for (const id of ['app-shell', 'sidebar', 'sidebar-toggle', 'nav-list', 'log-drawer',
    'view-tasks', 'view-create', 'view-detail', 'view-apps', 'view-monitor', 'run-curve-desc']) {
    assert.ok(htmlIds.has(id), `index.html 缺独立视图/壳层元素 ${id}`);
  }
  assert.ok(js.includes('function navigate(') && js.includes('applyHashRoute'), 'app.js 缺独立视图路由');
});

check('曲线工作室及自定义曲线入口已移除', () => {
  for (const id of ['view-curves', 'curve-canvas', 'goto-curves', 'curve-save', 'curve-tz']) {
    assert.ok(!htmlIds.has(id), `index.html 仍残留曲线工作室元素 ${id}`);
  }
  assert.ok(!html.includes('曲线工作室'), 'index.html 仍残留曲线工作室文案');
  assert.ok(!/api\(['"`]\/api\/curves/.test(js), 'app.js 仍请求 /api/curves');
});

check('旧单臂模板界面已移除', () => {
  for (const id of ['tpl-list', 'tpl-new', 'tpl-del']) {
    assert.ok(!htmlIds.has(id), `index.html 仍残留旧元素 ${id}`);
  }
  assert.ok(!html.includes('单臂模板'), 'index.html 仍残留单臂模板文案');
  assert.ok(!/api\('\/api\/templates/.test(js), 'app.js 仍调用旧模板接口');
  assert.ok(!/\/api\/templates['`/]/.test(server), 'server.js 仍暴露旧模板接口');
});

const fails = results.filter((r) => r[0] === 'FAIL');
for (const [st, name, msg] of results) console.log(`${st}  ${name}${msg ? `  — ${msg}` : ''}`);
console.log(`\n${results.length - fails.length}/${results.length} passed`);
process.exit(fails.length ? 1 : 0);
