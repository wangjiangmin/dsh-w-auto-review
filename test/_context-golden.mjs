// test/_context-golden.mjs —— golden example 的真实形状夹具（方案 §11.3）。
import {
  makeSession, makeAgent, makeExec, makeCtx,
  injectedUserMsg, assistantTextMsg, toolResultMsg,
} from './_fake.mjs'
import { buildPayload } from '../dist/review/index.js'

const codeLines = Array.from({ length: 25 }, (_, i) => `const v${i} = ${i};`).join('\n')
const anchorText = '检查构建输出：\n```js\n' + codeLines + '\n```\n我来确认构建结果：' + '注意兼容旧配置。'.repeat(85)

export function goldenMessages() {
  return [
    assistantTextMsg('旧回答 1'),
    assistantTextMsg('旧回答 2'),
    assistantTextMsg('旧回答 3'),
    injectedUserMsg('runtime snapshot', 'runtime-context'),
    toolResultMsg('old-call', { text: '历史工具输出' }),
    assistantTextMsg(anchorText, [
      { id: 'c1', name: 'ops_bash', arguments: { command: 'npm test' } },
      { id: 'c2', name: 'ops_bash', arguments: { command: 'node build.mjs' } },
      { id: 'c3', name: 'ops_bash', arguments: { command: 'git diff --stat' } },
    ]),
    toolResultMsg('c1', { isError: true, text: '测试失败输出不应进入上下文' }),
    toolResultMsg('c2', { text: '构建成功' }),
  ]
}

export async function goldenPayload() {
  const session = makeSession({ id: 'sess-golden', messages: goldenMessages() })
  const exec = makeExec({
    agent: makeAgent(session),
    name: 'ops_bash',
    callId: 'c3',
    arguments: { command: 'git diff --stat', description: '检查构建输出' },
  })
  const config = {
    enabled: true,
    reviewWorkspaceWrites: true,
    contextBudget: { messages: 4, dialogChars: 700, toolChars: 400, toolCalls: 10, maxChars: 1400 },
    contextMessageMaxChars: 1200,
    contextCodeBlockMaxLines: 20,
    contextIntent: true,
    contextIntentMaxChars: 600,
  }
  return buildPayload(exec, makeCtx({ session }), config)
}
