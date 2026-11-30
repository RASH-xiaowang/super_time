/**
 * 意图识别的全部正则表（原 `intent.ts` 第 263–311 行）。
 *
 * 零依赖：只导出常量，不引用任何类型或函数。调参就改这里，改完跑
 * `answer-runtime-intent.spec.ts`（那组用例逐条钉住了每个问法的归类）。
 *
 * @module answer-runtime/intent-patterns
 */
import type { AnswerMediaType } from './intent-types.ts'

export const MEDIA_PATTERNS: ReadonlyArray<readonly [AnswerMediaType, RegExp]> = [
  ['image', /图片|照片|图像|截图|相片|自拍|头像|(?:这|那|哪)张图|图里|图中|图上|\.(?:jpe?g|png|gif|webp|heic|bmp)\b/i],
  ['video', /视频|录像|影片|短片|\.(?:mp4|mov|avi|mkv|webm|flv)\b/i],
  ['file', /文件|文档|附件|资料|压缩包|\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt)\b/i],
  ['voice', /语音|音频|录音|声音|\.(?:mp3|wav|m4a|amr|silk)\b/i],
  ['link', /链接|网址|\burl\b|https?:\/\//i],
  ['sticker', /表情包|贴纸|emoji/i],
]

export const MEDIA_DEICTIC_RE =
  /(?:这|那|哪)(?:张|个|份|段|条)?(?:图|照片|视频|文件|文档|语音|录音)|刚才(?:那|这)?(?:个|张|份|段|条)?(?:图|照片|视频|文件|文档|语音|录音)|刚刚(?:那|这)?(?:个|张|份|段|条)?(?:图|照片|视频|文件|文档|语音|录音)/

export const AGG_COUNT_RE = /一共|总共|合计|总计|汇总|加起来|统计|数量|总数|多少次|几次|几回|几笔|多少(?:条|个|次|笔|份|张|位|人|元|块|小时|天|月|年)?/i
export const AGG_RANK_RE = /哪个.*(?:最多|最少)|谁.*(?:最多|最少)|最多的是|最少的是|排行|排名|top\s*\d+/i
export const AGG_SUM_RE = /总金额|总额|合计金额|多少钱|一共.*(?:元|块|钱)|花费|收入|支出/i
export const AGG_AVG_RE = /平均|均值/i
export const AGG_DISTINCT_RE = /多少(?:个|位|人|种|类)|几个(?:人|群|会话|联系人)/i
export const AGG_TIME_GROUP_RE = /按天|按日|按周|按月|按年|每天|每周|每月|哪天|哪一天|哪个月/i
export const AGG_SESSION_GROUP_RE = /哪个群|哪个会话|按会话|按群|群聊.*最多|会话.*最多/i
export const AGG_CONTACT_GROUP_RE = /谁.*最多|谁.*最少|按人|按联系人|联系人.*最多/i
export const COMPARE_RE = /对比|比较|区别|差异|哪个更|谁更|哪个好|相比|\bvs\b|versus/i
export const RELATION_RE = /什么关系|啥关系|关系(?:怎么样|如何|好吗)?|认识|熟不熟|熟吗|来往|交集|互动|联系(?:多|少|频繁|密切)|共同(?:好友|群|朋友|联系人)|谁跟谁|谁和谁|经常和谁|和谁.*聊/i
export const TIMELINE_RE = /聊(?:了|过|啥|什么)?|说了(?:什么|啥)?|发生(?:了)?(?:什么|啥)?|经历|记录|时间线|经过|来龙去脉|回顾|复盘|总结|整理|做了(?:什么|啥)?|干嘛|忙(?:什么|啥)?|情况|动态|活动|安排/i
export const WHO_RE = /是谁|谁的|哪个人|哪一位|哪位|何人/
export const LOOKUP_VERB_RE = /找一下|查一下|查查|搜一下|搜索|定位|看看|看一下|发过|说过|提过|哪一条|哪一句|消息记录|聊天记录/i
export const OPEN_ANALYSIS_RE = /为什么|为何|怎么|如何|分析|概括|判断|建议|怎么办|是否|能不能|可不可以|值不值|靠不靠谱|怎么样|什么情况|怎么回事/i
export const CHITCHAT_RE = /^(?:你好|您好|hi|hello|谢谢|多谢|在吗|早上好|晚上好|再见)[\s!！。,.，?？]*$/i
export const CAPABILITY_RE = /^(?:你|您)(?:能|会|可以|支持).{0,12}(?:什么|啥|哪些)|^(?:你|您)是谁[\s?？!！。]*$/i

export const DEICTIC_SESSION_RE = /这个群|这群|本群|该群|当前群|这个群聊|当前群聊|这个会话|该会话|当前会话|本会话|这个聊天|当前聊天|这里|这边/
export const PERSON_PRONOUN_RE = /(?:^|[^其])他(?!们|人)|她(?!们)|对方|这个人|那个人|这位|那位/
export const GENERIC_REFERENCE_RE =
  /(?:^|[，,。！？?\s])(?:刚才|刚刚|之前|上面|前面|那个|这个|那条|这条|它|那个东西|那件事)/
export const NON_CONTACT_SESSION_RE =
  /^(?:gh_|weixin$|filehelper$|notifymessage$|fmessage$|newsapp$|medianote$|qqmail$)|@kefu\.openim$/i

export const ORDINAL_MESSAGE_RE = /(倒数)?第\s*([0-9一二三四五六七八九十百两]+)\s*条(?:消息|微信|聊天记录|记录|话)?/
export const LATEST_MESSAGE_RE = /最后(?:一)?条(?:消息)?|最新(?:一)?条(?:消息)?|最近(?:一)?条(?:消息)?/
export const PREVIOUS_MESSAGE_RE = /上一条(?:消息)?|前一条(?:消息)?|刚才(?:那|这)?条(?:消息)?|刚刚(?:那|这)?条(?:消息)?/
export const CONTEXTUAL_MESSAGE_RE =
  /这条(?:消息)?|那条(?:消息)?|这个(?:消息|文件|图片|视频|语音)|那个(?:消息|文件|图片|视频|语音)|刚才那个|刚刚那个|刚才的|之前的那个|上面那个|那个东西|它/

export const SORT_ONLY_RECENCY_RE =
  /(?:最近|上一次|上次)(?:的)?(?:一)?(?:次|条|个|回|笔|份|张|句|位)|最新|最后(?:一)?(?:次|条|个)/
