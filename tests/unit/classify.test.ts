import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  candidatesFromMessage,
  classifyText,
  extractCandidates,
  splitSentences,
} from '../../packages/core/classify.ts';

function kindOf(text: string): string | null {
  return classifyText(text)?.kind ?? null;
}

test('阻塞类 3 正 3 反', () => {
  assert.equal(kindOf('数据接口一直报错未解决，卡住了'), 'blocker');
  assert.equal(kindOf('这一步无法继续，blocked'), 'blocker');
  assert.equal(kindOf('仿真跑不起来'), 'blocker');
  assert.equal(kindOf('卷子写完了'), null);
  assert.equal(kindOf('并没有卡住，一切正常'), null);
  assert.equal(kindOf('把结论写清楚'), null);
});

test('待办未验证类 3 正 3 反', () => {
  assert.equal(kindOf('第二问的灵敏度待验证'), 'pending');
  assert.equal(kindOf('参数暂定 0.3'), 'pending');
  assert.equal(kindOf('TODO 补画收敛曲线'), 'pending');
  assert.equal(kindOf('验证工作已经完成'), null);
  assert.equal(kindOf('结果都写进论文了'), null);
  assert.equal(kindOf('今天先到这'), null);
});

test('决定类 3 正 3 反', () => {
  assert.equal(kindOf('决定采用层次分析法'), 'decision');
  assert.equal(kindOf('否决了灰色预测方案'), 'decision');
  assert.equal(kindOf('最终采用方案二'), 'decision');
  assert.equal(kindOf('决定因素是时间'), null);
  assert.equal(kindOf('这是一个待定的问题'), 'pending');
  assert.equal(kindOf('再想想'), null);
});

test('结果类 3 正 3 反', () => {
  assert.equal(kindOf('模型 RMSE 为 0.031'), 'result');
  assert.equal(kindOf('准确率达到 96%'), 'result');
  assert.equal(kindOf('误差是 -0.02'), 'result');
  assert.equal(kindOf('结果还需要复核'), null);
  assert.equal(kindOf('我们算一下'), null);
  assert.equal(kindOf('没有结果'), null);
});

test('参数类 3 正 3 反', () => {
  assert.equal(kindOf('学习率设为 0.001'), 'param');
  assert.equal(kindOf('阈值取 0.5'), 'param');
  assert.equal(kindOf('batch size = 64'), 'param');
  assert.equal(kindOf('参数还没定'), null);
  assert.equal(kindOf('迭代次数很多'), null);
  assert.equal(kindOf('学习率的影响很大'), null);
});

test('符号与假设类 3 正 3 反', () => {
  assert.equal(kindOf('记作 x_i'), 'symbol');
  assert.equal(kindOf('令 t 表示时间'), 'symbol');
  assert.equal(kindOf('假设人口按线性增长'), 'assumption');
  assert.equal(kindOf('假设检验的 p 值'), null);
  assert.equal(kindOf('假设性讨论先跳过'), null);
  assert.equal(kindOf('这个符号不好看'), null);
});

test('带否定的结论不抽取', () => {
  assert.equal(kindOf('不存在阻塞'), null);
  assert.equal(kindOf('结果还没出来'), null);
});

test('句子切分：中文标点与换行', () => {
  assert.deepEqual(splitSentences('第一句。第二句！第三句？\n第四句'), ['第一句', '第二句', '第三句', '第四句']);
});

test('无引用不产出台账候选', () => {
  assert.deepEqual(extractCandidates('学习率设为 0.01', []), []);
});

test('有引用时按句抽候选并去重', () => {
  const candidates = extractCandidates('学习率设为 0.01。学习率设为 0.01。阈值取 0.5', ['file:code/a.py'], { limit: 5 });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].kind, 'param');
  assert.deepEqual(candidates[0].refs, ['file:code/a.py']);
});

test('结构化消息类型可补一条显式条目', () => {
  const candidates = candidatesFromMessage({ kind: 'decision', text: '我们就用这个方案了', refs: ['snap:' + 'a'.repeat(64)] });
  assert.equal(candidates[0].kind, 'decision');
  assert.equal(candidates[0].rule, '消息类型');
});
