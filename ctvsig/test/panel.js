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

check('应用模板三臂与剧集池的界面元素齐全', () => {
  for (const id of ['app-list', 'app-arms', 'app-pool', 'app-pool-add', 'app-save', 'app-preview', 'app-preview-out']) {
    assert.ok(htmlIds.has(id), `缺 ${id}`);
  }
  for (const cls of ['app-probe']) {
    assert.ok(html.includes(cls), `三臂试发按钮缺 ${cls}`);
  }
  for (const id of ['run-mix', 'run-mix-arms', 'run-mix-pool', 'run-mix-hint', 'mix-even', 'mix-all']) {
    assert.ok(htmlIds.has(id), `任务页缺 ${id}`);
  }
  assert.ok(js.includes('/mix'), 'app.js 未使用 /mix 精确配额接口');
  assert.ok(js.includes('armWeights') && js.includes('promotionMix'), 'app.js 未提交混合参数');
});

const fails = results.filter((r) => r[0] === 'FAIL');
for (const [st, name, msg] of results) console.log(`${st}  ${name}${msg ? `  — ${msg}` : ''}`);
console.log(`\n${results.length - fails.length}/${results.length} passed`);
process.exit(fails.length ? 1 : 0);
