/**
 * 后台文本生成(复盘 / 每日反思 / 日记)的统一入口:重试 + 把失败原因带出来。
 *
 * Reason: 这三处原来各自「调一次,失败就 console.warn 后退回模板」。结果是网关偶发故障
 * 一次就永久留下模板,而且原因只进容器日志,重新部署后就再也查不到
 * (2026-11~12 月连续多条复盘是模板,事后已无从得知模型当时返回了什么)。
 * 对话不走这里:它要流式输出,且有自己的兜底文案。
 */
import { callPrModel, type PrModelCallOptions, type PrModelResult } from './model'

/** 会先思考再作答的模型要留足额度,否则正文可能被思考挤空(与评测脚本的默认值一致)。 */
const BACKGROUND_MAX_TOKENS = 3000
// Reason: 只覆盖几秒级的抖动。更久的故障交给定时补写,别让同步接口一直挂着等。
const DEFAULT_RETRY_DELAYS_MS = [2_000, 8_000]

type Provider = NonNullable<PrModelCallOptions['preferProvider']>

export interface BackgroundTextRequest {
  system: string
  user: string
  eventContext: PrModelCallOptions['eventContext']
  /** 依次尝试的通道;省略则由网关按已配置的密钥自选。 */
  providers?: Provider[]
  /** 正文不可用时抛错(太短、不是合法 JSON…),按一次失败计入重试。 */
  validate?: (content: string) => void
  retryDelaysMs?: number[]
}

/** 重试也不会好的错误:没配密钥、鉴权失败、请求本身不合法。 */
function isPermanent(message: string): boolean {
  return /not configured|未配置|\b40[0134]\b|unauthorized|invalid.?api.?key/i.test(message)
}

/**
 * 生成一段可直接落库的正文;所有尝试都失败时抛错,错误信息含每次失败的原因。
 */
export async function generateBackgroundText(request: BackgroundTextRequest): Promise<PrModelResult> {
  const delays = request.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  let providers: Array<Provider | undefined> = request.providers?.length ? [...request.providers] : [undefined]
  const failures: string[] = []

  for (let round = 0; round <= delays.length && providers.length; round++) {
    if (round > 0) await new Promise(resolve => setTimeout(resolve, delays[round - 1]))
    for (const preferProvider of [...providers]) {
      try {
        const result = await callPrModel(request.system, request.user, {
          maxTokens: BACKGROUND_MAX_TOKENS,
          preferProvider,
          failOnEmpty: true,
          eventContext: request.eventContext,
        })
        const content = result.content.trim()
        request.validate?.(content)
        return { ...result, content }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failures.push(`${preferProvider ?? '默认通道'}#${round + 1} ${message.slice(0, 240)}`)
        if (isPermanent(message)) providers = providers.filter(item => item !== preferProvider)
      }
    }
  }
  throw new Error(`模型生成失败：${failures.join('；')}`)
}
