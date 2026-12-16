package top.jinso.tacit.audio

import androidx.annotation.StringRes
import org.json.JSONObject
import top.jinso.tacit.R

/** The code stays local in the encrypted audio index. Neither UID nor call state is synced. */
enum class CallAudioWarning(val code: String, @StringRes val message: Int) {
    NoMicrophone("no-mic", R.string.call_no_local),
    NoPlayback("no-playback", R.string.call_no_remote),
    Quiet("quiet", R.string.call_quiet),
    Partial("partial", R.string.call_partial),
}

internal fun JSONObject.callWarning(): CallAudioWarning? {
    if (!has("callWarning")) return null
    val key = optString("callWarning")
    return CallAudioWarning.entries.firstOrNull { it.code == key }
}

/** Only the acknowledged live recorder stamps new clips. A legacy meeting label, neighboring
 * clip, transcript, or a later change of settings never confers automatic transcription. */
internal fun CallRun.stamp(clip: JSONObject) {
    require(clip.getString("captureRun") == id)
    clip.put("meeting", meeting).put("callTranscription", true)
}

internal fun JSONObject.automaticCall(): Boolean {
    if (!optBoolean("callTranscription") || optString("origin", "microphone") != "microphone") return false
    val run = optString("captureRun")
    val meeting = optString("meeting")
    return run.isNotEmpty() && meeting.indexOf('/') > 0 && meeting.substringAfter('/') == run
}

/** Run on the serial writer after the tail. Long meetings can already have transcripts,
 * while short calls may have no conversation ID yet. Both paths retain the same hint. */
internal fun AudioStore.saveCallOutcome(run: CallRun, levels: CallLevels) {
    val warning = when (levels) {
        CallLevels.Both, CallLevels.Listening, CallLevels.TooShort -> return
        CallLevels.MicrophoneOnly -> CallAudioWarning.NoPlayback
        CallLevels.PlaybackOnly -> CallAudioWarning.NoMicrophone
        CallLevels.Quiet -> CallAudioWarning.Quiet
        CallLevels.Partial -> CallAudioWarning.Partial
    }
    val affected = clips().filter {
        it.optString("captureRun") == run.id && it.optString("meeting") == run.meeting && it.automaticCall()
    }
    if (affected.isEmpty()) return
    val scenes = affected.mapTo(HashSet()) { it.optString("conversation") }
    // A long call can already have hundreds of encrypted blocks in a single conversation.
    // Only blocks still awaiting attachment need their own copy of the hint.
    val pending = affected.filter { it.optString("conversation").isEmpty() }
    pending.forEach { it.put("callWarning", warning.code) }
    // The transcript index is append-only. Attach the hint to the mutable conversation,
    // so late results survive restarts and do not require rewriting any published text.
    for (row in conversations()) if (row.getString("id") in scenes) row.put("callWarning", warning.code)
    commit(pending)
}
