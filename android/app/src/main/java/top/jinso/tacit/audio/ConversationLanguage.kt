package top.jinso.tacit.audio

// Keep the Kotlin and Swift rules aligned with schema/fixtures/conversation-language.json.
internal object ConversationLanguage {
    data class Segment(
        val id: String,
        val language: String?,
        val durationMs: Long,
        val speaker: String?,
        val startMs: Long,
    )

    data class Plan(
        val mainLanguage: String?,
        val retrySegmentIds: List<String>,
        val keepSegmentIds: List<String>,
    )

    object Thresholds {
        const val minMainSpeechMs = 5_000L
        const val minMainSharePercent = 75L
        const val maxUnknownSharePercent = 20L
        const val maxMinoritySharePercent = 10L
        const val maxShortSegmentMs = 2_000L
        const val maxConnectedGapMs = 2_000L
    }

    private val recognized = setOf("zh", "yue", "en", "ja", "ko")

    /**
     * Pass first-pass speech in chronological order, with unique IDs and start times on the same timeline.
     * Language is a canonical SenseVoice code, and speaker is a confirmed conversation-wide key if available.
     */
    fun plan(segments: List<Segment>): Plan {
        val speech = segments.filter { it.durationMs > 0 }
        val times = mutableMapOf<String, Long>()
        var unknownMs = 0L
        for (segment in speech) {
            val language = segment.language
            if (language != null && language in recognized) {
                times[language] = times.getOrDefault(language, 0L) + segment.durationMs
            } else {
                unknownMs += segment.durationMs
            }
        }

        val knownMs = times.values.sum()
        // A language with at least 75% of known speech cannot tie for first place.
        val mainLanguage = times.entries.firstOrNull { (_, durationMs) ->
            durationMs >= Thresholds.minMainSpeechMs && durationMs * 100 >= knownMs * Thresholds.minMainSharePercent
        }?.key
        if (mainLanguage == null || unknownMs * 100 > (knownMs + unknownMs) * Thresholds.maxUnknownSharePercent) {
            return Plan(null, emptyList(), segments.map { it.id })
        }

        // Neighboring spans in the same language count as sustained speech, including a
        // speaker's next span after a brief interjection from someone else.
        fun connected(previous: Int, current: Int): Boolean =
            speech[current].startMs - (speech[previous].startMs + speech[previous].durationMs) <= Thresholds.maxConnectedGapMs

        val previousBySpeaker = mutableMapOf<String, Int>()
        val sustained = mutableSetOf<Int>()
        for ((index, segment) in speech.withIndex()) {
            if (index > 0 && speech[index - 1].language == segment.language && connected(index - 1, index)) {
                sustained.add(index - 1)
                sustained.add(index)
            }
            val previous = segment.speaker?.let { previousBySpeaker.put(it, index) }
            if (previous != null && speech[previous].language == segment.language && connected(previous, index)) {
                sustained.add(previous)
                sustained.add(index)
            }
        }

        val retry = speech.indices.mapNotNull { index ->
            val segment = speech[index]
            val language = segment.language
            val languageMs = times[language]
            if (language == mainLanguage || languageMs == null || segment.durationMs > Thresholds.maxShortSegmentMs ||
                languageMs * 100 > knownMs * Thresholds.maxMinoritySharePercent || index in sustained
            ) return@mapNotNull null
            if (language == "yue" && (mainLanguage != "zh" || index == 0 || index + 1 == speech.size ||
                    speech[index - 1].language != "zh" || speech[index + 1].language != "zh" ||
                    !connected(index - 1, index) || !connected(index, index + 1))
            ) return@mapNotNull null
            segment.id
        }
        val retryIds = retry.toSet()
        return Plan(mainLanguage, retry, segments.map { it.id }.filterNot { it in retryIds })
    }
}
