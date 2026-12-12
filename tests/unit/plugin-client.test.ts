/**
 * 浏览器端插件（`plugin/client.js`）的契约测试。
 *
 * 这个文件是**手写的** DSH client bundle，没有构建、没有类型检查——所以必须
 * 用测试把"它到底注册了什么"钉住，否则打错一个槽位名只会表现为"面板不出现"，
 * 而且没人知道为什么。
 *
 * 做法：在 `node:vm` 里造一个最小的浏览器环境，跑这个经典脚本，拿到
 * `window.__ModuleLoader__.load({id, factory})` 的注册行，再用假 React 调 factory。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT_FILE = path.resolve(import.meta.dirname, '..', '..', 'plugin', 'client.js');
const PACKAGE_FILE = path.resolve(import.meta.dirname, '..', '..', 'plugin', 'package.json');

/** 极简 React 替身：只够 factory 顶层跑通，不真渲染。 */
const ReactStub = {
  createElement(type: unknown, props: unknown, ...children: unknown[]) {
    return { type, props, children };
  },
  Fragment: Symbol('Fragment'),
  useState: (initial: unknown) => [initial, () => {}],
  useEffect: () => {},
  useCallback: (fn: unknown) => fn,
  useRef: () => ({ current: null }),
};

/** 在隔离的 VM 上下文里执行 client.js，返回它注册的 loader 行。 */
function loadClientBundle(): { row: { id: string; factory: (require: (name: string) => unknown) => any } } {
  const code = fs.readFileSync(CLIENT_FILE, 'utf8');
  let row: any = null;
  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(value: unknown) {
          row = value;
        },
      },
      addEventListener() {},
    },
    document: {
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '', setAttribute() {}, appendChild() {} }),
      head: { appendChild() {} },
    },
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    fetch: async () => {
      throw new Error('测试里不应该真的发请求');
    },
    URL,
    JSON,
    Math,
    Date,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    Symbol,
    Map,
    Set,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: CLIENT_FILE });

  if (row === null) throw new Error('client.js 没有调用 window.__ModuleLoader__.load');
  return { row };
}

/**
 * 收集插槽注册的假 ctx。
 *
 * `slots.inject` 的回调在真实渲染层里是交给 `ctx.effect` 跑的——而 effect 支持
 * **生成器**（yield 出若干 disposer）。我们的插件用生成器才能捕获注册失败并上报，
 * 所以这里的假实现必须同样把生成器驱动完，否则测的就不是真实路径。
 */
function makeClientCtx() {
  const registrations: Array<{ options: any; component: unknown }> = [];
  const errors: Array<{ slot: string; message: string }> = [];
  const ctx = {
    slots: {
      inject(name: string, callback: () => unknown) {
        const result = callback() as any;
        if (result === null || typeof result !== 'object' || typeof result.next !== 'function') {
          return result;
        }
        // 驱动生成器：把上一个 yield 的结果喂回去，直到 done
        let step = result.next();
        while (step.done !== true) step = result.next(step.value);
        return step.value;
      },
      register(options: any, component: unknown) {
        registrations.push({ options, component });
        return () => {};
      },
      entries(name: string) {
        return registrations
          .filter((item) => item.options.name === name)
          .map((item) => ({ options: item.options }));
      },
      entriesOfSlot(name: string) {
        return this.entries(name);
      },
    },
    layout: { selectPanel() {} },
    /** 让测试能断言失败被上报而不是静默吞掉。 */
    __errors: errors,
  };
  return { ctx, registrations, errors };
}

test('client bundle 的模块 id 必须等于包名（否则浏览器解析不到）', () => {
  const manifest = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));
  const { row } = loadClientBundle();
  assert.equal(row.id, manifest.name);
  assert.equal(typeof row.factory, 'function');
});

test('factory 导出的 apply / inject 符合 DSH 客户端插件契约', () => {
  const { row } = loadClientBundle();
  const mod = row.factory((name: string) => {
    if (name === 'react') return ReactStub;
    throw new Error(`未预期的模块请求：${name}`);
  });
  assert.equal(typeof mod.apply, 'function');
  assert.ok(Array.isArray(mod.inject));
  assert.ok(mod.inject.includes('slots'), `inject 应包含 slots，实际 ${JSON.stringify(mod.inject)}`);
});

test('apply 注册左侧图标入口 + 整页面板，且 id/key 一致', () => {
  const { row } = loadClientBundle();
  const mod = row.factory((name: string) => {
    if (name === 'react') return ReactStub;
    throw new Error(`未预期的模块请求：${name}`);
  });
  const { ctx, registrations } = makeClientCtx();
  mod.apply(ctx);

  assert.equal(registrations.length, 2);

  const panelEntry = registrations.find((item) => item.options.name === 'sidebar.panellist');
  assert.ok(panelEntry, '必须注册 sidebar.panellist');
  assert.equal(typeof panelEntry.options.id, 'string');
  assert.ok(panelEntry.options.id.length > 0);
  assert.equal(typeof panelEntry.options.label, 'string');
  assert.equal(typeof panelEntry.component, 'function');

  const mainEntry = registrations.find((item) => item.options.name === 'main');
  assert.ok(mainEntry, '必须注册 main 面板');
  // sidebar 的 id 与 main 的 key 必须对上，否则点图标会抛"missing main entry"
  assert.equal(mainEntry.options.key, panelEntry.options.id);
  assert.equal(typeof mainEntry.component, 'function');
});

test('package.json 声明了 web 客户端入口', () => {
  const manifest = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(typeof manifest.exports['./client'].default, 'string');
  assert.equal(
    path.resolve(path.dirname(PACKAGE_FILE), manifest.exports['./client'].default),
    CLIENT_FILE,
  );
  assert.ok(fs.existsSync(CLIENT_FILE));
});
