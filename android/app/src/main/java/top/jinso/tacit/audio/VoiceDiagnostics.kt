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

    private class Voice(var center: FloatArray, var seconds: Double) {
        fun add(v: FloatArray, w: Double) {
            center = AudioPolicy.unit(FloatArray(v.size) { ((center[it] * seconds + v[it] * w) / (seconds + w)).toFloat() })
            seconds += w
        }
    }

    /**
     * How many "对方" one conversation gets, from the utterance voiceprints already in the index (seconds, no
     * re-embedding): today's numbers, the Mac-style whole-conversation consolidation, and first-sight numbering
     * with this conversation's own voices, with and without letting short voices join a short participant.
     */
    fun participants(runtime: AudioRuntime, log: (String) -> Unit) = synchronized(runtime.lock) {
        val mac = runtime.macVoiceprint() ?: return@synchronized log("no computer voiceprint")
        val print = AudioPolicy.unit(mac.vector)
        fun isMe(center: FloatArray, seconds: Double) = seconds >= MAC_ME_MIN_SECONDS && AudioPolicy.cosine(AudioPolicy.unit(center), print) >= mac.threshold
        val store = runtime.store
        val voices = store.speakers().associateBy { it.getString("id") }
        val labelsOf = (store.index.optJSONArray("conversations")?.objects().orEmpty()).associate { it.getString("id") to it.optJSONObject("labels") }
        data class U(val speaker: String, val v: FloatArray, val seconds: Double)
        val conversations = store.clips().filter { it.getBoolean("analyzed") && store.exists(it.getString("id")) }
            .groupBy { it.optString("conversation") }.filterKeys { it.isNotEmpty() }
            .mapValues { (_, clips) -> clips.sortedBy { it.getLong("start") }.map { clip ->
                clip.getJSONArray("utterances").objects().sortedBy { it.getInt("start") }.mapNotNull { u ->
                    u.vectorOrNull("vector")?.let { U(u.getString("speaker"), AudioPolicy.unit(it), u.getInt("length").toDouble() / SAMPLE_RATE) }
                }
            } }
        fun cluster(list: List<U>, into: MutableList<Voice>): List<Voice> = list.map { u ->
            val best = into.maxByOrNull { AudioPolicy.cosine(it.center, u.v) }
            if (best != null && AudioPolicy.cosine(best.center, u.v) >= .6) best.also { it.add(u.v, u.seconds) }
            else Voice(u.v, u.seconds).also { into += it }
        }
        // First-sight numbering, clip by clip, as AudioLedger.attach does but with this conversation's voices.
        // mode 0: today's rule; 1: short voices may join a short participant; 2: short voices that join nobody stay
        // unnumbered ("对方") and are judged again with each later clip. Returns numbered others and unnumbered seconds.
        fun firstSight(clips: List<List<U>>, mode: Int): Pair<Int, Double> {
            val local = mutableListOf<Voice>(); val number = HashMap<Voice, Int>(); val spoken = HashMap<Voice, Double>()
            for (clip in clips) {
                val heard = cluster(clip, local)
                clip.zip(heard).forEach { (u, v) -> spoken.merge(v, u.seconds, Double::plus) }
                for (voice in heard.distinct()) {
                    if ((number[voice] ?: 0) > 0) continue
                    val parts = number.entries.filter { it.value > 0 }.groupBy({ it.value }, { it.key }).map { (n, members) ->
                        val sum = FloatArray(voice.center.size)
                        for (m in members) for (i in sum.indices) sum[i] += (m.center[i] * m.seconds).toFloat()
                        Participant(n, sum, members.sumOf { it.seconds })
                    }
                    val joined = joinParticipant(parts, voice.center, voice.seconds) ?: if (mode != 1) null else
                        parts.map { it.number to AudioPolicy.cosine(AudioPolicy.unit(it.center), voice.center) }
                            .filter { it.second >= PARTICIPANT_JOIN }.maxByOrNull { it.second }?.first
                    number[voice] = joined ?: if (mode == 2 && voice.seconds < PARTICIPANT_BIG_SECONDS) 0
                        else (number.values.maxOrNull() ?: 0) + 1
                }
            }
            val parts = number.entries.filter { it.value > 0 }.groupBy({ it.value }, { it.key })
            val others = parts.count { (_, members) ->
                val sum = FloatArray(members.first().center.size)
                for (m in members) for (i in sum.indices) sum[i] += (m.center[i] * m.seconds).toFloat()
                !isMe(sum, members.sumOf { it.seconds })
            }
            return others to number.filterValues { it == 0 }.keys.sumOf { spoken[it] ?: 0.0 }
        }
        // Whole conversation at once, like AudioWorkerLogic.consolidate on the Mac.
        fun offline(all: List<U>): Int {
            val local = mutableListOf<Voice>(); cluster(all, local)
            val groups = local.filter { it.seconds >= PARTICIPANT_BIG_SECONDS }.sortedByDescending { it.seconds }
                .map { Voice(it.center.copyOf(), it.seconds) }.toMutableList()
            while (true) {
                var best: Triple<Int, Int, Double>? = null
                for (i in groups.indices) for (j in i + 1 until groups.size) {
                    val c = AudioPolicy.cosine(groups[i].center, groups[j].center)
                    if (c >= PARTICIPANT_JOIN && c > (best?.third ?: -2.0)) best = Triple(i, j, c)
                }
                val (i, j) = best ?: break
                groups[i].add(groups[j].center, groups[j].seconds); groups.removeAt(j)
            }
            val shortAlone = local.count { s -> s.seconds < PARTICIPANT_BIG_SECONDS &&
                groups.none { AudioPolicy.cosine(it.center, s.center) >= PARTICIPANT_ATTACH } }
            return groups.count { !isMe(it.center, it.seconds) } + shortAlone
        }
        var otherSeconds = 0.0; var unnumberedSeconds = 0.0
        val rows = conversations.map { (id, clips) ->
            val all = clips.flatten()
            val labels = labelsOf[id]
            val byNumber = all.groupBy { labels?.optInt(it.speaker, -1) ?: -1 }.filterKeys { it > 0 }
            val meNumbers = labels?.keys()?.asSequence()?.filter { isMeSpeaker(voices[it], mac) }?.map { labels.getInt(it) }?.toSet().orEmpty()
            val others = byNumber.filterKeys { it !in meNumbers }
            val unnumbered = firstSight(clips, 2)
            otherSeconds += all.filter { (labels?.optInt(it.speaker, -1) ?: -1) !in meNumbers }.sumOf { it.seconds }
            unnumberedSeconds += unnumbered.second
            listOf(others.size, others.count { (_, us) -> us.sumOf { it.seconds } < PARTICIPANT_BIG_SECONDS },
                offline(all), firstSight(clips, 0).first, firstSight(clips, 1).first, all.size, unnumbered.first)
        }
        fun total(i: Int) = rows.sumOf { it[i] }
        log("participants conversations=${rows.size} others: now=${total(0)} (short<6s ${total(1)}) wholeConversation=${total(2)} firstSightLocal=${total(3)} firstSightShortJoins=${total(4)} shortUnnumbered=${total(6)}")
        log("unnumbered speech: ${"%.0f".format(unnumberedSeconds)}s of ${"%.0f".format(otherSeconds)}s others")
        for (n in listOf(3, 5, 10)) log("conversations with >=$n others: now=${rows.count { it[0] >= n }} whole=${rows.count { it[2] >= n }} local=${rows.count { it[3] >= n }} shortJoins=${rows.count { it[4] >= n }} shortUnnumbered=${rows.count { it[6] >= n }}")
        rows.sortedByDescending { it[0] }.take(8).forEach { log("  top: utterances=${it[5]} now=${it[0]} short=${it[1]} whole=${it[2]} local=${it[3]} shortJoins=${it[4]} shortUnnumbered=${it[6]}") }
    }
}
