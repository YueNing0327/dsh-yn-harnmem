// 实体/人物别名归一化：解决「同一人/同一事换个称呼就召回不到」的盲区。
// 支持从 aliases.json 加载（可选）或直接通过 config.aliases 传入 { "主名": ["别名1", "别名2"] }。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function normalizeAliasGroups(raw = {}) {
  const groups = []
  if (!raw || typeof raw !== 'object') return groups
  for (const [canon, alts] of Object.entries(raw)) {
    const members = [...new Set([canon, ...(Array.isArray(alts) ? alts : [])].map((x) => String(x || '').trim()).filter((x) => x.length >= 2))]
    if (members.length >= 2) groups.push(members)
  }
  return groups
}

export function loadAliasGroups(storePath, inlineAliases = null) {
  const merged = {}
  if (storePath) {
    const file = join(dirname(storePath), 'aliases.json')
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && typeof parsed === 'object') Object.assign(merged, parsed)
      } catch (_err) {
        console.error('[mnemonic:aliases]', _err?.message || _err)
      }
    }
  }
  if (inlineAliases && typeof inlineAliases === 'object') {
    Object.assign(merged, inlineAliases)
  }
  return normalizeAliasGroups(merged)
}

/** 若查询命中某实体组内的任一称呼，返回该组其余别名（空格分隔），供检索加权扩展。 */
export function expandAliases(query, groups = []) {
  if (!groups?.length) return ''
  const lower = String(query || '').toLowerCase()
  if (!lower) return ''
  const extra = new Set()
  for (const members of groups) {
    const matched = members.some((m) => lower.includes(m.toLowerCase()))
    if (!matched) continue
    for (const m of members) {
      if (!lower.includes(m.toLowerCase())) extra.add(m)
    }
  }
  return extra.size ? [...extra].join(' ') : ''
}

// ============================================================================
// 同 scope 动态称谓同位语提取与不对称扩展（零硬编码人名）
// 1. 仅限紧耦合亲属词 + 用户自述行；硬排除同事/朋友/师傅/老板/邻居/同学等一对多泛词。
// 2. 不对称特异性升格：泛亲属称谓 → 具体真名（严格单向，防止真名倒补泛词污染排序）；
//    同一具体人物多称呼（全名 ↔ 双字名/昵称/唯一姓氏头衔）安全双向等价。
// ============================================================================

const CN_SURNAMES = new Set(
  '王李张刘陈杨赵黄周吴徐孙胡朱高林何郭马罗梁宋郑谢韩唐冯于董萧肖程曹袁邓许傅沈曾彭吕苏卢蒋蔡贾丁魏薛叶阎余潘杜戴夏钟汪田任姜范方石姚谭廖邹熊金陆郝孔白崔康毛邱秦江史顾侯邵孟龙万段钱汤尹黎易常武乔贺赖龚文庞樊兰殷施陶洪翟安颜倪严牛温季俞章鲁葛伍韦申尤毕聂丛焦柳邢莫祁岳齐梅盛庄辛管祝涂谷时舒耿牟卜詹关苗凌费纪靳谈'.split(''),
)

const FORBIDDEN_IN_GIVEN_NAME = new Set(
  '的了是在有和就都而及与着或一个我你他她它们这那哪什怎吗呢吧啊呀哦嗯啦嘛哈呗咧噻' +
  '不没别莫休勿很太更最挺真坏快慢忙闲累困烦气哭喊骂催拖改换搬借还欠送接带拿放留藏锁偷考读写画算查排轮调退辞请帮陪替管盯哄劝拦躲绕打发通转' +
  '说问讲聊提约记忘想觉懂看听见闻吃喝买卖做干弄搞办去来回进出上下到过走跑坐站躺睡醒住穿戴洗刷擦收拆装开关闭停动用要能会可应该得敢肯怕爱喜嫌愁急慌疼酸痛痒麻木冷热凉湿干' +
  '今明昨前大后早半午周月年日号点分秒天时岁次遍趟回件只条张本份双杯碗盘袋盒箱瓶罐块元斤米楼层室厅院厂店馆铺局站路街巷弄市省边里外旁左右内家屋房门窗桌椅床车包衣鞋伞表灯水火电茶酒饭菜面粉肉鱼蛋奶糖盐油药病伤腰腿手脚头眼耳鼻嘴脸心胃血汗泪毛' +
  '爸妈爷奶公婆叔姨舅姑伯哥姐弟妹儿女娃崽友师徒总工编长员生客主咱您谁啥咋每各某全半多少几两二三四五六七八九十百千万零' +
  '把被让给向往从自对跟同比照按依顺连除趁等当因由为虽但可却又也还再先才刚正曾已总常老往直光只单净偏反倒算像似',
)

