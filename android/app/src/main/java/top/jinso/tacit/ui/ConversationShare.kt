package top.jinso.tacit.ui

/** Plain text in the order of the conversation page, without playback controls or storage markers. */
internal fun conversationShareText(
    title: String?, dateTime: String, summary: String?, points: List<String>,
    paragraphs: List<ConversationParagraph>, speakerName: (String) -> String,
): String = buildList {
    title?.takeIf(String::isNotBlank)?.let(::add)
    add(dateTime)
    summary?.takeIf(String::isNotBlank)?.let(::add)
    points.filter(String::isNotBlank).takeIf { it.isNotEmpty() }?.let { add(it.joinToString("\n") { point -> "• $point" }) }
    for ((line, _, named) in paragraphs) {
        val (speaker, words) = line
        if (words.isBlank()) continue
        val name = if (named) speaker else speakerName(speaker)
        add(if (speaker.isBlank()) words else "$name\n$words")
    }
}.joinToString("\n\n")
