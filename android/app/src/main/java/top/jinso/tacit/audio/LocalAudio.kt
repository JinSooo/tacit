package top.jinso.tacit.audio

import org.json.JSONObject

/**
 * This phone's own "me" and its one-time pairing seed (docs/contracts.md §6.4).
 *
 * Kept in the encrypted audio index head under [LOCAL_VOICE]:
 * - `print`: a voiceprint (vector + threshold) that whole voices are matched against, like the computer's print
 *   used to be. It comes from an old phone's cached computer print at upgrade, or from the pairing seed.
 * - `seed: "settled"`: the one pairing chance is over (used, empty, missing in an old receipt, already paired at
 *   upgrade, or the user cleared all voices). Absent means a new phone may still take a seed from its first pairing.
 *
 * The completion marker of the upgrade lives elsewhere (preferences), so "initialized" and "seed settled" stay
 * separate facts: a new phone that just starts up has finished initializing without using its pairing chance.
 */
internal const val LOCAL_VOICE = "localVoice"
internal const val PENDING_AUDIO_SEED = "pendingSeed"
private const val SEED = "seed"
private const val SETTLED = "settled"
private const val PRINT = "print"

internal fun AudioStore.localVoiceprint(): Voiceprint? {
    val print = index.optJSONObject(LOCAL_VOICE)?.optJSONObject(PRINT) ?: return null
    val vector = print.vectorOrNull("vector") ?: return null
    val threshold = print.optDouble("threshold", Double.NaN)
    if (vector.isEmpty() || vector.any { !it.isFinite() } || vector.all { it == 0f } || threshold !in 0.0..1.0) return null
    return Voiceprint(vector, threshold)
}

internal fun AudioStore.localVoiceSettled(): Boolean = index.optJSONObject(LOCAL_VOICE)?.optString(SEED) == SETTLED
internal fun AudioStore.hasLocalVoiceState(): Boolean = index.has(LOCAL_VOICE)
internal fun AudioStore.hasMarkedMe(): Boolean = speakers().any { it.optBoolean("me") && !it.optBoolean("ignored") }
/** Whether this phone already knows "me": its own print, or a voice the user confirmed here. */
internal fun AudioStore.hasLocalVoice(): Boolean = localVoiceprint() != null || hasMarkedMe()

/** Writes the head with [print] and the settled flag; restores the previous head entry if the write fails. */
internal fun AudioStore.saveLocalVoice(print: Voiceprint?, settled: Boolean) {
    val previous = index.opt(LOCAL_VOICE)
    val state = JSONObject()
    if (print != null) state.put(PRINT, JSONObject().putVector("vector", print.vector).put("threshold", print.threshold))
    if (settled) state.put(SEED, SETTLED)
    index.put(LOCAL_VOICE, state)
    try {
        save()
    } catch (error: Throwable) {
        if (previous == null) index.remove(LOCAL_VOICE) else index.put(LOCAL_VOICE, previous)
        throw error
    }
}

/**
 * The one pairing chance. Returns whether [seed] became this phone's print. A phone that already knows "me", a
 * replayed or later receipt, and a phone whose user cleared all voices keep what they have; a missing or empty
 * seed also ends the chance, so a later computer enrollment never reaches the phone.
 */
internal fun AudioStore.acceptInitialVoiceprint(seed: Voiceprint?): Boolean {
    if (localVoiceSettled()) return false
    val adopt = seed != null && !hasLocalVoice()
    saveLocalVoice(if (adopt) seed else localVoiceprint(), settled = true)
    return adopt
}

/** Clear the receipt only after its outcome is durable, even when it supplied no seed. */
internal fun AudioStore.consumePendingVoiceprint(
    connection: JSONObject?, retire: (JSONObject) -> Unit, onAdopted: () -> Unit,
) {
    if (connection == null || !connection.has(PENDING_AUDIO_SEED)) return
    val seed = connection.optJSONObject(PENDING_AUDIO_SEED)?.optJSONObject("voiceprint")
        ?.let { runCatching { it.voiceprint() }.getOrNull() }
    if (acceptInitialVoiceprint(seed)) onAdopted()
    retire(connection)
}

