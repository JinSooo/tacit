package top.jinso.tacit.ui

import top.jinso.tacit.core.TranscriptLine

/** Plain text in the order of the conversation page, without playback controls or storage markers. */
internal fun conversationShareText(
    title: String?, dateTime: String, summary: String?, points: List<String>,
    turns: List<TranscriptLine>, speakerName: (String) -> String,
): String = buildList {
    title?.takeIf(String::isNotBlank)?.let(::add)
    add(dateTime)
    summary?.takeIf(String::isNotBlank)?.let(::add)
    points.filter(String::isNotBlank).takeIf { it.isNotEmpty() }?.let { add(it.joinToString("\n") { point -> "• $point" }) }
    for ((speaker, words) in turns) {
        if (words.isBlank()) continue
        add(if (speaker.isBlank()) words else "${speakerName(speaker)}\n$words")
    }
}.joinToString("\n\n")
