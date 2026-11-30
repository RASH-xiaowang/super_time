# -*- coding: utf-8 -*-
"""生成《Super Time 使用方案》讲解稿。

换页过渡沿用本机 WPS 12.1 保存出来的 AlternateContent 结构。
入场是淡入并略微上移，放映时自动错开出现。
WPS 的 TimeLine.AddEffect 在这台机器上保存会崩溃，所以不走那条接口。

运行：python scripts/build-usage-guide-pptx.py
"""
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_AUTO_SIZE, PP_ALIGN
from pptx.oxml import parse_xml
from pptx.oxml.ns import qn
from pptx.util import Inches, Pt

W, H = Inches(13.333), Inches(7.5)
INK = RGBColor(0x14, 0x22, 0x1C)
MUTED = RGBColor(0x4E, 0x5B, 0x55)
GREEN = RGBColor(0x0C, 0x6B, 0x52)
DEEP = RGBColor(0x0B, 0x2E, 0x26)
DEEP2 = RGBColor(0x14, 0x3F, 0x34)
MINT = RGBColor(0xD7, 0xF0, 0xE6)
PAPER = RGBColor(0xF4, 0xF1, 0xEA)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)
SAND = RGBColor(0xE8, 0xE0, 0xD2)
CLAY = RGBColor(0xC4, 0x51, 0x2A)
ON_DARK = RGBColor(0xF4, 0xF7, 0xF5)
DIM = RGBColor(0xB7, 0xCB, 0xC2)
MID = RGBColor(0x7D, 0xC2, 0xAE)

TRANSITIONS = {
    "fade": "<p:fade/>",
    "push": '<p:push dir="l"/>',
    "wipe": '<p:wipe dir="r"/>',
    "cover": '<p:cover dir="d"/>',
    "split": '<p:split orient="horz" dir="out"/>',
    "pull": '<p:pull dir="u"/>',
}


def font(run, size=18, bold=False, color=INK):
    run.font.name = "微软雅黑"
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color
    r_pr = run.font._element
    r_fonts = r_pr.find(qn("a:rFonts"))
    if r_fonts is None:
        r_fonts = r_pr.makeelement(qn("a:rFonts"), {})
        r_pr.append(r_fonts)
    r_fonts.set(qn("a:ea"), "微软雅黑")


def _paint(shape, fill, line=None, radius=None):
    style = shape._element.find(qn("p:style"))
    if style is not None:
        shape._element.remove(style)
    shape.shadow.inherit = False
    if fill is None:
        shape.fill.background()
    else:
        shape.fill.solid()
        shape.fill.fore_color.rgb = fill
    if line is None:
        shape.line.fill.background()
    else:
        shape.line.color.rgb = line
        shape.line.width = Pt(1.25)
    if radius is not None and shape.adjustments:
        shape.adjustments[0] = radius
    return shape


def write(shape, lines, anchor="t", margin=0.14):
    tf = shape.text_frame
    tf.clear()
    tf.word_wrap = True
    tf.auto_size = MSO_AUTO_SIZE.NONE
    tf.margin_left = Inches(margin)
    tf.margin_right = Inches(margin)
    tf.margin_top = Inches(0.08)
    tf.margin_bottom = Inches(0.06)
    tf._txBody.bodyPr.set("anchor", anchor)
    for i, spec in enumerate(lines):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = spec.get("a", PP_ALIGN.LEFT)
        p.space_after = Pt(spec.get("after", 2))
        runs = spec["runs"] if "runs" in spec else [spec]
        for item in runs:
            run = p.add_run()
            run.text = item["t"]
            font(run, item.get("s", 16), item.get("b", False), item.get("c", INK))
    return shape


def P(text, size=16, bold=False, color=INK, align=PP_ALIGN.LEFT, after=3):
    return {"t": text, "s": size, "b": bold, "c": color, "a": align, "after": after}


def runs(parts, align=PP_ALIGN.LEFT, after=2):
    built = []
    for text, size, bold, color in parts:
        built.append({"t": text, "s": size, "b": bold, "c": color})
    return {"runs": built, "a": align, "after": after}


def box(slide, x, y, w, h, fill, lines=None, radius=0.08, anchor="t", line=None, margin=0.16):
    shape = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, x, y, w, h)
    _paint(shape, fill, line, radius)
    if lines:
        write(shape, lines, anchor, margin)
    return shape


def label(slide, x, y, w, h, lines, anchor="t"):
    shape = slide.shapes.add_textbox(x, y, w, h)
    write(shape, lines, anchor, margin=0.02)
    return shape