const PREDICATE_OR_BOUNDARY_START = new Set([
  ...FORBIDDEN_IN_GIVEN_NAME,
  '一', '今', '明', '昨', '刚', '常', '年', '岁', '在', '去', '来', '打', '发', '说', '问', '给', '跟', '和', '也', '还', '又', '都', '只', '不', '没', '很', '太', '真', '老', '总', '前', '后', '上', '下', '那', '这', '他', '她', '跑', '坐', '住', '开', '做', '当', '管', '考', '偷', '记', '怕', '爱', '喜', '腰', '腿', '胃', '退', '抽',
])

const NON_NAME_WORDS = new Set([
  '周一', '周二', '周三', '周四', '周五', '周六', '周日', '周天', '周末', '周内', '周年', '周围', '周全', '周到', '周旋', '周期', '周折', '周转', '周刊', '周报',
  '张口', '张嘴', '张罗', '张望', '张贴', '张扬', '张狂', '张榜', '张开',
  '谈到', '谈成', '谈拢', '谈好', '谈事', '谈话', '谈判', '谈天',
  '许多', '许可', '许久', '许愿', '许诺',
  '黄油', '黄瓜', '黄豆', '黄金', '黄梅', '黄色', '黄昏', '黄河', '黄山',
  '白天', '白糖', '白菜', '白水', '白跑', '白忙', '白说', '白纸', '白板', '白鞋', '白色', '白发', '白搭',
  '高兴', '高铁', '高速', '高中', '高温', '高压', '高低', '高脚', '高考', '高度',
  '钟表', '钟头', '钟楼', '钟点',
  '毛病', '毛巾', '毛衣', '毛线',
  '方向', '方便', '方法', '方式', '方案', '方面',
  '万一', '万分', '完全', '常年', '平时', '安稳', '安静', '安心', '安全', '安排',
  '知道', '知识', '知足', '知情', '知觉', '知名',
  '林子', '陈旧', '石头', '田里', '金子', '江北', '江南', '未免', '未必', '未来', '未知', '未婚', '成年',
])

