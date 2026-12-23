/**
 * 判断一段话有没有「凭空断言恢复状态」。没有睡眠 / HRV / 静息心率数据时用它把关。
 *
 * Reason: 原来只要出现「睡眠」两个字就算编造,于是「我这边没有昨晚的睡眠记录」这种如实回答
 * 也被打回重写,重写还是不过。真正要拦的是具体数字和评价,「没有」「不知道」、提问、建议都不是。
 */

/** 具体数字:睡了 7 小时、HRV 62、静息心率 52。 */
const NUMERIC_CLAIM =
  /(?:睡(?:了|眠|够|足|着)?|深睡|REM)[^\d]{0,8}(\d+(?:\.\d+)?)\s*个?\s*(?:小时|分|h\b)|(?:HRV|静息心率)[^\d]{0,8}(\d+(?:\.\d+)?)/i
/** 评价:睡眠不错、恢复状态偏低、HRV 掉了。 */
const JUDGEMENT_CLAIM =
  /(?:睡眠|睡得|恢复状态|恢复得|HRV|静息心率)[^，。！？；\n]{0,8}(?:不错|很好|挺好|良好|正常|稳定|偏低|偏高|很差|较差|一般|充足|不足|不够|足够|下降|上升|掉了)/i
/** 说的是「没有 / 不知道」、在提问、讲条件或给建议(「睡够 8 小时再说」),不是断言。 */
const NOT_A_CLAIM =
  /没有|没读|没收|没拿|没数据|还没|暂无|缺|空着|空的|查不到|看不到|读不到|不知道|说不准|不确定|不好说|判断不了|如果|要是|的话|万一|是否|有没有|会不会|怎么样|如何|吗|呢|建议|争取|尽量|最好|保证|目标|今晚|明晚|(?<!昨晚[^，]{0,4})睡[够足](?!了)/

export function hasUnsupportedRecoveryClaim(content: string, userMessage = ''): boolean {
  return content.split(/[，,。！!；;\n]/).some(clause => {
    if (NOT_A_CLAIM.test(clause) || /[？?]/.test(clause)) return false
    const numeric = NUMERIC_CLAIM.exec(clause)
    // 他自己说的「昨晚睡了 5 小时」,复述不算编造
    if (numeric) return !userMessage.includes(numeric[1] ?? numeric[2])
    return JUDGEMENT_CLAIM.test(clause)
  })
}