/** What an older version cached from the computer in the sync connection. */
internal data class LegacyAudioCache(val retentionDays: Int?, val voiceprint: Voiceprint?, val paired: Boolean)

internal fun legacyAudioCache(policy: JSONObject?, paired: Boolean): LegacyAudioCache {
    val days = (policy?.opt("retention_days") as? Number)?.let { n ->
        n.toInt().takeIf { it.toDouble() == n.toDouble() && it in 0..top.jinso.tacit.data.MAX_AUDIO_RETENTION_DAYS }
    }
    val voice = (policy?.opt("voiceprint") as? JSONObject)?.let { runCatching { it.voiceprint() }.getOrNull() }
    return LegacyAudioCache(days, voice, paired)
}

internal interface LocalAudioSettings {
    /** Reads back after writing; a failed write must throw. */
    var retentionDays: Int
    var localAudioVersion: Int
}

internal const val LOCAL_AUDIO_VERSION = 1

internal fun initializeLocalAudio(
    store: AudioStore, settings: LocalAudioSettings, connection: () -> JSONObject?,
    retireLegacy: () -> Unit, retireSeed: (JSONObject) -> Unit, onSeedAdopted: () -> Unit = {},
): Boolean {
    val upgraded = migrateLocalAudio(store, settings, legacy = {
        val saved = connection()
        // A removed connection still records a previous pairing, even if it had no cached voiceprint.
        legacyAudioCache(saved?.optJSONObject("audio"), paired = saved != null)
    }, retire = retireLegacy)
    store.consumePendingVoiceprint(connection(), retireSeed, onSeedAdopted)
    return upgraded
}

/**
 * The one-time upgrade into phone-owned audio settings. Never prunes, lists voices, reads statistics or stops
 * playback. Order: the effective retention (including 0, forever) and "me" are written first, then the completion
 * marker, then the old cache retires. Any failure throws before the marker, so a restart runs it again with the same
 * inputs instead of falling back to defaults. Returns whether this call completed the upgrade.
 */
internal fun migrateLocalAudio(
    store: AudioStore,
    settings: LocalAudioSettings,
    legacy: () -> LegacyAudioCache,
    retire: () -> Unit,
): Boolean {
    if (settings.localAudioVersion >= LOCAL_AUDIO_VERSION) {
        retireQuietly(retire)
        return false
    }
    val cache = legacy()
    cache.retentionDays?.let { days ->
        if (settings.retentionDays != days) settings.retentionDays = days
        check(settings.retentionDays == days) { "无法保存录音保留期" }
    }
    if (!store.hasLocalVoiceState()) {
        // Keep the print that was in effect while paired, even next to voices confirmed here: isMeSpeaker still lets
        // the user's own "me" and "not me" decide first, and dropping the print would stop recognizing (and let the
        // voice sweep delete) voices that only the computer's print knew.
        val print = cache.voiceprint
        // Already paired: the pairing that could have offered a seed is in the past.
        if (print != null || cache.paired) store.saveLocalVoice(print, settled = cache.paired || print != null)
    }
    settings.localAudioVersion = LOCAL_AUDIO_VERSION
    check(settings.localAudioVersion >= LOCAL_AUDIO_VERSION) { "无法保存录音迁移状态" }
    retireQuietly(retire)
    return true
}

private fun retireQuietly(retire: () -> Unit) {
    // Readers no longer use the old cache; a failed removal is tried again on the next start.
    runCatching(retire)
}

/**
 * One barrier for statistics, playback, processing, sync, leaving and removal. Runs [initialize] under [lock] at
 * most once successfully; a failure leaves it uninitialized so the next caller retries.
 */
internal class LocalAudioBarrier(private val lock: Any, private val initialize: () -> Unit) {
    @Volatile var done = false
        private set

    fun require() {
        if (done) return
        synchronized(lock) {
            if (done) return
            initialize()
            done = true
        }
    }
}
