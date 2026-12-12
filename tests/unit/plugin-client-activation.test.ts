/**
 * 客户端插件的**真实激活**回归测试。
 *
 * 为什么需要这一层：`plugin/client.js` 是手写的浏览器 bundle，单元测试里用的是
 * 假 ctx，看不出 Cordis 的注入约束。0.2.1 曾经在诊断代码里直接读了 `ctx.layout`，
 * 而 `layout` 不在插件的 `inject` 列表里 —— Cordis 对未注入服务的属性访问是**硬报错**，
 * 于是 `apply` 抛错、fiber 变 FAILED，DSH 启动画面直接报
 * "Failed to load plugins / dsh-plugin-team-platform: failed"，整个 GUI 起不来。
 *
 * 这个测试用**真实的 Cordis** 跑一遍激活，把这类错误挡在提交前。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const CLIENT_FILE = path.resolve(import.meta.dirname, '..', '..', 'plugin', 'client.js');

/** 可能的 cordis 安装位置（DSH 是全局安装的）。 */
function findCordis(): string | null {
  const candidates: string[] = [];
  const appData = process.env.APPDATA;
  if (appData !== undefined) {
    candidates.push(
      path.join(
        appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js',
      ),
    );
  }
  candidates.push(
    path.join(import.meta.dirname, '..', '..', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js'),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const CORDIS_PATH = findCordis();

/** 极简 React 替身。 */
const ReactStub = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useState: (value: unknown) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn: unknown) => fn,
  useRef: () => ({ current: null }),
};

/** 在 VM 里执行 client.js，返回它的模块导出。 */
function loadBundle() {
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
      createElement: () => ({ id: '', textContent: '', appendChild() {} }),
      head: { appendChild() {} },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    URL, JSON, Math, Date, Promise, Object, Array, String, Number, Boolean, Error, Symbol, Map, Set,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: CLIENT_FILE });
  if (row === null) throw new Error('client.js 没有调用 window.__ModuleLoader__.load');
  return row.factory((name: string) => {
    if (name === 'react') return ReactStub;
    throw new Error(`未预期的模块请求：${name}`);
  });
}

/** 与 ui-renderer 行为一致的假 slots 服务：inject 就是 ctx.effect(callback)。 */
function makeSlots(ctx: any) {
  const registrations: Array<{ options: any; component: unknown }> = [];
  return {
    registrations,
    inject(_key: string, callback: () => unknown) {
      return ctx.effect(callback, 'slots.inject');
    },
    register(options: any, component: unknown) {
      registrations.push({ options, component });
      return () => {};
    },
    entries(name: string) {
      return registrations.filter((item) => item.options.name === name).map((item) => ({ options: item.options }));
    },
    entriesOfSlot(name: string) {
      return this.entries(name);
    },
  };
}

const FIBER_ACTIVE = 2;
const FIBER_FAILED = 3;

/** 用真实 Cordis 激活一个插件，返回 { fiber, threw, ctx }。 */
async function activate(Context: any, plugin: unknown) {
  const ctx = new Context();
  const slots = makeSlots(ctx);
  if (typeof ctx.provide === 'function') ctx.provide('slots', slots);
  else ctx.reflect.provide('slots', slots);

  let threw: unknown = null;
  let fiber: any = null;
  try {
    fiber = ctx.plugin(plugin);
    await fiber;
  } catch (error) {
    threw = error;
  }
  return { ctx, fiber, threw, slots };
}

test('真实 Cordis 下：client 插件必须激活为 ACTIVE，且两个槽位都注册成功', async (t) => {
  if (CORDIS_PATH === null) {
    t.skip('本机没有安装 @deepseek-ai/cordis，跳过真实激活测试');
    return;
  }
  const { Context } = await import(pathToFileURL(CORDIS_PATH).href);
  const mod = loadBundle();

  const { fiber, threw, slots } = await activate(Context, {
    name: 'dsh-plugin-team-platform',
    inject: mod.inject,
    apply: mod.apply,
  });

  assert.equal(threw, null, `插件激活不应抛错，实际：${String(threw)}`);
  assert.equal(
    fiber?.state,
    FIBER_ACTIVE,
    `fiber 必须是 ACTIVE(2)，实际 ${String(fiber?.state)}；FAILED(3) 会让 DSH 启动界面报 "Failed to load plugins"`,
  );

  const names = slots.registrations.map((item) => item.options.name).sort();
  assert.deepEqual(names, ['main', 'sidebar.panellist']);
  const main = slots.registrations.find((item) => item.options.name === 'main');
  const panel = slots.registrations.find((item) => item.options.name === 'sidebar.panellist');
  assert.equal(main?.options.key, panel?.options.id, 'main 的 key 必须等于 panellist 的 id');
});

test('反例：未 inject 就访问 ctx.layout 会把 fiber 弄成 FAILED（这就是 0.2.1 事故）', async (t) => {
  if (CORDIS_PATH === null) {
    t.skip('本机没有安装 @deepseek-ai/cordis，跳过');
    return;
  }
  const { Context } = await import(pathToFileURL(CORDIS_PATH).href);

  const { fiber, threw } = await activate(Context, {
    name: 'bad-plugin',
    inject: ['slots'],
    apply(ctx: any) {
      void ctx.slots;
      // 这一行就是事故原因：layout 不在 inject 里，Cordis 直接抛错
      void { hasLayout: ctx.layout !== undefined };
    },
  });

  assert.notEqual(threw, null, '未注入就访问服务必须抛错');
  assert.match(String(threw), /layout/);
  assert.equal(fiber?.state, FIBER_FAILED, '抛错后 fiber 应为 FAILED(3)');
});

test('client.js 的 apply 源码里不直接读未注入的 ctx.layout（静态检查兜底）', () => {
  const code = fs.readFileSync(CLIENT_FILE, 'utf8');
  // 允许 `ctx.get('layout')`，禁止 `ctx.layout`
  const offenders = code
    .split('\n')
    .map((line, index) => ({ line: line.trim(), index: index + 1 }))
    .filter((item) => /\bctx\.layout\b/.test(item.line) && !item.line.startsWith('*') && !item.line.startsWith('//'));
  assert.deepEqual(offenders, [], `这些行直接读了未注入的服务：\n${offenders.map((item) => `${item.index}: ${item.line}`).join('\n')}`);
});