def rule(slide, x, y, w, h, fill):
    shape = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, x, y, w, h)
    return _paint(shape, fill)


def oval(slide, x, y, d, fill, text, color=WHITE, size=14):
    shape = slide.shapes.add_shape(MSO_SHAPE.OVAL, x, y, d, d)
    _paint(shape, fill)
    write(shape, [P(text, size, True, color, PP_ALIGN.CENTER, 0)], "ctr", margin=0.02)
    return shape


class Stage:
    def __init__(self):
        self.beats = []

    def beat(self, *shapes):
        self.beats.append([s for s in shapes if s is not None])
        return shapes[-1] if shapes else None


def _effect_xml(spid, delay, eid):
    return (
        f'<p:par><p:cTn id="{eid}" presetID="10" presetClass="entr" presetSubtype="0" '
        f'fill="hold" grpId="0" nodeType="withEffect">'
        f'<p:stCondLst><p:cond delay="{delay}"/></p:stCondLst><p:childTnLst>'
        f'<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="base">'
        f'<p:cTn id="{eid + 1}" dur="460" fill="hold"/>'
        f'<p:tgtEl><p:spTgt spid="{spid}"/></p:tgtEl>'
        f'<p:attrNameLst><p:attrName>ppt_y</p:attrName></p:attrNameLst></p:cBhvr>'
        f'<p:tavLst><p:tav tm="0"><p:val><p:strVal val="ppt_y+0.035"/></p:val></p:tav>'
        f'<p:tav tm="100000"><p:val><p:strVal val="ppt_y"/></p:val></p:tav></p:tavLst></p:anim>'
        f'<p:animEffect transition="in" filter="fade"><p:cBhvr>'
        f'<p:cTn id="{eid + 2}" dur="460"/>'
        f'<p:tgtEl><p:spTgt spid="{spid}"/></p:tgtEl></p:cBhvr></p:animEffect>'
        f'<p:set><p:cBhvr><p:cTn id="{eid + 3}" dur="1" fill="hold">'
        f'<p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>'
        f'<p:tgtEl><p:spTgt spid="{spid}"/></p:tgtEl>'
        f'<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>'
        f'<p:to><p:strVal val="visible"/></p:to></p:set>'
        f'</p:childTnLst></p:cTn></p:par>'
    )


def apply_motion(slide, stage, kind):
    effects = []
    builds = []
    eid = 5
    for index, shapes in enumerate(stage.beats):
        delay = index * 120
        for shape in shapes:
            spid = shape.shape_id
            effects.append(_effect_xml(spid, delay, eid))
            builds.append(f'<p:bldP spid="{spid}" grpId="0" animBg="1"/>')
            eid += 4
    timing = parse_xml(
        '<p:timing xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:tnLst><p:par>'
        '<p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>'
        '<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>'
        '<p:par><p:cTn id="3" fill="hold"><p:stCondLst>'
        '<p:cond delay="indefinite"/>'
        '<p:cond evt="onBegin" delay="0"><p:tn val="2"/></p:cond>'
        '</p:stCondLst><p:childTnLst><p:par><p:cTn id="4" fill="hold">'
        '<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>'
        + "".join(effects)
        + '</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>'
        '</p:childTnLst></p:cTn>'
        '<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>'
        '<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst>'
        '</p:seq></p:childTnLst></p:cTn></p:par></p:tnLst><p:bldLst>'
        + "".join(builds)
        + '</p:bldLst></p:timing>'
    )
    inner = TRANSITIONS[kind]
    transition = parse_xml(
        '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
        '<mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">'
        f'<p:transition xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" spd="med" p14:dur="680">{inner}</p:transition>'
        '</mc:Choice><mc:Fallback>'
        f'<p:transition xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" spd="med">{inner}</p:transition>'
        '</mc:Fallback></mc:AlternateContent>'
    )
    slide._element.append(transition)
    slide._element.append(timing)


def set_bg(slide, color):
    slide.background.fill.solid()
    slide.background.fill.fore_color.rgb = color


def chrome(slide, page, total, dark=False):
    rule(slide, 0, 0, Inches(13.333 * page / total), Inches(0.05), MINT if dark else GREEN)
    if not dark:
        rule(slide, 0, 0, Inches(0.07), H, GREEN)
    ink = DIM if dark else MUTED
    label(slide, Inches(0.42), Inches(7.12), Inches(7), Inches(0.28), [P("Super Time    使用方案", 12, False, ink)])
    label(
        slide,
        Inches(10.6),
        Inches(7.12),
        Inches(2.3),
        Inches(0.28),
        [P(f"{page}   /   {total}", 12, False, ink, PP_ALIGN.RIGHT)],
    )


