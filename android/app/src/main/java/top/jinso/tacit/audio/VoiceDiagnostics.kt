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
        val store = runtime.store
        val load = "last load: ${(store as? EncryptedAudioStore)?.loadStats ?: "unknown"} voicesNow=${store.speakers().size}"
        val mac = runtime.macVoiceprint() ?: return "no computer voiceprint\n$load"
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
        line("threshold=${mac.threshold} voices=${voices.size} long(>=${MAC_ME_MIN_SECONDS}s)=${voices.count { it.third >= MAC_ME_MIN_SECONDS }} matchedByComputer=${matched.size} (${"%.0f".format(matched.sumOf { it.third })}s)")
        val bins = listOf(0.6 to 9.0, 0.49 to 0.6, 0.4 to 0.49, 0.3 to 0.4, -9.0 to 0.3)
        for ((name, scores) in listOf("computer" to toMac, "phone(loo)" to toPhone)) {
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
        line(load)
        out.toString()
    }

    private class Voice(var center: FloatArray, var seconds: Double)

    /**
     * Would judging "me" inside each conversation alone, with no voices kept across conversations, find the user as
     * often as today's voices do? Recomputes every retained utterance's voiceprint (minutes of CPU), clusters per
     * conversation like [AudioLedger.assign] does globally, and compares conversations where "me" is present.
     */
    fun perConversation(runtime: AudioRuntime, log: (String) -> Unit) {
        val dir = runtime.models.current() ?: return log("no speech models")
        data class Row(val clip: String, val start: Int, val length: Int, val today: Boolean)
        val (mac, conversations) = synchronized(runtime.lock) {
            val mac = runtime.macVoiceprint() ?: return log("no computer voiceprint")
            val voices = runtime.store.speakers().associateBy { it.getString("id") }
            mac to runtime.store.clips().filter { it.getBoolean("analyzed") && runtime.store.exists(it.getString("id")) }
                .groupBy { it.optString("conversation") }.filterKeys { it.isNotEmpty() }
                .mapValues { (_, clips) -> clips.sortedBy { it.getLong("start") }.flatMap { clip ->
                    clip.getJSONArray("utterances").objects().map { u ->
                        Row(clip.getString("id"), u.getInt("start"), u.getInt("length"), isMeSpeaker(voices[u.getString("speaker")], mac))
                    }
                } }
        }
        val print = AudioPolicy.unit(mac.vector)
        fun isMe(v: Voice) = v.seconds >= MAC_ME_MIN_SECONDS && AudioPolicy.cosine(AudioPolicy.unit(v.center), print) >= mac.threshold
        var today = 0; var byVoice = 0; var byParticipant = 0; var onlyToday = 0; var onlyNew = 0; var done = 0
        val started = System.currentTimeMillis()
        LocalSpeechEngine(dir).use { engine ->
            for ((_, rows) in conversations) {
                val voices = mutableListOf<Voice>()
                val heard = mutableListOf<Pair<Voice, Double>>()
                for ((clipId, list) in rows.groupBy { it.clip }) {
                    val pcm = synchronized(runtime.lock) { if (runtime.store.exists(clipId)) runtime.store.pcm(clipId) else null } ?: continue
                    try {
                        for (r in list) {
                            if (r.start < 0 || r.start + r.length > pcm.size) continue
                            val v = engine.voiceprint(pcm.copyOfRange(r.start, r.start + r.length)) ?: continue
                            val seconds = r.length.toDouble() / SAMPLE_RATE
                            val best = voices.maxByOrNull { AudioPolicy.cosine(it.center, v) }
                            val voice = if (best != null && AudioPolicy.cosine(best.center, v) >= .6) best.also { b ->
                                b.center = AudioPolicy.unit(FloatArray(v.size) { ((b.center[it] * b.seconds + v[it] * seconds) / (b.seconds + seconds)).toFloat() })
                                b.seconds += seconds
                            } else Voice(v, seconds).also { voices += it }
                            heard += voice to seconds
                        }
                    } finally { pcm.fill(0f) }
                }
                // Participants: voices joined the way a conversation's "对方 N" numbering joins them.
                val numbers = HashMap<Voice, Int>(); val participants = mutableListOf<Participant>()
                for (voice in voices) {
                    val joined = joinParticipant(participants, voice.center, voice.seconds)
                    val number = joined ?: (participants.size + 1)
                    numbers[voice] = number
                    val old = participants.firstOrNull { it.number == number }
                    if (old == null) participants += Participant(number, voice.center.copyOf(), voice.seconds)
                    else {
                        participants.remove(old)
                        val total = old.seconds + voice.seconds
                        participants += Participant(number, AudioPolicy.unit(FloatArray(voice.center.size) {
                            ((AudioPolicy.unit(old.center)[it] * old.seconds + voice.center[it] * voice.seconds) / total).toFloat()
                        }), total)
                    }
                }
                val meParticipants = participants.filter { isMe(Voice(it.center, it.seconds)) }.map { it.number }.toSet()
                val t = AudioPolicy.mePresent(rows.filter { it.today }.sumOf { it.length.toDouble() / SAMPLE_RATE })
                val v = AudioPolicy.mePresent(heard.filter { isMe(it.first) }.sumOf { it.second })
                val p = AudioPolicy.mePresent(heard.filter { numbers[it.first] in meParticipants }.sumOf { it.second })
                if (t) today++; if (v) byVoice++; if (p) byParticipant++
                if (t && !(v || p)) onlyToday++; if (!t && (v || p)) onlyNew++
                if (++done % 20 == 0) log("progress $done/${conversations.size}")
            }
        }
        log("per-conversation conversations=${conversations.size} mePresent: today=$today perVoice=$byVoice perParticipant=$byParticipant onlyToday=$onlyToday onlyPerConversation=$onlyNew seconds=${(System.currentTimeMillis() - started) / 1000}")
    }
}
