/**
 * pi 1.6 的 faux provider 评测夹具（不联网、不污染正式库）。
 *
 * 0.75.x 的 `registerFauxProvider()` 把假响应注册进 compat 的全局 api-registry；
 * 1.x 的 loop 改成 `modelRuntime.streamSimple()`，那个 registry 不再被读，
 * 所以旧写法会「认证过了但假响应没被消费」。1.x 的正确接法：
 * `fauxProvider()` 拿出完整 Provider，再用 `ModelRuntime.registerProvider()`
 * 把它的 `streamSimple` 注入 runtime（config 里必须带 api / baseUrl / models 定义）。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
  type Model,
} from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'

export { fauxAssistantMessage, fauxToolCall }

export interface FauxHarness {
  runtime: ModelRuntime
  model: Model<string>
}

export async function createFauxRuntime(responses: FauxResponseStep[]): Promise<FauxHarness> {
  const faux = fauxProvider()
  faux.setResponses(responses)
  const raw = faux.getModel()

  const dir = mkdtempSync(join(tmpdir(), 'pr-faux-'))
  const runtime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  runtime.registerProvider('faux', {
    apiKey: 'faux-eval-key',
    api: raw.api,
    baseUrl: 'http://127.0.0.1:0',
    streamSimple: faux.provider.streamSimple,
    models: [{
      id: raw.id,
      name: 'Faux Model',
      api: raw.api,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 128000,
      maxTokens: 16384,
    }],
  } as never)

  return { runtime, model: raw }
}