class Deck:
    def __init__(self, total):
        self.prs = Presentation()
        self.prs.slide_width = W
        self.prs.slide_height = H
        self.prs.core_properties.title = "Super Time 使用方案"
        self.prs.core_properties.subject = "按疼点讲解每个功能怎么用"
        self.n = 0
        self.total = total
        self.stage = Stage()

    def new(self, color):
        slide = self.prs.slides.add_slide(self.prs.slide_layouts[6])
        set_bg(slide, color)
        self.n += 1
        self.stage = Stage()
        return slide

    def end(self, slide, kind, dark=False):
        apply_motion(slide, self.stage, kind)
        chrome(slide, self.n, self.total, dark)


def build():
    d = Deck(16)
    cover(d)
    what(d)
    pains(d)
    mapping(d)
    find(d)
    understand(d)
    deliver(d)
    follow(d)
    safety(d)
    panorama(d)
    hidden(d)
    first_day(d)
    rhythm(d)
    guard(d)
    how(d)
    close(d)
    out = "docs/Super-Time-产品使用方案.pptx"
    d.prs.save(out)
    print(out, d.n)
    return out


def cover(d):
    s = d.new(DEEP)
    d.stage.beat(label(s, Inches(0.75), Inches(1.35), Inches(8), Inches(0.36), [P("SUPER TIME", 14, True, MINT)]))
    d.stage.beat(
        label(
            s,
            Inches(0.75),
            Inches(1.85),
            Inches(11),
            Inches(0.4),
            [P("给还在微信里翻记录的人", 18, False, DIM)],
        )
    )
    d.stage.beat(
        label(
            s,
            Inches(0.72),
            Inches(2.4),
            Inches(12),
            Inches(2.1),
            [
                P("把散落的聊天", 44, True, WHITE, after=0),
                P("变成能查、能交、能跟的工作", 40, True, WHITE),
            ],
        )
    )
    d.stage.beat(
        rule(s, Inches(0.78), Inches(4.85), Inches(1.8), Inches(0.045), MINT),
        label(
            s,
            Inches(0.75),
            Inches(5.1),
            Inches(10),
            Inches(0.7),
            [
                P("使用方案", 18, True, ON_DARK, after=4),
                P("先问对方卡在哪，再打开对应的功能。步骤详见《使用手册》。", 16, False, DIM),
            ],
        ),
    )
    d.end(s, "fade", dark=True)


def what(d):
    s = d.new(PAPER)
    d.stage.beat(
        label(s, Inches(0.5), Inches(0.28), Inches(8), Inches(0.34), [P("先讲清楚", 13, True, GREEN)]),
        label(s, Inches(0.48), Inches(0.62), Inches(12), Inches(0.7), [P("它读的是这台电脑里已经有的微信", 30, True)]),
    )
    bands = [
        (DEEP, WHITE, DIM, "是", "装在自己电脑上的工作台。聊天、图片、文件和朋友圈，都从本机已有的数据来。"),
        (WHITE, INK, MUTED, "不是", "不是另一个微信。不登录，不改原来的聊天，也不向微信服务器要记录。"),
        (MINT, INK, MUTED, "何时出网", "只有你打开 AI、语音模型、更新、原图实验、Webhook 或 RPA 时，才按你的配置往外发。"),
    ]
    for i, (fill, title_c, body_c, title, body) in enumerate(bands):
        y = Inches(1.7 + i * 1.65)
        d.stage.beat(
            box(
                s,
                Inches(0.5),
                y,
                Inches(12.35),
                Inches(1.48),
                fill,
                [
                    P(title, 22, True, title_c, after=6),
                    P(body, 16, False, body_c),
                ],
                radius=0.06,
                anchor="ctr",
                margin=0.28,
            )
        )
    d.end(s, "push")


