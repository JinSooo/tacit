package top.jinso.tacit.audio

import org.json.JSONObject

/**
 * Debug-only numbers for deciding how devices should share the user's voiceprint. Prints counts, seconds
 * and similarities only: no voice ids, names or text. Reached with
 * `adb shell dumpsys activity service top.jinso.tacit/.audio.AudioRecorderService voice-stats`, then logcat tag TacitVoiceStats.
 */
internal object VoiceDiagnostics {
    private fun JSONObject.seconds() = optDouble("seconds", 0.0)
    private fun weighted(parts: List<Pair<FloatArray, Double>>, size: Int): FloatArray? {
        val total = parts.sumOf { it.second }
        if (total <= 0) return null
        return AudioPolicy.unit(FloatArray(size) { i -> parts.sumOf { (v, w) -> v[i] * w }.toFloat() })
    }

    fun report(runtime: AudioRuntime): String = synchronized(runtime.lock) {
        runtime.requireInitialized()
        val store = runtime.store
        val timing = audioTimingReport(store.clips(), System.currentTimeMillis())
        val load = "$timing\nlast load: ${(store as? EncryptedAudioStore)?.loadStats ?: "unknown"} voicesNow=${store.speakers().size}"
        val mac = runtime.voiceprint() ?: return "no stored voiceprint\n$load"
        val voices = store.speakers().filter { !it.optBoolean("ignored") }.mapNotNull { s ->
            s.vectorOrNull("vector")?.takeIf { it.size == mac.vector.size }?.let { Triple(s, AudioPolicy.unit(it), s.seconds()) }
        }
        val macPrint = AudioPolicy.unit(mac.vector)
        val toMac = voices.associate { (s, v, _) -> s.getString("id") to AudioPolicy.cosine(v, macPrint) }
        val matched = voices.filter { (s, _, w) -> w >= MAC_ME_MIN_SECONDS && toMac.getValue(s.getString("id")) >= mac.threshold }
        // Leave each matched voice out of the phone print it is scored against.
        val toPhone = voices.associate { (s, v, _) ->
            val pool = matched.filter { it.first !== s }.map { it.second to it.third }
            s.getString("id") to (weighted(pool, v.size)?.let { AudioPolicy.cosine(v, it) } ?: Double.NaN)
        }
        val out = StringBuilder()
        fun line(text: String) { out.appendLine(text) }
        line("threshold=${mac.threshold} voices=${voices.size} long(>=${MAC_ME_MIN_SECONDS}s)=${voices.count { it.third >= MAC_ME_MIN_SECONDS }} matchedByStored=${matched.size} (${"%.0f".format(matched.sumOf { it.third })}s)")
        val bins = listOf(0.6 to 9.0, 0.49 to 0.6, 0.4 to 0.49, 0.3 to 0.4, -9.0 to 0.3)
        for ((name, scores) in listOf("stored" to toMac, "phone(loo)" to toPhone)) {
            line("similarity to $name print, long voices by bin (count / seconds):")
            for ((lo, hi) in bins) {
                val inBin = voices.filter { (s, _, w) -> w >= MAC_ME_MIN_SECONDS && scores.getValue(s.getString("id")).let { it >= lo && it < hi } }
                line("  [${if (lo < -1) "-" else lo}, ${if (hi > 1) "1" else hi}) ${inBin.size} / ${"%.0f".format(inBin.sumOf { it.third })}s")
            }
        }
        val long = voices.filter { it.third >= MAC_ME_MIN_SECONDS }
        val missed = long.filter { (s, _, _) -> toMac.getValue(s.getString("id")) < mac.threshold && toPhone.getValue(s.getString("id")) >= 0.6 }
        val disputed = matched.filter { (s, _, _) -> toPhone.getValue(s.getString("id")) < mac.threshold }
        line("computer missed but phone print >= 0.6: ${missed.size} / ${"%.0f".format(missed.sumOf { it.third })}s")
        line("computer matched but phone print < threshold: ${disputed.size} / ${"%.0f".format(disputed.sumOf { it.third })}s")

        // Conversations with retained audio, judged like eligible(): enough "me" speech across the conversation.
        val byId = voices.associateBy { it.first.getString("id") }
        val clips = store.clips().filter { store.exists(it.getString("id")) }
        val conversations = clips.groupBy { it.optString("conversation") }.filterKeys { it.isNotEmpty() }
        fun meSeconds(clipsOf: List<JSONObject>, isMe: (String) -> Boolean) = clipsOf.sumOf { clip ->
            clip.optJSONArray("utterances")?.let { list -> (0 until list.length()).map { list.getJSONObject(it) } }.orEmpty()
                .filter { u -> byId[u.optString("speaker")] != null && isMe(u.optString("speaker")) }
                .sumOf { u -> u.optInt("length").toDouble() / SAMPLE_RATE }
        }
        val phoneMe = { id: String -> toPhone.getValue(id).let { it >= mac.threshold } && byId.getValue(id).third >= MAC_ME_MIN_SECONDS }
        val computerMe = { id: String -> matched.any { it.first.getString("id") == id } }
        var byComputer = 0; var byPhone = 0; var either = 0
        for ((_, list) in conversations) {
            val c = AudioPolicy.mePresent(meSeconds(list, computerMe))
            val p = AudioPolicy.mePresent(meSeconds(list, phoneMe))
            if (c) byComputer++; if (p) byPhone++; if (c || p) either++
        }
        line("retained conversations=${conversations.size} mePresent: computer=$byComputer phone=$byPhone either=$either")
        // Cross-clip speech: clips from a continuous capture, and utterances that run into the next clip.
        val utterances = clips.flatMap { clip ->
            clip.optJSONArray("utterances")?.let { list -> (0 until list.length()).map { list.getJSONObject(it) } }.orEmpty()
        }
        line("continuous clips=${clips.count { it.has("captureRun") }} of ${clips.size}; utterances into next clip=" +
            "${utterances.count { it.has("nextAudio") }} (transcribed ${utterances.count { it.has("nextAudio") && it.optBoolean("done") }})")
        line(load)
        out.toString()
    }
}
