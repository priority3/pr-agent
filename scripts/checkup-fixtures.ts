/**
 * 现造的体检报告 PDF:人名、编号、机构、数值全是编的。
 * Reason: 仓库是公开的,真报告不能放进来当样例。
 */

export type Text = [x: number, y: number, size: number, text: string]

const hex = (text: string) => [...text].map(char => char.codePointAt(0)!.toString(16).padStart(4, '0')).join('')

/** 最小的 PDF:字体不嵌入,只带「编码 → 文字」对照表,够取文字用。 */
export function makePdf(pages: Text[][]): Uint8Array {
  const unicode = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /U def /CMapType 2 def\n'
    + '1 begincodespacerange <0000> <FFFF> endcodespacerange\n1 beginbfrange <0000> <FFFF> <0000> endbfrange\nendcmap end end'
  const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${6 + index * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /Fake /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fake /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /W [32 126 500] /FontDescriptor << /Type /FontDescriptor /FontName /Fake /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>',
    stream(unicode),
    ...pages.flatMap((texts, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${7 + index * 2} 0 R >>`,
      stream(texts.map(([x, y, size, text]) => `BT /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm <${hex(text)}> Tj ET`).join('\n')),
    ]),
  ]
  let body = '%PDF-1.7\n'
  const offsets = objects.map((object, index) => {
    const offset = body.length
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new TextEncoder().encode(body)
}

/** 每行一组格子,按固定行距往下排。 */
export function rows(top: number, step: number, columns: number[], lines: string[][], size = 10): Text[] {
  return lines.flatMap((cells, row) => cells.flatMap((text, column): Text[] => (text ? [[columns[column], top - row * step, size, text]] : [])))
}

/** 编的身份信息,测试要确认它们哪儿都没留下。 */
export const IDENTITY = { name: '赵测试', id: '90000011112222', phone: '13900001111', doctor: '钱医师', clinic: '示例体检中心' }

const furniture = (page: number): Text[] => [
  [60, 800, 8, `${IDENTITY.name} 先生 体检号 ${IDENTITY.id}`],
  [60, 40, 8, `${IDENTITY.clinic} 第 ${page} 页`],
]
const LAB = [64, 197, 253, 330, 391, 483]
const LAB_HEAD = ['检查项目', '缩写', '测量结果', '提示', '参考区间', '单位']

/** 版式一:左对齐;常用字用「部首」字符;有折行的项目名、跨页的表、折成好几行的彩超描述。 */
export function reportA({ date = '2026.06.01', cholesterol = '7.80' } = {}): Uint8Array {
  return makePdf([
    [
      ...furniture(1),
      [60, 700, 12, `姓名 ${IDENTITY.name}`], [60, 680, 10, `联系电话 ${IDENTITY.phone}`],
      [60, 660, 10, '检查日期'], [160, 660, 10, date], [60, 640, 10, '报告日期'], [160, 640, 10, '2026.06.09'],
    ],
    [
      ...furniture(2),
      [60, 740, 12, '阳性结果和异常情况'],
      [70, 716, 10, '【1】总胆固醇增⾼'], [70, 692, 10, '【2】⾎红蛋⽩减低；轻度脂肪肝'], [70, 668, 10, '【3】右侧甲状腺结节'],
      [60, 600, 12, '2.专家建议与指导'], [70, 580, 10, '建议低脂饮食，定期复查。'],
    ],
    [
      ...furniture(3),
      [60, 750, 12, '⾎常规'], [322, 751, 8, `操作者： ${IDENTITY.doctor}`],
      ...rows(726, 0, LAB, [LAB_HEAD], 8),
      ...rows(700, 26, LAB, [
        ['⽩细胞计数', 'WBC', '6.10', '', '3.5—9.50', '×10^9/L'],
        ['⾎红蛋⽩', 'Hb', '121', '', '130—175', 'g/L'],
      ]),
      // 名字比数值高半行
      [68, 654.5, 10, '⾎⼩板计数'], ...rows(648, 0, LAB, [['', 'PLT', '210', '', '125—350', '×10^9/L']]),
      [60, 600, 12, '⼩结'], [129, 600, 10, '1.⾎红蛋⽩减低'], [129, 585, 10, '2.其余未⻅异常'],
      [60, 560, 8, '注：本结果只对此条码来样负责'],
      [60, 530, 12, '呼⽓实验室'], [322, 531, 8, `审核者： ${IDENTITY.doctor}`],
      ...rows(506, 0, LAB, [LAB_HEAD], 8),
      [68, 482, 10, '幽⻔螺杆菌检测（C14呼⽓'], ...rows(475, 0, LAB, [['', 'C14', '0.0', '', '0—49', '']]), [68, 467, 10, '试验）'],
      [60, 430, 12, '实验室检查'], [322, 431, 8, `操作者： ${IDENTITY.doctor}`],
      ...rows(406, 0, LAB, [LAB_HEAD], 8),
      ...rows(380, 26, LAB, [['总胆固醇', 'TC', cholesterol, '', '0.00—5.20', 'mmol/L'], ['尿蛋⽩', 'PRO', '弱阳性', '', '阴性', '']]),
    ],
    [
      ...furniture(4),
      ...rows(750, 26, LAB, [['肌酐', 'Cr', '80', '', '57—97', 'μmol/L'], ['空腹⾎葡萄糖', 'FBG', '4.90', '', '3.90—6.10', 'mmol/L']]),
      [60, 690, 12, '⼩结'], [129, 690, 10, '总胆固醇增⾼'],
      [60, 640, 12, '腹部彩超'], [322, 641, 8, `检查者： ${IDENTITY.doctor}`],
      ...rows(616, 0, [64, 192, 498], [['检查项⽬', '检查所⻅', '单位']], 8),
      [68, 590, 10, '肝'], [196, 590, 10, '肝脏形态正常，回声稍增强，'], [196, 575, 10, '后⽅轻度衰减'],
      [196, 549, 10, '双肾形态正常，'], [68, 534, 10, '双肾'], [196, 534, 10, '实质回声正常，'], [196, 519, 10, '未⻅结⽯'],
      [67, 490, 10, '初步意⻅'], [129, 490, 10, '轻度脂肪肝'],
    ],
  ])
}

/** 版式二:居中的列、别的表头叫法、箭头跟在数字后面、没有「阳性结果」清单。 */
export function reportB(): Uint8Array {
  const columns = [60, 210, 320, 440]
  return makePdf([
    [
      [60, 790, 10, `受检者 ${IDENTITY.name}`], [60, 770, 10, '体检日期：2025年6月3日'],
      [60, 740, 12, '血脂四项'],
      ...rows(720, 0, columns, [['项目名称', '检查结果', '单位', '参考值']]),
      [50, 700, 10, '总胆固醇(TC)'], [214, 700, 10, '6.20 ↑'], [317, 700, 10, 'mmol/L'], [441, 700, 10, '<5.20'],
      [50, 684, 10, '甘油三酯(TG)'], [220, 684, 10, '1.10'], [317, 684, 10, 'mmol/L'], [436, 684, 10, '0.45~1.70'],
      [50, 668, 10, '高密度脂蛋白'], [220, 668, 10, '0.90 ↓'], [317, 668, 10, 'mmol/L'], [441, 668, 10, '≥1.04'],
      [50, 652, 10, '同型半胱氨酸'], [220, 652, 10, '18.1 ↑'], [317, 652, 10, 'μmol/L'],
      [60, 620, 12, '小结：'], [130, 620, 10, '血脂异常；同型半胱氨酸偏高'],
    ],
  ])
}

const PAIR = [40, 62, 130, 166, 206, 262, 310, 332, 400, 436, 476, 532]
const PAIR_HEAD = ['序号', '项目', '结果', '上次结果', '参考值', '单位']

/** 版式三:化验单左右两栏并排,带「序号」「上次结果」;右边比左边少一行。第二页的表头认不出来。 */
export function reportPair({ second = true } = {}): Uint8Array {
  return makePdf([
    [
      [40, 790, 10, `受检者 ${IDENTITY.name}`], [40, 770, 10, '检查日期：2026-03-08'],
      [40, 740, 12, '血液检查'],
      ...rows(720, 16, PAIR, [
        [...PAIR_HEAD, ...PAIR_HEAD],
        ['1', '白细胞', '6.1', '5.9', '3.5-9.5', '10^9/L', '4', '尿素', '9.8', '6.0', '3.1-8.0', 'mmol/L'],
        ['2', '血红蛋白', '121', '140', '130-175', 'g/L', '5', '肌酐', '80', '78', '57-97', 'μmol/L'],
        ['3', '血小板', '210', '205', '125-350', '10^9/L'],
      ], 8),
    ],
    ...(second ? [rows(740, 16, [60, 200, 300, 420], [
      ['分析物', '实测', '区间', '计量'], ['甘油三酯', '3.40', '0.45-1.70', 'mmol/L'], ['载脂蛋白', '1.10', '1.00-1.60', 'g/L'],
    ])] : []),
  ])
}