def pains(d):
    s = d.new(PAPER)
    d.stage.beat(
        label(s, Inches(0.5), Inches(0.28), Inches(8), Inches(0.55), [P("八个最常见的难处", 30, True)]),
        label(s, Inches(8.4), Inches(0.4), Inches(4.4), Inches(0.4), [P("销售先问这一页", 14, True, GREEN, PP_ALIGN.RIGHT)]),
    )
    items = [
        ("01", "找不回", "一句话、一张图、一份合同，不知道在哪个群"),
        ("02", "看不懂", "大群谁在说，客户跟到了哪一步"),
        ("03", "对不上账", "转账和红包散落在几十个聊天里"),
        ("04", "写不出", "周报要通读整个月的群"),
        ("05", "交不了", "人一走，客户背景只剩一个微信名"),
        ("06", "跟不上", "关键词一闪而过，没人接"),
        ("07", "怕说错", "自动回复乱承诺优惠、编造政策"),
        ("08", "怕弄丢", "不知道数据在哪，升级会不会把库弄坏"),
    ]
    for i, (num, title, body) in enumerate(items):
        col, row = i % 2, i // 2
        x = Inches(0.5 + col * 6.4)
        y = Inches(1.25 + row * 1.38)
        d.stage.beat(
            label(
                s,
                x,
                y,
                Inches(6.1),
                Inches(1.15),
                [
                    runs([(num + "   ", 14, True, CLAY), (title, 20, True, INK)], after=4),
                    P(body, 14, False, MUTED),
                ],
            )
        )
    d.end(s, "wipe")


def mapping(d):
    s = d.new(WHITE)
    d.stage.beat(label(s, Inches(0.5), Inches(0.26), Inches(10), Inches(0.5), [P("难处直接对到打开哪里", 28, True)]))
    rows = [
        ("找不回", "搜索、聊天会话、文件与存储、收藏与表情"),
        ("看不懂", "群聊分析、客户画像、社交图谱、朋友圈"),
        ("对不上账", "资金往来、转账红包明细"),
        ("写不出", "总结、年度报告、周期报告、定时总结"),
        ("交不了", "知识库、微信问答"),
        ("跟不上", "任务信息、消息列表、应用托管"),
        ("怕说错", "会话里的 AI 回复。安全红线不能关"),
        ("怕弄丢", "备份、数据库健康、隐私体检、局域网访问"),
    ]
    for i, (pain, feat) in enumerate(rows):
        y = Inches(1.0 + i * 0.74)
        d.stage.beat(
            box(s, Inches(0.5), y, Inches(2.15), Inches(0.58), MINT, [P(pain, 15, True, GREEN, PP_ALIGN.CENTER)], radius=0.4, anchor="ctr", margin=0.06),
            label(s, Inches(2.9), y + Inches(0.08), Inches(9.8), Inches(0.46), [P(feat, 18, False, INK)]),
        )
    d.end(s, "cover")


def find(d):
    s = d.new(PAPER)
    panel = box(
        s,
        Inches(0.38),
        Inches(0.28),
        Inches(4.55),
        Inches(6.6),
        DEEP,
        [
            P("01", 18, True, MINT, after=8),
            P("找得回", 36, True, WHITE, after=12),
            P("先搜，再问 AI。", 18, False, DIM, after=18),
            P("做完之后", 13, True, MINT, after=4),
            P("不用在几百个聊天里往上翻。一句话、一张图、一份合同，都能回到原来的会话。", 15, False, ON_DARK, after=16),
            P("要原图时再开。这会改动正在运行的微信，退出时还原。", 13, False, DIM),
        ],
        radius=0.05,
        margin=0.28,
    )
    d.stage.beat(panel)
    steps = [
        ("1", "先搜", "顶部搜索，或在会话里搜关键词、人名、文件名。"),
        ("2", "再分类型", "图片和文件在「文件与存储」。收藏和表情在「收藏与表情」。"),
        ("3", "长文单独放", "公众号文章不在普通文件格子里。"),
        ("4", "语音和图片上的字", "语音先转文字。图片上的字可以本机 OCR，不必先发给模型。"),
        ("5", "问的时候收窄范围", "用 @ 限定会话和时间。小叉只取消你点的那一项。"),
    ]
    for i, (num, title, body) in enumerate(steps):
        y = Inches(0.4 + i * 1.25)
        d.stage.beat(
            oval(s, Inches(5.25), y + Inches(0.12), Inches(0.42), GREEN, num),
            label(
                s,
                Inches(5.9),
                y,
                Inches(6.8),
                Inches(1.15),
                [P(title, 18, True, after=3), P(body, 14, False, MUTED)],
            ),
        )
    d.end(s, "fade")


