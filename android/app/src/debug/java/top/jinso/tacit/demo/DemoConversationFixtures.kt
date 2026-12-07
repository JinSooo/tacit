package top.jinso.tacit.demo

import org.json.JSONObject
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.audioPublication
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.speakerNumber
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.core.HistoryRecord
import java.time.ZoneId

internal data class DemoPoint(val text: String, val lines: List<Int>)

internal data class DemoConversation(
    val key: String,
    val lines: List<String>,
    val title: String,
    val summary: String,
    val points: List<DemoPoint>,
) {
    fun publication(clipId: String, start: Long, zone: ZoneId) =
        requireNotNull(audioPublication(
            JSONObject().put("id", clipId).put("start", start).put("samples", 30 * SAMPLE_RATE),
            lines.mapIndexed { index, text ->
                JSONObject().put("start", index * SAMPLE_RATE * 3 / 2)
                    .put("speaker", if (index % 2 == 0) SPEAKER_ME else speakerNumber(1))
                    .put("text", text)
            },
            zone,
            speakerLabel = { it },
        ))

    fun summaryFor(record: HistoryRecord) = ConversationSummary(
        id = record.id, recordIds = listOf(record.id), start = record.start, end = requireNotNull(record.end),
        title = title, summary = summary, points = points.map { it.text },
        pointSources = points.map { point ->
            point.lines.map { index -> ConversationPointSource(record.id, record.id, index) }
        },
    )
}

internal val demoConversationFixtures = listOf(
    DemoConversation(
        key = "zh",
        lines = listOf(
            "我们先走一遍纸月亮展的布置。入口那块牌子，站在门外能读清楚吗？",
            "够清楚，但走进来就会被帘子挡住。我想把牌子往左挪半步。",
            "可以。进门第一张桌子只放三种纸，先用粗纹、薄棉和半透明这三种。",
            "每种纸我放两份，一份摸，一份拿去折。标签也跟着样纸一起摆。",
            "折纸区的灯太白了，照得半透明样纸有点刺眼。能借一盏暖灯试试吗？",
            "储藏柜里还有一盏。我先拿来试，如果够亮就不用再借。",
            "靠窗那一排留给已经折好的月亮，别让排队的人堵在窗边。",
            "那就在地上贴两条线，一条是等候区，另一条是看完离开的方向。",
            "说明卡正面只写三个步骤。需要看完整图解的人，可以翻到背面。",
            "我会先做一张卡，找一位没折过的人试一下，看看会卡在哪一步。",
            "如果第三步总要人帮忙，就把压折线和撑开纸面拆成两张图。",
            "我也会检查图里手指的位置，别用手挡住要对齐的纸角。",
            "下雨时窗边湿气重，半透明纸可能会软。备用纸先在高处收着。",
            "我在门边放一个干燥盒，当天要用的纸从盒里少量取。",
            "结束时的清点表只记样纸、折好的作品和没用完的说明卡。",
            "暖灯和地贴也要收走，但放到器材表里，免得两张表重复记。",
            "收尾顺序定了：先数作品，再收纸，最后关灯。清点表贴在出口内侧。",
            "明白。我会把出口内侧留空，最后一轮结束就把这张表贴上去。",
        ),
        title = "纸月亮展布置走查",
        summary = "两人走查了纸月亮展的入口、折纸区和离场路线。第一张桌子摆三种样纸，说明卡先请新手试折。散场时按清点表收作品和纸张，再关灯。",
        points = listOf(
            DemoPoint("入口第一张桌子摆粗纹、薄棉和半透明三种样纸，每种各留一份给观众试折。", listOf(2, 3)),
            DemoPoint("说明卡正面保留三个步骤，背面放完整图解，先找没折过的人试用。", listOf(8, 9)),
            DemoPoint("散场先数作品，再收纸，最后关灯。清点表贴在出口内侧。", listOf(16, 17)),
        ),
    ),
    DemoConversation(
        key = "en",
        lines = listOf(
            "For the cardboard planetarium, let's test the smallest dome first.",
            "I'll put it on the low table so visitors can look inside without lifting it.",
            "Use blue tape for the entrance and orange tape for the exit.",
            "That gives us room to keep the star cards on a separate stand.",
            "We should try the projector with the room lights on before the doors open.",
            "If the stars are too faint, we'll pull the side curtains halfway across.",
        ),
        title = "Cardboard planetarium rehearsal",
        summary = "The smallest dome will be tested on a low table. The team agreed on color-coded paths and will check the projector under the room lights before opening.",
        points = listOf(
            DemoPoint("Mark the entrance with blue tape and the exit with orange tape.", listOf(2)),
            DemoPoint("Check the projector with the lights on and draw the side curtains halfway if needed.", listOf(4, 5)),
        ),
    ),
)