const UNIQUE_KIN_DEFS = [
  { re: '(?<!叫)我(?:亲)?姐姐?', forms: ['我姐', '姐姐'], singular: false },
  { re: '(?<!叫)我(?:亲)?哥哥?', forms: ['我哥', '哥哥'], singular: false },
  { re: '(?<!叫)我(?:亲)?弟弟?', forms: ['我弟', '弟弟'], singular: false },
  { re: '(?<!叫)我(?:亲)?妹妹?', forms: ['我妹', '妹妹'], singular: false },
  { re: '(?<!叫)我(?:老)?爸|(?<!叫)我爸爸|(?<!叫)我父亲', forms: ['我爸', '爸爸'], singular: true },
  { re: '(?<!叫)我(?:老)?妈|(?<!叫)我妈妈|(?<!叫)我母亲', forms: ['我妈', '妈妈'], singular: true },
  { re: '(?<![他她你您谁的])(?:我)?(?:外婆|姥姥)', forms: ['外婆', '姥姥'], singular: true },
  { re: '(?<![他她你您谁的])(?:我)?(?:外公|姥爷)', forms: ['外公', '姥爷'], singular: true },
  { re: '(?<![他她你您谁的])(?:我)?爷爷', forms: ['爷爷'], singular: true },
  { re: '(?<![他她你您谁的])(?:我)?奶奶', forms: ['奶奶'], singular: true },
  { re: '(?<!叫)我(?:老公|丈夫|爱人)', forms: ['我老公', '老公'], singular: true },
  { re: '(?<!叫)我(?:老婆|妻子|媳妇)', forms: ['我老婆', '老婆'], singular: true },
  { re: '(?<!叫)我对象', forms: ['我对象', '对象'], singular: true },
  { re: '(?<!叫)我男(?:朋友|友)', forms: ['我男朋友', '男朋友'], singular: true },
  { re: '(?<!叫)我女(?:朋友|友)', forms: ['我女朋友', '女朋友'], singular: true },
  { re: '(?<!叫)我(?:女儿|闺女)', forms: ['我女儿', '女儿'], singular: false },
  { re: '(?<!叫)我儿子', forms: ['我儿子', '儿子'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?表姐', forms: ['表姐', '我表姐'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?表哥', forms: ['表哥', '我表哥'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?表妹', forms: ['表妹', '我表妹'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?表弟', forms: ['表弟', '我表弟'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?堂姐', forms: ['堂姐', '我堂姐'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?堂哥', forms: ['堂哥', '我堂哥'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?堂妹', forms: ['堂妹', '我堂妹'], singular: false },
  { re: '(?<![他她你您谁的])(?:我)?堂弟', forms: ['堂弟', '我堂弟'], singular: false },
]

const HYPO_OR_FICTION_BEFORE_RE = /(?:假如|假设|要是|如果|梦见|梦到|小说里|故事里)/
const CALL_BEFORE_BLOCK_RE = /(?:假如|假设|要是|如果|梦见|梦到|小说里|故事里|面前|当着)/
const CALL_MID_OTHER_SUBJECT_RE = /(?:柯基|猫|狗|宠物|孩子|女儿|儿子|老婆|老公|朋友|同事|室友|徒弟|弟弟|妹妹|姐姐|哥哥|让我|要我|别|平时|场合|时候)/

function isBoundaryChar(ch) {
  if (!ch) return true
  if (/[\d，,。！？；：、\s（）()—…~～*"]/.test(ch)) return true
  return PREDICATE_OR_BOUNDARY_START.has(ch)
}

const SURNAME_GIVEN_OVERLAP = new Set(['张', '周'])

function isValidSurnameChar(ch) {
  return CN_SURNAMES.has(ch) && ch !== '一' && (!FORBIDDEN_IN_GIVEN_NAME.has(ch) || SURNAME_GIVEN_OVERLAP.has(ch))
}

function isValidGivenChar(ch, posInGiven = 0) {
  if (!ch || !/[\u4e00-\u9fff]/.test(ch)) return false
  // 仅允许「一」作为三字名中间字（如赵一鸣），绝不允许作末字（拦周一/万一）
  if (ch === '一') return posInGiven === 0
  return !FORBIDDEN_IN_GIVEN_NAME.has(ch)
}

function parseAppositiveName(afterKin) {
  const s = String(afterKin || '')
  if (!s || s.length < 2) return null

  if (s[0] === '阿' && /^[\u4e00-\u9fff]$/.test(s[1]) && !'姨婆公叔爷奶爸妈哥姐弟妹'.includes(s[1]) && !FORBIDDEN_IN_GIVEN_NAME.has(s[1]) && s[1] !== '一') {
    if (isBoundaryChar(s[2])) return s.slice(0, 2)
  }
  if (CN_SURNAMES.has(s[0]) && /^(?:阿婆|阿公|阿姨)/.test(s.slice(1, 3))) {
    if (isBoundaryChar(s[3])) return s.slice(0, 3)
  }
  const c0 = s[0]
  if (isValidSurnameChar(c0)) {
    const c1 = s[1]
    const c2 = s[2]
    if (isValidGivenChar(c1, 0) && isValidGivenChar(c2, 1) && c2 !== '一') {
      if (!(c1 === '一' && '下起直点样趟圈会天年月楼室半块杯碗次遍生辈子'.includes(c2))) {
        const w3 = s.slice(0, 3)
        if (!NON_NAME_WORDS.has(w3) && !NON_NAME_WORDS.has(s.slice(0, 2)) && isBoundaryChar(s[3])) {
          return w3
        }
      }
    }
    if (c1 !== '一' && isValidGivenChar(c1, 1)) {
      const w2 = s.slice(0, 2)
      if (!NON_NAME_WORDS.has(w2) && isBoundaryChar(c2)) {
        return w2
      }
    }
  }
  return null
}

function parseExplicitCalledName(cand) {
  const s = String(cand || '')
  if (s.length < 2 || s.length > 3) return null
  if (s.length === 3 && CN_SURNAMES.has(s[0]) && /^(?:阿婆|阿公|阿姨)$/.test(s.slice(1))) return s
  if (s.length === 2) {
    if ((s[0] === '阿' || isValidSurnameChar(s[0])) && s[1] !== '一' && isValidGivenChar(s[1], 1) && !NON_NAME_WORDS.has(s)) {
      return s
    }
    return null
  }
  if (isValidSurnameChar(s[0]) && isValidGivenChar(s[1], 0) && s[2] !== '一' && isValidGivenChar(s[2], 1) && !NON_NAME_WORDS.has(s)) {
    return s
  }
  return null
}

function userLinesOf(recText) {
  const text = String(recText || '')
  const lines = text.split('\n')
  const uLines = lines.filter((l) => /^(?:用户|你)[:：]/.test(l)).map((l) => l.replace(/^(?:用户|你)[:：]\s*/, ''))
  return uLines.length ? uLines.join('\n') : text
}

/**
 * 从同 scope 历史记录中纯语法提取称谓→真名（单向）与专属个体等价组（双向），零硬编码人名。
 * @returns {{ kinBindings: {forms: string[], targets: string[]}[], personEquivGroups: string[][] }}
 */
export function extractScopeAliases(records, scope = '') {
  if (!Array.isArray(records) || !records.length) return { kinBindings: [], personEquivGroups: [] }
  const scopedRecs = records.filter((r) => r && (!scope || !r.scope || r.scope === scope))
  if (!scopedRecs.length) return { kinBindings: [], personEquivGroups: [] }
  const userCorpus = scopedRecs.map((r) => userLinesOf(r.text)).join('\n')
  if (!userCorpus) return { kinBindings: [], personEquivGroups: [] }

  const selfNames = new Set()
  const selfRe = /(?:我叫|我的名字(?:是|叫)|我大名叫)([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g
  let sm
  while ((sm = selfRe.exec(userCorpus)) !== null) selfNames.add(sm[1])

  const roleMap = new Map()
  const addKin = (def, name) => {
    if (!name || selfNames.has(name) || def.forms.includes(name)) return
    const key = def.forms[0]
    if (!roleMap.has(key)) roleMap.set(key, { forms: [...def.forms], singular: def.singular, names: new Set() })
    roleMap.get(key).names.add(name)
  }

  for (const def of UNIQUE_KIN_DEFS) {
    const appRe = new RegExp(`(?:${def.re})([\\u4e00-\\u9fff]{2,5})`, 'g')
    let m
    while ((m = appRe.exec(userCorpus)) !== null) {
      const before = userCorpus.slice(Math.max(0, m.index - 10), m.index)
      if (HYPO_OR_FICTION_BEFORE_RE.test(before)) continue
      const parsed = parseAppositiveName(m[1])
      if (parsed) addKin(def, parsed)
    }

    const callRe = new RegExp(`(?:${def.re})([^。！？；\\n]{0,18}?)(?:名字|大名|小名)?叫([\\u4e00-\\u9fff]{2,3})(?=[，,。！？；：、\\s的了呀啊呢吧]|$)`, 'g')
    while ((m = callRe.exec(userCorpus)) !== null) {
      const mid = m[1] || ''
      const before = userCorpus.slice(Math.max(0, m.index - 10), m.index)
      if (CALL_BEFORE_BLOCK_RE.test(before)) continue
      if (CALL_MID_OTHER_SUBJECT_RE.test(mid)) continue
      const parsed = parseExplicitCalledName(m[2])
      if (parsed) addKin(def, parsed)
    }
  }

  const personEquivGroups = []
  const kinBindings = []
  const seenEquivKey = new Set()
  const pushEquiv = (arr) => {
    const uniq = [...new Set(arr)]
    if (uniq.length < 2) return
    const k = uniq.slice().sort().join('|')
    if (seenEquivKey.has(k)) return
    seenEquivKey.add(k)
    personEquivGroups.push(uniq)
  }

  for (const [, entry] of roleMap.entries()) {
    const allPersonNames = new Set(entry.names)
    for (const name of [...entry.names]) {
      if (name.length === 3 && CN_SURNAMES.has(name[0]) && !/(?:阿婆|阿公|阿姨)$/.test(name)) {
        const g2 = name.slice(1)
        const standaloneRe = new RegExp(`(?<!${name[0]})${g2}`, 'g')
        if (standaloneRe.test(userCorpus) && !NON_NAME_WORDS.has(g2)) {
          allPersonNames.add(g2)
          pushEquiv([name, g2])
        }
        const aLast = '阿' + name[2]
        if (userCorpus.includes(aLast)) {
          allPersonNames.add(aLast)
          pushEquiv([name, aLast])
        }
      }
    }
    if (entry.singular && allPersonNames.size >= 2) {
      pushEquiv([...allPersonNames])
    }
    kinBindings.push({ forms: entry.forms, targets: [...allPersonNames] })
  }

  // 同 scope `[G1][G2](姐|哥)` ↔ 唯一同尾全名 `[姓][G1][G2]`（及同姓唯一头衔 `[姓](编|总)`）共现归并
  const honorificRe = /([\u4e00-\u9fff]{2})(姐|哥)(?![夫妹弟们])/g
  const givenWithHon = new Map()
  let hm
  while ((hm = honorificRe.exec(userCorpus)) !== null) {
    const g2 = hm[1]
    const fullHon = hm[0]
    if (!isValidGivenChar(g2[0], 0) || g2[1] === '一' || !isValidGivenChar(g2[1], 1)) continue
    if (NON_NAME_WORDS.has(g2)) continue
    if (!givenWithHon.has(g2)) givenWithHon.set(g2, new Set())
    givenWithHon.get(g2).add(fullHon)
  }

  for (const [g2, hons] of givenWithHon.entries()) {
    const fullRe = new RegExp(`([\\u4e00-\\u9fff])${g2}`, 'g')
    let fm
    const matchedFull = new Set()
    while ((fm = fullRe.exec(userCorpus)) !== null) {
      const s0 = fm[1]
      if (isValidSurnameChar(s0)) {
        matchedFull.add(s0 + g2)
      }
    }
    if (matchedFull.size === 1) {
      const fullName = [...matchedFull][0]
      if (!selfNames.has(fullName)) {
        const grp = new Set([fullName, ...hons])
        const s0RoleRe = new RegExp(`${fullName[0]}(?:编(?!辑|码|号|织|写|排|程)|总(?!是|算|共|之|计|结|体|归))`, 'g')
        let srm
        while ((srm = s0RoleRe.exec(userCorpus)) !== null) grp.add(srm[0])
        pushEquiv([...grp])
      }
    }
  }

  return { kinBindings, personEquivGroups }
}

/**
 * 不对称扩展：
 * - 专属个体等价组（personEquivGroups）双向互扩；
 * - 泛亲属称谓绑定（kinBindings）严格单向升格（称谓 → 真名），绝不反向把真名泛化为亲属词。
 */
export function expandScopeAliases(query, table = null) {
  if (!table || typeof table !== 'object') return ''
  const q = String(query || '').toLowerCase()
  if (!q) return ''
  const extra = new Set()
  const equivGroups = Array.isArray(table.personEquivGroups) ? table.personEquivGroups : []
  const kinBindings = Array.isArray(table.kinBindings) ? table.kinBindings : []
  for (const members of equivGroups) {
    if (!Array.isArray(members) || members.length < 2) continue
    if (members.some((m) => q.includes(m.toLowerCase()))) {
      for (const m of members) if (!q.includes(m.toLowerCase())) extra.add(m)
    }
  }
  for (const binding of kinBindings) {
    const forms = Array.isArray(binding?.forms) ? binding.forms : []
    const targets = Array.isArray(binding?.targets) ? binding.targets : []
    if (forms.some((f) => q.includes(f.toLowerCase()))) {
      for (const t of targets) if (!q.includes(t.toLowerCase())) extra.add(t)
    }
  }
  return extra.size ? [...extra].join(' ') : ''
}