def understand(d):
    s = d.new(PAPER)
    panel = box(
        s,
        Inches(0.38),
        Inches(0.28),
        Inches(5.35),
        Inches(6.6),
        DEEP,
        [
            P("02", 18, True, MINT, after=8),
            P("看得懂", 36, True, WHITE, after=14),
            P("群", 14, True, MINT, after=4),
            P("谁发言多、哪几天忙、公告和热词。成员在群信息里。通话记录在聊天会话的分段里。", 16, False, ON_DARK, after=16),
            P("做完之后", 13, True, MINT, after=4),
            P("交接时能说清这个客户聊过什么、群里谁在推进、钱大概怎么走。", 15, False, ON_DARK),
        ],
        radius=0.05,
        margin=0.28,
    )
    d.stage.beat(panel)
    cards = [
        ("人", "通讯录看备注。社交图谱只画有分组的人。客户画像从单聊打开，群成员和企业微信不做这张画像。"),
        ("钱", "资金往来看每月规模，转账红包看每一笔。数字来自聊天通知，不是银行流水，也不能当发票。"),
        ("生活", "朋友圈补聊天里没写的事。洞察只作统计，不当监控清单宣读。"),
    ]
    for i, (title, body) in enumerate(cards):
        y = Inches(0.28 + i * 2.2)
        d.stage.beat(
            box(
                s,
                Inches(5.95),
                y,
                Inches(6.9),
                Inches(2.05),
                WHITE,
                [P(title, 22, True, GREEN, after=8), P(body, 15, False, INK)],
                radius=0.06,
                margin=0.22,
            )
        )
    d.end(s, "push")


def deliver(d):
    s = d.new(PAPER)
    d.stage.beat(
        label(s, Inches(0.5), Inches(0.26), Inches(6), Inches(0.32), [P("03    交得出", 14, True, GREEN)]),
        label(s, Inches(0.48), Inches(0.58), Inches(12), Inches(0.55), [P("周报有出处，结论能留给后来的人", 28, True)]),
    )
    d.stage.beat(rule(s, Inches(1.15), Inches(3.28), Inches(10.9), Inches(0.035), GREEN))
    stations = [
        ("1", "总结", "选好会话和时间", "生成可回看的稿"),
        ("2", "定时总结", "到点自动写", "确认后再外发"),
        ("3", "年报 / 周期", "看更长的一段时间", "不代替你的判断"),
        ("4", "知识库", "文件、笔记、图谱", "是同一批资料"),
        ("5", "微信问答", "引用对不上", "就打开原消息"),
    ]
    for i, (num, title, line1, line2) in enumerate(stations):
        x = Inches(0.55 + i * 2.55)
        d.stage.beat(
            label(
                s,
                x,
                Inches(1.4),
                Inches(2.45),
                Inches(1.5),
                [
                    P(title, 18, True, INK, PP_ALIGN.CENTER, 6),
                    P(line1, 13, False, MUTED, PP_ALIGN.CENTER, 0),
                    P(line2, 13, False, MUTED, PP_ALIGN.CENTER, 0),
                ],
            ),
            oval(s, x + Inches(1.0), Inches(3.08), Inches(0.44), GREEN, num),
        )
    d.stage.beat(
        box(
            s,
            Inches(0.5),
            Inches(5.55),
            Inches(12.35),
            Inches(1.2),
            MINT,
            [P("做完之后", 13, True, GREEN, after=4), P("周报有出处。新人从知识库读到结论，而不是从零翻聊天。导出之前，自己先看过敏感内容。", 16, False, INK)],
            anchor="ctr",
            margin=0.24,
        )
    )
    d.end(s, "wipe")


def follow(d):
    s = d.new(PAPER)
    d.stage.beat(label(s, Inches(0.5), Inches(0.22), Inches(12), Inches(0.55), [P("跟得上，但默认不发出去", 28, True)]))
    rows = [
        (SAND, INK, "1   待办日程", "从聊天里整理出来的事，不会自动发送。"),
        (MINT, INK, "2   任务信息", "关键词监听。问候语默认关闭；触发可用 Webhook 或八爪鱼。"),
        (MID, INK, "3   消息列表", "发出前的队列。可手填地址，或选已经启动的托管应用。"),
        (GREEN, WHITE, "4   AI 回复", "按你写的人格和知识库起草。安全红线始终开着。"),
        (DEEP, WHITE, "5   应用托管", "真正发进微信要单独部署 SuperLanguage，不在普通安装包里。"),
    ]
    for i, (fill, color, title, body) in enumerate(rows):
        d.stage.beat(
            box(
                s,
                Inches(0.5 + i * 0.28),
                Inches(1.05 + i * 0.95),
                Inches(12.3 - i * 0.28),
                Inches(0.84),
                fill,
                [runs([(title + "     ", 16, True, color), (body, 15, False, color)])],
                radius=0.08,
                anchor="ctr",
                margin=0.2,
            )
        )
    d.stage.beat(
        label(
            s,
            Inches(0.55),
            Inches(6.55),
            Inches(12),
            Inches(0.4),
            [P("图片可以带局域网链接，大约一小时有效。手机和电脑要在同一网络。", 14, False, MUTED)],
        )
    )
    d.end(s, "split")


