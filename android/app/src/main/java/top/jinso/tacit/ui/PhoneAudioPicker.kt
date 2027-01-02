package top.jinso.tacit.ui

import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.backup.PhoneAudioDay
import top.jinso.tacit.backup.PhonePoint
import top.jinso.tacit.ui.components.*

// Keep the selection out of saved state. A returned picker result must still
// belong to the displayed point; missing state never means "export everything".
internal class PhoneAudioSelection(val point: PhonePoint, val day: PhoneAudioDay?) {
    val filename get() = "Tacit-audio-${day?.date ?: point.time}.zip"
}

@Composable
internal fun PhoneAudioPicker(
    point: PhonePoint, days: List<PhoneAudioDay>, file: Boolean,
    cancel: () -> Unit, choose: (PhoneAudioSelection) -> Unit,
    archive: Boolean = false, allowAll: Boolean = true,
) {
    val s = uiStrings()
    val format = uiFormat()
    fun count(n: Int) = s.quantity(R.plurals.cloud_audio_day_clips, n, countLabel(n))
    AlertDialog(
        onDismissRequest = cancel,
        title = { Text(s.text(R.string.cloud_audio_choose_day)) },
        text = {
            LazyColumn(Modifier.heightIn(max = 370.dp)) {
                item { GroupNote(s.text(when {
                    archive -> R.string.archive_audio_day
                    file -> R.string.cloud_audio_day_document
                    else -> R.string.cloud_audio_day_remote
                })) }
                if (allowAll) item {
                    SettingsRow(s.text(R.string.cloud_audio_all), status = count(point.clips),
                        onClick = { choose(PhoneAudioSelection(point, null)) })
                }
                items(days, key = { it.date.toString() }) { day ->
                    GroupDivider()
                    SettingsRow(format.calendarDate(day.first, true), status = count(day.clips),
                        onClick = { choose(PhoneAudioSelection(point, day)) })
                }
            }
        },
        confirmButton = { TextAction(s.text(R.string.cancel), cancel) },
    )
}
