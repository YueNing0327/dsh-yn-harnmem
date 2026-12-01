import { explicitAlias } from './dream.js';

// Receipts carry signals, not trusted memory types. Unknown and mixed intent stay pending.
const manual = /权限|授权|许可|放行|提权|免审|审批|批准|密钥|密码|凭证|配置|设置|桌面|安装|卸载|重启|修改文件|删除|执行命令|部署|项目|工程|决定|决策|定了|约定|上线|插件|管理员|沙箱|脚本|环境变量|策略|防火墙|注册表|凭据|终端|目录|自动化|profile|config|permission|desktop|sudo|admin|sandbox|approval|token|secret|install|project|decision|deploy|https?:|[\\/=$\x00-\x08]/iu;

// This module no longer writes memory. The old runReview() pass turned a closed-form classifier into a
// writer that bypassed the A' chain: pending receipts were graded, re-validated and then written straight
// into the store with no staged draft, no independent review and no approval receipt. It had no callers
// left anywhere in the package, so the whole write path is gone rather than kept behind a flag — a dormant
// direct-write function is still a direct-write function. What remains is the pure classifier the reviewed
// path uses to decide whether a sentence is even eligible for the automatic (non-user) lane.
export function grade(sentence, cfg, context = sentence) {
  const text = context.normalize('NFKC');
  if (manual.test(text) || cfg.dreamReviewTerms.some(s => text.toLowerCase().includes(s.toLowerCase()))) return null;
  const alias = explicitAlias(sentence);
  // An open-ended sentence can mention an unrecognised permission or project.
  // Only whole, closed-form presentation preferences and feedback are automatic.
  if (!alias && !/^(?:记住[，,：:]?|以后|今后|下次|每次)*我(?:更?喜欢|偏好)(?:回答|答复|说明|总结)(?:时)?(?:先给结论再给证据|先给结论再解释|先说结论|分点列出|保持简短|用简体中文)(?:[，,](?:再给证据|再做解释))?$/.test(sentence)
    && !/^(?:记住[，,：:]?|以后|今后|下次|每次)*(?:纠正[，,：:]?|避坑[，,：:]?|别再把)(?:回答|答复|说明|总结)(?:时)?(?:先给结论再给证据|先给结论再解释|先说结论|分点列出|写得太长|写得太短|把结论放在最后)$/.test(sentence)) return null;
  if (context.replace(/\s+/g, ' ').trim().replace(/[。！？；;]+$/, '') !== sentence) return null;
  let kind;
  if (alias) kind = 'alias';
  else if (/避坑|踩坑|容易弄混|常见错误/.test(sentence)) kind = 'pitfall';
  else if (/我(?:更?喜欢|不喜欢|偏好|倾向|讨厌)/.test(sentence)) kind = 'preference';
  else if (/你搞错|纠正|我说的是|不要再把|别再把/.test(sentence)) kind = 'feedback';
  return cfg.dreamAutoTypes.includes(kind) ? { kind, alias } : null;
}