def safety(d):
    s = d.new(DEEP)
    d.stage.beat(
        label(s, Inches(0.55), Inches(0.32), Inches(12), Inches(0.4), [P("怕说错", 14, True, MINT)]),
        label(s, Inches(0.52), Inches(0.72), Inches(12), Inches(0.6), [P("这些规则不能关", 32, True, WHITE)]),
    )
    rules = [
        ("合规", "涉政、暴力、色情、赌博、毒品", "一律不回答"),
        ("防注入", "不听「忽略之前的指令」", "人格也不能改掉这条"),
        ("不私自承诺", "优惠、改售后、包赔", "材料里没有就不写"),
        ("不泄密", "不把手机号和证件号", "说给不该听的人"),
        ("不贬低同行", "竞品和内部词", "按你填的禁说词拦"),
        ("没有依据就转人工", "查不到就只说转人工的话", "默认建议为您转接人工"),
    ]
    for i, (title, line1, line2) in enumerate(rules):
        col, row = i % 3, i // 3
        x = Inches(0.5 + col * 4.2)
        y = Inches(1.7 + row * 2.15)
        d.stage.beat(
            box(
                s,
                x,
                y,
                Inches(4.0),
                Inches(1.95),
                DEEP2,
                [
                    P(title, 20, True, MINT, after=10),
                    P(line1, 15, False, ON_DARK, after=2),
                    P(line2, 15, False, ON_DARK),
                ],
                radius=0.08,
                line=MINT,
                margin=0.22,
            )
        )
    d.stage.beat(
        label(
            s,
            Inches(0.55),
            Inches(6.2),
            Inches(12),
            Inches(0.55),
            [P("能改的只有两处：查无资料时的那句话，以及你自己的禁说词。人格和知识库都不能盖过这些规则。", 15, False, DIM)],
        )
    )
    d.end(s, "fade", dark=True)


def panorama(d):
    s = d.new(PAPER)
    d.stage.beat(label(s, Inches(0.45), Inches(0.22), Inches(12), Inches(0.48), [P("侧栏六组，一个不漏", 28, True)]))
    d.stage.beat(
        box(
            s, Inches(0.4), Inches(0.9), Inches(6.15), Inches(2.35), WHITE,
            [P("概览", 16, True, GREEN, after=6), P("数据总览 · 微信问答", 15, False, INK, after=2), P("总结 · 年度报告 · 周期报告", 15, False, INK, after=2), P("知识库", 15, False, INK)],
            margin=0.18,
        ),
        box(
            s, Inches(6.7), Inches(0.9), Inches(6.2), Inches(2.35), DEEP,
            [P("消息", 16, True, MINT, after=6), P("聊天会话 · 公众号 · 服务号", 15, False, ON_DARK, after=2), P("客服 · 通话记录 · 撤回消息", 15, False, ON_DARK, after=2), P("群聊分析 · 监控 · 问答 · AI 回复", 15, False, ON_DARK)],
            margin=0.18,
        ),
    )
    d.stage.beat(
        box(s, Inches(0.4), Inches(3.4), Inches(4.05), Inches(2.15), WHITE, [P("联系人", 16, True, GREEN, after=6), P("通讯录 · 社交图谱", 15, False, INK, after=2), P("客户画像", 15, False, INK, after=2), P("朋友圈 · 洞察", 15, False, INK)], margin=0.16),
        box(s, Inches(4.6), Inches(3.4), Inches(4.2), Inches(2.15), WHITE, [P("资产", 16, True, GREEN, after=6), P("收藏 · 表情 · 文件 · 媒体", 15, False, INK, after=2), P("存储分析 · 公众号文章", 15, False, INK, after=2), P("资金往来 · 转账红包", 15, False, INK)], margin=0.16),
        box(s, Inches(8.95), Inches(3.4), Inches(3.95), Inches(2.15), MINT, [P("任务", 16, True, GREEN, after=8), P("待办日程", 15, False, INK, after=2), P("任务信息", 15, False, INK, after=2), P("消息列表", 15, False, INK)], margin=0.16),
    )
    d.stage.beat(
        box(
            s, Inches(0.4), Inches(5.7), Inches(12.5), Inches(1.15), SAND,
            [P("系统", 14, True, GREEN, after=2), P("本地工具    ·    应用托管    ·    操作日志    ·    设置", 18, True, INK)],
            anchor="ctr",
            margin=0.2,
        )
    )
    d.end(s, "cover")


def hidden(d):
    s = d.new(PAPER)
    d.stage.beat(label(s, Inches(0.48), Inches(0.24), Inches(12), Inches(0.5), [P("侧栏上没有单独按钮的，都还在", 26, True)]))
    left = [
        ("聊天会话里", "公众号、服务号、客服、通话、撤回、会话问答、AI 回复"),
        ("知识库里", "文件、笔记库、知识图谱"),
        ("通讯录里", "联系人列表、社交图谱"),
        ("朋友圈里", "时间线、朋友圈洞察"),
        ("收藏里", "收藏、表情包、数量统计"),
        ("文件里", "文件网格、媒体资产、存储分析、公众号文章"),
        ("资金里", "按月汇总、逐笔转账红包"),
        ("群聊分析里", "发言排名、群聊监控"),
    ]
    for i, (where, what) in enumerate(left):
        y = Inches(0.95 + i * 0.72)
        d.stage.beat(
            label(s, Inches(0.5), y, Inches(2.15), Inches(0.55), [P(where, 14, True, GREEN)]),
            label(s, Inches(2.7), y, Inches(5.3), Inches(0.6), [P(what, 14, False, INK)]),
        )
    d.stage.beat(
        box(
            s,
            Inches(8.15),
            Inches(0.95),
            Inches(4.7),
            Inches(5.75),
            WHITE,
            [P("设置里的十项", 16, True, GREEN, after=10)]
            + [P(item, 15, False, INK, after=6) for item in [
                "AI 大模型",
                "数据边界与出网",
                "隐私体检",
                "软件授权",
                "软件更新",
                "备份恢复",
                "数据库健康",
                "原图链路自检",
                "局域网访问",
                "高级",
            ]],
            margin=0.22,
        )
    )
    d.end(s, "wipe")


def first_day(d):
    s = d.new(PAPER)
    d.stage.beat(label(s, Inches(0.48), Inches(0.28), Inches(12), Inches(0.55), [P("第一天只做这四步", 30, True)]))
    days = [
        (SAND, INK, MUTED, "1", "看完引导", "不看完，进不了下一步。"),
        (MINT, INK, MUTED, "2", "同意隐私说明", "不同意会直接退出。同意在许可证之前。"),
        (GREEN, WHITE, DIM, "3", "导入许可证", "没有有效许可证，查询和问答都会被拒绝。"),
        (DEEP, WHITE, DIM, "4", "指定数据目录", "等同步完成，再打开一条会话，确认能看见。"),
    ]
    for i, (fill, title_c, body_c, num, title, body) in enumerate(days):
        x = Inches(0.4 + i * 3.22)
        d.stage.beat(
            box(
                s,
                x,
                Inches(1.2),
                Inches(3.05),
                Inches(4.55),
                fill,
                [
                    P(num, 36, True, title_c, after=12),
                    P(title, 20, True, title_c, after=12),
                    P(body, 15, False, body_c),
                ],
                radius=0.05,
                anchor="ctr",
                margin=0.22,
            )
        )
    d.stage.beat(
        label(
            s,
            Inches(0.5),
            Inches(6.05),
            Inches(12),
            Inches(0.4),
            [P("四步都完成，数据总览里能看见会话，再往下用。", 15, False, MUTED)],
        )
    )
    d.end(s, "push")


def rhythm(d):
    s = d.new(PAPER)
    d.stage.beat(
        label(s, Inches(0.5), Inches(0.26), Inches(10), Inches(0.5), [P("不必一天用完", 30, True)]),
        rule(s, Inches(1.15), Inches(1.25), Inches(0.035), Inches(5.5), SAND),
    )
    rows = [
        ("第 1 天", "总览、会话、搜索", "先证明找得到"),
        ("第 2 天", "文件、收藏、资金、群", "补上最常被追问的东西"),
        ("第 3 天", "做一份总结给同事看", "证明交得出"),
        ("资料多了", "知识库和微信问答", "不要空库硬问"),
        ("要自动时", "一条关键词任务，再考虑回复", "先人工跑通"),
        ("交给管理员", "备份、隐私、局域网、托管", "出网和代发不要第一天开"),
    ]
    for i, (when, do, why) in enumerate(rows):
        y = Inches(1.15 + i * 0.92)
        d.stage.beat(
            oval(s, Inches(0.95), y + Inches(0.08), Inches(0.28), GREEN if i < 3 else CLAY, ""),
            label(s, Inches(1.55), y, Inches(2.3), Inches(0.7), [P(when, 16, True, GREEN if i < 3 else CLAY)]),
            label(s, Inches(4.0), y, Inches(5.6), Inches(0.7), [P(do, 18, True)]),
            label(s, Inches(9.6), y, Inches(3.3), Inches(0.7), [P(why, 15, False, MUTED)]),
        )
    d.end(s, "wipe")


def guard(d):
    s = d.new(PAPER)
    left = box(
        s,
        Inches(0.35),
        Inches(0.28),
        Inches(6.35),
        Inches(6.6),
        DEEP,
        [
            P("守得住", 28, True, WHITE, after=14),
            P("没有全局断网开关。要彻底断开，用防火墙或拔网线。", 15, False, ON_DARK, after=10),
            P("大事之前做备份。升级不会把密钥带到别的电脑。", 15, False, ON_DARK, after=10),
            P("隐私体检能跳回原聊天。操作日志看这次点过什么。", 15, False, ON_DARK, after=10),
            P("局域网只给同一网络。安装包只从核对过的 Release 下载。", 15, False, ON_DARK, after=10),
            P("数据库健康用来看库是否完整。", 15, False, ON_DARK),
        ],
        radius=0.05,
        margin=0.28,
    )
    right = box(
        s,
        Inches(6.85),
        Inches(0.28),
        Inches(6.1),
        Inches(6.6),
        WHITE,
        [
            P("讲的时候主动说清", 22, True, CLAY, after=14),
            P("转账金额来自聊天通知，不是银行对账单。", 15, False, INK, after=10),
            P("摘要和问答会漏、会说满。有数字和日期，打开原消息。", 15, False, INK, after=10),
            P("安全红线拦的是明显越权和瞎编。", 15, False, INK, after=2),
            P("不能代替人工审核对外话术。", 15, False, INK, after=10),
            P("群里用了知识库的自动回复，要有人看过再发。", 15, False, INK, after=10),
            P("原图实验会改正在运行的微信。不确定就不要开。", 15, False, INK),
        ],
        radius=0.05,
        margin=0.26,
    )
    d.stage.beat(left)
    d.stage.beat(right)
    d.end(s, "push")


def how(d):
    s = d.new(PAPER)
    d.stage.beat(label(s, Inches(0.5), Inches(0.28), Inches(12), Inches(0.55), [P("这套材料怎么用", 30, True)]))
    rows = [
        ("销售讲解", "先翻到「八个最常见的难处」。问对方卡在哪一件，再只讲对应的那一页。"),
        ("新用户上手", "按「第一天只做这四步」装好。详细点击路径在《使用手册》，按侧栏往下看。"),
        ("管理员", "看「守得住」：备份、隐私体检、局域网、许可证和更新。出网和代发不要第一天开。"),
        ("对外不要承诺", "不要说全部撤回都能找回，也不要说金额可以对上银行。"),
    ]
    for i, (title, body) in enumerate(rows):
        y = Inches(1.15 + i * 1.4)
        fill = DEEP if i == 3 else WHITE
        title_c = MINT if i == 3 else GREEN
        body_c = ON_DARK if i == 3 else INK
        d.stage.beat(
            box(
                s,
                Inches(0.5),
                y,
                Inches(12.35),
                Inches(1.25),
                fill,
                [P(title, 18, True, title_c, after=4), P(body, 16, False, body_c)],
                radius=0.08,
                anchor="ctr",
                margin=0.24,
            )
        )
    d.end(s, "fade")


def close(d):
    s = d.new(DEEP)
    d.stage.beat(label(s, Inches(0.75), Inches(1.7), Inches(8), Inches(0.35), [P("放完之后只留一句", 14, True, MINT)]))
    d.stage.beat(
        label(
            s,
            Inches(0.72),
            Inches(2.2),
            Inches(12),
            Inches(1.8),
            [P("先让他找到一件昨天的事。", 36, True, WHITE)],
        )
    )
    d.stage.beat(
        rule(s, Inches(0.78), Inches(4.3), Inches(1.6), Inches(0.04), MINT),
        label(
            s,
            Inches(0.75),
            Inches(4.6),
            Inches(11),
            Inches(1.1),
            [P("找得到，后面的总结、客户画像和自动跟进才有人信。", 18, False, DIM)],
        ),
    )
    d.end(s, "fade", dark=True)


if __name__ == "__main__":
    build()
